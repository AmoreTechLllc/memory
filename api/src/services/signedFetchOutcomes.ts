/**
 * What became of the reads `signedFetch` makes, per server: a count of each outcome, logged every 15 minutes while
 * there are any. Only host names and counts are kept: never an address, an account or who was asking.
 *
 * Each log entry is one line of JSON, because the log keeps every line as an entry of its own.
 */
export type ReadOutcome =
  | 'ok'
  /** Answered by the sidecar from its short-lived copy: the server wasn't contacted. */
  | 'cached'
  /** 404 or 410: the server answered, and the account or post isn't there. */
  | 'gone'
  /** 401 or 403 from the server itself. */
  | 'refused'
  /** 429 from the server itself. */
  | 'limited'
  /** Any other status from the server that isn't a document. */
  | 'error'
  | 'timeout'
  | 'unreachable'
  /** An answer that can't be used: not JSON, too large, too many redirects or for another address. */
  | 'unusable'
  /** Our own rules stopped it: a domain block, a policy or an unsafe address. */
  | 'blocked_here'
  | 'limited_here'
  /** Our own fault: the sidecar couldn't sign or answered with something unexpected. */
  | 'failed_here'

const EVERY_MS = 15 * 60_000
const MAX_HOSTS = 2_000
/** Keeps a line well under the log's size limit. */
const HOSTS_PER_LINE = 50
/** Where servers past the limit are counted together. */
const OTHERS = '(others)'

type Counts = Partial<Record<ReadOutcome, number>>
let hosts = new Map<string, Counts>()
/** Reads that went out unsigned because the sidecar couldn't be asked. They are counted by outcome as well. */
let unsigned = 0
let timer: ReturnType<typeof setTimeout> | null = null

/** What the sidecar's answer says about the server. `remoteStatus` is missing from an older sidecar. */
export function outcomeOf(status: number, reason: string, remoteStatus?: number): ReadOutcome {
  switch (reason) {
    case 'remote-status': return outcomeOfStatus(remoteStatus ?? status)
    case 'timeout': return 'timeout'
    case 'network': return 'unreachable'
    case 'domain-blocked':
    case 'policy':
    case 'unsafe-target': return 'blocked_here'
    case 'rate-limited': return 'limited_here'
    case 'unsupported-type':
    case 'too-large':
    case 'too-many-redirects':
    case 'insecure-redirect':
    case 'invalid-json':
    case 'invalid-rdf':
    case 'origin-mismatch':
    case 'too-many-authors': return 'unusable'
    default: return 'failed_here'
  }
}

export function outcomeOfStatus(status: number): ReadOutcome {
  if (status >= 200 && status < 300) return 'ok'
  if (status === 401 || status === 403) return 'refused'
  if (status === 404 || status === 410) return 'gone'
  if (status === 429) return 'limited'
  return 'error'
}

export function recordRead(url: string, outcome: ReadOutcome, signed = true): void {
  let host = new URL(url).host
  if (!hosts.has(host) && hosts.size >= MAX_HOSTS) host = OTHERS
  const counts = hosts.get(host) ?? {}
  counts[outcome] = (counts[outcome] ?? 0) + 1
  hosts.set(host, counts)
  if (!signed) unsigned += 1
  if (!timer) {
    timer = setTimeout(logOutcomes, EVERY_MS)
    timer.unref?.()
  }
}

/** Logs the counts and starts again: first the totals, then each server, those with failures first. */
export function logOutcomes(): void {
  if (timer) clearTimeout(timer)
  timer = null
  if (!hosts.size) return
  const taken = hosts
  const totals: Counts = {}
  for (const counts of taken.values()) {
    for (const [outcome, count] of Object.entries(counts) as [ReadOutcome, number][]) {
      totals[outcome] = (totals[outcome] ?? 0) + count
    }
  }
  console.log(`[signedFetch] reads ${JSON.stringify({ servers: taken.size, unsigned, ...totals })}`)
  hosts = new Map()
  unsigned = 0
  const failures = (counts: Counts) => Object.entries(counts)
    .reduce((sum, [outcome, count]) => outcome === 'ok' || outcome === 'cached' || outcome === 'gone' ? sum : sum + count, 0)
  const sorted = [...taken].sort((a, b) => failures(b[1]) - failures(a[1]))
  for (let at = 0; at < sorted.length; at += HOSTS_PER_LINE) {
    console.log(`[signedFetch] servers ${JSON.stringify(Object.fromEntries(sorted.slice(at, at + HOSTS_PER_LINE)))}`)
  }
}
