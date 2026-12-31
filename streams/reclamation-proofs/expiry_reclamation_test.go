package store

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"sync"
	"syscall"
	"testing"
	"time"

	"go.etcd.io/bbolt"
)

// Compatibility helpers for the original exact proof, all calling the real
// production worker. Deterministic test time budget is deliberately relaxed.
func (r *absoluteExpiryReclaimer) commit(path string, now time.Time) (bool, error) {
	ok, _, _, err := r.commitBounded(path, now, productionExpiryLimits.Bytes)
	return ok, err
}
func (r *absoluteExpiryReclaimer) intents(limit int) ([]expiryIntent, error) {
	return r.journalPage("", limit)
}
func (r *absoluteExpiryReclaimer) tick(now time.Time, page, work int) (ExpiryGCReport, error) {
	return r.tickBounded(now, expiryLimits{Page: page, Work: work, Bytes: productionExpiryLimits.Bytes, Time: time.Second})
}
func proofAbsolute(t *testing.T, fs *FileStore, path string, expires time.Time, data []byte, fork string) {
	t.Helper()
	_, _, err := fs.Create(path, CreateOptions{ContentType: "text/plain", InitialData: data, ExpiresAt: &expires, ForkedFrom: fork})
	if err != nil {
		t.Fatal(err)
	}
}
func proofRead(t *testing.T, fs *FileStore, path string, want []byte) {
	t.Helper()
	m, _, err := fs.Read(path, ZeroOffset)
	if err != nil {
		t.Fatal(err)
	}
	var got []byte
	for _, v := range m {
		got = append(got, v.Data...)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("%s: bytes differ got=%d want=%d", path, len(got), len(want))
	}
}
func proofPending(t *testing.T, r *absoluteExpiryReclaimer, n int) {
	t.Helper()
	pending, err := r.intents(256)
	if err != nil || len(pending) != n {
		t.Fatalf("intent count %d wanted %d: %v", len(pending), n, err)
	}
}
func proofConverge(t *testing.T, r *absoluteExpiryReclaimer, now time.Time, cycles int) (maxScan, maxWork, committed, drained int) {
	t.Helper()
	for i := 0; i < cycles; i++ {
		tick, err := r.tick(now, 16, 4)
		if err != nil {
			t.Fatal(err)
		}
		if tick.Scanned > 16 || tick.Committed+tick.Drained > 4 {
			t.Fatalf("unbounded tick: %#v", tick)
		}
		if tick.Scanned > maxScan {
			maxScan = tick.Scanned
		}
		if tick.Committed+tick.Drained > maxWork {
			maxWork = tick.Committed + tick.Drained
		}
		committed += tick.Committed
		drained += tick.Drained
	}
	return
}
func TestPapelReclaimBoundedAndForkRetention(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	now := time.Now().UTC().Truncate(time.Second)
	expired := now.Add(2 * time.Second)
	future := now.Add(time.Hour)
	data := bytes.Repeat([]byte("x"), 64*1024)
	dirs := make([]string, 0, 40)
	for i := 0; i < 40; i++ {
		p := fmt.Sprintf("/expired/%03d", i)
		proofAbsolute(t, fs, p, expired, data, "")
		dirs = append(dirs, fs.dirCache[p])
	}
	proofAbsolute(t, fs, "/parent", expired, []byte("parent"), "")
	proofAbsolute(t, fs, "/fork", future, []byte("fork"), "/parent")
	proofAbsolute(t, fs, "/live", future, []byte("live"), "")
	// TTL-only is deliberately excluded even after its nominal expiry.
	ttl := int64(1)
	_, _, err = fs.Create("/ttl", CreateOptions{ContentType: "text/plain", InitialData: []byte("ttl"), TTLSeconds: &ttl})
	if err != nil {
		t.Fatal(err)
	}
	// Allow real absolute expiry to become effective for the store's own clock.
	time.Sleep(time.Until(expired) + 100*time.Millisecond)
	if _, err := fs.Get("/parent"); !errors.Is(err, ErrStreamNotFound) {
		t.Fatalf("parent expiry changed: %v", err)
	}
	if _, err := fs.Get("/expired/000"); !errors.Is(err, ErrStreamNotFound) {
		t.Fatalf("leaf expiry changed: %v", err)
	}
	r := &absoluteExpiryReclaimer{fs: fs}
	maxScan, maxWork, committed, drained := proofConverge(t, r, time.Now(), 40)
	if committed != 40 || drained != 40 {
		t.Fatalf("wrong work committed=%d drained=%d", committed, drained)
	}
	proofPending(t, r, 0)
	for _, d := range dirs {
		if _, err := os.Stat(filepath.Join(dir, "streams", d)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("not reclaimed %s: %v", d, err)
		}
	}
	if fs.metaStore.Has("/expired/000") || !fs.metaStore.Has("/ttl") || !fs.metaStore.Has("/parent") {
		t.Fatal("wrong metadata retention")
	}
	parent, _, err := fs.metaStore.Get("/parent")
	if err != nil || parent.RefCount != 1 {
		t.Fatalf("parent refs: %v %v", parent, err)
	}
	proofRead(t, fs, "/fork", []byte("parentfork"))
	proofRead(t, fs, "/live", []byte("live"))
	if _, err := fs.Get("/parent"); !errors.Is(err, ErrStreamNotFound) {
		t.Fatalf("parent status changed %v", err)
	}
	// Expiry of the child eventually makes its already expired parent eligible
	// without deleting the parent's bytes beforehand. Reconcile exact persisted
	// expiry in the disposable fixture (no runtime retention changes).
	fs.metaCacheMu.Lock()
	fs.metaCache["/fork"].ExpiresAt = &expired
	err = fs.metaStore.Put(fs.metaCache["/fork"], fs.dirCache["/fork"])
	fs.metaCacheMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	_, _, committed, drained = proofConverge(t, r, time.Now(), 15)
	if committed != 2 || drained != 2 || fs.metaStore.Has("/parent") || fs.metaStore.Has("/fork") {
		t.Fatalf("child/parent expiry convergence %d/%d", committed, drained)
	}
	proofRead(t, fs, "/live", []byte("live"))
	t.Logf("40 expired physical segments reclaimed (%d payload bytes), live/TTL/fork retained until own expiry, page max=%d, total work max=%d", 40*len(data), maxScan, maxWork)
}
func TestPapelReclaimTransactionAndGeneration(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	now := time.Now().UTC().Truncate(time.Second)
	expire := now.Add(time.Second)
	future := now.Add(time.Hour)
	proofAbsolute(t, fs, "/parent", future, []byte("parent"), "")
	proofAbsolute(t, fs, "/child", expire, []byte("old"), "/parent")
	old := fs.dirCache["/child"]
	time.Sleep(time.Until(expire) + 100*time.Millisecond)
	r := &absoluteExpiryReclaimer{fs: fs, beforeCommit: func() error { return errors.New("fixture rollback") }}
	if ok, err := r.commit("/child", time.Now()); ok || err == nil {
		t.Fatalf("transaction should fail: %v %v", ok, err)
	}
	proofPending(t, r, 0)
	p, _, err := fs.metaStore.Get("/parent")
	if err != nil || p.RefCount != 1 || !fs.metaStore.Has("/child") {
		t.Fatal("transaction changed authorities")
	}
	r.beforeCommit = nil
	if ok, err := r.commit("/child", time.Now()); !ok || err != nil {
		t.Fatalf("commit %v %v", ok, err)
	}
	proofPending(t, r, 1)
	p, _, err = fs.metaStore.Get("/parent")
	if err != nil || p.RefCount != 0 || fs.metaStore.Has("/child") {
		t.Fatal("transaction not atomic")
	}
	// Recreate same path prior to physical drain; unique generation must survive.
	proofAbsolute(t, fs, "/child", future, []byte("new"), "")
	if fs.dirCache["/child"] == old {
		t.Fatal("generation reused")
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _, err := r.tick(time.Now(), 16, 4); results <- err }()
	}
	wg.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
	proofPending(t, r, 0)
	proofRead(t, fs, "/child", []byte("new"))
	proofRead(t, fs, "/parent", []byte("parent"))
	if _, err := os.Stat(filepath.Join(dir, "streams", old)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("old generation remains")
	}
	t.Log("injected atomic transaction rollback, parent decrement exactly once, same-path new generation and two worker callers safe")
}
func TestPapelReclaimReadPin(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	now := time.Now().UTC().Truncate(time.Second)
	expire := now.Add(2 * time.Second)
	future := now.Add(time.Hour)
	proofAbsolute(t, fs, "/parent", expire, []byte("parent"), "")
	proofAbsolute(t, fs, "/fork", future, []byte("fork"), "/parent")
	proofAbsolute(t, fs, "/leaf", expire, []byte("leaf"), "")
	time.Sleep(time.Until(expire) + 100*time.Millisecond)
	entered := make(chan struct{})
	release := make(chan struct{})
	fs.readPinnedHook = func() { close(entered); <-release }
	read := make(chan error, 1)
	go func() {
		m, _, err := fs.Read("/fork", ZeroOffset)
		if err == nil && (len(m) != 2 || string(m[0].Data) != "parent" || string(m[1].Data) != "fork") {
			err = fmt.Errorf("wrong inherited data")
		}
		read <- err
	}()
	<-entered
	r := &absoluteExpiryReclaimer{fs: fs}
	sweep := make(chan error, 1)
	go func() { _, err := r.tick(time.Now(), 16, 4); sweep <- err }()
	select {
	case err := <-sweep:
		close(release)
		t.Fatalf("sweep bypassed read pin: %v", err)
	case <-time.After(40 * time.Millisecond):
	}
	close(release)
	if err := <-read; err != nil {
		t.Fatal(err)
	}
	if err := <-sweep; err != nil {
		t.Fatal(err)
	}
	fs.readPinnedHook = nil
	proofRead(t, fs, "/fork", []byte("parentfork"))
	t.Log("actual fork chain read held store lock and concurrent sweep waited")
}
func TestPapelReclaimCrashHelper(t *testing.T) {
	phase := os.Getenv("PAPEL_GC_CRASH_PHASE")
	if phase == "" {
		return
	}
	dir := os.Getenv("PAPEL_GC_CRASH_DIR")
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	r := &absoluteExpiryReclaimer{fs: fs}
	switch phase {
	case "after-commit":
		r.afterCommit = func() {
			if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
				panic(err)
			}
			select {}
		}
		_, err = r.commit("/old", time.Now())
	case "after-segment-remove":
		r.afterSegmentRemove = func() {
			if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
				panic(err)
			}
			select {}
		}
		pending, e := r.intents(1)
		if e != nil || len(pending) != 1 {
			t.Fatalf("intent: %v %v", pending, e)
		}
		err = r.drain(pending[0])
	case "after-remove":
		r.afterRemove = func() {
			if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
				panic(err)
			}
			select {}
		}
		pending, e := r.intents(1)
		if e != nil || len(pending) != 1 {
			t.Fatalf("intent: %v %v", pending, e)
		}
		err = r.drain(pending[0])
	default:
		t.Fatal("unknown phase")
	}
	t.Fatalf("expected abrupt process exit, got %v", err)
}
func TestPapelReclaimCrashReplay(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	expire := now.Add(time.Second)
	future := now.Add(time.Hour)
	proofAbsolute(t, fs, "/old", expire, []byte("old"), "")
	old := fs.dirCache["/old"]
	proofAbsolute(t, fs, "/live", future, []byte("live"), "")
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Until(expire) + 100*time.Millisecond)
	run := func(phase string) {
		cmd := exec.Command(os.Args[0], "-test.run=^TestPapelReclaimCrashHelper$")
		cmd.Env = append(os.Environ(), "PAPEL_GC_CRASH_PHASE="+phase, "PAPEL_GC_CRASH_DIR="+dir)
		out, err := cmd.CombinedOutput()
		var exit *exec.ExitError
		if !errors.As(err, &exit) {
			t.Fatalf("phase %s did not crash: %v %s", phase, err, out)
		}
		status, ok := exit.Sys().(syscall.WaitStatus)
		if !ok || !status.Signaled() || status.Signal() != syscall.SIGKILL {
			t.Fatalf("phase %s was not SIGKILL: %v %s", phase, err, out)
		}
	}
	run("after-commit")
	if _, err := os.Stat(filepath.Join(dir, "streams", old, SegmentFileName)); err != nil {
		t.Fatalf("physical bytes should remain: %v", err)
	}
	if err := RecoverStoreWithEvents(dir, nil); err != nil {
		t.Fatal(err)
	}
	fs, err = NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	r := &absoluteExpiryReclaimer{fs: fs}
	proofPending(t, r, 1)
	proofRead(t, fs, "/live", []byte("live"))
	proofAbsolute(t, fs, "/old", future, []byte("new"), "")
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	run("after-segment-remove")
	if _, err := os.Stat(filepath.Join(dir, "streams", old, SegmentFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("partial deletion did not remove old segment: %v", err)
	}
	if st, err := os.Stat(filepath.Join(dir, "streams", old)); err != nil || !st.IsDir() {
		t.Fatalf("expected old generation directory after partial deletion: %v %v", st, err)
	}
	if err := RecoverStoreWithEvents(dir, nil); err != nil {
		t.Fatal(err)
	}
	run("after-remove")
	if _, err := os.Stat(filepath.Join(dir, "streams", old)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old path not removed: %v", err)
	}
	if err := RecoverStoreWithEvents(dir, nil); err != nil {
		t.Fatal(err)
	}
	fs, err = NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	r = &absoluteExpiryReclaimer{fs: fs}
	proofPending(t, r, 1)
	tick, err := r.tick(time.Now(), 16, 4)
	if err != nil || tick.Drained != 1 {
		t.Fatalf("idempotent drain %v %v", tick, err)
	}
	proofPending(t, r, 0)
	proofRead(t, fs, "/live", []byte("live"))
	proofRead(t, fs, "/old", []byte("new"))
	t.Log("real child process SIGKILLed after durable intent, after segment removal before directory removal, and after directory fsync before acknowledgement; recovery preserved fresh generation and live bytes")
}
func TestPapelReclaimBboltReuse(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	now := time.Now().UTC().Truncate(time.Second)
	expire := now.Add(2 * time.Second)
	future := now.Add(time.Hour)
	for i := 0; i < 80; i++ {
		proofAbsolute(t, fs, fmt.Sprintf("/expiry/%03d", i), expire, []byte("x"), "")
	}
	time.Sleep(time.Until(expire) + 100*time.Millisecond)
	r := &absoluteExpiryReclaimer{fs: fs}
	_, _, c, d := proofConverge(t, r, time.Now(), 80)
	if c != 80 || d != 80 {
		t.Fatalf("metadata convergence %d,%d", c, d)
	}
	// A write transaction makes old pages eligible for reuse, not truncation.
	if err := fs.metaStore.db.Update(func(tx *bbolt.Tx) error { return nil }); err != nil {
		t.Fatal(err)
	}
	before := fs.metaStore.db.Stats()
	path := filepath.Join(dir, "metadata", "metadata.db")
	s1, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 80; i++ {
		proofAbsolute(t, fs, fmt.Sprintf("/newer/%03d", i), future, []byte("x"), "")
	}
	after := fs.metaStore.db.Stats()
	s2, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if before.FreePageN+before.PendingPageN == 0 {
		t.Fatal("no reusable metadata pages")
	}
	if s2.Size() > s1.Size() {
		t.Fatalf("metadata file grew under same-cardinality refill %d -> %d", s1.Size(), s2.Size())
	}
	t.Logf("bbolt pages free/pending before=%d/%d after=%d/%d; file high-water %d -> %d bytes, no shrink claim", before.FreePageN, before.PendingPageN, after.FreePageN, after.PendingPageN, s1.Size(), s2.Size())
}

func TestPapelReclaimRejectsUnknownAndSymlink(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	now := time.Now().UTC().Truncate(time.Second)
	expire := now.Add(time.Second)
	proofAbsolute(t, fs, "/old", expire, []byte("old"), "")
	generation := fs.dirCache["/old"]
	root := filepath.Join(dir, "streams")
	orphan := filepath.Join(root, "unowned-fixture")
	if err := os.Mkdir(orphan, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(orphan, SegmentFileName), []byte("unowned"), 0600); err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(root, generation)
	held := original + ".held"
	if err := os.Rename(original, held); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(orphan, original); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Until(expire) + 100*time.Millisecond)
	r := &absoluteExpiryReclaimer{fs: fs}
	if ok, err := r.commit("/old", time.Now()); ok || err == nil {
		t.Fatalf("unsafe generation accepted: %v %v", ok, err)
	}
	proofPending(t, r, 0)
	if !fs.metaStore.Has("/old") {
		t.Fatal("metadata removed on unsafe path")
	}
	// Only restore fixture paths, no unowned directory deletion.
	if err := os.Remove(original); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(held, original); err != nil {
		t.Fatal(err)
	}
	_, _, c, d := proofConverge(t, r, time.Now(), 5)
	if c != 1 || d != 1 {
		t.Fatalf("expected one known generation, %d/%d", c, d)
	}
	got, err := os.ReadFile(filepath.Join(orphan, SegmentFileName))
	if err != nil || string(got) != "unowned" {
		t.Fatal("unknown orphan modified")
	}
	t.Log("refused symlink without touching metadata, reclaimed known generation after restoring, unknown directory untouched")
}

func TestPapelReclaimScanPageBound(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	now := time.Now().UTC().Truncate(time.Second)
	expire := now.Add(time.Second)
	future := now.Add(time.Hour)
	// Non-expired prefix forces the full page, unlike an expiry-heavy fixture.
	for i := 0; i < 37; i++ {
		proofAbsolute(t, fs, fmt.Sprintf("/a-live/%03d", i), future, []byte("live"), "")
	}
	proofAbsolute(t, fs, "/z-expired", expire, []byte("expired"), "")
	time.Sleep(time.Until(expire) + 100*time.Millisecond)
	r := &absoluteExpiryReclaimer{fs: fs}
	a, err := r.tick(time.Now(), 16, 4)
	if err != nil || a.Scanned != 16 || a.Committed != 0 {
		t.Fatalf("first page %v %v", a, err)
	}
	b, err := r.tick(time.Now(), 16, 4)
	if err != nil || b.Scanned != 16 || b.Committed != 0 {
		t.Fatalf("second page %v %v", b, err)
	}
	c, err := r.tick(time.Now(), 16, 4)
	if err != nil || c.Scanned != 6 || c.Committed != 1 {
		t.Fatalf("third page %v %v", c, err)
	}
	d, err := r.tick(time.Now(), 16, 4)
	if err != nil || d.Drained != 1 || d.Scanned != 16 || d.Committed != 0 {
		t.Fatalf("wrap page %v %v", d, err)
	}
	for i := 0; i < 37; i++ {
		proofRead(t, fs, fmt.Sprintf("/a-live/%03d", i), []byte("live"))
	}
	proofPending(t, r, 0)
	t.Logf("actual sparse-expiry pages %d/%d/%d, wrap=%d, no live modifications", a.Scanned, b.Scanned, c.Scanned, d.Scanned)
}

func TestPapelReclaimByteTimeAndDurableRetry(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	expire := now.Add(time.Second)
	future := now.Add(time.Hour)
	proofAbsolute(t, fs, "/a", expire, bytes.Repeat([]byte("a"), 128*1024), "")
	proofAbsolute(t, fs, "/b", expire, bytes.Repeat([]byte("b"), 128*1024), "")
	proofAbsolute(t, fs, "/big", expire, bytes.Repeat([]byte("x"), 512*1024), "")
	proofAbsolute(t, fs, "/live", future, []byte("live"), "")
	time.Sleep(time.Until(expire) + 100*time.Millisecond)
	r := &absoluteExpiryReclaimer{fs: fs}
	limits := expiryLimits{Page: 16, Work: 4, Bytes: 200 * 1024, Time: time.Second}
	a, err := r.tickBounded(time.Now(), limits)
	if err != nil || a.Committed != 1 || a.CommittedBytes > limits.Bytes || a.OversizeDeferred != 1 {
		t.Fatalf("byte admission %v %v", a, err)
	}
	pending, err := r.intents(1)
	if err != nil || len(pending) != 1 {
		t.Fatalf("intent: %v %v", pending, err)
	}
	// Make the already authorized generation temporarily unsafe to drain,
	// after metadata commit and without touching unrelated paths.
	x := pending[0]
	original := filepath.Join(dir, "streams", x.Dir)
	held := original + ".held"
	if err := os.Rename(original, held); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(held, original); err != nil {
		t.Fatal(err)
	}
	retryNow := time.Now()
	failed, err := r.tickBounded(retryNow, limits)
	if err != nil || failed.Failures != 1 || failed.Stats.RetryFailures != 1 || failed.Drained != 0 {
		t.Fatalf("durable retry result %v %v", failed, err)
	}
	pending, err = r.intents(256)
	if err != nil {
		t.Fatal(err)
	}
	var saved expiryIntent
	for _, v := range pending {
		if v.Dir == x.Dir {
			saved = v
		}
	}
	if saved.Attempts != 1 || saved.NextAttemptUnix < retryNow.Unix()+5 || saved.NextAttemptUnix > retryNow.Unix()+6 {
		t.Fatalf("wrong durable backoff: %+v", saved)
	}
	if err := os.Remove(original); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(held, original); err != nil {
		t.Fatal(err)
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	// Recovery cannot drain physical intents. Even when scheduler stays OFF
	// after process restart, journal and counters remain exactly recoverable.
	if err := RecoverStoreWithEvents(dir, nil); err != nil {
		t.Fatal(err)
	}
	fs, err = NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	r = &absoluteExpiryReclaimer{fs: fs}
	pending, err = r.intents(256)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, v := range pending {
		if v == saved {
			found = true
		}
	}
	if !found {
		t.Fatal("retry metadata lost across restart")
	}
	stats, err := r.snapshot()
	if err != nil || stats.RetryFailures != 1 || stats.Pending < 1 {
		t.Fatalf("durable stats %v %v", stats, err)
	}
	tiny, err := r.tickBounded(retryNow, expiryLimits{Page: 16, Work: 4, Bytes: limits.Bytes, Time: time.Nanosecond})
	if err != nil || tiny.OperationsAttempted != 0 {
		t.Fatalf("time budget did not stop before operation %v %v", tiny, err)
	}
	for i := 0; i < 3; i++ {
		z, err := r.tickBounded(retryNow, limits)
		if err != nil || z.DrainedBytes > limits.Bytes {
			t.Fatalf("early retry tick %v %v", z, err)
		}
	}
	if _, err := os.Stat(original); err != nil {
		t.Fatal("retry occurred before persisted deadline")
	}
	due := time.Unix(saved.NextAttemptUnix, 0).Add(time.Second)
	for i := 0; i < 8; i++ {
		z, err := r.tickBounded(due, limits)
		if err != nil || z.CommittedBytes > limits.Bytes || z.DrainedBytes > limits.Bytes || z.OperationsAttempted > limits.Work {
			t.Fatalf("bounded due tick %v %v", z, err)
		}
	}
	proofPending(t, r, 0)
	proofRead(t, fs, "/live", []byte("live"))
	if !fs.metaStore.Has("/big") {
		t.Fatal("oversized generation removed")
	}
	stats, err = r.snapshot()
	if err != nil || stats.Committed != 2 || stats.Drained != 2 || stats.ReclaimedBytes != 2*(128*1024+LengthPrefixSize) || stats.Pending != 0 || stats.PendingBytes != 0 || stats.RetryFailures != 1 {
		t.Fatalf("durable counters %v %v", stats, err)
	}
	t.Logf("actual persisted exponential retry after restart, no early retry, hard %d bytes/tick, oversized retained, stats %+v", limits.Bytes, stats)
	// Higher attempts remain exponentially bounded with deterministic jitter.
	for i := uint32(0); i < 20; i++ {
		d := expiryRetryDelay("fixture-generation", i)
		if d < 5*time.Second || d > time.Hour {
			t.Fatalf("backoff outside bounds %s", d)
		}
	}
}
func TestPapelReclaimNoStartupCleanupAndClose(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	expire := now.Add(time.Second)
	proofAbsolute(t, fs, "/expired", expire, []byte("fixture"), "")
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Until(expire) + 100*time.Millisecond)
	report := make(chan ExpiryGCReport, 2)
	fs, err = NewFileStore(FileStoreConfig{DataDir: dir, AbsoluteExpiryGCInterval: 500 * time.Millisecond,
		AbsoluteExpiryGCReport: func(r ExpiryGCReport, failed bool) {
			if !failed {
				select {
				case report <- r:
				default:
				}
			}
		}})
	if err != nil {
		t.Fatal(err)
	}
	if !fs.metaStore.Has("/expired") {
		t.Fatal("startup cleanup happened")
	}
	select {
	case <-report:
		t.Fatal("worker ran before interval")
	case <-time.After(100 * time.Millisecond):
	}
	select {
	case x := <-report:
		if x.Committed != 1 {
			t.Fatalf("wrong first scheduled report %v", x)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not run")
	}
	select {
	case x := <-report:
		if x.Drained != 1 {
			t.Fatalf("wrong drain report %v", x)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not drain")
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	t.Log("scheduler did not run at startup, only first ticker; close joined real background worker")
}

type workloadMeasurement struct {
	Append, Read []time.Duration
	Elapsed      time.Duration
}

func workloadQuantile(values []time.Duration, p float64) time.Duration {
	v := append([]time.Duration(nil), values...)
	sort.Slice(v, func(i, j int) bool { return v[i] < v[j] })
	return v[int(float64(len(v)-1)*p)]
}
func workloadForeground(t *testing.T, fs *FileStore, prefix string, workers, operations int) workloadMeasurement {
	t.Helper()
	start := time.Now()
	result := workloadMeasurement{}
	var wg sync.WaitGroup
	var mu sync.Mutex
	failures := make(chan error, workers)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			var appendTimes, readTimes []time.Duration
			path := fmt.Sprintf("%s/%03d", prefix, w)
			offset := ZeroOffset
			for i := 0; i < operations; i++ {
				payload := []byte(fmt.Sprintf("worker-%d-message-%d", w, i))
				a := time.Now()
				post, err := fs.Append(path, payload, AppendOptions{})
				appendTimes = append(appendTimes, time.Since(a))
				if err != nil {
					failures <- err
					return
				}
				rd := time.Now()
				msg, _, err := fs.Read(path, offset)
				readTimes = append(readTimes, time.Since(rd))
				if err != nil || len(msg) != 1 || !bytes.Equal(msg[0].Data, payload) {
					failures <- fmt.Errorf("foreground read mismatch %v", err)
					return
				}
				offset = post.Offset
			}
			mu.Lock()
			result.Append = append(result.Append, appendTimes...)
			result.Read = append(result.Read, readTimes...)
			mu.Unlock()
		}(w)
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	result.Elapsed = time.Since(start)
	return result
}
func TestPapelReclaimMixedWorkload(t *testing.T) {
	for _, count := range []int{1000, 10000} {
		t.Run(fmt.Sprintf("streams-%d", count), func(t *testing.T) {
			dir := t.TempDir()
			fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
			if err != nil {
				t.Fatal(err)
			}
			defer fs.Close()
			now := time.Now().UTC().Truncate(time.Second)
			future := now.Add(time.Hour)
			expired := now.Add(-time.Minute)
			payload := bytes.Repeat([]byte("x"), 4096)
			expiredCount := 0
			for i := 0; i < count; i++ {
				path := fmt.Sprintf("/mixed/%06d", i)
				deadline := future
				if i%4 == 0 {
					deadline = expired
					expiredCount++
				}
				proofAbsolute(t, fs, path, deadline, payload, "")
			}
			for i := 0; i < 4; i++ {
				proofAbsolute(t, fs, fmt.Sprintf("/foreground/base/%03d", i), future, nil, "")
				proofAbsolute(t, fs, fmt.Sprintf("/foreground/gc/%03d", i), future, nil, "")
			}
			baseline := workloadForeground(t, fs, "/foreground/base", 4, 400)
			r := &absoluteExpiryReclaimer{fs: fs}
			var maxHold, maxTick, maxLag time.Duration
			var totalCommitted, totalDrained int
			var maxPending, maxPendingBytes uint64
			stop := make(chan struct{})
			done := make(chan error, 1)
			begun := make(chan struct{})
			stopped := false
			defer func() {
				if !stopped {
					close(stop)
					<-done
				}
			}()
			go func() {
				first := true
				for {
					select {
					case <-stop:
						done <- nil
						return
					default:
					}
					z, err := r.tickBounded(time.Now(), productionExpiryLimits)
					if err != nil {
						done <- err
						return
					}
					if z.Scanned > productionExpiryLimits.Page || z.JournalScanned > productionExpiryLimits.Page || z.OperationsAttempted > productionExpiryLimits.Work || z.CommittedBytes > productionExpiryLimits.Bytes || z.DrainedBytes > productionExpiryLimits.Bytes || z.Stats.Pending > expiryJournalCap || z.Stats.PendingBytes > expiryJournalBytesCap {
						done <- fmt.Errorf("workload bound violation")
						return
					}
					totalCommitted += z.Committed
					totalDrained += z.Drained
					if z.MaxLockHold > maxHold {
						maxHold = z.MaxLockHold
					}
					if z.Elapsed > maxTick {
						maxTick = z.Elapsed
					}
					if z.OldestJournalAge > maxLag {
						maxLag = z.OldestJournalAge
					}
					if z.Stats.Pending > maxPending {
						maxPending = z.Stats.Pending
					}
					if z.Stats.PendingBytes > maxPendingBytes {
						maxPendingBytes = z.Stats.PendingBytes
					}
					if first {
						close(begun)
						first = false
					}
					// Stress much faster than production interval; not a recommended schedule.
					time.Sleep(time.Millisecond)
				}
			}()
			select {
			case <-begun:
			case err := <-done:
				stopped = true
				t.Fatalf("worker failed at start %v", err)
			case <-time.After(5 * time.Second):
				t.Fatal("worker start timeout")
			}
			during := workloadForeground(t, fs, "/foreground/gc", 4, 400)
			close(stop)
			stopped = true
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if totalCommitted == 0 || totalDrained == 0 {
				t.Fatalf("foreground comparison did not overlap real reclamation %d/%d", totalCommitted, totalDrained)
			}
			for i := 0; i < count*2; i++ {
				z, err := r.tickBounded(time.Now(), productionExpiryLimits)
				if err != nil {
					t.Fatal(err)
				}
				totalCommitted += z.Committed
				totalDrained += z.Drained
				if totalDrained == expiredCount {
					break
				}
			}
			if totalCommitted != expiredCount || totalDrained != expiredCount {
				t.Fatalf("workload not converged %d/%d want %d", totalCommitted, totalDrained, expiredCount)
			}
			proofPending(t, r, 0)
			for i := 0; i < count; i++ {
				path := fmt.Sprintf("/mixed/%06d", i)
				if fs.metaStore.Has(path) == (i%4 == 0) {
					t.Fatalf("wrong retained metadata %s", path)
				}
			}
			proofRead(t, fs, "/mixed/000001", payload)
			ap95, ap99 := workloadQuantile(baseline.Append, .95), workloadQuantile(baseline.Append, .99)
			rp95, rp99 := workloadQuantile(baseline.Read, .95), workloadQuantile(baseline.Read, .99)
			gap95, gap99 := workloadQuantile(during.Append, .95), workloadQuantile(during.Append, .99)
			grp95, grp99 := workloadQuantile(during.Read, .95), workloadQuantile(during.Read, .99)
			// Tail regression guard is deliberately an absolute ceiling on excess
			// latency, not a production SLO or a claim that a 1ms stress tick is safe.
			if gap99 > ap99+100*time.Millisecond || grp99 > rp99+100*time.Millisecond {
				t.Fatalf("foreground tail regression append %s→%s read %s→%s", ap99, gap99, rp99, grp99)
			}
			t.Logf("mixed=%d expired=%d, foreground n=%d, append p95/p99 baseline=%s/%s during=%s/%s; read p95/p99 baseline=%s/%s during=%s/%s; elapsed baseline=%s during=%s; max GC lock hold=%s tick=%s journal age=%s pending=%d pendingBytes=%d; exact convergence %d/%d",
				count, expiredCount, len(during.Append), ap95, ap99, gap95, gap99, rp95, rp99, grp95, grp99, baseline.Elapsed, during.Elapsed, maxHold, maxTick, maxLag, maxPending, maxPendingBytes, totalCommitted, totalDrained)
		})
	}
}

func TestPapelReclaimJournalCountCap(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	now := time.Now().UTC().Truncate(time.Second)
	expired := now.Add(-time.Minute)
	for i := 0; i < expiryJournalCap+1; i++ {
		proofAbsolute(t, fs, fmt.Sprintf("/expired/%03d", i), expired, []byte("fixture"), "")
	}
	r := &absoluteExpiryReclaimer{fs: fs}
	for i := 0; i < expiryJournalCap; i++ {
		ok, err := r.commit(fmt.Sprintf("/expired/%03d", i), now)
		if !ok || err != nil {
			t.Fatalf("bounded journal commit %d: %v %v", i, ok, err)
		}
	}
	ok, err := r.commit(fmt.Sprintf("/expired/%03d", expiryJournalCap), now)
	if ok || !errors.Is(err, errExpiryJournalFull) {
		t.Fatalf("journal count cap bypass: %v %v", ok, err)
	}
	stats, err := r.snapshot()
	if err != nil || stats.Pending != expiryJournalCap || stats.Drained != 0 || !fs.metaStore.Has(fmt.Sprintf("/expired/%03d", expiryJournalCap)) {
		t.Fatalf("cap changed metadata: %v %v", stats, err)
	}
	for i := 0; i < 40; i++ {
		z, err := r.tickBounded(time.Now(), expiryLimits{Page: 64, Work: 8, Bytes: productionExpiryLimits.Bytes, Time: time.Second})
		if err != nil || z.Stats.Pending > expiryJournalCap || z.OperationsAttempted > 8 {
			t.Fatalf("cap convergence %v %v", z, err)
		}
	}
	proofPending(t, r, 0)
	stats, err = r.snapshot()
	if err != nil || stats.Drained != expiryJournalCap+1 || stats.PendingBytes != 0 {
		t.Fatalf("journal cap convergence: %v %v", stats, err)
	}
	t.Logf("actual durable journal hard cap %d blocked next admission; all %d reclaimed on bounded drain", expiryJournalCap, stats.Drained)
}

func TestPapelReclaimConcurrentMetadataObservers(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	now := time.Now().UTC().Truncate(time.Second)
	future := now.Add(time.Hour)
	proofAbsolute(t, fs, "/parent", future, []byte("parent"), "")
	for i := 0; i < 32; i++ {
		proofAbsolute(t, fs, fmt.Sprintf("/child/%03d", i), future, []byte("child"), "/parent")
	}
	// Expire only child generations in disposable metadata after they are
	// created, so parent Get snapshots contend with actual refcount decrements.
	fs.metaCacheMu.Lock()
	past := now.Add(-time.Minute)
	for i := 0; i < 32; i++ {
		path := fmt.Sprintf("/child/%03d", i)
		fs.metaCache[path].ExpiresAt = &past
		if err := fs.metaStore.Put(fs.metaCache[path], fs.dirCache[path]); err != nil {
			fs.metaCacheMu.Unlock()
			t.Fatal(err)
		}
	}
	fs.metaCacheMu.Unlock()
	stop := make(chan struct{})
	errs := make(chan error, 5)
	var wg sync.WaitGroup
	stopped := false
	defer func() {
		if !stopped {
			close(stop)
			wg.Wait()
		}
	}()
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				meta, err := fs.Get("/parent")
				if err != nil || meta.RefCount < 0 || meta.RefCount > 32 || !fs.Has("/parent") {
					errs <- fmt.Errorf("invalid parent snapshot: %v", err)
					return
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			if _, err := fs.Append("/parent", []byte("x"), AppendOptions{}); err != nil {
				errs <- err
				return
			}
		}
	}()
	r := &absoluteExpiryReclaimer{fs: fs}
	_, _, c, d := proofConverge(t, r, time.Now(), 30)
	close(stop)
	stopped = true
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if c != 32 || d != 32 {
		t.Fatalf("concurrent refcount convergence %d/%d", c, d)
	}
	meta, err := fs.Get("/parent")
	if err != nil || meta.RefCount != 0 {
		t.Fatalf("parent snapshot %v %v", meta, err)
	}
	t.Log("actual concurrent metadata Get/Has, append and child reclamation, exact parent refcount 32→0")
}
