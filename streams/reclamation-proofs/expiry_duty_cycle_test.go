package store

import (
	"bytes"
	"fmt"
	"sync"
	"testing"
	"time"
)

type dutySample struct {
	at        time.Duration
	iteration int
	append    time.Duration
	read      time.Duration
}

type dutyReport struct {
	at   time.Duration
	tick ExpiryGCReport
}

type dutyResult struct {
	samples []dutySample
	reports []dutyReport
	stats   ExpiryGCStats
}

func runDutyFixture(t *testing.T, interval time.Duration, iterations int) dutyResult {
	t.Helper()
	const streamCount = 10000
	const workers = 4
	const cadence = 50 * time.Millisecond
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	future := now.Add(time.Hour)
	expired := now.Add(-time.Minute)
	payload := bytes.Repeat([]byte("x"), 4096)
	for i := 0; i < streamCount; i++ {
		deadline := future
		if i%4 == 0 {
			deadline = expired
		}
		proofAbsolute(t, fs, fmt.Sprintf("/mixed/%06d", i), deadline, payload, "")
	}
	for i := 0; i < workers; i++ {
		proofAbsolute(t, fs, fmt.Sprintf("/foreground/%03d", i), future, nil, "")
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}

	// Both lanes start from the same cardinality, payload, expiry mix and
	// foreground stream state. Only the actual scheduler config differs.
	reportCh := make(chan dutyReport, 16)
	reportErrors := make(chan error, 16)
	var start time.Time
	startReady := make(chan struct{})
	fs, err = NewFileStore(FileStoreConfig{
		DataDir:                  dir,
		AbsoluteExpiryGCInterval: interval,
		AbsoluteExpiryGCReport: func(r ExpiryGCReport, failed bool) {
			<-startReady
			if failed {
				select {
				case reportErrors <- fmt.Errorf("scheduler tick failed"):
				default:
				}
			}
			select {
			case reportCh <- dutyReport{at: time.Since(start), tick: r}:
			default:
				select {
				case reportErrors <- fmt.Errorf("scheduler report buffer full"):
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	closed := false
	defer func() {
		if !closed {
			_ = fs.Close()
		}
	}()
	start = time.Now()
	close(startReady)
	var result dutyResult
	var mu sync.Mutex
	var wg sync.WaitGroup
	failures := make(chan error, workers)
	for worker := 0; worker < workers; worker++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			path := fmt.Sprintf("/foreground/%03d", worker)
			offset := ZeroOffset
			samples := make([]dutySample, 0, iterations)
			next := start
			for i := 0; i < iterations; i++ {
				// Fixed identical arrival cadence rather than saturating the
				// store. Do not catch up with a burst after a slow operation.
				if wait := time.Until(next); wait > 0 {
					time.Sleep(wait)
				}
				message := []byte(fmt.Sprintf("worker-%d-message-%d", worker, i))
				at := time.Since(start)
				appendStart := time.Now()
				post, err := fs.Append(path, message, AppendOptions{})
				appendElapsed := time.Since(appendStart)
				if err != nil {
					failures <- err
					return
				}
				readStart := time.Now()
				messages, _, err := fs.Read(path, offset)
				readElapsed := time.Since(readStart)
				if err != nil || len(messages) != 1 || !bytes.Equal(messages[0].Data, message) {
					failures <- fmt.Errorf("foreground content mismatch: %v", err)
					return
				}
				offset = post.Offset
				samples = append(samples, dutySample{at: at, iteration: i, append: appendElapsed, read: readElapsed})
				next = next.Add(cadence)
				if next.Before(time.Now()) {
					next = time.Now().Add(cadence)
				}
			}
			mu.Lock()
			result.samples = append(result.samples, samples...)
			mu.Unlock()
		}(worker)
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		t.Fatal(err)
	}
	if len(result.samples) != workers*iterations {
		t.Fatalf("foreground count %d, expected %d", len(result.samples), workers*iterations)
	}

	// Stop the actual configured scheduler, then read its durable counters
	// after reopening without a scheduler. No teardown races or synthetic
	// time jump; this is a real 60s or 5s ticker.
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	closed = true
	close(reportCh)
	close(reportErrors)
	for err := range reportErrors {
		t.Fatal(err)
	}
	for report := range reportCh {
		result.reports = append(result.reports, report)
	}
	fs, err = NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Close()
	r := &absoluteExpiryReclaimer{fs: fs}
	result.stats, err = r.snapshot()
	if err != nil {
		t.Fatal(err)
	}
	// Count exact durable metadata, preserving all unexpired streams.
	var removed int
	for i := 0; i < streamCount; i++ {
		path := fmt.Sprintf("/mixed/%06d", i)
		if !fs.metaStore.Has(path) {
			if i%4 != 0 {
				t.Fatalf("live stream removed: %s", path)
			}
			removed++
		}
	}
	if uint64(removed) != result.stats.Committed || result.stats.Committed < result.stats.Drained {
		t.Fatalf("metadata/counter disagreement removed=%d stats=%+v", removed, result.stats)
	}
	proofRead(t, fs, "/mixed/000001", payload)
	if interval == 0 {
		if len(result.reports) != 0 || result.stats != (ExpiryGCStats{}) || removed != 0 {
			t.Fatalf("default-OFF fixture performed GC: reports=%d stats=%+v", len(result.reports), result.stats)
		}
	} else {
		if len(result.reports) < 2 || result.stats.Committed == 0 || result.stats.Drained == 0 {
			t.Fatalf("not enough real sweeps: interval=%s reports=%d stats=%+v", interval, len(result.reports), result.stats)
		}
		last := time.Duration(0)
		for i, report := range result.reports {
			z := report.tick
			if report.at < time.Duration(i+1)*interval-100*time.Millisecond || report.at < last ||
				z.Scanned > productionExpiryLimits.Page || z.JournalScanned > productionExpiryLimits.Page ||
				z.OperationsAttempted > productionExpiryLimits.Work || z.CommittedBytes > productionExpiryLimits.Bytes ||
				z.DrainedBytes > productionExpiryLimits.Bytes || z.Stats.Pending > expiryJournalCap ||
				z.Stats.PendingBytes > expiryJournalBytesCap || z.Failures != 0 {
				t.Fatalf("actual configured scheduler bound/timing violation: interval=%s report=%+v", interval, report)
			}
			last = report.at
			t.Logf("duty interval=%s sweep=%d at=%s committed=%d drained=%d pending=%d pendingBytes=%d initialExpired=2500 remainingPhysical=%d journalAge=%s softTickElapsed=%s maxCacheLockHold=%s",
				interval, i+1, report.at, z.Committed, z.Drained, z.Stats.Pending, z.Stats.PendingBytes, 2500-z.Stats.Drained, z.OldestJournalAge, z.Elapsed, z.MaxLockHold)
		}
	}
	return result
}

func dutyCompare(t *testing.T, label string, baseline, active []dutySample, intervals []dutyReport, iterations int) {
	t.Helper()
	// The shorter 5s sensitivity is matched to the first equal number of
	// iterations in the same baseline schedule, seeded identically.
	var baseMatched []dutySample
	for _, sample := range baseline {
		if sample.iteration < iterations {
			baseMatched = append(baseMatched, sample)
		}
	}
	if len(baseMatched) != len(active) {
		t.Fatalf("unmatched foreground count %d vs %d", len(baseMatched), len(active))
	}
	summarize := func(name string, base, during []dutySample, nearSweep bool) {
		if len(base) == 0 || len(during) == 0 {
			t.Fatalf("empty latency sample %s", name)
		}
		var ba, br, da, dr []time.Duration
		for _, s := range base {
			ba = append(ba, s.append)
			br = append(br, s.read)
		}
		for _, s := range during {
			da = append(da, s.append)
			dr = append(dr, s.read)
		}
		ap50, ap95, ap99 := workloadQuantile(ba, .50), workloadQuantile(ba, .95), workloadQuantile(ba, .99)
		rp50, rp95, rp99 := workloadQuantile(br, .50), workloadQuantile(br, .95), workloadQuantile(br, .99)
		gap50, gap95, gap99 := workloadQuantile(da, .50), workloadQuantile(da, .95), workloadQuantile(da, .99)
		grp50, grp95, grp99 := workloadQuantile(dr, .50), workloadQuantile(dr, .95), workloadQuantile(dr, .99)
		// A conservative regression guard, not a production SLO.
		ceiling := 50 * time.Millisecond
		if nearSweep {
			ceiling = 100 * time.Millisecond
		}
		if gap99 > ap99+ceiling || grp99 > rp99+ceiling {
			t.Fatalf("duty tail regression %s append %s→%s read %s→%s", name, ap99, gap99, rp99, grp99)
		}
		t.Logf("duty %s foreground baseline=%d active=%d append p50/p95/p99 baseline=%s/%s/%s active=%s/%s/%s read p50/p95/p99 baseline=%s/%s/%s active=%s/%s/%s",
			name, len(base), len(during), ap50, ap95, ap99, gap50, gap95, gap99, rp50, rp95, rp99, grp50, grp95, grp99)
	}
	summarize(label+" all", baseMatched, active, false)
	for i, report := range intervals {
		// Include ±1s around real sweep completion in both lanes: aggregate
		// percentiles alone can hide the short foreground overlap.
		var baseNear, activeNear []dutySample
		for _, s := range baseMatched {
			if s.at >= report.at-time.Second && s.at <= report.at+time.Second {
				baseNear = append(baseNear, s)
			}
		}
		for _, s := range active {
			if s.at >= report.at-time.Second && s.at <= report.at+time.Second {
				activeNear = append(activeNear, s)
			}
		}
		summarize(fmt.Sprintf("%s sweep-%d ±1s", label, i+1), baseNear, activeNear, true)
	}
}

func TestPapelReclaimDutyCycle(t *testing.T) {
	// Real wall-clock intervals, not the intentionally aggressive 1ms
	// pressure fixture. 4 foreground workers at 20 appends/reads per second
	// each, 10k mixed streams, 25% expired; 125s spans two default sweeps.
	const defaultIterations = 2500
	const sensitivityIterations = 260
	baseline := runDutyFixture(t, 0, defaultIterations)
	active := runDutyFixture(t, time.Minute, defaultIterations)
	dutyCompare(t, "default-60s", baseline.samples, active.samples, active.reports, defaultIterations)
	sensitivity := runDutyFixture(t, 5*time.Second, sensitivityIterations)
	dutyCompare(t, "sensitivity-5s", baseline.samples, sensitivity.samples, sensitivity.reports, sensitivityIterations)
}
