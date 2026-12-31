"""Run actual image with explicit opt-in only inside disposable fixture."""
from pathlib import Path
import hashlib
import os
import sys

if os.environ.get("CI") != "true" or os.environ.get("PAPEL_STREAM_RECLAMATION_PROOF") != "confirmed":
    raise ValueError("isolated fixture required")
# Reuse exactly the original baseline's guarded volume, HTTP, container,
# read-only inspector, and snapshot helpers without executing its baseline arm.
data = Path(sys.argv[1]).read_bytes()
if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != "6097da21c4a6e939aa92008eaa033b7e765384c2":
    raise ValueError("baseline fixture identity mismatch")
helpers, marker, _ = data.decode().partition("started = False")
if not marker:
    raise ValueError("baseline helper boundary missing")
exec(compile(helpers, "<exact-baseline-helpers>", "exec"), globals())

def wait_dirs(n, timeout=75):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            snap = snapshot()
        except FileNotFoundError:
            time.sleep(.25)
            continue
        if snap["directories"] == n and snap["files"] == n:
            return snap
        time.sleep(.25)
    raise AssertionError(("bounded fixture convergence not reached", n, snapshot()))

started = False
try:
    cmd("docker", "run", "-d", "--name", container, "-p", "127.0.0.1:24437:4437",
        "-v", f"{volume}:/data", "-e", f"DURABLE_STREAMS_TOKEN={token}",
        "-e", "PAPEL_STREAM_ABSOLUTE_EXPIRY_GC=true", "-e", "PAPEL_STREAM_ABSOLUTE_EXPIRY_GC_INTERVAL_SECONDS=5", "durable-streams-expiry-proof")
    started = True
    ready()
    assert request("GET", live, authorized=False)[0] == 401
    deadline = time.time() + 12
    retained_until = time.time() + 600
    for index, path in enumerate(expired_paths):
        assert request("PUT", path, [{"fixture": index, "payload": "x" * 131072}],
                       {"Stream-Expires-At": instant(deadline)})[0] == 201
    assert request("PUT", live, [{"live": True}], {"Stream-Expires-At": instant(retained_until)})[0] == 201
    assert time.time() < deadline - 2
    before = snapshot()
    assert before["directories"] == count + 1
    assert before["segmentBytes"] > count * 131072
    time.sleep(max(0, deadline-time.time())+1)
    for path in expired_paths:
        status(path,404)
    assert request("POST", expired_paths[0], [{"must": "not append"}])[0] == 404
    assert status(live,200) == [{"live": True}]
    reclaimed=wait_dirs(1)
    assert reclaimed["segmentBytes"] < 128
    assert before["segmentBytes"] - reclaimed["segmentBytes"] > count * 131072
    cmd("docker","kill",container)
    meta=json.loads(cmd("sudo","env","CI=true",str(inspector),str(volume/"metadata"/"metadata.db")))
    assert meta["entries"]==1 and meta["expired"]==0
    print(json.dumps({"stage":"actual-reclamation-unforked","before":before,"after":reclaimed,
      "metadata":meta,"actualReclaimedSegmentBytes":before["segmentBytes"]-reclaimed["segmentBytes"],"directExpiredHttp":404}),flush=True)
    cmd("docker","start",container);ready();assert status(live,200)==[{"live":True}]
    # First expire parent while child remains valid, including a restart.
    parent_deadline=time.time()+8
    child_deadline=time.time()+45
    assert request("PUT",parent,[{"parent":"retained via fork"}],{"Stream-Expires-At":instant(parent_deadline)})[0]==201
    assert request("PUT",fork,headers={"Stream-Forked-From":parent,"Stream-Expires-At":instant(child_deadline)})[0]==201
    assert status(fork,200)==[{"parent":"retained via fork"}]
    time.sleep(max(0,parent_deadline-time.time())+3)
    status(parent,404);assert status(fork,200)==[{"parent":"retained via fork"}]
    assert wait_dirs(3)["segmentBytes"]>reclaimed["segmentBytes"]
    cmd("docker","kill",container)
    fork_meta=json.loads(cmd("sudo","env","CI=true",str(inspector),str(volume/"metadata"/"metadata.db")))
    assert fork_meta["entries"]==3 and fork_meta["expired"]==1
    assert fork_meta["forkParents"]==1 and fork_meta["forkLinks"]==1
    cmd("docker","start",container);ready()
    status(parent,404);assert status(fork,200)==[{"parent":"retained via fork"}]
    assert status(live,200)==[{"live":True}]
    time.sleep(max(0,child_deadline-time.time())+1)
    status(fork,404);status(parent,404)
    final=wait_dirs(1);assert final["segmentBytes"]==reclaimed["segmentBytes"]
    assert status(live,200)==[{"live":True}]
    cmd("docker","kill",container)
    final_meta=json.loads(cmd("sudo","env","CI=true",str(inspector),str(volume/"metadata"/"metadata.db")))
    assert final_meta["entries"]==1 and final_meta["forkParents"]==0 and final_meta["forkLinks"]==0
    print(json.dumps({"stage":"actual-reclamation-fork","retainedParentMeta":fork_meta,
      "forkReadableAcrossRestart":True,"final":final,"finalMetadata":final_meta,"unaffectedLiveReadable":True}),flush=True)
    cmd("docker","start",container);ready();assert status(live,200)==[{"live":True}]
    captured = subprocess.run(["docker","logs",container],check=True,timeout=30,text=True,capture_output=True)
    logs = captured.stdout + captured.stderr
    structured=[]
    for line in logs.splitlines():
        try: row=json.loads(line)
        except (ValueError,TypeError): continue
        if row.get("msg")=="absolute expiry reclamation":
            structured.append(row)
    assert structured, "actual opt-in worker telemetry missing"
    assert any(row.get("durable_counters",{}).get("drained",0)>=16 for row in structured)
    assert all(not any(k in row for k in ("stream","path","segment","generation","id")) for row in structured)
    print(json.dumps({"stage":"actual-opt-in-telemetry","reports":len(structured),
      "lastDurableCounters":structured[-1].get("durable_counters"),"pathFieldsAbsent":True}),flush=True)
finally:
    if started:
        # Isolated container only; never remove fixture directories via shell.
        subprocess.run(["docker","rm","-f",container],check=False,timeout=30,capture_output=True)
