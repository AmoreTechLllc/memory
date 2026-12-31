package store

import (
	"fmt"
	"math/rand"
	"testing"
	"time"
)

// Test-only override. The actual worker uses productionExpiryLimits, but this
// disposable module changes only its Work field between isolated lanes,
// before the scheduler starts and restores it after the worker joins.
var proofSettleEnabled bool

type proofSettlementResult struct {
	ticks, nominalBefore, dayBudget int
	target, physicalRemaining       uint64
	converged, withinProposedTarget bool
}

func settleSyntheticBurst(t *testing.T, fs *FileStore, r *absoluteExpiryReclaimer, layout scaleLayout, foreground dutyResult, interval time.Duration) proofSettlementResult {
	t.Helper()
	cutoff := time.Now()
	var target uint64
	for _, entry := range layout.entries {
		if !entry.expiresAt.After(cutoff) {
			target++
		}
	}
	// One simulated day of nominal slots, conservatively subtracting the
	// rounded-up real foreground observation. Freeze expiry at the cutoff:
	// the next UTC day's future generations never become newly eligible just
	// because actual bounded ticks are exercised faster in this fixture.
	dayBudget := int(24 * time.Hour / interval)
	nominalBefore := int((foreground.scaleElapsed + interval - 1) / interval)
	maxTicks := dayBudget - nominalBefore
	if maxTicks <= 0 {
		t.Fatal("no remaining bounded simulated-day slots")
	}
	limits := productionExpiryLimits
	if limits.Page != 64 || limits.Bytes != 64*1024*1024 || limits.Time != 50*time.Millisecond ||
		(limits.Work != 24 && limits.Work != 12) {
		t.Fatalf("unexpected candidate limits: %+v", limits)
	}
	start := time.Now()
	usageBefore := readScaleUsage(t)
	initial, err := r.snapshot()
	if err != nil {
		t.Fatal(err)
	}
	stats := initial
	var ticks, idle, totalAttempts, scanned int
	var maxLock, maxTick, maxJournalLag time.Duration
	var peakPending, peakPendingBytes uint64
	for ticks < maxTicks {
		if stats.Drained == target && stats.Pending == 0 {
			break
		}
		z, err := r.tickBounded(cutoff, limits)
		if err != nil || z.Failures != 0 {
			t.Fatalf("bounded settlement tick failed: %v %+v", err, z)
		}
		ticks++
		totalAttempts += z.OperationsAttempted
		scanned += z.Scanned
		if z.OperationsAttempted == 0 {
			idle++
		}
		if z.Scanned > limits.Page || z.JournalScanned > limits.Page || z.OperationsAttempted > limits.Work ||
			z.CommittedBytes > limits.Bytes || z.DrainedBytes > limits.Bytes ||
			z.Stats.Pending > expiryJournalCap || z.Stats.PendingBytes > expiryJournalBytesCap ||
			z.Stats.Committed > target || z.Stats.Drained > z.Stats.Committed {
			t.Fatalf("settlement work/authority bound violated: %+v", z)
		}
		if z.MaxLockHold > maxLock {
			maxLock = z.MaxLockHold
		}
		if z.Elapsed > maxTick {
			maxTick = z.Elapsed
		}
		if z.OldestJournalAge > maxJournalLag {
			maxJournalLag = z.OldestJournalAge
		}
		if z.Stats.Pending > peakPending {
			peakPending = z.Stats.Pending
		}
		if z.Stats.PendingBytes > peakPendingBytes {
			peakPendingBytes = z.Stats.PendingBytes
		}
		stats = z.Stats
	}
	elapsed:=time.Since(start)
	usageAfter:=readScaleUsage(t)
	removed,physical,bytesRemoved,_:=layout.verify(t,fs)
	if uint64(removed)!=stats.Committed||uint64(physical)!=stats.Drained||bytesRemoved!=stats.ReclaimedBytes{
		t.Fatalf("settlement exact authority/physical mismatch: removed=%d physical=%d bytes=%d stats=%+v",removed,physical,bytesRemoved,stats)
	}
	// Stronger than the post-run wall-time verifier: no generation that
	// was retained at the fixed cutoff may be touched by accelerated ticks.
	for _,entry:=range layout.entries{
		if entry.expiresAt.After(cutoff)&&!fs.metaStore.Has(entry.path){t.Fatal("accelerated virtual cadence advanced real expiry")}
	}
	converged:=stats.Drained==target&&stats.Pending==0
	withinProposedTarget:=converged&&(nominalBefore+ticks)*10<=dayBudget*7
	t.Logf("bounded daily burst Work=%d interval=%s target=%d foregroundCommitted=%d foregroundDrained=%d foregroundPending=%d nominalBefore=%d dayBudget=%d acceleratedTicks=%d idleTicks=%d attempts=%d scanned=%d completedPasses=%d finalCommitted=%d finalDrained=%d remainingPhysical=%d pending=%d creditedBytes=%d converged=%v proposed70percentTargetMet=%v actualAcceleratedWall=%s maxCacheLock=%s maxSoftTick=%s journalAgeAtFixedCutoff=%s peakPending=%d peakPendingBytes=%d CPU user/system=%s/%s kernelIO read/write=%d/%d syscall read/write=%d/%d RSS start/end=%d/%d",
		limits.Work,interval,target,initial.Committed,initial.Drained,initial.Pending,nominalBefore,dayBudget,ticks,idle,totalAttempts,scanned,
		stats.CompletedPasses-initial.CompletedPasses,stats.Committed,stats.Drained,target-stats.Drained,stats.Pending,stats.ReclaimedBytes,converged,withinProposedTarget,elapsed,maxLock,maxTick,maxJournalLag,peakPending,peakPendingBytes,
		usageAfter.userCPU-usageBefore.userCPU,usageAfter.systemCPU-usageBefore.systemCPU,usageAfter.readBytes-usageBefore.readBytes,usageAfter.writeBytes-usageBefore.writeBytes,usageAfter.readSyscalls-usageBefore.readSyscalls,usageAfter.writeSyscalls-usageBefore.writeSyscalls,usageBefore.rssBytes,usageAfter.rssBytes)
	// Capacity shortfall is a valid measured negative result, not an
	// invariant exception. Never exceed the one-day budget to make it pass.
	return proofSettlementResult{ticks:ticks,nominalBefore:nominalBefore,dayBudget:dayBudget,target:target,physicalRemaining:target-stats.Drained,converged:converged,withinProposedTarget:withinProposedTarget}
}

func TestPapelGCBoundedWork(t *testing.T) {
	const iterations=3800 // ~190s identical foreground rate / actual cadence
	const seed=int64(20261231)
	original:=productionExpiryLimits
	defer func(){productionExpiryLimits=original;proofSettleEnabled=false}()
	proofSettleEnabled=true
	type lane struct{name string;interval time.Duration;work int}
	lanes:=[]lane{{"off",0,8},{"60s-work24",time.Minute,24},{"30s-work12",30*time.Second,12}}
	rand.New(rand.NewSource(seed)).Shuffle(len(lanes),func(i,j int){lanes[i],lanes[j]=lanes[j],lanes[i]})
	results:=map[string]dutyResult{}
	for _,lane:=range lanes{
		t.Run(lane.name,func(t *testing.T){
			productionExpiryLimits=original
			productionExpiryLimits.Work=lane.work
			defer func(){productionExpiryLimits=original}()
			t.Logf("bounded work sensitivity seed=%d lane=%s interval=%s Work=%d Page=%d Bytes=%d softTime=%s",seed,lane.name,lane.interval,lane.work,productionExpiryLimits.Page,productionExpiryLimits.Bytes,productionExpiryLimits.Time)
			results[lane.name]=runDutyFixture(t,lane.interval,iterations)
		})
	}
	baseline,ok:=results["off"];if !ok{t.Fatal("matched baseline unavailable")}
	for _,name:=range []string{"60s-work24","30s-work12"}{
		active,ok:=results[name];if !ok{t.Fatal("candidate lane unavailable")}
		minSweeps:=2;if name=="30s-work12"{minSweeps=4}
		var baselineLast time.Duration
		for _,s:=range baseline.samples{if s.at>baselineLast{baselineLast=s.at}}
		var matched []dutyReport
		for _,r:=range active.reports{
			if r.at<=baselineLast+time.Second{matched=append(matched,r)}else{t.Logf("bounded work unmatched extra tick at=%s (capacity counted, not paired near-sweep)",r.at)}
		}
		if len(matched)<minSweeps{t.Fatalf("insufficient matched cadence windows %s",name)}
		dutyCompare(t,name,baseline.samples,active.samples,matched,iterations)
		t.Logf("bounded work lane=%s foreground actualSweeps=%d committed=%d drained=%d pending=%d CPU user/system=%s/%s IO read/write=%d/%d; accelerated ticks=%d of remaining%d total budget%d target=%d remaining=%d converged=%v proposed70percent=%v",
			name,len(active.reports),active.stats.Committed,active.stats.Drained,active.stats.Pending,
			active.usageAfter.userCPU-active.usageBefore.userCPU,active.usageAfter.systemCPU-active.usageBefore.systemCPU,
			active.usageAfter.readBytes-active.usageBefore.readBytes,active.usageAfter.writeBytes-active.usageBefore.writeBytes,
			active.settlement.ticks,active.settlement.dayBudget-active.settlement.nominalBefore,active.settlement.dayBudget,active.settlement.target,active.settlement.physicalRemaining,active.settlement.converged,active.settlement.withinProposedTarget)
	}
	t.Logf("bounded work OFF matched foreground CPU user/system=%s/%s IO read/write=%d/%d",baseline.usageAfter.userCPU-baseline.usageBefore.userCPU,baseline.usageAfter.systemCPU-baseline.usageBefore.systemCPU,baseline.usageAfter.readBytes-baseline.usageBefore.readBytes,baseline.usageAfter.writeBytes-baseline.usageBefore.writeBytes)
}
