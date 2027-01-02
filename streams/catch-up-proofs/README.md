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
