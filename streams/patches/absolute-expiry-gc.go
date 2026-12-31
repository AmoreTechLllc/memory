package store

// Absolute-expiry-only reclaimer. Uses the existing store/metadata authority;
// never scans unknown filesystem paths, never reclaims sliding-TTL streams.
// Default-off scheduler is configured separately.
import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.etcd.io/bbolt"
	"golang.org/x/sys/unix"
)

var expiryIntentBucket = []byte("papel-expiry-intents-v1")

type expiryIntent struct {
	Path            string
	Dir             string
	Bytes           uint64
	CreatedUnix     int64
	Attempts        uint32
	NextAttemptUnix int64
}

var expiryStatsBucket = []byte("papel-expiry-stats-v1")
var expiryStatsKey = []byte("counters")
var expiryCursorKey = []byte("sweep-cursor-v1")
var errExpiryBudget = errors.New("absolute expiry byte budget")
var errExpiryJournalFull = errors.New("absolute expiry journal full")

const expiryJournalCap = 64
const expiryJournalBytesCap uint64 = 256 * 1024 * 1024

type ExpiryGCStats struct {
	Committed        uint64 `json:"committed"`
	Drained          uint64 `json:"drained"`
	ReclaimedBytes   uint64 `json:"reclaimed_bytes"`
	Pending          uint64 `json:"pending"`
	PendingBytes     uint64 `json:"pending_bytes"`
	Scanned          uint64 `json:"scanned"`
	CompletedPasses  uint64 `json:"completed_scan_passes"`
	CursorResumes    uint64 `json:"cursor_resumes"`
	OversizeDeferred uint64 `json:"oversize_deferred_attempts"`
	Failures         uint64 `json:"failures"`
	RetryFailures    uint64 `json:"retry_failures"`
	LastCommitUnix   int64  `json:"last_commit_unix"`
	LastDrainUnix    int64  `json:"last_drain_unix"`
	LastTickUnix     int64  `json:"last_tick_unix"`
	LastRetryUnix    int64  `json:"last_retry_unix"`
	LastFailureClass string `json:"last_failure_class,omitempty"`
}
type expiryLimits struct {
	Page, Work int
	Bytes      uint64
	Time       time.Duration
}

var productionExpiryLimits = expiryLimits{Page: 64, Work: 8, Bytes: 64 * 1024 * 1024, Time: 50 * time.Millisecond}

func expiryReadStats(tx *bbolt.Tx) (ExpiryGCStats, error) {
	var stats ExpiryGCStats
	b := tx.Bucket(expiryStatsBucket)
	if b == nil {
		return stats, nil
	}
	if raw := b.Get(expiryStatsKey); raw != nil {
		if err := json.Unmarshal(raw, &stats); err != nil {
			return stats, err
		}
	}
	return stats, nil
}
func expiryWriteStats(tx *bbolt.Tx, stats ExpiryGCStats) error {
	b, err := tx.CreateBucketIfNotExists(expiryStatsBucket)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(stats)
	if err != nil {
		return err
	}
	return b.Put(expiryStatsKey, raw)
}

type absoluteExpiryReclaimer struct {
	fs            *FileStore
	mu            sync.Mutex
	cursor        string
	journalCursor string

	loadedCursor    bool
	resumedCursor   bool
	completedPasses uint64

	// Deterministic fault hooks, nil in production; used by the disposable proof.
	// Disposable fault injection: before transaction commit, after durable
	// intent/cache publication, and after physical removal before intent ack.
	beforeCommit       func() error
	afterCommit        func()
	afterSegmentRemove func()
	afterRemove        func()
}
type ExpiryGCReport struct {
	Scanned, Committed, Drained, JournalScanned, OversizeDeferred, Failures, OperationsAttempted int
	CommittedBytes, DrainedBytes                                                                 uint64
	MaxLockHold, Elapsed                                                                         time.Duration
	OldestJournalAge                                                                             time.Duration
	LastFailureClass                                                                             string
	Stats                                                                                        ExpiryGCStats
}

// Cursor keys are private metadata, persisted separately from the exported
// aggregate counters so operational logs never contain paths or generations.
type expiryCursorState struct {
	MetadataAfter string
	JournalAfter  string
}

func (r *absoluteExpiryReclaimer) loadCursor() error {
	if r.loadedCursor {
		return nil
	}
	db := r.fs.metaStore
	db.mu.RLock()
	defer db.mu.RUnlock()
	if db.closed {
		return fmt.Errorf("closed metadata store")
	}
	var state expiryCursorState
	err := db.db.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(expiryStatsBucket)
		if b == nil {
			return nil
		}
		if raw := b.Get(expiryCursorKey); raw != nil {
			if len(raw) > 128*1024 {
				return fmt.Errorf("expiry cursor exceeds bound")
			}
			if err := json.Unmarshal(raw, &state); err != nil {
				return fmt.Errorf("invalid expiry cursor")
			}
		}
		if len(state.MetadataAfter) > 32768 || len(state.JournalAfter) > 32768 {
			return fmt.Errorf("expiry cursor exceeds bound")
		}
		return nil
	})
	if err != nil {
		return err
	}
	r.cursor = state.MetadataAfter
	r.journalCursor = state.JournalAfter
	r.resumedCursor = r.cursor != "" || r.journalCursor != ""
	r.loadedCursor = true
	return nil
}

func (r *absoluteExpiryReclaimer) snapshot() (ExpiryGCStats, error) {
	db := r.fs.metaStore
	db.mu.RLock()
	defer db.mu.RUnlock()
	var stats ExpiryGCStats
	if db.closed {
		return stats, fmt.Errorf("closed metadata store")
	}
	err := db.db.View(func(tx *bbolt.Tx) error { var err error; stats, err = expiryReadStats(tx); return err })
	return stats, err
}

func expiryValidGeneration(path, dir string) bool {
	if path == "" || filepath.Base(dir) != dir || dir == "." || dir == ".." {
		return false
	}
	prefix := url.PathEscape(path) + "~"
	if !strings.HasPrefix(dir, prefix) {
		return false
	}
	parts := strings.Split(strings.TrimPrefix(dir, prefix), "~")
	if len(parts) != 2 || len(parts[1]) != 8 {
		return false
	}
	stamp, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || stamp <= 0 {
		return false
	}
	_, err = hex.DecodeString(parts[1])
	return err == nil
}
func absoluteExpiryEligible(meta *StreamMetadata, now time.Time) bool {
	return meta != nil && meta.TTLSeconds == nil && meta.ExpiresAt != nil &&
		!meta.ExpiresAt.After(now) && meta.RefCount == 0
}
func expiryDecode(b *bbolt.Bucket, path string) (bboltMetadata, error) {
	var m bboltMetadata
	raw := b.Get([]byte(path))
	if raw == nil {
		return m, ErrStreamNotFound
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, err
	}
	if m.Path != path {
		return m, fmt.Errorf("metadata key mismatch")
	}
	return m, nil
}
func (r *absoluteExpiryReclaimer) commitBounded(path string, now time.Time, byteBudget uint64) (ok bool, bytes uint64, lockHold time.Duration, resultErr error) {
	fs := r.fs
	fs.metaCacheMu.Lock()
	acquired := time.Now()
	defer func() { lockHold = time.Since(acquired); fs.metaCacheMu.Unlock() }()
	m := fs.metaCache[path]
	if !absoluteExpiryEligible(m, now) {
		return false, 0, 0, nil
	}
	dir := fs.dirCache[path]
	if !expiryValidGeneration(path, dir) {
		return false, 0, 0, fmt.Errorf("invalid generation")
	}
	// Verify the actual generation directory and segment before removing its
	// metadata; never infer authority from arbitrary orphan paths.
	size, err := expiryCheckGeneration(fs.dataDir, dir, false)
	if err != nil {
		return false, 0, 0, err
	}
	if size > byteBudget {
		return false, size, 0, errExpiryBudget
	}
	var parent *StreamMetadata
	if m.ForkedFrom != "" {
		parent = fs.metaCache[m.ForkedFrom]
		if parent == nil || parent.RefCount < 1 {
			return false, 0, 0, fmt.Errorf("invalid parent edge")
		}
	}
	db := fs.metaStore
	db.mu.Lock()
	if db.closed {
		db.mu.Unlock()
		return false, 0, 0, fmt.Errorf("closed metadata store")
	}
	err = db.db.Update(func(tx *bbolt.Tx) error {
		b := tx.Bucket(metadataBucket)
		current, err := expiryDecode(b, path)
		if err != nil {
			return err
		}
		if current.DirectoryName != dir || current.RefCount != 0 || current.TTLSeconds != nil ||
			current.ExpiresAt == nil || *current.ExpiresAt > now.Unix() ||
			*current.ExpiresAt != m.ExpiresAt.Unix() || current.ForkedFrom != m.ForkedFrom {
			return fmt.Errorf("expiry authority changed")
		}
		j, err := tx.CreateBucketIfNotExists(expiryIntentBucket)
		if err != nil {
			return err
		}
		if j.Get([]byte(dir)) != nil {
			return fmt.Errorf("unexpected duplicate generation intent")
		}
		stats, err := expiryReadStats(tx)
		if err != nil {
			return err
		}
		if stats.Pending >= expiryJournalCap || stats.PendingBytes > expiryJournalBytesCap || size > expiryJournalBytesCap-stats.PendingBytes {
			return errExpiryJournalFull
		}
		if parent != nil {
			p, err := expiryDecode(b, m.ForkedFrom)
			if err != nil {
				return err
			}
			if p.DirectoryName != fs.dirCache[m.ForkedFrom] || p.RefCount != parent.RefCount || p.RefCount < 1 {
				return fmt.Errorf("parent authority changed")
			}
			p.RefCount--
			raw, err := json.Marshal(p)
			if err != nil {
				return err
			}
			if err := b.Put([]byte(p.Path), raw); err != nil {
				return err
			}
		}
		record, err := json.Marshal(expiryIntent{Path: path, Dir: dir, Bytes: size, CreatedUnix: now.Unix()})
		if err != nil {
			return err
		}
		if err := j.Put([]byte(dir), record); err != nil {
			return err
		}
		if err := b.Delete([]byte(path)); err != nil {
			return err
		}
		stats.Committed++
		stats.Pending++
		stats.PendingBytes += size
		stats.LastCommitUnix = now.Unix()
		if err := expiryWriteStats(tx, stats); err != nil {
			return err
		}
		if r.beforeCommit != nil {
			return r.beforeCommit()
		}
		return nil
	})
	db.mu.Unlock()
	if err != nil {
		return false, 0, 0, err
	}
	// Cache and writer pool are updated only after transaction commits, while
	// the same existing read/append/create mutex is still held.
	fs.writerPool.Remove(filepath.Join(fs.dataDir, "streams", dir, SegmentFileName))
	delete(fs.metaCache, path)
	delete(fs.dirCache, path)
	if parent != nil {
		parent.RefCount--
	}
	fs.longPoll.notify(path)
	if r.afterCommit != nil {
		r.afterCommit()
	}
	return true, size, 0, nil
}

// Accept only the journal-authorized, validated generation. Never traverse a
// symlink or remove an unexpected file. Missing segment/dir is allowed only
// on replay of an already committed durable intent.
// Directory descriptors fence physical deletion against symlink traversal or
// path replacement. The store's volume is private; no arbitrary orphan scan.
type expiryGeneration struct {
	root, dir *os.File
	segment   bool
	size      uint64
	inode     unix.Stat_t
}

func (g *expiryGeneration) close() {
	if g.dir != nil {
		_ = g.dir.Close()
	}
	if g.root != nil {
		_ = g.root.Close()
	}
}
func expiryOpenGeneration(root, dir string, replay bool) (*expiryGeneration, error) {
	g := &expiryGeneration{}
	fail := func(err error) (*expiryGeneration, error) { g.close(); return nil, err }
	fd, err := unix.Open(filepath.Join(root, "streams"), unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return fail(err)
	}
	g.root = os.NewFile(uintptr(fd), "streams")
	dfd, err := unix.Openat(fd, dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if replay && errors.Is(err, unix.ENOENT) {
		return g, nil
	}
	if err != nil {
		return fail(err)
	}
	g.dir = os.NewFile(uintptr(dfd), "generation")
	if err := unix.Fstat(dfd, &g.inode); err != nil {
		return fail(err)
	}
	entries, err := g.dir.ReadDir(2)
	if err != nil && !errors.Is(err, io.EOF) {
		return fail(err)
	}
	if len(entries) == 0 && replay {
		return g, nil
	}
	if len(entries) != 1 || entries[0].Name() != SegmentFileName {
		return fail(fmt.Errorf("unexpected generation contents"))
	}
	var st unix.Stat_t
	if err := unix.Fstatat(dfd, SegmentFileName, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return fail(err)
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG || st.Size < 0 {
		return fail(fmt.Errorf("invalid segment file"))
	}
	g.segment = true
	g.size = uint64(st.Size)
	return g, nil
}
func expiryCheckGeneration(root, dir string, replay bool) (uint64, error) {
	g, err := expiryOpenGeneration(root, dir, replay)
	if err != nil {
		return 0, err
	}
	defer g.close()
	return g.size, nil
}
func (r *absoluteExpiryReclaimer) journalPage(after string, limit int) ([]expiryIntent, error) {
	db := r.fs.metaStore
	db.mu.RLock()
	defer db.mu.RUnlock()
	if db.closed {
		return nil, fmt.Errorf("closed metadata store")
	}
	if limit < 1 || limit > 256 {
		return nil, fmt.Errorf("invalid journal page")
	}
	out := make([]expiryIntent, 0, limit)
	err := db.db.View(func(tx *bbolt.Tx) error {
		j := tx.Bucket(expiryIntentBucket)
		if j == nil {
			return nil
		}
		c := j.Cursor()
		var k, v []byte
		if after == "" {
			k, v = c.First()
		} else {
			k, v = c.Seek([]byte(after))
			if k != nil && string(k) == after {
				k, v = c.Next()
			}
		}
		for ; k != nil && len(out) < limit; k, v = c.Next() {
			var x expiryIntent
			if err := json.Unmarshal(v, &x); err != nil {
				return err
			}
			if string(k) != x.Dir || !expiryValidGeneration(x.Path, x.Dir) || x.CreatedUnix <= 0 || x.Bytes > productionExpiryLimits.Bytes {
				return fmt.Errorf("invalid durable intent")
			}
			out = append(out, x)
		}
		return nil
	})
	return out, err
}
func (r *absoluteExpiryReclaimer) drain(x expiryIntent) error {
	fs := r.fs
	// Generation ownership validation under the normal cache lock; an unrelated
	// creation is permitted afterward and cannot reuse this directory identity.
	fs.metaCacheMu.Lock()
	if fs.dirCache[x.Path] == x.Dir {
		fs.metaCacheMu.Unlock()
		return fmt.Errorf("intent still live")
	}
	fs.metaCacheMu.Unlock()
	if !expiryValidGeneration(x.Path, x.Dir) {
		return fmt.Errorf("invalid durable intent")
	}
	g, err := expiryOpenGeneration(fs.dataDir, x.Dir, true)
	if err != nil {
		return err
	}
	defer g.close()
	if g.segment && g.size != x.Bytes {
		return fmt.Errorf("journal generation byte size changed")
	}
	rootFD := int(g.root.Fd())
	if g.dir != nil {
		dirFD := int(g.dir.Fd())
		if g.segment {
			if err := unix.Unlinkat(dirFD, SegmentFileName, 0); err != nil {
				return err
			}
		}
		if r.afterSegmentRemove != nil {
			r.afterSegmentRemove()
		}
		var current unix.Stat_t
		err := unix.Fstatat(rootFD, x.Dir, &current, unix.AT_SYMLINK_NOFOLLOW)
		if err != nil {
			return err
		}
		if current.Mode&unix.S_IFMT != unix.S_IFDIR || current.Dev != g.inode.Dev || current.Ino != g.inode.Ino {
			return fmt.Errorf("generation directory identity changed")
		}
		if err := unix.Unlinkat(rootFD, x.Dir, unix.AT_REMOVEDIR); err != nil {
			return err
		}
	}
	// Ensure directory removal reaches stable storage before acknowledging.
	if err := g.root.Sync(); err != nil {
		return err
	}
	if r.afterRemove != nil {
		r.afterRemove()
	}
	db := fs.metaStore
	db.mu.Lock()
	defer db.mu.Unlock()
	if db.closed {
		return fmt.Errorf("closed metadata store")
	}
	return db.db.Update(func(tx *bbolt.Tx) error {
		j := tx.Bucket(expiryIntentBucket)
		if j == nil {
			return fmt.Errorf("missing journal")
		}
		v := j.Get([]byte(x.Dir))
		if v == nil {
			return nil
		}
		var now expiryIntent
		if err := json.Unmarshal(v, &now); err != nil {
			return err
		}
		if now != x {
			return fmt.Errorf("intent changed")
		}
		stats, err := expiryReadStats(tx)
		if err != nil {
			return err
		}
		if stats.Pending == 0 || stats.PendingBytes < x.Bytes {
			return fmt.Errorf("journal counters inconsistent")
		}
		stats.Pending--
		stats.PendingBytes -= x.Bytes
		stats.Drained++
		stats.ReclaimedBytes += x.Bytes
		stats.LastDrainUnix = time.Now().Unix()
		if err := expiryWriteStats(tx, stats); err != nil {
			return err
		}
		return j.Delete([]byte(x.Dir))
	})
}

// Backoff is durable and bounded; jitter is stable per generation, not a
// synchronized retry burst. Retry timing is advisory, deletion remains fenced.
func expiryRetryDelay(dir string, attempt uint32) time.Duration {
	if attempt > 10 {
		attempt = 10
	}
	seconds := uint64(5) << attempt
	if seconds > 3600 {
		seconds = 3600
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(dir))
	jitter := uint64(h.Sum32()) % (seconds/5 + 1)
	if seconds+jitter > 3600 {
		return time.Hour
	}
	return time.Duration(seconds+jitter) * time.Second
}
func (r *absoluteExpiryReclaimer) retry(x expiryIntent, now time.Time) error {
	db := r.fs.metaStore
	db.mu.Lock()
	defer db.mu.Unlock()
	if db.closed {
		return fmt.Errorf("closed metadata store")
	}
	return db.db.Update(func(tx *bbolt.Tx) error {
		j := tx.Bucket(expiryIntentBucket)
		if j == nil {
			return fmt.Errorf("missing journal")
		}
		raw := j.Get([]byte(x.Dir))
		if raw == nil {
			return nil
		}
		var current expiryIntent
		if err := json.Unmarshal(raw, &current); err != nil {
			return err
		}
		if current != x {
			return fmt.Errorf("intent changed")
		}
		if current.Attempts < ^uint32(0) {
			current.Attempts++
		}
		current.NextAttemptUnix = now.Add(expiryRetryDelay(current.Dir, current.Attempts-1)).Unix()
		raw, err := json.Marshal(current)
		if err != nil {
			return err
		}
		if err := j.Put([]byte(current.Dir), raw); err != nil {
			return err
		}
		stats, err := expiryReadStats(tx)
		if err != nil {
			return err
		}
		stats.RetryFailures++
		stats.LastRetryUnix = now.Unix()
		return expiryWriteStats(tx, stats)
	})
}
func expiryFailureClass(err error) string {
	switch {
	case errors.Is(err, unix.ENOSPC):
		return "storage_capacity"
	case errors.Is(err, unix.EIO):
		return "storage_io"
	case errors.Is(err, unix.EACCES), errors.Is(err, unix.EPERM), errors.Is(err, unix.ELOOP), errors.Is(err, unix.ENOTDIR):
		return "generation_storage"
	default:
		return "authority_or_metadata"
	}
}
func (r *absoluteExpiryReclaimer) recordTick(now time.Time, result ExpiryGCReport) (ExpiryGCStats, error) {
	db := r.fs.metaStore
	db.mu.Lock()
	defer db.mu.Unlock()
	var stats ExpiryGCStats
	if db.closed {
		return stats, fmt.Errorf("closed metadata store")
	}
	err := db.db.Update(func(tx *bbolt.Tx) error {
		var err error
		stats, err = expiryReadStats(tx)
		if err != nil {
			return err
		}
		stats.Scanned += uint64(result.Scanned)
		stats.CompletedPasses += r.completedPasses
		if r.resumedCursor {
			stats.CursorResumes++
		}
		stats.OversizeDeferred += uint64(result.OversizeDeferred)
		stats.Failures += uint64(result.Failures)
		stats.LastTickUnix = now.Unix()
		if result.LastFailureClass != "" {
			stats.LastFailureClass = result.LastFailureClass
		}
		if err := expiryWriteStats(tx, stats); err != nil {
			return err
		}
		state, err := json.Marshal(expiryCursorState{MetadataAfter: r.cursor, JournalAfter: r.journalCursor})
		if err != nil {
			return err
		}
		return tx.Bucket(expiryStatsBucket).Put(expiryCursorKey, state)
	})
	if err == nil {
		r.completedPasses = 0
		r.resumedCursor = false
	}
	return stats, err
}
func (r *absoluteExpiryReclaimer) tickBounded(now time.Time, limits expiryLimits) (result ExpiryGCReport, resultErr error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	start := time.Now()
	defer func() { result.Elapsed = time.Since(start) }()
	if limits.Page < 1 || limits.Page > 256 || limits.Work < 1 || limits.Work > limits.Page ||
		limits.Bytes < 1 || limits.Bytes > productionExpiryLimits.Bytes || limits.Time <= 0 {
		return result, fmt.Errorf("invalid limits")
	}
	if err := r.loadCursor(); err != nil {
		result.Failures = 1
		result.LastFailureClass = "cursor_metadata"
		return result, err
	}
	// Time budget is checked between operations; an individual filesystem or
	// bbolt operation cannot be preempted safely. Byte cap is a hard max.
	available := func() bool { return time.Since(start) < limits.Time && result.OperationsAttempted < limits.Work }
	defer func() {
		if resultErr != nil {
			result.Failures++
			result.LastFailureClass = expiryFailureClass(resultErr)
		}
		stats, err := r.recordTick(now, result)
		result.Stats = stats
		if err != nil && resultErr == nil {
			resultErr = err
		}
	}()
	// Validate the entire hard-capped journal before authorizing any physical
	// work. If counters or durable records are corrupt, stop rather than guess.
	allBefore, err := r.journalPage("", expiryJournalCap+1)
	if err != nil {
		return result, err
	}
	if len(allBefore) > expiryJournalCap {
		return result, fmt.Errorf("journal exceeds configured bound")
	}
	statsBefore, err := r.snapshot()
	if err != nil {
		return result, err
	}
	var pendingBytes uint64
	for _, x := range allBefore {
		pendingBytes += x.Bytes
	}
	if statsBefore.Pending != uint64(len(allBefore)) || statsBefore.PendingBytes != pendingBytes || pendingBytes > expiryJournalBytesCap {
		return result, fmt.Errorf("journal counters inconsistent")
	}
	// At most one bounded page of journal records, using a rotating cursor.
	pending, err := r.journalPage(r.journalCursor, limits.Page)
	if err != nil {
		return result, err
	}
	for _, x := range pending {
		if !available() {
			break
		}
		result.JournalScanned++
		r.journalCursor = x.Dir
		if x.NextAttemptUnix > now.Unix() {
			continue
		}
		if x.Bytes > limits.Bytes-result.DrainedBytes {
			continue
		}
		result.OperationsAttempted++
		if err := r.drain(x); err != nil {
			result.Failures++
			result.LastFailureClass = expiryFailureClass(err)
			if err := r.retry(x, now); err != nil {
				return result, err
			}
			continue
		}
		result.Drained++
		result.DrainedBytes += x.Bytes
	}
	if result.JournalScanned == len(pending) && len(pending) < limits.Page {
		r.journalCursor = ""
	}
	if available() {
		paths, err := r.fs.metaStore.ListPage(r.cursor, limits.Page)
		if err != nil {
			return result, err
		}
		for _, path := range paths {
			if !available() {
				break
			}
			result.Scanned++
			r.cursor = path
			ok, bytes, hold, err := r.commitBounded(path, now, limits.Bytes-result.CommittedBytes)
			if hold > result.MaxLockHold {
				result.MaxLockHold = hold
			}
			if ok || err != nil {
				result.OperationsAttempted++
			}
			if errors.Is(err, errExpiryBudget) {
				if bytes > limits.Bytes {
					result.OversizeDeferred++
				}
				continue
			}
			if errors.Is(err, errExpiryJournalFull) {
				break
			}
			if err != nil {
				result.Failures++
				result.LastFailureClass = expiryFailureClass(err)
				continue
			}
			if ok {
				result.Committed++
				result.CommittedBytes += bytes
			}
		}
		if result.Scanned == len(paths) && len(paths) < limits.Page {
			if r.cursor != "" || result.Scanned > 0 {
				r.completedPasses++
			}
			r.cursor = ""
		}
	}
	// Journal is capped at 64 entries, permitting an exact bounded lag read.
	// Existing bbolt remains the sole authority; no new datastore.
	all, err := r.journalPage("", expiryJournalCap+1)
	if err != nil {
		return result, err
	}
	if len(all) > expiryJournalCap {
		return result, fmt.Errorf("journal exceeds configured bound")
	}
	for _, x := range all {
		age := now.Sub(time.Unix(x.CreatedUnix, 0))
		if age > result.OldestJournalAge {
			result.OldestJournalAge = age
		}
	}
	return result, nil
}

// Scheduler starts only after one configured interval. Disabling it leaves
// pending durable intents untouched; startup recovery never reclaims data.
func (s *FileStore) backgroundAbsoluteExpiryGC(interval time.Duration, report func(ExpiryGCReport, bool)) {
	defer close(s.cleanupDone)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	reclaimer := &absoluteExpiryReclaimer{fs: s}
	for {
		select {
		case <-s.cleanupStop:
			return
		case <-ticker.C:
			result, err := reclaimer.tickBounded(time.Now(), productionExpiryLimits)
			if report != nil && (err != nil || result.OperationsAttempted > 0 || result.Stats.Pending > 0 || result.OversizeDeferred > 0 || result.Failures > 0) {
				report(result, err != nil)
			}
		}
	}
}
