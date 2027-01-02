"""Compare two disposable pinned Caddy binaries using protocol HTTP only."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import http.client
import json
import math
import os
from pathlib import Path
import socket
import statistics
import struct
import subprocess
import tempfile
import threading
import time

TOKEN = "disposable-catch-up-token"
JSON = "application/json"
BINARY = "application/octet-stream"
BASE = "/v1/stream/"
COUNT = 32768
BYTE_CAP = 256 * 1024
MESSAGE_CAP = 128


def request(port, method, path, body=None, content_type=JSON, headers=None, authorized=True):
    with connection(port) as client:
        return exchange(client, method, path, body, content_type, headers, authorized)


@contextmanager
def connection(port):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        yield client
    finally:
        client.close()


def exchange(client, method, path, body=None, content_type=JSON, headers=None, authorized=True):
    sent = {"Content-Type": content_type}
    if authorized:
        sent["Authorization"] = f"Bearer {TOKEN}"
    sent.update(headers or {})
    client.request(method, path, body, sent)
    with client.getresponse() as response:
        return response.status, dict((k.lower(), v) for k, v in response.getheaders()), response.read()


def json_bytes(value):
    return json.dumps(value, separators=(",", ":")).encode()


def position(byte):
    return f"{0:016d}_{byte:016d}"


@contextmanager
def server(binary, caddyfile, root):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    config = root / "Caddyfile"
    text = caddyfile.read_text()
    site = ':{$PORT:4437} {'
    assert text.count(site) == 1 and text.endswith("}\n")
    prefix, body = text[:-2].split(site)
    # Preserve the application Caddyfile's handlers in order. Insert
    # metrics inside the loopback-only route before the fallback.
    end = "\trespond 401"
    assert body.count(end) == 1
    body = body.replace(end, "\tmetrics @proofMetrics\n" + end)
    patched = prefix + site + "\n\tbind 127.0.0.1\n\t@proofMetrics path /proof-metrics\n\troute {" + body + "\t}\n}\n"
    config.write_text(patched)
    with (root / "caddy.log").open("ab") as log:
        env = {**os.environ, "PORT": str(port), "DURABLE_STREAMS_TOKEN": TOKEN,
               "DATA_DIR": str(root / "data"), "XDG_DATA_HOME": str(root / "xdg"),
               "XDG_CONFIG_HOME": str(root / "xdg"), "GOMAXPROCS": "4",
               "PAPEL_STREAM_ABSOLUTE_EXPIRY_GC": "true",
               "PAPEL_STREAM_ABSOLUTE_EXPIRY_GC_INTERVAL_SECONDS": "5"}
        with subprocess.Popen([binary, "run", "--config", config], env=env, stdout=log, stderr=log) as process:
            try:
                for _ in range(150):
                    if process.poll() is not None:
                        raise RuntimeError((root / "caddy.log").read_text()[-3000:])
                    try:
                        if request(port, "GET", "/health", authorized=False)[0] == 200:
                            break
                    except OSError:
                        pass
                    time.sleep(.05)
                else:
                    raise RuntimeError((root / "caddy.log").read_text()[-3000:])
                yield port, process
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=10)


def append(client, path, data, content_type=JSON, headers=None):
    code, got, _ = exchange(client, "POST", path, data, content_type, headers)
    assert code == 204, (path, code)
    return got["stream-next-offset"]


def page(client, path, offset, content_type=JSON):
    code, headers, body = exchange(client, "GET", path + "?offset=" + offset, content_type=content_type)
    assert code == 200, (path, offset, code, body[:100])
    return headers, body


def replay(client, path, values, offsets, content_type, bounded, start=0, *,
           message_cap=MESSAGE_CAP, byte_cap=BYTE_CAP, rtt=0, traffic=None):
    seen = start
    pages = 0
    while True:
        previous = seen
        if rtt:
            time.sleep(rtt / 2)
        headers, body = page(client, path, position(offsets[seen]), content_type)
        if rtt:
            time.sleep(rtt / 2)
        if traffic is not None:
            traffic["bytes"] += len(body)
        tail = headers.get("stream-up-to-date") == "true"
        # Check exact wire framing, using the next-offset as an independent
        # lookup into the fixture's committed physical frame boundaries.
        next_byte = int(headers["stream-next-offset"].split("_")[1])
        while seen < len(values) and offsets[seen] < next_byte:
            seen += 1
        assert offsets[seen] == next_byte
        assert headers["stream-next-offset"] == position(offsets[seen])
        selected = values[previous:seen]
        expected = b"[" + b",".join(selected) + b"]" if content_type == JSON else b"".join(selected)
        assert body == expected
        assert tail == (seen == len(values))
        if bounded:
            assert seen - previous <= message_cap
            assert offsets[seen] - offsets[previous] <= byte_cap or seen - previous == 1
        pages += 1
        if tail:
            return pages
        assert seen > previous
        assert pages <= len(values)


def metrics(port):
    code, _, body = request(port, "GET", "/proof-metrics", authorized=False)
    assert code == 200, (code, body[:100])
    out = {}
    for line in body.decode().splitlines():
        for key in ("go_memstats_alloc_bytes_total", "go_memstats_mallocs_total", "go_memstats_heap_alloc_bytes"):
            if line.startswith(key + " "):
                out[key] = int(float(line.split()[1]))
    assert len(out) == 3, out
    return out


def rss(pid):
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1]) * 1024
    raise AssertionError("process RSS missing")


def summary(samples):
    ordered = sorted(samples)
    return {"n": len(ordered), "p50_ms": round(statistics.median(ordered), 3),
            "p95_ms": round(ordered[math.ceil(.95 * len(ordered)) - 1], 3),
            "max_ms": round(ordered[-1], 3)}


def mixed(port, process, offsets, bounded, count_readers):
    starts = [0, COUNT // 64, COUNT // 8, COUNT // 2, COUNT - 16, COUNT - 1]
    barrier = threading.Barrier(count_readers + 2)
    after = threading.Event()
    sampled = [rss(process.pid)]
    before = metrics(port)
    errors = []

    def read(n):
        with connection(port) as client:
            barrier.wait(timeout=15)
            samples = []
            for i in range(15):
                start = starts[(n + i) % len(starts)]
                tick = time.perf_counter()
                headers, body = page(client, BASE + "history", position(offsets[start]))
                elapsed = (time.perf_counter() - tick) * 1000
                messages = json.loads(body)
                expected = min(COUNT - start, MESSAGE_CAP) if bounded else COUNT - start
                assert len(messages) == expected
                assert messages[0]["id"] == start and messages[-1]["id"] == start + expected - 1
                assert headers["stream-next-offset"] == position(offsets[start + expected])
                assert (headers.get("stream-up-to-date") == "true") == (start + expected == COUNT)
                samples.append((start, elapsed, len(body), expected))
            return samples

    def write():
        with connection(port) as client:
            barrier.wait(timeout=15)
            samples = []
            for i in range(60):
                tick = time.perf_counter()
                append(client, BASE + "append-timing", json_bytes([i]))
                samples.append((time.perf_counter() - tick) * 1000)
                time.sleep(.002)
            return samples

    def sample():
        try:
            while not after.wait(.01):
                sampled.append(rss(process.pid))
        except OSError as exc:
            errors.append(str(exc))

    monitor = threading.Thread(target=sample)
    monitor.start()
    try:
        with ThreadPoolExecutor(max_workers=count_readers + 1) as pool:
            readers = [pool.submit(read, i) for i in range(count_readers)]
            writer = pool.submit(write)
            tick = time.perf_counter()
            barrier.wait(timeout=15)
            reads = [row for future in readers for row in future.result()]
            writes = writer.result()
            wall = time.perf_counter() - tick
    finally:
        after.set()
        monitor.join()
    end = metrics(port)
    assert not errors, errors
    return {"readers": count_readers, "wall_s": round(wall, 3),
            "reads": summary([row[1] for row in reads]), "appends": summary(writes),
            "readBytes": sum(row[2] for row in reads), "readMessages": sum(row[3] for row in reads),
            "groups": {str(start): summary([row[1] for row in reads if row[0] == start]) for start in starts},
            "rssStart": sampled[0], "rssPeakSampled": max(sampled), "rssEnd": rss(process.pid),
            "heapBytesAllocated": end["go_memstats_alloc_bytes_total"] - before["go_memstats_alloc_bytes_total"],
            "heapAllocations": end["go_memstats_mallocs_total"] - before["go_memstats_mallocs_total"]}


def write_values(port, path, values, content_type):
    offsets = [0]
    for value in values:
        offsets.append(offsets[-1] + 4 + len(value))
    with connection(port) as client:
        assert exchange(client, "PUT", path, content_type=content_type)[0] == 201
        batch_size = 256 if content_type == JSON else 1
        for index in range(0, len(values), batch_size):
            batch = values[index:index + batch_size]
            body = b"[" + b",".join(batch) + b"]" if content_type == JSON else batch[0]
            assert append(client, path, body, content_type) == position(offsets[index + len(batch)])
    return offsets


def lose_ack(port, path, value):
    # Send one normal append and close before reading its acknowledgement.
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        client.request("POST", path, json_bytes([value]),
                       {"Content-Type": JSON, "Authorization": f"Bearer {TOKEN}"})
    finally:
        client.close()


def exercise(binary, caddyfile, root, bounded):
    values = [json_bytes({"id": i, "text": "é" + "x" * 470}) for i in range(COUNT)]
    binary_values = [bytes(range(256)) * 130, b"y" * 270_000, b"z" * 105_000, b"w" * 210_000, b"\x00\xff"]
    with server(binary, caddyfile, root) as (port, process):
        assert request(port, "GET", BASE + "history", authorized=False)[0] == 401
        offsets = write_values(port, BASE + "history", values, JSON)
        binary_offsets = write_values(port, BASE + "bytes", binary_values, BINARY)
        assert request(port, "PUT", BASE + "append-timing")[0] == 201
        assert request(port, "PUT", BASE + "ack")[0] == 201
        assert request(port, "PUT", BASE + "fork",
                       headers={"Stream-Forked-From": BASE + "history",
                                "Stream-Fork-Offset": position(offsets[2])})[0] == 201
        own = json_bytes({"id": "own"})
        with connection(port) as client:
            own_tail = append(client, BASE + "fork", b"[" + own + b"]")
            assert own_tail == position(offsets[2] + len(own) + 4)
            assert replay(client, BASE + "fork", values[:2] + [own],
                          offsets[:3] + [offsets[2] + len(own) + 4], JSON, False) == 1
            assert replay(client, BASE + "fork", values[:2] + [own],
                          offsets[:3] + [offsets[2] + len(own) + 4], JSON, False, 2) == 1

        results = [mixed(port, process, offsets, bounded, readers) for readers in (1, 8)]
        with connection(port) as client:
            tick = time.perf_counter()
            history_pages = replay(client, BASE + "history", values, offsets, JSON, bounded)
            replay_ms = (time.perf_counter() - tick) * 1000
            assert history_pages == (256 if bounded else 1)
            assert replay(client, BASE + "history", values, offsets, JSON, bounded, COUNT) == 1
            byte_pages = replay(client, BASE + "bytes", binary_values, binary_offsets, BINARY, bounded)
            assert byte_pages == (4 if bounded else 1)
            now, now_body = page(client, BASE + "history", "now")
            assert now_body == b"[]" and now["stream-next-offset"] == position(offsets[-1])
            assert now["stream-up-to-date"] == "true"

        # Stall a TCP reader after sending a catch-up request, then cancel.
        with socket.create_connection(("127.0.0.1", port), timeout=5) as slow:
            slow.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
            slow.sendall((f"GET {BASE}history?offset=-1 HTTP/1.1\r\nHost: localhost\r\n"
                          f"Authorization: Bearer {TOKEN}\r\n\r\n").encode())
            assert slow.recv(64).startswith(b"HTTP/1.1 200")
            tick = time.perf_counter()
            with connection(port) as client:
                append(client, BASE + "append-timing", b'["during-slow-reader"]')
            slow_append_ms = (time.perf_counter() - tick) * 1000
        with connection(port) as client:
            headers, body = page(client, BASE + "history", "-1")
            assert json.loads(body)[0] == json.loads(values[0])
            assert headers["stream-next-offset"] == position(offsets[MESSAGE_CAP if bounded else COUNT])

        subprocess.run(
            ["bun", str(Path(__file__).with_name("viewer-filter.ts")), str(port),
             "experiment" if bounded else "baseline"],
            check=True, timeout=15,
        )
        lose_ack(port, BASE + "ack", "lost-ack")
        with connection(port) as client:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                ack_head, ack_body = page(client, BASE + "ack", "-1")
                if ack_body == b'["lost-ack"]':
                    break
                time.sleep(.03)
            else:
                raise AssertionError("lost ACK append did not reach the synthetic store")
        # Keep a parent generation readable through its fork after the
        # absolute-expiry worker processes it.
        deadline = datetime.now(timezone.utc) + timedelta(seconds=8)
        expires = deadline.isoformat().replace("+00:00", "Z")
        assert request(port, "PUT", BASE + "expiring", b'["retained"]',
                       headers={"Stream-Expires-At": expires})[0] == 201
        assert request(port, "PUT", BASE + "expiring-leaf", b'[null]',
                       headers={"Stream-Expires-At": expires})[0] == 201
        assert request(port, "PUT", BASE + "expiry-fork",
                       headers={"Stream-Forked-From": BASE + "expiring",
                                "Stream-Expires-At": (deadline + timedelta(minutes=2)).isoformat()})[0] == 201
        until = time.monotonic() + 20
        while time.monotonic() < until:
            if (request(port, "GET", BASE + "expiring")[0] == 404
                    and any(row.get("msg") == "absolute expiry reclamation"
                            and row.get("durable_counters", {}).get("drained", 0) >= 1
                            for row in (json.loads(line) for line in (root / "caddy.log").read_text().splitlines()
                                        if line.startswith("{")))):
                break
            time.sleep(.25)
        else:
            raise AssertionError("synthetic parent did not expire")

    # Append incomplete bytes beyond one committed frame on this isolated
    # fixture, while the first Caddy process is stopped.
    matches = [p for p in (root / "data" / "streams").glob("*/data.seg")
               if p.stat().st_size == len(b'"lost-ack"') + 4 and p.read_bytes()[4:] == b'"lost-ack"']
    assert len(matches) == 1
    with matches[0].open("ab") as file:
        file.write(struct.pack(">I", 64) + b"torn")
    with server(binary, caddyfile, root) as (port, _), connection(port) as client:
        recovered_head, recovered_body = page(client, BASE + "ack", "-1")
        assert recovered_head["stream-next-offset"] == ack_head["stream-next-offset"]
        assert recovered_body == ack_body
        assert matches[0].stat().st_size == len(b'"lost-ack"') + 4
        assert replay(client, BASE + "history", values, offsets, JSON, bounded, COUNT - 200) == (2 if bounded else 1)
        assert page(client, BASE + "expiry-fork", "-1")[1] == b'["retained"]'

    return {"arm": "experiment" if bounded else "pinned-baseline", "mixed": results,
            "historyPages": history_pages, "historyReplayMs": round(replay_ms, 3), "binaryPages": byte_pages,
            "physicalHistoryBytes": offsets[-1], "historyMessages": len(values),
            "appendDuringSlowReaderMs": round(slow_append_ms, 3),
            "restartedTornTailWithLostAck": True, "expiredParentForkStillReadable": True,
            "memoryPrivateFilteredPageReplay": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("experiment", type=Path)
    parser.add_argument("caddyfile", type=Path)
    args = parser.parse_args()
    if os.environ.get("PAPEL_STREAM_CATCH_UP_PROOF") != "confirmed":
        parser.error("requires a confirmed disposable run")
    with tempfile.TemporaryDirectory(prefix="papel-stream-catch-up-") as work:
        for binary, bounded in ((args.baseline, False), (args.experiment, True)):
            root = Path(work) / ("experiment" if bounded else "baseline")
            root.mkdir()
            print(json.dumps(exercise(binary.resolve(strict=True), args.caddyfile, root, bounded)), flush=True)


if __name__ == "__main__":
    main()
