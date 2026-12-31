import Elysia, { t } from 'elysia'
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
 * Nobody signs in here, so a page is the same for everyone and is kept for a minute.
 */
const GENERAL = new Set(['memory-unified', 'memory-following', 'memory-latest'])
const KEPT_MS = 60_000
const MAX_KEPT = 500
/** Pages worked out a minute, for everyone together; those kept don't count. */
const mayWorkOut = perMinute(300)
/** How often a page without enough ATProto posts is filled up further. */
const MOST_PAGES = 3

type Skeleton = { feed: { post: string }[], cursor?: string }
const kept = new Map<string, { until: number, page: Promise<Skeleton | null> }>()
/** A reader without an account: no blocks, filters or settings of their own. */
const NOBODY = { userId: 0, token: '', endpoint: '' }

async function generalSkeleton(rkey: string, limit: number, cursor: string | undefined): Promise<Skeleton> {
  const from = decodeFeedCursor(cursor)
  const found = dedupeFeedRows(await queryFeedCandidates({ fetchLimit: Math.min(300, Math.max(60, limit * 6)), source: null, hashtag: null, sinceDate: null }))
  const rows = from !== null ? found.filter(row => isBeforeFeedCursor(row, from)) : found
  const page = rkey === 'memory-unified' ? buildBalancedFeed(rows, limit + 1, 0, 50, 50) : rows.slice(0, limit + 1)
  const shown = page.slice(0, limit)
  const next = page.length > limit && shown.length > 0 ? encodeFeedCursor(shown[shown.length - 1]!) : null
  return { feed: shown.flatMap(({ atUri }) => atUri?.startsWith('at://') ? { post: atUri } : []), ...(next ? { cursor: next } : {}) }
}

/** Null when the cursor is none of this feed (any more). */
async function publishedSkeleton({ rules, userId }: NonNullable<Awaited<ReturnType<typeof publishedFeed>>>, limit: number, cursor: string | undefined): Promise<Skeleton | null> {
  const maker = await accountOf(userId).catch(() => null)
  const feed: Skeleton['feed'] = []
  let next = cursor
  for (let pages = 0; pages < MOST_PAGES && feed.length < limit; pages++) {
    const page = await readFeedPosts(NOBODY, { ...rules, limit: limit - feed.length, ...(next ? { cursor: next } : {}) }, maker ?? undefined)
    if (!page) return null
    feed.push(...page.items.flatMap(({ atUri }) => atUri?.startsWith('at://') ? { post: atUri } : []))
    next = page.nextCursor ?? undefined
    if (!next) break
  }
  return { feed, ...(next ? { cursor: next } : {}) }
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
    const key = JSON.stringify([feed, limit, cursor])
    const now = Date.now()
    try {
      let known = kept.get(key)
      if (!known || known.until <= now) {
        const published = GENERAL.has(rkey) ? null : await publishedFeed(feed)
        if (!published && !GENERAL.has(rkey)) return fail(400, 'UnknownFeed', 'This server has no such feed')
        if (!mayWorkOut(0)) {
          set.headers['retry-after'] = '60'
          return fail(429, 'RateLimitExceeded', 'Too many requests')
        }
        const page = published ? publishedSkeleton(published, limit, cursor) : generalSkeleton(rkey, limit, cursor)
        known = { until: now + KEPT_MS, page }
        for (const [other, { until }] of kept) if (until <= now || kept.size >= MAX_KEPT) kept.delete(other)
        kept.set(key, known)
        page.catch(() => kept.delete(key))
      }
      return await known.page ?? fail(400, 'InvalidRequest', 'This cursor no longer works; start again without one')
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
