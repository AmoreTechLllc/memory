"""Scratch-only bounded work experiment, extending the exact scale fixture."""
from pathlib import Path
import os
import sys

root=Path(sys.argv[1]).resolve()
if os.environ.get("CI")!="true" or os.environ.get("PAPEL_GC_TUNING_PROOF")!="confirmed" or root.parent!=Path(os.environ["RUNNER_TEMP"]).resolve() or root.name!="pinned-streams-recovery-candidate":
    raise ValueError("isolated tuning fixture required")
file=root/"store/papel_expiry_duty_cycle_test.go"
s=file.read_text()
def one(s,old,new):
    if s.count(old)!=1:
        raise ValueError("tuning fixture anchor mismatch")
    return s.replace(old,new,1)
# The shared scale patch already checked the pinned original duty fixture.
# Keep its actual foreground, ticker reporting and startup instrumentation.
s=one(s,"type dutyResult struct {\n","type dutyResult struct {\n\tsettlement proofSettlementResult\n")
s=one(s,"\treturn result\n}\n\nfunc dutyCompare","\tif interval>0 && proofSettleEnabled {result.settlement=settleSyntheticBurst(t,fs,r,layout,result,interval)}\n\treturn result\n}\n\nfunc dutyCompare")
file.write_text(s)
