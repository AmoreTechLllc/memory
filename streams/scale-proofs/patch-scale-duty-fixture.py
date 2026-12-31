"""Scale the exact duty fixture with a bounded hypothetical account/day model."""
from pathlib import Path
import hashlib
import os
import sys

root = Path(sys.argv[1]).resolve()
if os.environ.get("CI") != "true" or os.environ.get("PAPEL_STREAM_SCALE_PROOF") != "confirmed" or root.parent != Path(os.environ["RUNNER_TEMP"]).resolve() or root.name != "pinned-streams-recovery-candidate":
    raise ValueError("isolated fixture required")
file = root / "store/papel_expiry_duty_cycle_test.go"
data = file.read_bytes()
if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != "2cb4f998cb3d0053eaf997e821aaa8895927acfb":
    raise ValueError("qualified duty fixture identity mismatch")
s = data.decode()
def one(s,old,new):
    if s.count(old)!=1:
        raise ValueError("scale fixture anchor mismatch")
    return s.replace(old,new,1)
s = one(s,"type dutyResult struct {\n","type dutyResult struct {\n\tscaleExpired,scaleMatured int\n\tscaleElapsed,startupRecovery,startupLoad time.Duration\n\tusageBefore,usageAfter,startupBefore,startupAfter scaleUsage\n")
s = one(s,"\tconst streamCount = 10000\n","")
start = s.index("\tnow := time.Now().UTC().Truncate(time.Second)")
end = s.index("\tif err := fs.Close(); err != nil {", start)
s = s[:start]+'''	layout:=seedScaleFixture(t,fs)
	future:=time.Now().UTC().Add(time.Hour)
	for i:=0;i<workers;i++ {
		if _,created,err:=fs.Create(fmt.Sprintf("/foreground/%03d",i),CreateOptions{ContentType:"application/json",ExpiresAt:&future});err!=nil||!created{t.Fatalf("foreground JSON setup: %v",err)}
	}
'''+s[end:]
s = one(s,"\t// Both lanes start from the same cardinality, payload, expiry mix and",'''\tstartupBefore:=readScaleUsage(t)
\trecoveryStart:=time.Now()
\tif err:=RecoverStoreWithEvents(dir,nil);err!=nil{t.Fatal(err)}
\trecoveryElapsed:=time.Since(recoveryStart)
\t// Both lanes start from the same cardinality, payload, expiry mix and''')
s = one(s,"fs, err = NewFileStore(FileStoreConfig{\n","loadStart:=time.Now()\n\tfs, err = NewFileStore(FileStoreConfig{\n")
s = one(s,"\tclosed := false\n","\tloadElapsed:=time.Since(loadStart)\n\tstartupAfter:=readScaleUsage(t)\n\tt.Logf(\"scale startup interval=%s actual RecoverStore=%s NewFileStore=%s internalTotal=%s readinessBudgetReference=60s CPU user/system=%s/%s readBytes=%d writeBytes=%d RSS start/end=%d/%d\",interval,recoveryElapsed,loadElapsed,recoveryElapsed+loadElapsed,startupAfter.userCPU-startupBefore.userCPU,startupAfter.systemCPU-startupBefore.systemCPU,startupAfter.readBytes-startupBefore.readBytes,startupAfter.writeBytes-startupBefore.writeBytes,startupBefore.rssBytes,startupAfter.rssBytes)\n\tclosed := false\n")
s = one(s,"var result dutyResult\n","var result dutyResult\n\tresult.scaleExpired=layout.expired\n\tresult.startupRecovery=recoveryElapsed;result.startupLoad=loadElapsed;result.startupBefore=startupBefore;result.startupAfter=startupAfter\n\tresult.usageBefore=readScaleUsage(t)\n")
s = one(s,'message := []byte(fmt.Sprintf("worker-%d-message-%d", worker, i))','''expected:=[]byte(fmt.Sprintf(`{"c":"activity","fixture":%d,"worker":%d}`,i,worker))
				message:=append([]byte{'['},expected...)
				message=append(message,']')''')
s = one(s,"!bytes.Equal(messages[0].Data, message)","!bytes.Equal(messages[0].Data, expected)")
s = one(s,"closed = true\n\tclose(reportCh)","closed = true\n\tresult.scaleElapsed=time.Since(start)\n\tresult.usageAfter=readScaleUsage(t)\n\tclose(reportCh)")
start=s.index("\t// Count exact durable metadata")
end=s.index("\tif interval == 0 {",start)
s=s[:start]+'''	removed,physicalRemoved,bytesRemoved,matured:=layout.verify(t,fs)
	result.scaleMatured=matured
	if matured>100 {t.Fatal("large UTC rollover makes lane incomparable; rerun fixture away from midnight")}
	if uint64(removed)!=result.stats.Committed||uint64(physicalRemoved)!=result.stats.Drained||bytesRemoved!=result.stats.ReclaimedBytes {
		t.Fatalf("scale exact metadata/physical byte mismatch removed=%d physical=%d bytes=%d stats=%+v",removed,physicalRemoved,bytesRemoved,result.stats)
	}
	t.Logf("scale exact synthetic metadata removed=%d physical generations removed=%d bytes=%d initially expired=%d newly matured=%d",removed,physicalRemoved,bytesRemoved,layout.expired,matured)
'''+s[end:]
s=one(s,"initialExpired=2500 remainingPhysical=%d","initialExpired=%d remainingPhysical=%d")
s=one(s,"z.Stats.PendingBytes, 2500-z.Stats.Drained,","z.Stats.PendingBytes, layout.expired, uint64(layout.expired+result.scaleMatured)-z.Stats.Drained,")
# Compare actual ticker creation/scheduled time rather than assuming it
# starts exactly when foreground measurement starts. Report idle ticks too,
# but change no scheduler work, time budget, interval, or product callback.
s=one(s,"report.at < time.Duration(i+1)*interval-100*time.Millisecond || report.at < last ||","report.tick.ProofTickScheduled.Sub(report.tick.ProofTickerStarted) < time.Duration(i+1)*interval-100*time.Millisecond || report.at < last ||")
s=one(s,"last = report.at\n","last = report.at\n\t\t\tt.Logf(\"scale ticker actual interval=%s deliveredSequence=%d scheduledSlot=%d tickerStartRelative=%s scheduledRelative=%s reportRelative=%s lateness=%s attempted=%d pending=%d\",interval,report.tick.ProofTickSequence,int(report.tick.ProofTickScheduled.Sub(report.tick.ProofTickerStarted)/interval),report.tick.ProofTickerStarted.Sub(start),report.tick.ProofTickScheduled.Sub(start),report.at,report.at-report.tick.ProofTickScheduled.Sub(start),z.OperationsAttempted,z.Stats.Pending)\n")
s=one(s,"if len(result.reports) < 2 || result.stats.Committed == 0 || result.stats.Drained == 0 {","if len(result.reports)>0{first:=result.reports[0].tick;nominal:=int(start.Add(result.scaleElapsed).Sub(first.ProofTickerStarted)/interval);t.Logf(\"scale cadence cutoff interval=%s nominalSlots=%d deliveredTicks=%d foregroundElapsed=%s committed=%d drained=%d pending=%d\",interval,nominal,len(result.reports),result.scaleElapsed,result.stats.Committed,result.stats.Drained,result.stats.Pending)}\n\t\tif len(result.reports) < 2 || result.stats.Committed == 0 || result.stats.Drained == 0 {")
file.write_text(s)

worker=root / "store/papel_absolute_expiry_gc.go"
data=worker.read_bytes()
if hashlib.sha1(f"blob {len(data)}\0".encode()+data).hexdigest()!="91457dc282c0a8adb06bd50d69e02a4087f59ab6":
    raise ValueError("qualified worker identity mismatch")
s=data.decode()
s=one(s,"type ExpiryGCReport struct {\n","type ExpiryGCReport struct {\n\tProofTickerStarted,ProofTickScheduled time.Time\n\tProofTickSequence int\n")
s=one(s,"ticker := time.NewTicker(interval)\n","started:=time.Now()\n\tticker := time.NewTicker(interval)\n\tdelivered:=0\n")
s=one(s,"case <-ticker.C:\n\t\t\tresult, err := reclaimer.tickBounded","case scheduled:=<-ticker.C:\n\t\t\tdelivered++\n\t\t\tresult, err := reclaimer.tickBounded")
s=one(s,"if report != nil && (err != nil || result.OperationsAttempted > 0 || result.Stats.Pending > 0 || result.OversizeDeferred > 0 || result.Failures > 0) {","result.ProofTickerStarted=started;result.ProofTickScheduled=scheduled;result.ProofTickSequence=delivered\n\t\t\tif report != nil {")
worker.write_text(s)
