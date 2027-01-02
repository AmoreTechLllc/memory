/**
 * Asks the fedify sidecar to read a remote thread again from its origin when someone opens it.
 *
 * The sidecar runs conversation backfill (FEP-7888 context collections, replies collections, the
 * inReplyTo chain) under one fetch budget, or reads the thread of a Bluesky post from the AppView, and
 * sends what it finds, with the origin's counts, back to Memory's webhooks. This only starts that: the thread is answered from Memory's own store now, and
 * the replies and counts it brings show on the next read. Never throws and never waits for the pass.
 */

const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''

/** One ask per thread per process in this window; the sidecar keeps its own longer cooldowns. */
const ASK_WINDOW_MS = 60_000
const MAX_TRACKED = 5_000
const lastAsked = new Map<string, number>()

const AT_POST = /^at:\/\/did:(?:plc|web):[a-zA-Z0-9._:%-]{1,2000}\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]{1,512}$/

function canBeReadAgain(uri: string): boolean {
  if (AT_POST.test(uri)) return true
  try {
    const url = new URL(uri)
    return url.protocol === 'https:' && !url.username && !url.password && uri.length <= 3072
  } catch {
    return false
  }
}

export function requestConversationRefresh(rootUri: string, now: number = Date.now()): boolean {
  const base = sidecarBaseUrl()
  const token = sidecarToken()
  if (!base || !token || !canBeReadAgain(rootUri)) return false
  const previous = lastAsked.get(rootUri)
  if (previous !== undefined && now - previous < ASK_WINDOW_MS) return false
  if (lastAsked.size >= MAX_TRACKED) {
    // Forget the oldest asks first (a Map keeps insertion order).
    for (const key of lastAsked.keys()) {
      lastAsked.delete(key)
      if (lastAsked.size < MAX_TRACKED / 2) break
    }
  }
  lastAsked.delete(rootUri)
  lastAsked.set(rootUri, now)
  void fetch(`${base}/internal/ap/conversation/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ postId: rootUri }),
    redirect: 'manual',
    signal: AbortSignal.timeout(5_000),
  })
    .then(async (response) => {
      await response.body?.cancel().catch(() => undefined)
      if (response.status !== 202) {
        console.warn('[ConversationRefresh] Sidecar did not start a refresh', { status: response.status })
      }
    })
    .catch((error: unknown) => {
      console.warn('[ConversationRefresh] Sidecar unreachable', { error: error instanceof Error ? error.message : String(error) })
    })
  return true
}

/**
 * Reads something of a thread that Memory has no copy of, such as a post removed for its age, until the sidecar's
 * reading brings it or the time is up. Only who asked first waits: a post that is gone everywhere holds up one read.
 */
export async function readOnceArrived<T>(
  rootUri: string, read: () => Promise<T | undefined>, { waitMs = 6_000, everyMs = 500 } = {},
): Promise<T | undefined> {
  if (!requestConversationRefresh(rootUri)) return undefined
  const until = Date.now() + waitMs
  while (Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, everyMs))
    const found = await read()
    if (found) return found
  }
  return undefined
}

/** Exported for tests. */
export function resetConversationRefreshAsks(): void {
  lastAsked.clear()
}
