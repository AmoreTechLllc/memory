"""Fixture-only Caddy scheduler: never copied into production Dockerfile."""
from pathlib import Path
import hashlib
import os
import sys

root = Path(sys.argv[1]).resolve()
if os.environ.get("CI") != "true" or os.environ.get("PAPEL_STREAM_RECLAMATION_PROOF") != "confirmed":
    raise ValueError("isolated CI fixture required")
if root.parent != Path(os.environ["RUNNER_TEMP"]).resolve() or root.name != "pinned-streams-recovery-candidate":
    raise ValueError("unexpected fixture path")
def replace_one(s, old, new):
    if s.count(old) != 1:
        raise ValueError("fixture source mismatch")
    return s.replace(old, new, 1)
module = root / "module.go"
data = module.read_bytes()
sha = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
if sha != "16a15c11d99e32b98a7bcb05bebc86ea4759be6d":
    raise ValueError("module source mismatch")
s = data.decode()
s = replace_one(s, "MaxFileHandles: h.MaxFileHandles,\n", "MaxFileHandles: h.MaxFileHandles,\n\t\t\tCleanupInterval: time.Second,\n")
module.write_text(s)
file = root / "store/file_store.go"
s = file.read_text()
s = replace_one(s, "ticker := time.NewTicker(interval)\n\tdefer ticker.Stop()", "ticker := time.NewTicker(interval)\n\tdefer ticker.Stop()\n\treclaimer := &proofReclaimer{fs: s}")
s = replace_one(s, "s.cleanupExpiredStreams()", "if _, err := reclaimer.tick(time.Now(), 16, 4); err != nil {\n\t\t\t\tfmt.Fprintf(os.Stderr, \"fixture expiry reclaim failed: %v\\n\", err)\n\t\t\t}")
file.write_text(s)
