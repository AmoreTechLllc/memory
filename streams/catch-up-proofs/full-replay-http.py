"""Matched full-history comparison on isolated pinned Caddy HTTP servers."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
import argparse
import json
import os
import runpy
import subprocess
import tempfile
import threading
import time

fixture = runpy.run_path(str(Path(__file__).with_name("catch-up-http.py")))
BASE, JSON, BINARY = (fixture[name] for name in ("BASE", "JSON", "BINARY"))
server, connection, exchange, append, replay = (
    fixture[name] for name in ("server", "connection", "exchange", "append", "replay")
)
request, json_bytes, position, rss, summary, write_values = (
    fixture[name] for name in ("request", "json_bytes", "position", "rss", "summary", "write_values")
)
HISTORY = 16384
WAVES = 3
MATRIX = ((8, 0), (8, 5), (8, 20), (12, 20))
CAPS = {"full": (0, 0), "small": (128, 256 * 1024), "large": (512, 1024 * 1024)}


def cpu_seconds(pid):
    stat = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(stat[11]) + int(stat[12])) / os.sysconf("SC_CLK_TCK")


def complete_lane(port, process, arm, values, offsets, readers, rtt_ms, path):
    message_cap, byte_cap = CAPS[arm]
    finished = threading.Event()
    samples = [rss(process.pid)]
    cpu_start = cpu_seconds(process.pid)

    def sample():
        while not finished.wait(.01):
            samples.append(rss(process.pid))

    def read(barrier):
        with connection(port) as client:
            traffic = {"bytes": 0}
            barrier.wait(timeout=20)
            start = time.perf_counter()
            pages = replay(client, path, values, offsets, JSON, arm != "full",
                           message_cap=message_cap, byte_cap=byte_cap,
                           rtt=rtt_ms / 1000, traffic=traffic)
            return (time.perf_counter() - start) * 1000, pages, traffic["bytes"]

    def write(barrier):
        with connection(port) as client:
            barrier.wait(timeout=20)
            latencies = []
            for i in range(40):
                start = time.perf_counter()
                append(client, BASE + "append-replay", json_bytes([i]))
                latencies.append((time.perf_counter() - start) * 1000)
                time.sleep(.003)
            return latencies

    read_results, write_results = [], []
    monitor = threading.Thread(target=sample)
    monitor.start()
    wall_start = time.perf_counter()
    try:
        with ThreadPoolExecutor(readers + 1) as pool:
            for _ in range(WAVES):
                barrier = threading.Barrier(readers + 1)
                tasks = [pool.submit(read, barrier) for _ in range(readers)]
                writing = pool.submit(write, barrier)
                read_results.extend(task.result() for task in tasks)
                write_results.extend(writing.result())
    finally:
        finished.set()
        monitor.join()
    assert len(read_results) == readers * WAVES
    assert len(write_results) == 40 * WAVES
    return {
        "arm": arm, "history": path, "readers": readers, "rttMs": rtt_ms,
        "fullReplay": summary([result[0] for result in read_results]),
        "append": summary(write_results),
        "requests": sum(result[1] for result in read_results),
        "bodyBytes": sum(result[2] for result in read_results),
        "messages": len(values) * len(read_results),
        "serverCpuSec": round(cpu_seconds(process.pid) - cpu_start, 3),
        "serverPeakRss": max(samples),
        "wallSec": round(time.perf_counter() - wall_start, 3),
    }


def framed_offsets(values):
    offsets = [0]
    for value in values:
        offsets.append(offsets[-1] + len(value) + 4)
    return offsets


def append_frames(client, path, values, base):
    offsets = framed_offsets(values)
    for i in range(0, len(values), 128):
        batch = values[i:i + 128]
        allowed = position(base + offsets[i + len(batch)])
        assert append(client, path, b"[" + b",".join(batch) + b"]") == allowed


def check_forks(binary, config, root, arm, values):
    parent, child, grandchild = (BASE + path for path in ("source", "child", "grandchild"))
    cut, second = 701, 1301
    message_cap, byte_cap = CAPS[arm]
    fork_values = values[:cut] + values[2000:2000 + second - cut] + values[3000:3555]
    offsets = framed_offsets(fork_values)

    def verify(port):
        with connection(port) as client:
            for start in (0, cut - 1, cut, second - 1, second, len(fork_values)):
                replay(client, grandchild, fork_values, offsets, JSON, arm != "full",
                       start, message_cap=message_cap, byte_cap=byte_cap)

    with server(binary, config, root) as (port, _):
        now = datetime.now(timezone.utc)
        expires = (now + timedelta(seconds=9)).isoformat()
        keep = (now + timedelta(minutes=7)).isoformat()
        with connection(port) as client:
            for name in (parent, BASE + "expire-leaf"):
                assert exchange(client, "PUT", name, b'[null]' if name.endswith("leaf") else None,
                                headers={"Stream-Expires-At": expires})[0] == 201
            append_frames(client, parent, values[:1000], 0)
            for name, source, boundary, written in (
                (child, parent, cut, values[2000:2800]),
                (grandchild, child, second, values[3000:3555]),
            ):
                assert exchange(client, "PUT", name, headers={
                    "Stream-Forked-From": source, "Stream-Fork-Offset": position(offsets[boundary]),
                    "Stream-Expires-At": keep,
                })[0] == 201
                append_frames(client, name, written, offsets[boundary])
        verify(port)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            logs = (root / "caddy.log").read_text().splitlines()
            drained = any(entry.get("durable_counters", {}).get("drained", 0) >= 1
                          for entry in (json.loads(line) for line in logs if line.startswith("{")))
            if drained and request(port, "GET", parent)[0] in (404, 410):
                break
            time.sleep(.25)
        else:
            raise AssertionError("no expired source and drained fixture generation observed")
        verify(port)
    with server(binary, config, root) as (port, _):
        assert request(port, "GET", grandchild, authorized=False)[0] == 401
        assert request(port, "GET", parent)[0] in (404, 410)
        verify(port)
    print(json.dumps({"arm": arm, "forkReplay": True, "visibleFrames": len(fork_values),
                      "forkBoundaries": [cut, second], "afterGcAndRestart": True}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("full", "small", "large", "caddyfile"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if os.environ.get("PAPEL_STREAM_CATCH_UP_PROOF") != "confirmed":
        parser.error("requires a confirmed disposable run")
    values = [json_bytes({"id": i, "text": "é" + "x" * 470}) for i in range(HISTORY)]
    binary_values = [b"a" * 150_000, b"b" * 150_000, b"c" * 1_100_000, b"\x00\xff"]
    with tempfile.TemporaryDirectory(prefix="papel-full-replay-") as work:
        for arm, (message_cap, byte_cap) in CAPS.items():
            binary = getattr(args, arm).resolve(strict=True)
            root = Path(work) / arm
            root.mkdir()
            with server(binary, args.caddyfile, root) as (port, process):
                path = BASE + "complete-history"
                offsets = write_values(port, path, values, JSON)
                assert request(port, "PUT", BASE + "append-replay")[0] == 201
                for readers, rtt in MATRIX:
                    observation = complete_lane(port, process, arm, values, offsets, readers, rtt, path)
                    print(json.dumps(observation), flush=True)
                binary_offsets = write_values(port, BASE + "binary", binary_values, BINARY)
                with connection(port) as client:
                    pages = replay(client, BASE + "binary", binary_values, binary_offsets,
                                   BINARY, arm != "full", message_cap=message_cap, byte_cap=byte_cap)
                    assert pages == {"full": 1, "small": 4, "large": 3}[arm]
                subprocess.run(["bun", str(Path(__file__).with_name("viewer-filter.ts")), str(port),
                                "experiment" if arm == "small" else "baseline"], check=True, timeout=15)
            fork_root = root / "fork-proof"
            fork_root.mkdir()
            check_forks(binary, args.caddyfile, fork_root, arm, values)


if __name__ == "__main__":
    main()
