package store

import (
	"fmt"
	"math/rand"
	"testing"
	"time"
)

func (r *proofLatencyRecorder) snapshot(t *testing.T) []proofLatencySample {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dropped != 0 {
		t.Fatalf("bounded phase recorder overflow: %d", r.dropped)
	}
	return append([]proofLatencySample(nil), r.samples...)
}

type proofPhaseMetric struct {
	name string
	get  func(proofLatencySample) time.Duration
}

var proofAppendMetrics = []proofPhaseMetric{
	{"cache_wait", func(x proofLatencySample) time.Duration { return x.CacheWait }},
	{"cache_hold", func(x proofLatencySample) time.Duration { return x.CacheHold }},
	{"segment_write_sync", func(x proofLatencySample) time.Duration { return x.Segment }},
	{"segment_fsync", func(x proofLatencySample) time.Duration { return x.SegmentSync }},
	{"metadata_lock_wait", func(x proofLatencySample) time.Duration { return x.MetadataWait }},
	{"metadata_tx_including_sync", func(x proofLatencySample) time.Duration { return x.MetadataTx }},
	{"metadata_total", func(x proofLatencySample) time.Duration { return x.MetadataTotal }},
}

var proofGCMetrics = []proofPhaseMetric{
	{"cache_wait", func(x proofLatencySample) time.Duration { return x.CacheWait }},
	{"cache_hold", func(x proofLatencySample) time.Duration { return x.CacheHold }},
	{"generation_preflight", func(x proofLatencySample) time.Duration { return x.Preflight }},
	{"metadata_lock_wait", func(x proofLatencySample) time.Duration { return x.MetadataWait }},
	{"metadata_tx_including_sync", func(x proofLatencySample) time.Duration { return x.MetadataTx }},
	{"writer_close", func(x proofLatencySample) time.Duration { return x.WriterClose }},
	{"generation_unlink", func(x proofLatencySample) time.Duration { return x.Unlink }},
	{"directory_fsync", func(x proofLatencySample) time.Duration { return x.DirectorySync }},
}

func proofPhaseWindow(samples []proofLatencySample, start time.Time, center time.Duration, near bool, kind string) []proofLatencySample {
	var out []proofLatencySample
	for _, x := range samples {
		if x.Kind != kind {
			continue
		}
		relative := x.At.Sub(start)
		if near && (relative < center-time.Second || relative > center+time.Second) {
			continue
		}
		out = append(out, x)
	}
	return out
}

func proofPhaseSummary(t *testing.T, label string, base, active []proofLatencySample) {
	t.Helper()
	if len(base) == 0 || len(active) == 0 {
		t.Fatalf("missing foreground phase sample %s", label)
	}
	for _, metric := range proofAppendMetrics {
		var b, a []time.Duration
		for _, sample := range base {
			b = append(b, metric.get(sample))
		}
		for _, sample := range active {
			a = append(a, metric.get(sample))
		}
		t.Logf("phase %s %s n=%d/%d baseline p50/p95/p99/max=%s/%s/%s/%s active=%s/%s/%s/%s",
			label, metric.name, len(b), len(a),
			workloadQuantile(b, .50), workloadQuantile(b, .95), workloadQuantile(b, .99), workloadQuantile(b, 1),
			workloadQuantile(a, .50), workloadQuantile(a, .95), workloadQuantile(a, .99), workloadQuantile(a, 1))
	}
}

func proofGCSummary(t *testing.T, label string, all []proofLatencySample, start time.Time, center time.Duration) {
	t.Helper()
	for _, kind := range []string{"gc-commit", "gc-drain", "gc-checkpoint"} {
		samples := proofPhaseWindow(all, start, center, true, kind)
		if len(samples) == 0 {
			continue
		}
		for _, metric := range proofGCMetrics {
			var values []time.Duration
			var sum time.Duration
			for _, sample := range samples {
				d := metric.get(sample)
				if d > 0 {
					values = append(values, d)
					sum += d
				}
			}
			if len(values) == 0 {
				continue
			}
			t.Logf("phase %s %s %s n=%d total=%s p50/p95/p99/max=%s/%s/%s/%s", label, kind, metric.name, len(values), sum,
				workloadQuantile(values, .50), workloadQuantile(values, .95), workloadQuantile(values, .99), workloadQuantile(values, 1))
		}
	}
}

func TestPapelGCDiagnosticCrossover(t *testing.T) {
	// Counterbalanced, seeded order prevents a fixed OFF-before-ON ordering
	// from becoming the only explanation for runner/storage variability.
	// Each lane is actual wall-clock125s, 10k mixed streams, fixed rate.
	const seed = int64(20261231)
	rng := rand.New(rand.NewSource(seed))
	firstActive := rng.Intn(2) == 0
	const iterations = 2500
	for pair := 0; pair < 2; pair++ {
		t.Run(fmt.Sprintf("pair-%d", pair+1), func(t *testing.T) {
			activeFirst := firstActive
			if pair == 1 {
				activeFirst = !activeFirst
			}
			t.Logf("phase crossover seed=%d pair=%d activeFirst=%v", seed, pair+1, activeFirst)
			baseRecorder, activeRecorder := &proofLatencyRecorder{}, &proofLatencyRecorder{}
			var base, active dutyResult
			runBase := func() { base = runTimedDutyFixture(t, 0, iterations, baseRecorder) }
			runActive := func() { active = runTimedDutyFixture(t, time.Minute, iterations, activeRecorder) }
			if activeFirst {
				runActive()
				runBase()
			} else {
				runBase()
				runActive()
			}
			dutyCompare(t, "crossover-60s", base.samples, active.samples, active.reports, iterations)
			b, a := baseRecorder.snapshot(t), activeRecorder.snapshot(t)
			baseAppends := proofPhaseWindow(b, base.startedAt, 0, false, "append")
			activeAppends := proofPhaseWindow(a, active.startedAt, 0, false, "append")
			if len(baseAppends) != 4*iterations || len(activeAppends) != 4*iterations {
				t.Fatalf("unmatched phase capture %d/%d", len(baseAppends), len(activeAppends))
			}
			proofPhaseSummary(t, "all", baseAppends, activeAppends)
			for i, report := range active.reports {
				label := fmt.Sprintf("sweep-%d-window", i+1)
				proofPhaseSummary(t, label,
					proofPhaseWindow(b, base.startedAt, report.at, true, "append"),
					proofPhaseWindow(a, active.startedAt, report.at, true, "append"))
				proofGCSummary(t, label, a, active.startedAt, report.at)
			}
		})
	}
}
