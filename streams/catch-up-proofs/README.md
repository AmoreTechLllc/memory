# Disposable catch-up comparison

The proof builds the actual Durable Streams Caddy plugin at `461b40267aabd644558f9b19dbb9507dd5f691cf` with Memory’s existing recovery and expiry patches. The other build adds a disposable experiment for ordinary catch-up on direct file streams. The experiment keeps the existing global lock, leaves fork and live reads on the incumbent path, and reads at most 128 messages or 256 KiB of framed data per page. A single valid frame larger than 256 KiB gets its own page. Neither build changes persisted framing.

The [comparison workflow](../../.github/workflows/durable-streams-catch-up-proof.yml) contains the exact build and run commands. It uses Go 1.25 and Bun 1.4.5. Both binaries bind only to loopback for this test, with separate temporary data and one synthetic token. The experiment is absent from the runtime Dockerfile and startup configuration.

## Workload and controls

- Seed 32,768 JSON frames and an independent binary fixture. Verify the full wire payload and every page boundary against the offsets calculated from the original frames. Test both page limits, the oversized-frame exception, and the end-of-stream header.
- Run 15 GETs per reader at six offsets from nearly the full backlog down to a single remaining message. Run 60 appends on a separate stream on the same store concurrently. Using distinct paths exposes coupling through the store-wide lock. Record response bytes and messages, client wall time, Go process-wide heap allocations and bytes, and Linux RSS sampled every 10 ms.
- Separately drain the entire history serially using the offsets returned by the server, so the two arms deliver identical work. The mixed comparison serves the same number of GETs at the same offsets, with very different payloads per GET. A single experiment request should be compared as time to one page.
- Through Memory’s actual new-posts read service, read the same source as two synthetic viewers. Verify their distinct filtered results and ETags, private cache headers, and progress after a page that has no eligible entries.
- Verify inherited and own fork offsets, true tail, unauthorized HTTP rejection, a stalled socket and cancellation, continued appends, and restart after a deliberately unread append acknowledgement and injected torn tail. Verify an actual expiry sweep drains a disposable generation while the expired parent’s live fork remains readable.

## Observed on the disposable runner

Four Go scheduler threads, Go 1.25.11, Bun 1.4.5. This matched sample includes both viewer-filter checks after the timed window. The eight-reader lane used 120 reads and 60 appends per arm. Percentiles are empirical and describe only these requests.

| Eight-reader lane | Pinned | Experiment |
| --- | ---: | ---: |
| Read p50 / p95 | 625 ms / 2,013 ms | 11.7 ms / 46.9 ms |
| Append p50 / p95 | 98.6 ms / 787 ms | 2.54 ms / 23.3 ms |
| Response body bytes | 1,128,607,089 | 5,383,417 |
| Response messages | 2,262,851 | 10,819 |
| Go heap bytes allocated | 2,758,987,688 | 22,989,448 |
| Go heap allocations | 4,553,741 | 52,300 |
| Sampled peak RSS | 249,159,680 B | 83,779,584 B |
| Full serial JSON history replay | 176 ms / 1 response | 979 ms / 256 responses |

A preceding matched HTTP run on the same workload measured read p95 2,098 ms → 34.9 ms, append p95 450 ms → 20.2 ms and full replay 379 ms → 618 ms. These are loopback observations with different request completion and payload patterns, and allocation totals are process-wide. Exact JSON and binary replay, the resumed end-of-history offset, application viewer isolation and the incumbent Go store suite passed.

## Limits and next release gate

Measure complete catch-up with realistic client round trips and simultaneous readers walking all pages, including short and highly skewed account and shared segments. Qualify a single bounded traversal across inherited and own fork generations, including delete/recreate while reading, if forks are to benefit. The global lock should stay in place until generation lifetime and unlink races are tested independently. Validate exact hosted workflows, production-shaped rates and real SDK resume behavior before considering a runtime patch. The slow-reader case checks an append before disconnect and replay from the original cursor. It does not establish end-to-end proxy behavior or network cancellation latency.

The lost-ack test observes one accepted write after restart and checks that recovery removed the torn tail. It does not retry a producer write or establish producer receipt crash atomicity. [Upstream receipt issue](https://github.com/durable-streams/durable-streams/issues/143).

## Full-history comparison

The same scoped workflow also builds the 512-message / 1 MiB experiment.
`full-replay-http.py` gives every reader the same 16,384 JSON frames and
requires complete byte-for-byte replay via the returned protocol cursors.
Each lane has three waves of eight or twelve readers and 40 independent
appends per wave. Twenty-four or thirty-six complete replays and 120 appends
contribute to each lane's empirical percentiles. The client adds half the
assigned 0, 5, or 20 ms delay before each GET and half after receiving it.
This models per-request wait on loopback without modeling bandwidth, packet
loss, proxy behavior, or external network variance. Appends use the same
unshaped loopback connection and a fixed 3 ms pause after each operation.
CPU and sampled RSS cover the Caddy process. Body-byte totals exclude
headers and include the JSON array delimiters introduced by paging.

The bounded arms share one budget across a nested fork's inherited and local
segments under the existing store-wide lock. The fixture reads before, at
and after both cut points, after an actual expiry reclamation sweep, and
after restart. It verifies source appends past each cut remain invisible to
the descendant, and checks exact framing of a binary frame larger than both
page limits. The workflow keeps the original slow-socket, viewer-filter and
torn-tail recovery checks. This evidence covers ordinary catch-up in the
disposable fixture. The ranged budget does not qualify generation changes
racing a multi-page client, production workloads, or producer-state crash
atomicity.

### Measured full-history replay

One local run used Go 1.25.11, four Go scheduler threads, and Bun 1.4.5.
Each reader received all 16,384 messages. The three caps took 1, 128 and
32 GETs per reader respectively. Latency entries are milliseconds.

| Arm | Readers | Added RTT | Replay p50 | Replay p95 | Append p95 | GETs | Body bytes | Caddy CPU seconds | Sampled peak RSS bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Full | 8 | 0 | 347.882 | 557.667 | 25.647 | 24 | 195,948,168 | 2.46 | 155,848,704 |
| Full | 8 | 5 | 297.865 | 407.646 | 63.53 | 24 | 195,948,168 | 1.94 | 155,316,224 |
| Full | 8 | 20 | 279.945 | 390.006 | 42.275 | 24 | 195,948,168 | 1.82 | 135,933,952 |
| Full | 12 | 20 | 536.596 | 1203.58 | 97.495 | 36 | 293,922,252 | 4.46 | 165,838,848 |
| 128 / 256 KiB | 8 | 0 | 1577.249 | 2039.962 | 37.164 | 3072 | 195,951,216 | 7.83 | 60,936,192 |
| 128 / 256 KiB | 8 | 5 | 2162.661 | 2478.894 | 13.184 | 3072 | 195,951,216 | 7.51 | 58,105,856 |
| 128 / 256 KiB | 8 | 20 | 4065.256 | 4137.615 | 13.315 | 3072 | 195,951,216 | 11.9 | 56,598,528 |
| 128 / 256 KiB | 12 | 20 | 4085.599 | 4386.775 | 31.191 | 4608 | 293,926,824 | 13.27 | 61,726,720 |
| 512 / 1 MiB | 8 | 0 | 443.931 | 489.255 | 24.51 | 768 | 195,948,912 | 3.01 | 61,931,520 |
| 512 / 1 MiB | 8 | 5 | 359.622 | 661.271 | 17.337 | 768 | 195,948,912 | 2.0 | 61,005,824 |
| 512 / 1 MiB | 8 | 20 | 788.412 | 856.846 | 5.04 | 768 | 195,948,912 | 2.15 | 58,208,256 |
| 512 / 1 MiB | 12 | 20 | 870.448 | 1000.179 | 15.087 | 1152 | 293,923,368 | 3.51 | 60,833,792 |

At eight readers and 20 ms, 512-frame pages lowered append p95 and peak RSS
while complete replay p95 rose from 390 to 857 ms. At twelve readers and
20 ms, the 512-frame arm finished at 1,000 ms p95 compared with 1,204 ms
for the full-response arm, with 61 MB sampled peak RSS versus 166 MB.
The smaller cap used more CPU and increased complete replay p95 across
these lanes. This single runner comparison is sensitive to concurrency
and additional request delay. A production choice needs matched
workloads with real network behavior and independent repetitions.
