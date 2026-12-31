"""Install the shared absolute-expiry worker into the exact recovered Caddy source."""
from pathlib import Path
import hashlib
import sys

root = Path(sys.argv[1]).resolve()
worker = Path(sys.argv[2]).resolve()
if root.name not in ("pinned-streams-recovery-candidate", "pinned-streams-recovery-build"):
    raise ValueError("expected isolated pinned source")
def one(s, old, new):
    if s.count(old) != 1:
        raise ValueError("absolute expiry patch anchor mismatch")
    return s.replace(old, new, 1)

module = root / "module.go"
data = module.read_bytes()
if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != "16a15c11d99e32b98a7bcb05bebc86ea4759be6d":
    raise ValueError("module source identity mismatch")
s = data.decode()
s = one(s, '"fmt"\n\t"time"', '"fmt"\n\t"os"\n\t"strconv"\n\t"time"')
s = one(s, "// Initialize store\n", """// Explicitly opt in; default OFF. No startup reclamation.
	gcInterval, err := absoluteExpiryGCIntervalFromEnv()
	if err != nil { return err }
	if h.DataDir == "" && gcInterval > 0 { return fmt.Errorf("absolute expiry GC requires a file-backed store") }
	// Initialize store
""")
s = one(s, "MaxFileHandles: h.MaxFileHandles,\n", """MaxFileHandles: h.MaxFileHandles,
			AbsoluteExpiryGCInterval: gcInterval,
			AbsoluteExpiryGCReport: func(r store.ExpiryGCReport, failed bool) {
				h.logger.Info("absolute expiry reclamation", zap.Bool("tick_failed", failed),
					zap.Int("scanned", r.Scanned), zap.Int("journal_scanned",r.JournalScanned),
					zap.Int("attempted",r.OperationsAttempted),zap.Int("committed",r.Committed),zap.Int("drained",r.Drained),
					zap.Uint64("committed_bytes",r.CommittedBytes),zap.Uint64("credited_reclaimed_bytes",r.DrainedBytes),
					zap.Int("failures",r.Failures),zap.String("last_failure_class",r.LastFailureClass),zap.Int("oversize_deferred",r.OversizeDeferred),
					zap.Duration("max_lock_hold",r.MaxLockHold),zap.Duration("elapsed",r.Elapsed),
					zap.Duration("oldest_journal_age",r.OldestJournalAge),zap.Any("durable_counters",r.Stats))
			},
""")
s = one(s, 'h.logger.Info("using file-backed store", zap.String("data_dir", h.DataDir))', '''h.logger.Info("using file-backed store", zap.String("data_dir", h.DataDir))
		h.logger.Info("absolute expiry reclamation configuration", zap.Bool("enabled",gcInterval>0),zap.Duration("interval",gcInterval))''')
s = one(s, "// Validate ensures the handler configuration is valid", """// Explicit values only, invalid configuration fails closed. The interval
// cannot enable GC by itself. Five seconds is the minimum qualified floor;
// operators should begin at the conservative default (60 seconds).
func absoluteExpiryGCIntervalFromEnv()(time.Duration,error){
 enabled:=os.Getenv("PAPEL_STREAM_ABSOLUTE_EXPIRY_GC")
 secondsText:=os.Getenv("PAPEL_STREAM_ABSOLUTE_EXPIRY_GC_INTERVAL_SECONDS")
 if enabled==""||enabled=="false" {
  if secondsText!=""{return 0,fmt.Errorf("absolute expiry interval requires explicit GC enable")}
  return 0,nil
 }
 if enabled!="true"{return 0,fmt.Errorf("PAPEL_STREAM_ABSOLUTE_EXPIRY_GC must be true or false")}
 if secondsText==""{return time.Minute,nil}
 seconds,err:=strconv.Atoi(secondsText)
 if err!=nil||seconds<5||seconds>3600{return 0,fmt.Errorf("absolute expiry interval must be 5 to 3600 seconds")}
 return time.Duration(seconds)*time.Second,nil
}

// Validate ensures the handler configuration is valid""")
module.write_text(s)
file = root / "store/file_store.go"
s = file.read_text()
# The original two upstream files were already checksum-verified by the
# shared recovery script, and these exact anchors must survive that correction.
s = one(s, "CleanupInterval time.Duration // Interval for background cleanup (0 = disabled)", """CleanupInterval time.Duration // Interval for background cleanup (0 = disabled)
	AbsoluteExpiryGCInterval time.Duration // Default zero; separate absolute-only worker.
	AbsoluteExpiryGCReport func(ExpiryGCReport,bool)""")
s = one(s, "// Create data directory\n", """if cfg.AbsoluteExpiryGCInterval < 0 || (cfg.AbsoluteExpiryGCInterval > 0 && cfg.CleanupInterval > 0) {
		return nil, fmt.Errorf("invalid overlapping expiry cleanup configuration")
	}
	// Create data directory
""")
s = one(s, "if cfg.CleanupInterval > 0 {\n\t\tgo fs.backgroundCleanup(cfg.CleanupInterval)", """if cfg.AbsoluteExpiryGCInterval > 0 {
		go fs.backgroundAbsoluteExpiryGC(cfg.AbsoluteExpiryGCInterval,cfg.AbsoluteExpiryGCReport)
	} else if cfg.CleanupInterval > 0 {
		go fs.backgroundCleanup(cfg.CleanupInterval)""")
# Metadata observers must retain read ownership through the actual snapshot;
# GC updates parent refs concurrently with direct HEAD/Get and append/Read.
s = one(s, """func (s *FileStore) Get(path string) (*StreamMetadata, error) {
	s.metaCacheMu.RLock()
	meta, ok := s.metaCache[path]
	s.metaCacheMu.RUnlock()""", """func (s *FileStore) Get(path string) (*StreamMetadata, error) {
	s.metaCacheMu.RLock()
	defer s.metaCacheMu.RUnlock()
	meta, ok := s.metaCache[path]""")
s = one(s, """func (s *FileStore) Has(path string) bool {
	s.metaCacheMu.RLock()
	meta, ok := s.metaCache[path]
	s.metaCacheMu.RUnlock()""", """func (s *FileStore) Has(path string) bool {
	s.metaCacheMu.RLock()
	defer s.metaCacheMu.RUnlock()
	meta, ok := s.metaCache[path]""")
file.write_text(s)
target = root / "store/papel_absolute_expiry_gc.go"
if target.exists():
    raise ValueError("worker already installed")
target.write_bytes(worker.read_bytes())
