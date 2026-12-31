"""Determinize one pinned upstream test fixture, never included in image build."""
from pathlib import Path
import hashlib
import os
import sys

root = Path(sys.argv[1]).resolve()
if os.environ.get("CI") != "true" or root.parent != Path(os.environ["RUNNER_TEMP"]).resolve() or root.name != "pinned-streams-recovery-candidate":
    raise ValueError("isolated CI fixture required")
file = root / "store/audit_regression_test.go"
data = file.read_bytes()
if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != "b3b73302060698dfbeebec4aada704b48fe85c58":
    raise ValueError("upstream test identity mismatch")
s = data.decode()
old = '''		expires := time.Now().Add(40 * time.Millisecond)
		childExpires := time.Now().Add(time.Hour)
		_, _, _ = s.Create("/parent", CreateOptions{ContentType: "text/plain", InitialData: []byte("old"), ExpiresAt: &expires})
		_, _, err := s.Create("/child", CreateOptions{ForkedFrom: "/parent", ContentType: "text/plain", ExpiresAt: &childExpires})
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(60 * time.Millisecond)
'''
new = '''		// Create both real generations before expiring the parent. With a
		// 40ms wall-clock deadline, slow fsync/CPU scheduling can expire the
		// parent before the fork exists, so the setup itself tests a different
		// condition. Neither Store exposes a public expiry update/test clock.
		expires := time.Now().Add(time.Hour)
		childExpires := expires
		if _, created, err := s.Create("/parent", CreateOptions{ContentType: "text/plain", InitialData: []byte("old"), ExpiresAt: &expires}); err != nil || !created {
			t.Fatalf("parent setup: created=%v err=%v", created, err)
		}
		if _, created, err := s.Create("/child", CreateOptions{ForkedFrom: "/parent", ContentType: "text/plain", ExpiresAt: &childExpires}); err != nil || !created {
			t.Fatalf("fork setup: created=%v err=%v", created, err)
		}
		parent, err := s.Get("/parent")
		if err != nil || parent.RefCount != 1 {
			t.Fatalf("parent not pinned at setup: %v %v", parent, err)
		}
		// Deterministically expire only the fixture parent after successful
		// fork setup, preserving the actual store's expiry and cascade logic.
		past := time.Now().Add(-time.Minute)
		switch x := s.(type) {
		case *FileStore:
			x.metaCacheMu.Lock()
			meta := x.metaCache["/parent"]
			meta.ExpiresAt = &past
			err := x.metaStore.Put(meta, x.dirCache["/parent"])
			x.metaCacheMu.Unlock()
			if err != nil {
				t.Fatal(err)
			}
		case *MemoryStore:
			x.mu.Lock()
			x.streams["/parent"].metadata.ExpiresAt = &past
			x.mu.Unlock()
		default:
			t.Fatal("unexpected fixture store")
		}
		if _, err := s.Get("/parent"); !errors.Is(err, ErrStreamNotFound) || s.Has("/parent") {
			t.Fatalf("parent not logically expired: %v", err)
		}
'''
if s.count(old) != 1:
    raise ValueError("upstream test fixture anchor mismatch")
file.write_text(s.replace(old, new, 1))
