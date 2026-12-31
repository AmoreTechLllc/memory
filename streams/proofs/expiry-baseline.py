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
    raise AssertionError("disposable server not healthy")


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
        "-v", f"{volume}:/data", "-e", f"DURABLE_STREAMS_TOKEN={token}", "durable-streams-expiry-proof")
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
    assert request("PUT", parent, [{"parent": "retained via fork"}],
                   {"Stream-Expires-At": instant(deadline)})[0] == 201
    assert request("PUT", fork, headers={"Stream-Forked-From": parent,
                   "Stream-Expires-At": instant(retained_until)})[0] == 201
    assert request("PUT", live, [{"live": True}], {"Stream-Expires-At": instant(retained_until)})[0] == 201
    assert time.time() < deadline - 2
    assert status(expired_paths[0], 200)[0]["fixture"] == 0
    assert status(fork, 200) == [{"parent": "retained via fork"}]
    before = snapshot()
    assert before["directories"] == count + 3
    assert before["segmentBytes"] > count * 131072
    time.sleep(max(0, deadline - time.time()) + 2)
    for path in expired_paths:
        status(path, 404)
    status(parent, 404)
    assert request("POST", expired_paths[0], [{"must": "not append"}])[0] == 404
    assert status(live, 200) == [{"live": True}]
    assert status(fork, 200) == [{"parent": "retained via fork"}]
    after_logical_expiry = snapshot()
    # The code has no active cleanup interval. Read, then wait long enough for
    # a hypothetical 60 s maintenance pass. We never recreate/delete a path.
    time.sleep(65)
    after_wait = snapshot()
    assert after_logical_expiry["segmentBytes"] == before["segmentBytes"]
    assert after_wait["directories"] == before["directories"]
    assert after_wait["segmentBytes"] == before["segmentBytes"]
    # A process crash before any physical sweep, followed by the same-volume
    # restart, must not be mistaken for garbage reclamation.
    cmd("docker", "kill", container)
    cmd("docker", "start", container)
    ready()
    for path in expired_paths:
        status(path, 404)
    status(parent, 404)
    assert status(live, 200) == [{"live": True}]
    assert status(fork, 200) == [{"parent": "retained via fork"}]
    after_restart = snapshot()
    assert after_restart["directories"] == before["directories"]
    assert after_restart["segmentBytes"] == before["segmentBytes"]
    cmd("docker", "stop", container)
    # Offline bbolt READ ONLY: no database vacuum, compaction, delete or repair.
    meta = json.loads(cmd("sudo", "env", "CI=true", str(inspector), str(volume / "metadata" / "metadata.db")))
    assert meta["entries"] == count + 3
    assert meta["expired"] == count + 1
    assert meta["expiredUnreferenced"] == count
    assert meta["forkParents"] == 1 and meta["forkLinks"] == 1
    print(json.dumps({
        "proof": "pinned-durable-streams-logical-expiry-without-physical-gc",
        "fixtureExpiredUnreferenced": count,
        "directExpiredHttp": 404,
        "forkAndLiveReadable": True,
        "before": before,
        "afterLogicalExpiry": after_logical_expiry,
        "after65s": after_wait,
        "afterAbruptRestart": after_restart,
        "offlineMetadata": meta,
        "physicalReclamationObserved": False,
    }, indent=2))
finally:
    if started:
        # Only the isolated container, never remove its files directly.
        subprocess.run(["docker", "rm", "-f", container], check=False, timeout=30, capture_output=True)
