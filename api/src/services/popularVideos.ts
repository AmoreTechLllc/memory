// Which videos Clips shows whatever their length: those among the posts popular on either network, and the popular
// PeerTube videos the sidecar took in. The same for everyone, and kept a few minutes.
import { discoveryRequest } from './Discovery'
import { popularPosts } from './Explore'

const KEPT_MS = 5 * 60_000
/** A page doesn't wait longer for them: without them it has the short videos. */
const WAIT_MS = 2_500
const MOST = 150

let kept: { uris: string[], at: number } | null = null
let reading: Promise<string[]> | null = null

const isAddress = (value: unknown): value is string => typeof value === 'string' && value.length <= 2048 && /^https:\/\//.test(value)

async function read(): Promise<string[]> {
  const [posts, videos] = await Promise.allSettled([
    popularPosts().then(found => found.map(({ uri }) => uri)),
    discoveryRequest<{ videos?: unknown }>('clip-videos', { limit: 100 }, 10_000)
      .then(({ videos }) => (Array.isArray(videos) ? videos : []).map(video => video?.uri).filter(isAddress)),
  ])
  const failed = [posts, videos].filter(answer => answer.status === 'rejected').length
  if (failed) console.warn('[clips] popular videos incomplete')
  const uris = [...new Set([posts, videos].flatMap(answer => (answer.status === 'fulfilled' ? answer.value : [])))].slice(0, MOST)
  // When neither answered, the last list stays, and both are asked again after a while.
  kept = { uris: failed === 2 ? kept?.uris ?? [] : uris, at: Date.now() }
  return kept.uris
}

export async function popularVideoUris(waitMs = WAIT_MS): Promise<string[]> {
  if (kept && Date.now() - kept.at < KEPT_MS) return kept.uris
  reading ??= read().finally(() => { reading = null })
  if (kept) return kept.uris
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<string[]>(resolve => { timer = setTimeout(resolve, waitMs, []) })
  return Promise.race([reading, late]).finally(() => clearTimeout(timer))
}

export function forgetPopularVideosForTests() {
  kept = null
  reading = null
}
