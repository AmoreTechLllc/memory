package store

import (
	"fmt"
	"testing"
	"time"
)

func TestPapelReclaimRestartCursorCoverage(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	closed := false
	defer func() {
		if !closed {
			_ = fs.Close()
		}
	}()
	now := time.Now().UTC().Truncate(time.Second)
	future := now.Add(time.Hour)
	expired := now.Add(-time.Minute)
	for i := 0; i < 80; i++ {
		proofAbsolute(t, fs, fmt.Sprintf("/a/%03d", i), future, []byte("live"), "")
	}
	for i := 0; i < 5; i++ {
		proofAbsolute(t, fs, fmt.Sprintf("/z/%03d", i), expired, []byte("expired"), "")
	}
	r := &absoluteExpiryReclaimer{fs: fs}
	limits := expiryLimits{Page: 16, Work: 4, Bytes: productionExpiryLimits.Bytes, Time: time.Second}
	first, err := r.tickBounded(time.Now(), limits)
	if err != nil || first.Scanned != 16 || first.Committed != 0 || r.cursor != "/a/015" {
		t.Fatalf("first sparse page: %v %v", first, err)
	}
	// Mutate the actual metadata between pages. The cursor key no longer
	// exists, and an earlier inserted expiry must wait for one wrap.
	proofAbsolute(t, fs, "/a/000-extra", expired, []byte("earlier"), "")
	proofAbsolute(t, fs, "/b/later", expired, []byte("later"), "")
	if err := fs.Delete("/a/015"); err != nil {
		t.Fatal(err)
	}
	// Close/reopen after every single bounded tick, a worst-case normal
	// restart cadence. No process is allowed to resume solely in memory.
	reopen := func() {
		t.Helper()
		if err := fs.Close(); err != nil {
			t.Fatal(err)
		}
		closed = true
		fs, err = NewFileStore(FileStoreConfig{DataDir: dir})
		if err != nil {
			t.Fatal(err)
		}
		closed = false
		r = &absoluteExpiryReclaimer{fs: fs}
	}
	reopen()
	second, err := r.tickBounded(time.Now(), limits)
	if err != nil || second.Scanned != 16 || second.Committed != 0 || r.cursor != "/a/031" ||
		second.Stats.CursorResumes != 1 || !fs.metaStore.Has("/a/000-extra") {
		t.Fatalf("restart did not resume beyond deleted cursor: %v %v", second, err)
	}

	// Actual concurrent insertion while a resumed worker traverses a page:
	// regardless of which wins, the new later key is collected by a bounded
	// subsequent pass. Existing cache/metadata locks establish authority.
	reopen()
	done := make(chan error, 1)
	go func() {
		_, _, err := fs.Create("/c/concurrent", CreateOptions{ContentType: "text/plain", InitialData: []byte("concurrent"), ExpiresAt: &expired})
		done <- err
	}()
	third, err := r.tickBounded(time.Now(), limits)
	if createErr := <-done; createErr != nil {
		t.Fatal(createErr)
	}
	if err != nil || third.Scanned > 16 || third.Stats.CursorResumes != 2 {
		t.Fatalf("concurrent insert page %v %v", third, err)
	}
	totalTicks := 3
	for ; totalTicks < 24; totalTicks++ {
		reopen()
		z, err := r.tickBounded(time.Now(), limits)
		if err != nil || z.Scanned > 16 || z.OperationsAttempted > 4 {
			t.Fatalf("restart coverage tick %d: %v %v", totalTicks, z, err)
		}
		if z.Stats.Drained == 8 {
			totalTicks++
			break
		}
	}
	stats, err := r.snapshot()
	if err != nil || stats.Committed != 8 || stats.Drained != 8 || stats.Pending != 0 ||
		stats.CompletedPasses < 1 || stats.CursorResumes < 4 || totalTicks >= 24 {
		t.Fatalf("late/early generations starved after restart: ticks=%d stats=%+v err=%v", totalTicks, stats, err)
	}
	if fs.metaStore.Has("/a/000-extra") || fs.metaStore.Has("/b/later") || fs.metaStore.Has("/c/concurrent") {
		t.Fatal("inserted expired stream was missed")
	}
	for i := 0; i < 80; i++ {
		if i == 15 {
			continue
		}
		if !fs.metaStore.Has(fmt.Sprintf("/a/%03d", i)) {
			t.Fatal("unexpired metadata removed")
		}
	}
	proofRead(t, fs, "/a/000", []byte("live"))
	t.Logf("restart after each tick: 80 live-prefix keys, deleted cursor key, earlier/later/concurrent insertions, 8 expiries converged in %d bounded ticks; completed passes=%d cursor resumes=%d scanned=%d",
		totalTicks, stats.CompletedPasses, stats.CursorResumes, stats.Scanned)
}
