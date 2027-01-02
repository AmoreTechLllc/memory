package store

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPapelForkRecoveryDeadlockFixture(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil { t.Fatal(err) }
	_, _, err = fs.Create("/parent", CreateOptions{
		ContentType: "application/json", InitialData: []byte(`[{"parent":true}]`),
	})
	if err != nil { t.Fatal(err) }
	fork, _, err := fs.Create("/fork", CreateOptions{ContentType: "application/json", ForkedFrom: "/parent"})
	if err != nil { t.Fatal(err) }
	if fork.CurrentOffset.IsZero() || !fork.CurrentOffset.Equal(fork.ForkOffset) {
		t.Fatalf("fixture lacks a positive inherited offset: %v", fork.CurrentOffset)
	}
	// Inspect actual fixture segment bytes, including empty own fork segment.
	info, err := os.Stat(filepath.Join(dir, "streams", fs.dirCache["/fork"], SegmentFileName))
	if err != nil { t.Fatal(err) }
	if info.Size() != 0 { t.Fatalf("expected zero own fork segment bytes: %d", info.Size()) }
	t.Logf("fork logical/base offset=%s, own bytes=%d", fork.CurrentOffset.String(), info.Size())
	if err := fs.Close(); err != nil { t.Fatal(err) }
	// The unmodified pinned implementation is expected to hang. The Go test
	// runner's own deadline emits a precise goroutine stack, not a live dump.
	if err := RecoverStoreWithEvents(dir, nil); err != nil { t.Fatal(err) }
	t.Log("unexpectedly completed recovery")
}
