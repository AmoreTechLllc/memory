"""Synthetic-only actual Caddy quiesced archive/isolated restore, not Railway backup."""
from pathlib import Path
import hashlib
import json
import os
import subprocess
import sys
import time

if os.environ.get("CI") != "true" or os.environ.get("PAPEL_STREAM_SCALE_PROOF") != "confirmed":
    raise ValueError("isolated fixture required")
data = Path(sys.argv[1]).read_bytes()
if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != "6097da21c4a6e939aa92008eaa033b7e765384c2":
    raise ValueError("exact baseline helper identity mismatch")
helpers, marker, _ = data.decode().partition("started = False")
if not marker:
    raise ValueError("baseline helper boundary missing")
exec(compile(helpers, "<exact-baseline-helpers>", "exec"), globals())

original = volume
restore_root = original.parent / "durable-streams-restore-proof-root"
restored = restore_root / original.name
archive = original.parent / "durable-streams-synthetic-backup.tar"
if restore_root.exists() or restored.exists() or archive.exists() or original.parent != Path(os.environ["RUNNER_TEMP"]).resolve() or restored == original:
    raise ValueError("unexpected existing fixture destination")
state_inspector = Path(os.environ["STREAM_GC_STATE_INSPECTOR"]).resolve()
assert state_inspector.is_file() and state_inspector.parent == original.parent
leaf = expired_paths[0]
producer = {"Producer-Id": "synthetic-restore-producer", "Producer-Epoch": "1", "Producer-Seq": "0"}

def hdr(headers, name):
    return next((v for k, v in headers.items() if k.lower() == name.lower()), None)

def state(path):
    return json.loads(cmd("sudo", "env", "CI=true", str(state_inspector), str(path / "metadata" / "metadata.db")))

def metadata(path):
    x=subprocess.run(["sudo","env","CI=true",str(inspector),str(path/"metadata"/"metadata.db")],timeout=30,text=True,capture_output=True)
    if x.returncode!=0:
        raise AssertionError(("offline synthetic metadata inspector failed",x.stderr[:200]))
    return json.loads(x.stdout)

def aggregate_digest(path):
    # Root-owned synthetic files on the disposable runner only. No tree
    # entries or payload contents leave the fixture, only aggregate SHA256.
    code = """import pathlib,hashlib,sys
root=pathlib.Path(sys.argv[1]); h=hashlib.sha256(); n=0; total=0
for p in sorted(root.rglob("*")):
 if p.is_symlink(): raise ValueError("unexpected synthetic symlink")
 if not p.is_file(): continue
 n+=1
 if n>32: raise ValueError("synthetic copy exceeded expected bound")
 rel=str(p.relative_to(root)).encode()
 h.update(len(rel).to_bytes(4,"big")); h.update(rel)
 size=p.stat().st_size; total+=size; h.update(size.to_bytes(8,"big"))
 with p.open("rb") as f:
  while block:=f.read(65536): h.update(block)
print(n,total,h.hexdigest())
"""
    return cmd("sudo", "python3", "-c", code, str(path)).strip()

def archive_digest():
    return cmd("sudo", "sha256sum", str(archive)).split()[0]

def run_image(path, enabled):
    env = ["-e", "PAPEL_STREAM_ABSOLUTE_EXPIRY_GC=true",
           "-e", "PAPEL_STREAM_ABSOLUTE_EXPIRY_GC_INTERVAL_SECONDS=5"] if enabled else []
    cmd("docker", "run", "-d", "--name", container, "-p", "127.0.0.1:24437:4437",
        "-v", f"{path}:/data", "-e", f"DURABLE_STREAMS_TOKEN={token}", *env, "durable-streams-expiry-proof")
    ready()

def stop_remove():
    cmd("docker", "stop", container)
    cmd("docker", "rm", container)

def reports():
    x = subprocess.run(["docker","logs",container],check=True,timeout=10,text=True,capture_output=True)
    out = []
    for line in (x.stdout+x.stderr).splitlines():
        try: row = json.loads(line)
        except (ValueError,TypeError): continue
        if row.get("msg") == "absolute expiry reclamation":
            out.append(row.get("durable_counters", {}))
    return out

def wait_counter(predicate, timeout=40):
    deadline = time.monotonic()+timeout
    while time.monotonic()<deadline:
        if any(predicate(x) for x in reports()):
            return
        time.sleep(.1)
    raise AssertionError("expected synthetic durable counter not observed")

try:
    run_image(original, True)
    assert request("GET", live, authorized=False)[0] == 401
    future = time.time()+600
    deadline = time.time()+20
    assert request("PUT", leaf, [{"old":"expired"}], {"Stream-Expires-At":instant(deadline)})[0]==201
    assert request("PUT", parent, [{"parent":"retained"}], {"Stream-Expires-At":instant(deadline)})[0]==201
    assert request("PUT", fork, headers={"Stream-Forked-From":parent,"Stream-Expires-At":instant(future)})[0]==201
    assert request("PUT", live, [{"live":True}], {"Stream-Expires-At":instant(future)})[0]==201
    code,_,headers=request("POST",live,[{"receipt":"once"}],producer)
    assert code==200 and hdr(headers,"Producer-Seq")=="0"
    accepted_offset=hdr(headers,"Stream-Next-Offset")
    assert accepted_offset and status(live,200)==[{"live":True},{"receipt":"once"}]
    assert status(fork,200)==[{"parent":"retained"}]
    assert time.time()<deadline-2, "fixture setup missed expiry window"
    # Observe actual committed intent before the next real 5s drain. Stop
    # the fixture only; this is its quiesced backup boundary.
    wait_counter(lambda x:x.get("committed")==1 and x.get("pending")==1 and x.get("drained")==0)
    stop_remove()
    before=state(original)
    assert before["committed"]==1 and before["pending"]==1 and before["drained"]==0 and before["journalEntries"]==1
    assert before["pendingBytes"]>0 and before["cursorStatePresent"] is True
    before_meta=metadata(original)
    assert before_meta["entries"]==3 and before_meta["forkParents"]==1 and before_meta["forkLinks"]==1
    original_hash=aggregate_digest(original)
    print(json.dumps({"stage":"quiesced-original-pending","metadata":before_meta,"durableCounters":before,"aggregateFilesBytesHash":original_hash}),flush=True)
    # Quiesced synthetic archive, restore to a DIFFERENT directory. No
    # Railway volume/backup, live settings, real credentials or user data.
    cmd("sudo","tar","-C",str(original),"-cf",str(archive),".")
    saved_archive_digest=archive_digest()
    cmd("sudo","mkdir","-p",str(restored))
    cmd("sudo","tar","-C",str(restored),"-xf",str(archive))
    assert aggregate_digest(restored)==original_hash
    assert state(restored)==before
    print(json.dumps({"stage":"restored-byte-state-identity","aggregateFilesBytesHash":original_hash,"archiveSha256":saved_archive_digest,"durableCountersEqual":True}),flush=True)
    restored_meta=metadata(restored)
    assert restored_meta==before_meta
    print(json.dumps({"stage":"synthetic-quiesced-archive-restore","aggregateFilesBytesHash":original_hash,
       "archiveSha256":saved_archive_digest,"restoredMetadata":restored_meta,"pending":before["pending"],"pendingBytes":before["pendingBytes"]}),flush=True)

    # Restored image defaults OFF. Real old intent remains durably pending,
    # even beyond the fixture's prior 5s interval, while live fork and
    # producer receipt remain correct.
    volume=restored
    run_image(restored,False)
    status(parent,404);status(leaf,404)
    assert status(fork,200)==[{"parent":"retained"}]
    assert status(live,200)==[{"live":True},{"receipt":"once"}]
    code,_,headers=request("POST",live,[{"receipt":"once"}],producer)
    assert code==204 and hdr(headers,"Producer-Seq")=="0" and hdr(headers,"Stream-Next-Offset")==accepted_offset
    code,_,headers=request("POST",live,[{"receipt":"next"}],producer|{"Producer-Seq":"1"})
    assert code==200 and hdr(headers,"Producer-Seq")=="1" and hdr(headers,"Stream-Next-Offset")!=accepted_offset
    assert status(live,200)==[{"live":True},{"receipt":"once"},{"receipt":"next"}]
    assert request("PUT",leaf,[{"new":"generation"}],{"Stream-Expires-At":instant(future)})[0]==201
    assert status(leaf,200)==[{"new":"generation"}]
    time.sleep(7)
    assert not reports()
    stop_remove()
    off=state(restored)
    assert off==before, (off,before)
    off_files=snapshot()
    assert off_files["directories"]==5 and off_files["files"]==5
    print(json.dumps({"stage":"restored-default-off","pendingUnchanged":True,"receiptDuplicateSuppressed":True,"nextReceiptAccepted":True,"newGenerationReadable":True,"files":off_files}),flush=True)

    # Only the disposable restored image is explicitly enabled, to prove
    # pending intent replay cannot remove the recreated same-path stream.
    run_image(restored,True)
    wait_counter(lambda x:x.get("committed")==1 and x.get("pending")==0 and x.get("drained")==1)
    assert status(leaf,200)==[{"new":"generation"}]
    status(parent,404)
    assert status(fork,200)==[{"parent":"retained"}]
    assert status(live,200)==[{"live":True},{"receipt":"once"},{"receipt":"next"}]
    stop_remove()
    final=state(restored);final_files=snapshot()
    assert final["committed"]==1 and final["drained"]==1 and final["pending"]==0 and final["journalEntries"]==0
    assert final["reclaimedBytes"]==before["pendingBytes"] and final["pendingBytes"]==0
    assert final_files["directories"]==4 and final_files["files"]==4
    assert aggregate_digest(original)==original_hash and archive_digest()==saved_archive_digest
    print(json.dumps({"stage":"restored-explicit-opt-in-fixture","oldGenerationReclaimed":True,"newGenerationAndForkAndReceiptPreserved":True,
      "originalArchiveUnchanged":True,"durableCounters":final,"files":final_files}),flush=True)
finally:
    subprocess.run(["docker","rm","-f",container],check=False,timeout=30,capture_output=True)
