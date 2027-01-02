import { afterEach, describe, expect, it } from 'bun:test'
import Elysia from 'elysia'
import atBridgePlugin from './atBridge'
import setupPlugin from './setup'
import { db } from '../db/client'
import { answerConnectionsWith } from '../db/connectionForTests'

type DbLike = {
  execute?: (...args: unknown[]) => unknown
  select?: (...args: unknown[]) => unknown
}

function createSelectChain(rows: unknown[]) {
  const chain: Record<string, unknown> = {}

  chain.from = () => chain
  chain.leftJoin = () => chain
  chain.where = () => chain
  chain.orderBy = () => chain
  chain.limit = () => rows
  chain.offset = () => rows
  chain.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject)

  return chain
}

function mockDbForFeed(rows: Record<string, unknown>[]) {
  const dbLike = db as DbLike
  const originalExecute = dbLike.execute
  const originalSelect = dbLike.select

  let executeCalls = 0
  let lastExecuteDebug = ''

  // The posts' counts on their networks are read with queries of their own (bothNetworks.ts).
  dbLike.execute = async () => ({ rows: [] })

  dbLike.select = () => createSelectChain([])
  // A feed's own queries run on a connection of their own (whileWanted in db/client.ts).
  const restoreConnection = answerConnectionsWith((text) => {
    if (!text.includes('LEFT JOIN like_counts')) return []
    executeCalls += 1
    lastExecuteDebug = text
    return rows
  })

  return {
    getExecuteCalls: () => executeCalls,
    getLastExecuteDebug: () => lastExecuteDebug,
    restore: () => {
      dbLike.execute = originalExecute
      dbLike.select = originalSelect
      restoreConnection()
    },
  }
}

function createAuthenticatedTestApp() {
  return new Elysia({ aot: false })
    .use(setupPlugin)
    // Signs a synthetic user in during derive, before the isSignedIn guard runs, without external lookups.
    .derive({ as: 'global' }, ({ user }: any) => {
      user.userId = 1
      user.endpoint = ''
      user.token = ''
      user.atprotoDid = null
      user.getWebId = () => ''
      return {}
    })
    .use(atBridgePlugin)
}

type FeedPage = { items: Array<{ content: string }>, nextCursor: string | null, hasMore: boolean }

function feedRow(n: number, author: string): Record<string, unknown> {
  return {
    id: 200 + n,
    content: `Post ${n}`,
    hashtags: [],
    post_type: 'note',
    title: null,
    summary: null,
    canonical_url: null,
    created_at: new Date(Date.UTC(2026, 3, 28, 12, n)),
    is_public: true,
    author_id: null,
    // A resolved name: a bare DID would make the feed look the author up on the public Bluesky API.
    author_name: author.replace('did:plc:', ''),
    author_web_id: author,
    author_provider_endpoint: '',
    source: 'atproto',
    at_uri: `at://${author}/app.bsky.feed.post/p${n}`,
    object_uri: null,
    reply_parent_uri: null,
    reply_root_uri: null,
    candidate_uri: `at://${author}/app.bsky.feed.post/p${n}`,
    thread_parent_author_id: null,
    thread_root_author_id: null,
    thread_reply_count: 0,
    thread_participant_count: 0,
    thread_last_activity_at: null,
    like_count: 0,
    quote_count: 0,
  }
}

// Follows nextCursor from cursor=start to the last page.
async function walkFeed(app: { handle: (request: Request) => Promise<Response> }, query: string): Promise<FeedPage[]> {
  const pages: FeedPage[] = []
  let cursor: string | null = 'start'
  while (cursor && pages.length < 20) {
    const response = await app.handle(new Request(`http://localhost/at/feed?${query}&cursor=${encodeURIComponent(cursor)}`))
    expect(response.status).toBe(200)
    const page = await response.json() as FeedPage
    pages.push(page)
    cursor = page.nextCursor
  }
  return pages
}

describe('atBridge integration: GET /at/feed', () => {
  let restoreDb: (() => void) | null = null

  afterEach(() => {
    restoreDb?.()
    restoreDb = null
  })

  it('returns mapped feed rows including likeCount and quoteCount', async () => {
    const dbMock = mockDbForFeed([
      {
        id: 101,
        content: 'Integration feed post',
        hashtags: ['integration'],
        post_type: 'note',
        title: null,
        summary: null,
        canonical_url: null,
        created_at: new Date('2026-04-28T12:00:00.000Z'),
        is_public: true,
        author_id: null,
        author_name: 'alice',
        author_web_id: 'did:plc:alice',
        author_provider_endpoint: '',
        source: 'atproto',
        at_uri: 'at://did:plc:alice/app.bsky.feed.post/abc123',
        object_uri: null,
        reply_parent_uri: null,
        reply_root_uri: null,
        candidate_uri: 'at://did:plc:alice/app.bsky.feed.post/abc123',
        thread_parent_author_id: null,
        thread_root_author_id: null,
        thread_reply_count: 0,
        thread_participant_count: 0,
        thread_last_activity_at: null,
        like_count: 7,
        quote_count: 2,
      },
    ])
    restoreDb = dbMock.restore

    const app = createAuthenticatedTestApp()
    const response = await app.handle(new Request('http://localhost/at/feed?limit=10&offset=0&mode=chronological'))

    expect(response.status).toBe(200)
    expect(dbMock.getExecuteCalls()).toBe(1)

    const payload = await response.json() as Array<Record<string, unknown>>
    expect(Array.isArray(payload)).toBe(true)
    expect(payload).toHaveLength(1)
    expect(payload[0]?.likeCount).toBe(7)
    expect(payload[0]?.quoteCount).toBe(2)
    expect(payload[0]?.type).toBe('post')
  })

  it('rejects invalid pagination query via route validation', async () => {
    const dbMock = mockDbForFeed([])
    restoreDb = dbMock.restore

    const app = createAuthenticatedTestApp()
    const response = await app.handle(new Request('http://localhost/at/feed?limit=0&offset=0'))

    expect(response.status).toBe(422)
    expect(dbMock.getExecuteCalls()).toBe(0)
  })

  it('builds a source-scoped feed query without extra source arms', async () => {
    const atprotoMock = mockDbForFeed([])
    restoreDb = atprotoMock.restore

    const app = createAuthenticatedTestApp()
    const atprotoResponse = await app.handle(new Request('http://localhost/at/feed?limit=10&offset=0&source=atproto'))

    expect(atprotoResponse.status).toBe(200)
    const atprotoQueryDebug = atprotoMock.getLastExecuteDebug()
    expect(atprotoQueryDebug.includes('at_limited AS MATERIALIZED')).toBe(true)
    expect(atprotoQueryDebug.includes('ap_limited AS MATERIALIZED')).toBe(false)
    expect(atprotoQueryDebug.includes('ap_remote_limited AS MATERIALIZED')).toBe(false)

    atprotoMock.restore()
    restoreDb = null

    const activitypodsMock = mockDbForFeed([])
    restoreDb = activitypodsMock.restore

    const activitypodsResponse = await app.handle(new Request('http://localhost/at/feed?limit=10&offset=0&source=activitypods'))

    expect(activitypodsResponse.status).toBe(200)
    const activitypodsQueryDebug = activitypodsMock.getLastExecuteDebug()
    expect(activitypodsQueryDebug.includes('at_limited AS MATERIALIZED')).toBe(false)
    expect(activitypodsQueryDebug.includes('ap_limited AS MATERIALIZED')).toBe(true)
    expect(activitypodsQueryDebug.includes('ap_remote_limited AS MATERIALIZED')).toBe(true)
  })

  it('builds a combined feed query for source=all', async () => {
    const dbMock = mockDbForFeed([])
    restoreDb = dbMock.restore

    const app = createAuthenticatedTestApp()
    const response = await app.handle(new Request('http://localhost/at/feed?limit=10&offset=0&source=all'))

    expect(response.status).toBe(200)
    const queryDebug = dbMock.getLastExecuteDebug()
    expect(queryDebug.includes('at_limited AS MATERIALIZED')).toBe(true)
    expect(queryDebug.includes('ap_limited AS MATERIALIZED')).toBe(true)
    expect(queryDebug.includes('ap_remote_limited AS MATERIALIZED')).toBe(true)
  })

  it('includes AP remote quoted_post_uri in the quote_counts CTE with fan-out-safe aggregation', async () => {
    const dbMock = mockDbForFeed([
      {
        id: 201,
        content: 'AP post that was quoted',
        hashtags: [],
        post_type: 'note',
        title: null,
        summary: null,
        canonical_url: null,
        created_at: new Date('2026-04-30T10:00:00.000Z'),
        is_public: true,
        author_id: null,
        author_name: 'remote-author',
        author_web_id: 'https://mastodon.example/users/remote',
        author_provider_endpoint: '',
        // AP remote rows surface as 'activitypods' (see ap_remote_limited CTE)
        source: 'activitypods',
        at_uri: null,
        object_uri: 'https://mastodon.example/users/remote/statuses/99',
        reply_parent_uri: null,
        reply_root_uri: null,
        candidate_uri: 'https://mastodon.example/users/remote/statuses/99',
        thread_parent_author_id: null,
        thread_root_author_id: null,
        thread_reply_count: 0,
        thread_participant_count: 0,
        thread_last_activity_at: null,
        like_count: 0,
        // 2 AT quotes + 1 AP quote = 3 total (aggregated by the fixed UNION GROUP BY)
        quote_count: 3,
      },
    ])
    restoreDb = dbMock.restore

    const app = createAuthenticatedTestApp()
    // Use chronological mode so buildBalancedFeed is bypassed (it processes only 'activitypods'/'atproto')
    const response = await app.handle(new Request('http://localhost/at/feed?limit=10&offset=0&source=all&mode=chronological'))

    expect(response.status).toBe(200)

    // Verify query shape: AP arm is present in the UNION and is wrapped by an outer GROUP BY
    const queryDebug = dbMock.getLastExecuteDebug()
    expect(queryDebug.includes('ap_remote_posts')).toBe(true)
    expect(queryDebug.includes('quoted_post_uri')).toBe(true)
    // The outer aggregation wrapper must be present (fan-out fix)
    expect(queryDebug.includes('GROUP BY subject_uri')).toBe(true)

    // Verify the mapped response correctly surfaces the aggregated quote_count
    const payload = await response.json() as Array<Record<string, unknown>>
    expect(Array.isArray(payload)).toBe(true)
    expect(payload).toHaveLength(1)
    expect(payload[0]?.quoteCount).toBe(3)
  })

  it('pages with cursor=start and nextCursor until the end, without repeats', async () => {
    const rows = [5, 4, 3, 2, 1].map(n => feedRow(n, 'did:plc:alice'))
    const dbMock = mockDbForFeed(rows)
    restoreDb = dbMock.restore
    const app = createAuthenticatedTestApp()

    const pages = await walkFeed(app, 'mode=chronological&limit=2')
    expect(pages.map(page => page.items.map(item => item.content))).toEqual([
      ['Post 5', 'Post 4'],
      ['Post 3', 'Post 2'],
      ['Post 1'],
    ])
    expect(pages.map(page => page.hasMore)).toEqual([true, true, false])
  })

  it('balanced cursor pages show every post once, even when author spacing reorders them', async () => {
    // Alice posts in a run; spacing her out used to push her posts behind the cursor.
    const rows = [9, 8, 7, 6, 5, 4, 3, 2, 1].map(n => feedRow(n, n % 3 === 0 ? 'did:plc:bob' : 'did:plc:alice'))
    const dbMock = mockDbForFeed(rows)
    restoreDb = dbMock.restore
    const app = createAuthenticatedTestApp()

    for (const limit of [2, 3, 4]) {
      const shown = (await walkFeed(app, `mode=balanced&limit=${limit}`)).flatMap(page => page.items.map(item => item.content))
      expect(shown).toHaveLength(9)
      expect(new Set(shown).size).toBe(9)
    }
  })

  it('balanced offset pages keep a single author\'s posts in order', async () => {
    const dbMock = mockDbForFeed([5, 4, 3, 2, 1].map(n => feedRow(n, 'did:plc:alice')))
    restoreDb = dbMock.restore
    const app = createAuthenticatedTestApp()

    const response = await app.handle(new Request('http://localhost/at/feed?limit=10&offset=0&mode=balanced'))
    const items = await response.json() as Array<{ content: string }>
    expect(items.map(item => item.content)).toEqual(['Post 5', 'Post 4', 'Post 3', 'Post 2', 'Post 1'])
  })

  it('answers 400 for a cursor it did not issue', async () => {
    const dbMock = mockDbForFeed([])
    restoreDb = dbMock.restore
    const app = createAuthenticatedTestApp()

    const response = await app.handle(new Request('http://localhost/at/feed?limit=2&cursor=not-a-cursor'))
    expect(response.status).toBe(400)
    expect(dbMock.getExecuteCalls()).toBe(0)
  })
})
