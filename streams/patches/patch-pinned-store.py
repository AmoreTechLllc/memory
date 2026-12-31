"""Recovery-only patch of the checksum-pinned upstream Caddy store source."""
from pathlib import Path
import hashlib
import sys

root = Path(sys.argv[1]).resolve()
if root.name not in ("pinned-streams-recovery-candidate", "pinned-streams-recovery-build"):
    raise ValueError("patch requires an isolated pinned module copy")

def source(path, expected):
    file = root / path
    data = file.read_bytes()
    actual = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
    if actual != expected:
        raise ValueError(f"source mismatch: {path}: {actual}")
    return file, data.decode("utf-8")

def replace_once(s, old, new):
    if s.count(old) != 1:
        raise ValueError("patch anchor mismatch")
    return s.replace(old, new, 1)

file, s = source("store/bbolt.go", "5f41b35d98fa957e73cab2a559fb134fe21fed24")
marker = "// List returns all stream paths"
page = r'''// ListPage copies at most limit keys after the cursor in a read-only transaction.
// The caller does other metadata reads/writes only after this method releases
// both its read lock and the bbolt read transaction.
func (s *BboltMetadataStore) ListPage(after string, limit int) ([]string, error) {
	if limit <= 0 || limit > 1024 {
		return nil, fmt.Errorf("invalid metadata page limit")
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return nil, fmt.Errorf("store is closed")
	}
	paths := make([]string, 0, limit)
	err := s.db.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(metadataBucket)
		c := b.Cursor()
		var k []byte
		if after == "" {
			k, _ = c.First()
		} else {
			k, _ = c.Seek([]byte(after))
			if k != nil && string(k) == after {
				k, _ = c.Next()
			}
		}
		for k != nil && len(paths) < limit {
			paths = append(paths, string(k))
			k, _ = c.Next()
		}
		return nil
	})
	return paths, err
}

'''
file.write_text(replace_once(s, marker, page + marker))

file, s = source("store/file_store.go", "c81b84c602e60abd417193984f4176a2676a9745")
start = s.index("\treturn metaStore.ForEach(func(meta *StreamMetadata, dirName string) error {", s.index("func RecoverStoreWithEvents("))
end = s.index("\n}\n\nfunc recoverSegment(", start)
old = s[start:end]
if "metaStore.UpdateOffset(meta.Path, trueOffset" not in old or "metaStore.Delete(meta.Path)" not in old:
    raise ValueError("recovery body mismatch")
new = r'''	// Recovery runs before the HTTP store is published. Never mutate metadata
	// while ForEach holds its read mutex/transaction; walk bounded key pages.
	const pageLimit = 256
	cursor := ""
	for {
		paths, err := metaStore.ListPage(cursor, pageLimit)
		if err != nil {
			return fmt.Errorf("failed to enumerate recovery metadata: %w", err)
		}
		for _, path := range paths {
			meta, dirName, err := metaStore.Get(path)
			if err != nil {
				return fmt.Errorf("failed to read recovery metadata: %w", err)
			}
			if meta == nil {
				return fmt.Errorf("missing recovery metadata for %s", path)
			}
			segPath := filepath.Join(streamsDir, dirName, SegmentFileName)
			physicalOffset, err := recoverSegment(segPath, meta.Path, onEvent)
			if err != nil {
				// A missing physical segment is not permission to drop its
				// metadata: it may be the retained source of a live fork.
				return fmt.Errorf("preserving metadata for unrecoverable segment %s: %w", meta.Path, err)
			}
			trueOffset := physicalOffset
			if meta.ForkedFrom != "" {
				// The fork owns only frames after its inherited prefix.
				// ScanSegmentFile reports the own physical offset from zero.
				if physicalOffset.ReadSeq != 0 || physicalOffset.ByteOffset > ^uint64(0)-meta.ForkOffset.ByteOffset {
					return fmt.Errorf("invalid physical fork offset for %s", meta.Path)
				}
				trueOffset = meta.ForkOffset.Add(physicalOffset.ByteOffset)
			}
			if !meta.CurrentOffset.Equal(trueOffset) {
				if err := metaStore.UpdateOffset(meta.Path, trueOffset, ""); err != nil {
					return fmt.Errorf("failed to update offset for %s: %w", meta.Path, err)
				}
			}
			cursor = path
		}
		if len(paths) < pageLimit {
			return nil
		}
	}'''
s = s[:start] + new + s[end:]
s = replace_once(s, '\t"errors"\n', "")
file.write_text(s)
print("Qualified-source recovery patch applied to pinned module copy; no expiry cleanup enabled.")
