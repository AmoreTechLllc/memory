import Elysia, { t } from 'elysia'
import { atprotoAddresses } from '../services/bridgedCopies'
import { perMinute } from '../services/Explore'
import { accountOf } from '../services/PodStories'
import { feedServerDid, feedServerUrl, publishedFeed, publishedFeedUris } from '../services/publishedFeeds'
import { buildBalancedFeed, decodeFeedCursor, dedupeFeedRows, encodeFeedCursor, isBeforeFeedCursor, queryFeedCandidates } from './atBridge'
import { readFeedPosts } from './ownFeeds'
import setupPlugin from './setup'

/**
 * Memory as an ATProto feed server. Any ATProto app reads a feed by asking the server its record names for a skeleton:
 * a list of { post: at:// address }, which the app fills in itself. These feeds are answered for:
 *
 *  - those people made here and published (services/publishedFeeds.ts). In Paper such a feed has posts of both networks
 *    (GET /feeds/posts); another app can only show those on ATProto, bridged ones included.
 *  - *:memory-unified (balanced), *:memory-following and *:memory-latest (newest first): everything Memory has.
 *
 * Nobody signs in here, so a page is the same for everyone and is kept for a minute, unless the feed is changed or withdrawn meanwhile.
 */
const GENERAL = new Set(['memory-unified', 'memory-following', 'memory-latest'])
const KEPT_MS = 60_000
/** A page about which more is known in a moment is kept only this long. */
const UNSETTLED_MS = 10_000
const MAX_KEPT = 500
/** Pages worked out a minute for one feed, so that a busy one doesn't close the others; those kept don't count. */
const mayWorkOut = perMinute(60)
/** While there are too many, a page is given as it last was, up to this old. */
const STALE_MS = 10 * 60_000
/** How often a page without enough ATProto posts is filled up further. */
const MOST_PAGES = 3

type Skeleton = { feed: { post: string }[], cursor?: string }
/** `settled`: false when more is known in a moment, such as what a word means there. */
type Worked = Skeleton & { settled?: boolean }
const kept = new Map<string, { at: number, page: Promise<Worked | null> }>()
/** A reader without an account: no blocks, filters or settings of their own. */
const NOBODY = { userId: 0, token: '', endpoint: '' }

/** What other apps can open: posts of Bluesky's kind, not an article's record or a community's. */
const BLUESKY_POST = /^at:\/\/[^/]+\/app\.bsky\.feed\.post\//
/** The posts by their address on ATProto: that of one shown by its fediverse address is looked up, and one that isn't there is left out. */
async function onAtproto(posts: readonly { atUri?: string | null, objectUri?: string | null }[]): Promise<string[]> {
  const known = await atprotoAddresses(posts.flatMap(({ atUri, objectUri }) => !atUri && objectUri ? [objectUri] : []))
  return posts.flatMap(({ atUri, objectUri }) => {
    const address = atUri ?? known.get(objectUri ?? '') ?? ''
    return BLUESKY_POST.test(address) ? [address] : []
  })
}

async function generalSkeleton(rkey: string, limit: number, cursor: string | undefined): Promise<Skeleton> {
  const from = decodeFeedCursor(cursor)
  const found = dedupeFeedRows(await queryFeedCandidates({ fetchLimit: Math.min(300, Math.max(60, limit * 6)), source: null, hashtag: null, sinceDate: null }))
  const rows = from !== null ? found.filter(row => isBeforeFeedCursor(row, from)) : found
  const page = rkey === 'memory-unified' ? buildBalancedFeed(rows, limit + 1, 0, 50, 50) : rows.slice(0, limit + 1)
  const shown = page.slice(0, limit)
  const next = page.length > limit && shown.length > 0 ? encodeFeedCursor(shown[shown.length - 1]!) : null
  return { feed: [...new Set(await onAtproto(shown))].map(post => ({ post })), ...(next ? { cursor: next } : {}) }
}

/** Null when the cursor is none of this feed (any more). */
async function publishedSkeleton({ rules, userId }: NonNullable<Awaited<ReturnType<typeof publishedFeed>>>, limit: number, cursor: string | undefined): Promise<Worked | null> {
  const maker = await accountOf(userId).catch(() => null)
  const feed = new Set<string>()
  let next = cursor
  let settled = true
  for (let pages = 0; pages < MOST_PAGES && feed.size < limit; pages++) {
    const page = await readFeedPosts(NOBODY, { ...rules, limit: limit - feed.size, ...(next ? { cursor: next } : {}) }, { maker: maker ?? undefined, makerId: userId, follows: new Set() })
    if (!page) return null
    if (page.arriving) settled = false
    for (const post of await onAtproto(page.items)) feed.add(post)
    next = page.nextCursor ?? undefined
    if (!next) break
  }
  return { feed: [...feed].map(post => ({ post })), ...(next ? { cursor: next } : {}), settled }
}

const feedGeneratorPlugin = new Elysia({ name: 'feedGenerator' })
  .use(setupPlugin)
  .get('/.well-known/did.json', () => ({
    '@context': ['https://www.w3.org/ns/did/v1'],
    id: feedServerDid(),
    service: [{ id: '#bsky_fg', type: 'BskyFeedGenerator', serviceEndpoint: feedServerUrl() }],
  }), { detail: { description: 'The DID document of this server, which ATProto apps read to find where its feeds are.' } })
  .get('/xrpc/app.bsky.feed.describeFeedGenerator', async () => ({
    did: feedServerDid(),
    feeds: (await publishedFeedUris()).map(uri => ({ uri })),
  }), { detail: { description: 'ATProto: the feeds this server answers for.' } })
  .get('/xrpc/app.bsky.feed.getFeedSkeleton', async ({ query: { feed, limit = 50, cursor }, set }) => {
    const fail = (status: number, error: string, message: string) => {
      set.status = status
      return { error, message }
    }
    const rkey = feed.split('/').pop() ?? ''
    const now = Date.now()
    try {
      const published = GENERAL.has(rkey) ? null : await publishedFeed(feed)
      if (!published && !GENERAL.has(rkey)) return fail(400, 'UnknownFeed', 'This server has no such feed')
      // The general feeds go by their last part, whoever's repo the address names.
      const which = published ? feed : rkey
      const key = JSON.stringify([which, published?.updatedAt, limit, cursor])
      let known = kept.get(key)
      if ((!known || now - known.at >= KEPT_MS) && mayWorkOut(which)) {
        const page: Promise<Worked | null> = published ? publishedSkeleton(published, limit, cursor) : generalSkeleton(rkey, limit, cursor)
        for (const [other, { at }] of kept) if (now - at >= STALE_MS || kept.size >= MAX_KEPT) kept.delete(other)
        known = { at: now, page }
        kept.delete(key)
        kept.set(key, known)
        const its = known
        page.then(worked => { if (worked?.settled === false) its.at = now - KEPT_MS + UNSETTLED_MS }, () => { if (kept.get(key) === its) kept.delete(key) })
      }
      if (!known || now - known.at >= STALE_MS) {
        set.headers['retry-after'] = '60'
        return fail(429, 'RateLimitExceeded', 'Too many requests')
      }
      const worked = await known.page
      if (worked) return { feed: worked.feed, ...(worked.cursor ? { cursor: worked.cursor } : {}) }
      return fail(400, 'InvalidRequest', 'This cursor no longer works; start again without one')
    } catch (error) {
      console.error('[feed-generator] skeleton failed:', error instanceof Error ? error.message : error)
      return fail(500, 'InternalServerError', 'The feed could not be read')
    }
  }, {
    query: t.Object({
      feed: t.String({ minLength: 1, maxLength: 1024 }),
      limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })),
      cursor: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
    }),
    detail: { description: 'ATProto: a page of one of this server\'s feeds, as post addresses: { feed: [{ post }], cursor? }. Only posts that are on ATProto. Errors: 400 UnknownFeed.' },
  })

export default feedGeneratorPlugin
