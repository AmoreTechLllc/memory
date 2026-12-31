"""Scratch-only phase instrumentation; not copied into the Docker build."""
from pathlib import Path
import hashlib
import os
import sys

root = Path(sys.argv[1]).resolve()
if os.environ.get("CI") != "true" or os.environ.get("PAPEL_GC_PHASE_PROOF") != "confirmed" or root.parent != Path(os.environ["RUNNER_TEMP"]).resolve() or root.name != "pinned-streams-recovery-candidate":
    raise ValueError("isolated phase proof required")
def one(s, old, new):
    if s.count(old) != 1:
        raise ValueError("phase proof source anchor mismatch")
    return s.replace(old, new, 1)
def section(s, start, end, fn):
    a = s.index(start)
    b = s.index(end, a)
    return s[:a] + fn(s[a:b]) + s[b:]

file = root / "store/file_store.go"
s = file.read_text()
s = one(s, "cleanupDone chan struct{}\n}", "cleanupDone chan struct{}\n\tproofTiming *proofLatencyRecorder\n}")
s = one(s, "AbsoluteExpiryGCReport func(ExpiryGCReport,bool)\n}", "AbsoluteExpiryGCReport func(ExpiryGCReport,bool)\n\tProofTiming *proofLatencyRecorder\n}")
s = one(s, "cleanupDone:   make(chan struct{}),", "cleanupDone:   make(chan struct{}),\n\t\tproofTiming: cfg.ProofTiming,")
s = one(s, "s.appendToStream(meta, dirName, opts.InitialData, AppendOptions{}, true)", "s.appendToStream(meta, dirName, opts.InitialData, AppendOptions{}, true, nil)")
def append_body(s):
    s = one(s, """	s.metaCacheMu.Lock()
	defer s.metaCacheMu.Unlock()""", """	phase := proofLatencySample{Kind: "append", At: time.Now()}
	s.metaCacheMu.Lock()
	lockedAt := time.Now()
	phase.CacheWait = lockedAt.Sub(phase.At)
	defer func() {
		phase.CacheHold = time.Since(lockedAt)
		s.metaCacheMu.Unlock()
		if s.proofTiming != nil { s.proofTiming.record(phase) }
	}()""")
    s = one(s, "newOffset, err := s.appendToStream(meta, dirName, data, opts, false)", """segmentStart := time.Now()
	newOffset, err := s.appendToStream(meta, dirName, data, opts, false, &phase)
	phase.Segment = time.Since(segmentStart)""")
    s = one(s, "// Persist to bbolt atomically (including closed state if requested)\n", "// Persist to bbolt atomically (including closed state if requested)\n\tmetadataStart := time.Now()\n")
    s = one(s, "\t// Notify long-poll waiters\n", "\tphase.MetadataTotal = time.Since(metadataStart)\n\t// Notify long-poll waiters\n")
    s = one(s, "s.metaStore.UpdateOffset(path, newOffset, opts.Seq)", "s.metaStore.proofMeasuredUpdateOffset(path, newOffset, opts.Seq, &phase)")
    return s
s = section(s, "func (s *FileStore) Append(", "// appendToStream", append_body)
def segment_body(s):
    s = one(s, "opts AppendOptions, allowEmpty bool) (Offset, error)", "opts AppendOptions, allowEmpty bool, phase *proofLatencySample) (Offset, error)")
    old = "if err := s.writerPool.Sync(segPath); err != nil {"
    if s.count(old) != 2:
        raise ValueError("expected JSON and binary sync locations")
    s = s.replace(old, """syncStart := time.Now()
	syncErr := s.writerPool.Sync(segPath)
	if phase != nil { phase.SegmentSync += time.Since(syncStart) }
	if err := syncErr; err != nil {""")
    return s
s = section(s, "func (s *FileStore) appendToStream(", "// resolveForkSubOffset", segment_body)
file.write_text(s)

file = root / "store/bbolt.go"
s = file.read_text()
def offset_body(s):
    s = one(s, "func (s *BboltMetadataStore) UpdateOffset(path string, offset Offset, lastSeq string) error {", """func (s *BboltMetadataStore) UpdateOffset(path string, offset Offset, lastSeq string) error {
 return s.proofMeasuredUpdateOffset(path,offset,lastSeq,nil)
}
func (s *BboltMetadataStore) proofMeasuredUpdateOffset(path string, offset Offset, lastSeq string, phase *proofLatencySample) error {""")
    s = one(s, "\ts.mu.Lock()\n", "\tmetaWait:=time.Now()\n\ts.mu.Lock()\n\tif phase!=nil{phase.MetadataWait=time.Since(metaWait)}\n")
    s = one(s, "return s.db.Update(func(tx *bbolt.Tx) error {", "txStart:=time.Now()\n\terr:=s.db.Update(func(tx *bbolt.Tx) error {")
    s = one(s, "return b.Put([]byte(path), newData)\n\t})\n}", "return b.Put([]byte(path), newData)\n\t})\n\tif phase!=nil{phase.MetadataTx=time.Since(txStart)}\n\treturn err\n}")
    return s
s = section(s, "func (s *BboltMetadataStore) UpdateOffset(", "// UpdateAppendState", offset_body)
file.write_text(s)

file = root / "store/papel_absolute_expiry_gc.go"
data = file.read_bytes()
if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != "91457dc282c0a8adb06bd50d69e02a4087f59ab6":
    raise ValueError("qualified production worker identity mismatch")
s = data.decode()
# Shared source is already verified by production patch. Only phases added in
# isolated module; preserve exact transaction, directory and safety code.
def commit_body(s):
    s = one(s, """fs := r.fs
	fs.metaCacheMu.Lock()
	acquired := time.Now()
	defer func() { lockHold = time.Since(acquired); fs.metaCacheMu.Unlock() }()""", """fs := r.fs
	phase := proofLatencySample{Kind:"gc-commit",At:time.Now()}
	eligible := false
	fs.metaCacheMu.Lock()
	acquired := time.Now()
	phase.CacheWait = acquired.Sub(phase.At)
	defer func() { lockHold = time.Since(acquired); phase.CacheHold=lockHold; fs.metaCacheMu.Unlock(); if eligible && fs.proofTiming != nil { fs.proofTiming.record(phase) } }()""")
    s = one(s, "dir := fs.dirCache[path]", "eligible = true\n\tdir := fs.dirCache[path]")
    s = one(s, "size, err := expiryCheckGeneration(fs.dataDir, dir, false)", "preflightStart:=time.Now()\n\tsize, err := expiryCheckGeneration(fs.dataDir, dir, false)\n\tphase.Preflight=time.Since(preflightStart)")
    s = one(s, "db.mu.Lock()\n", "metadataWait:=time.Now()\n\tdb.mu.Lock()\n\tphase.MetadataWait=time.Since(metadataWait)\n")
    s = one(s, "err = db.db.Update(func(tx *bbolt.Tx) error {", "txStart:=time.Now()\n\terr = db.db.Update(func(tx *bbolt.Tx) error {")
    s = one(s, "\t})\n\tdb.mu.Unlock()", "\t})\n\tphase.MetadataTx=time.Since(txStart)\n\tdb.mu.Unlock()")
    s = one(s, "fs.writerPool.Remove(filepath.Join(fs.dataDir, \"streams\", dir, SegmentFileName))", "writerStart:=time.Now()\n\tfs.writerPool.Remove(filepath.Join(fs.dataDir, \"streams\", dir, SegmentFileName))\n\tphase.WriterClose=time.Since(writerStart)")
    return s
s = section(s, "func (r *absoluteExpiryReclaimer) commitBounded(", "// Accept only", commit_body)
def drain_body(s):
    s = one(s, "fs := r.fs", "fs := r.fs\n\tphase:=proofLatencySample{Kind:\"gc-drain\",At:time.Now()}\n\tdefer func(){if fs.proofTiming!=nil{fs.proofTiming.record(phase)}}()")
    s = one(s, "fs.metaCacheMu.Lock()", "cacheStart:=time.Now()\n\tfs.metaCacheMu.Lock()\n\tcacheAcquired:=time.Now()\n\tphase.CacheWait=cacheAcquired.Sub(cacheStart)")
    s = one(s, "fs.metaCacheMu.Unlock()\n\tif !expiryValidGeneration", "phase.CacheHold=time.Since(cacheAcquired)\n\tfs.metaCacheMu.Unlock()\n\tif !expiryValidGeneration")
    s = one(s, "g, err := expiryOpenGeneration(fs.dataDir, x.Dir, true)", "preflightStart:=time.Now()\n\tg, err := expiryOpenGeneration(fs.dataDir, x.Dir, true)\n\tphase.Preflight=time.Since(preflightStart)")
    s = one(s, "rootFD := int(g.root.Fd())", "unlinkStart:=time.Now()\n\trootFD := int(g.root.Fd())")
    s = one(s, "// Ensure directory removal reaches stable storage before acknowledging.", "phase.Unlink=time.Since(unlinkStart)\n\t// Ensure directory removal reaches stable storage before acknowledging.")
    s = one(s, "if err := g.root.Sync(); err != nil {", "syncStart:=time.Now()\n\tsyncErr:=g.root.Sync()\n\tphase.DirectorySync=time.Since(syncStart)\n\tif err := syncErr; err != nil {")
    s = one(s, "db.mu.Lock()\n", "metadataWait:=time.Now()\n\tdb.mu.Lock()\n\tphase.MetadataWait=time.Since(metadataWait)\n")
    s = one(s, "return db.db.Update(func(tx *bbolt.Tx) error {", "txStart:=time.Now()\n\terr = db.db.Update(func(tx *bbolt.Tx) error {")
    s = one(s, "return j.Delete([]byte(x.Dir))\n\t})\n}", "return j.Delete([]byte(x.Dir))\n\t})\n\tphase.MetadataTx=time.Since(txStart)\n\treturn err\n}")
    return s
s = section(s, "func (r *absoluteExpiryReclaimer) drain(", "// Backoff", drain_body)
def checkpoint_body(s):
    s = one(s, """db := r.fs.metaStore
	db.mu.Lock()
	defer db.mu.Unlock()""", """phase:=proofLatencySample{Kind:"gc-checkpoint",At:time.Now()}
	db := r.fs.metaStore
	db.mu.Lock()
	phase.MetadataWait=time.Since(phase.At)
	defer func(){db.mu.Unlock();if r.fs.proofTiming!=nil{r.fs.proofTiming.record(phase)}}()""")
    s = one(s, "err := db.db.Update(func(tx *bbolt.Tx) error {", "txStart:=time.Now()\n\terr := db.db.Update(func(tx *bbolt.Tx) error {")
    s = one(s, "\t})\n\tif err == nil {", "\t})\n\tphase.MetadataTx=time.Since(txStart)\n\tif err == nil {")
    return s
s = section(s, "func (r *absoluteExpiryReclaimer) recordTick(", "func (r *absoluteExpiryReclaimer) tickBounded(", checkpoint_body)
file.write_text(s)

file = root / "store/papel_expiry_duty_cycle_test.go"
data = file.read_bytes()
if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != "2cb4f998cb3d0053eaf997e821aaa8895927acfb":
    raise ValueError("qualified duty test identity mismatch")
s = data.decode()
s = one(s, "type dutyResult struct {\n", "type dutyResult struct {\n\tstartedAt time.Time\n")
s = one(s, "func runDutyFixture(t *testing.T, interval time.Duration, iterations int) dutyResult {", """func runDutyFixture(t *testing.T,interval time.Duration,iterations int)dutyResult{
 return runTimedDutyFixture(t,interval,iterations,nil)
}
func runTimedDutyFixture(t *testing.T, interval time.Duration, iterations int, recorder *proofLatencyRecorder) dutyResult {""")
s = one(s, "AbsoluteExpiryGCInterval: interval,", "AbsoluteExpiryGCInterval: interval,\n\t\tProofTiming: recorder,")
s = one(s, "var result dutyResult\n", "var result dutyResult\n\tresult.startedAt=start\n")
file.write_text(s)
