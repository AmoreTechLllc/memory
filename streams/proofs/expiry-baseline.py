"""Read-only measurement around disposable actual Durable Streams fixture writes."""
import json
import os
from pathlib import Path
import subprocess
import time
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import HTTPError

assert os.environ.get("CI") == "true"
assert os.environ.get("PAPEL_STREAM_GC_PROOF") == "confirmed"
volume = Path(os.environ["STREAM_GC_VOLUME"]).resolve()
assert volume.parent == Path(os.environ["RUNNER_TEMP"]).resolve()
assert volume.name == "durable-streams-expiry-proof-data"
assert not volume.exists()
volume.mkdir()
inspector = Path(os.environ["STREAM_GC_INSPECTOR"]).resolve()
assert inspector.is_file() and inspector.parent == volume.parent
token = "fixture-durable-stream-expiry-token-0123456789"
container = "durable-stream-expiry-proof"
base = "http://127.0.0.1:24437"
count = 16
expired_paths = [f"/v1/stream/gc-expired/{i}" for i in range(count)]
parent = "/v1/stream/gc-parent"
fork = "/v1/stream/gc-fork"
live = "/v1/stream/gc-live"


def cmd(*args):
    return subprocess.run(args, check=True, timeout=30, text=True, capture_output=True).stdout


def request(method, path, data=None, headers=None, authorized=True):
    h = {"Content-Type": "application/json"} | (headers or {})
    if authorized:
        h["Authorization"] = f"Bearer {token}"
    body = None if data is None else json.dumps(data).encode()
    try:
        with urlopen(Request(base + path, data=body, headers=h, method=method), timeout=8) as r:
            return r.status, r.read(), dict(r.headers)
    except HTTPError as e:
        return e.code, e.read(), dict(e.headers)


def ready():
    for _ in range(50):
        try:
            if request("GET", "/health", authorized=False)[0] == 200:
                return
        except OSError:
            pass
        time.sleep(.2)
    state = subprocess.run(["docker", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}} {{.State.Error}}", container],
                           text=True, capture_output=True, timeout=10)
    print("disposable container state:", state.stdout.strip(), flush=True)
    logs = subprocess.run(["docker", "logs", "--tail", "100", container], text=True, capture_output=True, timeout=10)
    print(logs.stdout + logs.stderr, flush=True)
    if state.stdout.startswith("running"):
        # Only this disposable fixture container: Go's SIGQUIT captures the
        # exact blocked goroutine stack. Keep the diagnostic bounded to the
        # metadata recovery and mutex frames, never dump a live service.
        subprocess.run(["docker", "kill", "--signal=QUIT", container], check=False, timeout=10, capture_output=True)
        time.sleep(.5)
        trace = subprocess.run(["docker", "logs", "--tail", "3000", container], text=True, capture_output=True, timeout=10)
        lines = (trace.stdout + trace.stderr).splitlines()
        wanted = set()
        for index, line in enumerate(lines):
            if any(fragment in line for fragment in ("RecoverStore", "BboltMetadataStore).ForEach",
                    "BboltMetadataStore).UpdateOffset", "RWMutex).Lock", "RWMutex).RLock", "SIGQUIT")):
                wanted.update(range(max(0,index-1), min(len(lines),index+3)))
        print("bounded fixture recovery stack:", "\n".join(lines[i] for i in sorted(wanted)[:60]), flush=True)
    raise AssertionError("disposable server not healthy within original readiness budget")


def instant(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat().replace("+00:00", "Z")


def snapshot():
    root = volume / "streams"
    dirs = [p for p in root.iterdir() if p.is_dir()]
    files = [p for p in root.rglob("*") if p.is_file()]
    sizes = [p.stat().st_size for p in files]
    return {
        "directories": len(dirs),
        "files": len(files),
        "segmentBytes": sum(sizes),
        "metadataFileBytes": (volume / "metadata" / "metadata.db").stat().st_size,
    }


def status(path, expected):
    code, body, _ = request("GET", path + "?offset=-1")
    assert code == expected, (path, code, body[:200])
    return json.loads(body) if expected == 200 else None


started = False
try:
    cmd("docker", "run", "-d", "--name", container, "-p", "127.0.0.1:24437:4437",
        "-v", f"{volume}:/data", "-e", f"DURABLE_STREAMS_TOKEN={token}", "-e", "GOTRACEBACK=all", "durable-streams-expiry-proof")
    started = True
    ready()
    assert request("GET", live, authorized=False)[0] == 401
    deadline = time.time() + 25
    retained_until = time.time() + 600
    # Each expired stream has real bytes, not zero-payload metadata.
    for index, path in enumerate(expired_paths):
        code, _, _ = request("PUT", path, [{"fixture": index, "payload": "x" * 131072}],
                             {"Stream-Expires-At": instant(deadline)})
        assert code == 201, (path, code)
    assert request("PUT", live, [{"live": True}], {"Stream-Expires-At": instant(retained_until)})[0] == 201
    assert time.time() < deadline - 2
    assert status(expired_paths[0], 200)[0]["fixture"] == 0
    before = snapshot()
    assert before["directories"] == count + 1
    assert before["segmentBytes"] > count * 131072
    time.sleep(max(0, deadline - time.time()) + 2)
    for path in expired_paths:
        status(path, 404)
    assert request("POST", expired_paths[0], [{"must": "not append"}])[0] == 404
    assert status(live, 200) == [{"live": True}]
    after_logical_expiry = snapshot()
    time.sleep(65)
    after_wait = snapshot()
    assert after_logical_expiry["segmentBytes"] == before["segmentBytes"]
    assert after_wait["directories"] == before["directories"]
    assert after_wait["segmentBytes"] == before["segmentBytes"]
    print(json.dumps({"stage": "unforked-before-restart", "before": before,
        "afterLogicalExpiry": after_logical_expiry, "after65s": after_wait,
        "directExpiredHttp": 404, "physicalReclamationObserved": False}), flush=True)
    # A process crash before physical sweeping, followed by restart with no
    # fork in this arm. Inspect metadata offline, without any mutation.
    cmd("docker", "kill", container)
    meta = json.loads(cmd("sudo", "env", "CI=true", str(inspector), str(volume / "metadata" / "metadata.db")))
    assert meta["entries"] == count + 1
    assert meta["expired"] == count
    assert meta["expiredUnreferenced"] == count
    assert meta["forkParents"] == 0 and meta["forkLinks"] == 0
    print(json.dumps({"stage": "unforked-offline-metadata", "metadata": meta}), flush=True)
    cmd("docker", "start", container)
    ready()
    for path in expired_paths:
        status(path, 404)
    assert status(live, 200) == [{"live": True}]
    after_restart = snapshot()
    assert after_restart["directories"] == before["directories"]
    assert after_restart["segmentBytes"] == before["segmentBytes"]
    print(json.dumps({"stage": "unforked-restart", "afterAbruptRestart": after_restart,
        "unaffectedLiveReadable": True, "physicalReclamationObserved": False}), flush=True)
    # Separately exercise the actual fork/reference path. A short-lived source
    # must remain available to the retained fork even while hidden directly.
    fork_deadline = time.time() + 12
    assert request("PUT", parent, [{"parent": "retained via fork"}],
                   {"Stream-Expires-At": instant(fork_deadline)})[0] == 201
    assert request("PUT", fork, headers={"Stream-Forked-From": parent,
                   "Stream-Expires-At": instant(retained_until)})[0] == 201
    assert status(fork, 200) == [{"parent": "retained via fork"}]
    before_fork_expired = snapshot()
    time.sleep(max(0, fork_deadline - time.time()) + 2)
    status(parent, 404)
    assert status(fork, 200) == [{"parent": "retained via fork"}]
    assert status(live, 200) == [{"live": True}]
    after_fork_expired = snapshot()
    assert after_fork_expired["directories"] == before_fork_expired["directories"]
    assert after_fork_expired["segmentBytes"] == before_fork_expired["segmentBytes"]
    cmd("docker", "kill", container)
    fork_meta = json.loads(cmd("sudo", "env", "CI=true", str(inspector), str(volume / "metadata" / "metadata.db")))
    assert fork_meta["entries"] == count + 3
    assert fork_meta["expired"] == count + 1
    assert fork_meta["expiredUnreferenced"] == count
    assert fork_meta["forkParents"] == 1 and fork_meta["forkLinks"] == 1
    assert fork_meta["forkLogicalOffset"] == fork_meta["forkBaseOffset"]
    assert int(fork_meta["forkLogicalOffset"].split("_")[1]) > 0
    assert fork_meta["forkPhysicalBytes"] == 0
    print(json.dumps({"stage": "fork-offline-metadata", "metadata": fork_meta,
        "parentHidden": True, "forkReadableBeforeCrash": True, "liveReadableBeforeCrash": True,
        "beforeForkExpiry": before_fork_expired, "afterForkExpiry": after_fork_expired}), flush=True)
    cmd("docker", "start", container)
    try:
        ready()
        status(parent, 404)
        assert status(fork, 200) == [{"parent": "retained via fork"}]
        assert status(live, 200) == [{"live": True}]
        final = snapshot()
        print(json.dumps({"stage": "fork-restart", "forkRestartQualified": True, "afterRestart": final}, indent=2), flush=True)
    except Exception:
        print(json.dumps({"stage": "fork-restart", "forkRestartQualified": False,
              "reason": "actual same-volume restart/readback failed; do not activate cleanup based on this baseline"}), flush=True)
        raise
    cmd("docker", "stop", container)
    print(json.dumps({
        "proof": "pinned-durable-streams-logical-expiry-without-physical-gc",
        "fixtureExpiredUnreferenced": count, "directExpiredHttp": 404,
        "unforkedRestartQualified": True, "forkRestartQualified": True,
        "physicalReclamationObserved": False,
    }, indent=2))
finally:
    if started:
        # Only the isolated container, never remove its files directly.
        subprocess.run(["docker", "rm", "-f", container], check=False, timeout=30, capture_output=True)
