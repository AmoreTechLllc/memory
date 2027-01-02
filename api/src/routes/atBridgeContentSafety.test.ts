import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import Elysia from 'elysia'
import atBridgePlugin, { prepareRowsForModeration } from './atBridge'
import setupPlugin from './setup'
import { answerConnectionsWith } from '../db/connectionForTests'
import { db } from '../db/client'
import { apRemotePosts, atPosts, atRecords, unifiedFeedCandidatesView, unifiedFeedView } from '../db/atBridgeSchema'
import { mediaAttachments, posts } from '../db/schema'
import { forgetRemoteMediaForTests } from '../services/remotePostMedia'
import { clearPodSettingsUrlCache } from '../services/podSettingsUrl'

// A stand-in Pod: the account's actor and authorization agent (for the Settings page), and the labels route.
const podCalls: Array<{ method: string, path: string, auth: string | null, body: unknown }> = []
let podAnswersAdultRefusal = false
/** When set, the labelers the Pod lists (for a viewer who turned theirs off). */
let podLabelers: unknown[] | null = null
const labelsAnswer = {
  data: {
    labelers: [{ did: 'did:plc:ar7c4by46qjdydhdevvrndac', name: 'Bluesky Moderation', enabled: true, resourceUri: null, default: true }],
    labels: [],
    globalLabels: [{ label: 'porn', adultOnly: true, defaultVisibility: 'hide', visibility: null, effective: 'hide' }],
    defaults: { porn: 'hide', sexual: 'warn', nudity: 'ignore', 'graphic-media': 'warn' },
    adultContentEnabled: false,
    adultContentChangeable: false,
    sensitiveMedia: 'warn',
    expandContentWarnings: false,
  },
}
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null)
    podCalls.push({ method: request.method, path: url.pathname, auth: request.headers.get('authorization'), body })
    if (url.pathname === '/alice') return Response.json({ id: `${url.origin}/alice`, 'interop:hasAuthorizationAgent': `${url.origin}/agent` })
    if (url.pathname === '/agent') return Response.json({ 'interop:hasAuthorizationRedirectEndpoint': 'https://pod-website.example/authorize' })
    if (url.pathname === '/api/dashboard/apps/moderation/labels') {
      if (request.method === 'PATCH' && podAnswersAdultRefusal) {
        return Response.json({ name: 'MoleculerError', message: 'only the owner', code: 403, type: 'ADULT_CONTENT_WEB_ONLY' }, { status: 403 })
      }
      if (request.method === 'PATCH') return Response.json({ data: { ...labelsAnswer.data, ...(body as object) } })
      return Response.json(podLabelers ? { data: { ...labelsAnswer.data, labelers: podLabelers } } : labelsAnswer)
    }
    return Response.json({ data: [] })
  },
})
afterAll(() => pod.stop(true))

function appFor(endpoint: string, token: string) {
  return new Elysia({ aot: false })
    .use(setupPlugin)
    .derive({ as: 'global' }, ({ user }: any) => {
      user.userId = 1
      user.endpoint = endpoint
      user.token = token
      user.webId = endpoint ? `${endpoint}/alice` : ''
      user.atprotoDid = null
      return {}
    })
    .use(atBridgePlugin)
}

const send = (app: ReturnType<typeof appFor>, method: string, path: string, body?: unknown) => app.handle(new Request(`http://localhost${path}`, {
  method,
  headers: body ? { 'content-type': 'application/json' } : {},
  body: body ? JSON.stringify(body) : undefined,
}))

beforeEach(() => {
  podCalls.length = 0
  podAnswersAdultRefusal = false
  podLabelers = null
  clearPodSettingsUrlCache()
})

describe('label settings routes for Paper', () => {
  it('GET /at/moderation/labels passes the Pod settings on, with the Pod page where adult content is turned on', async () => {
    const response = await send(appFor(pod.url.origin, 'pod-token'), 'GET', '/at/moderation/labels')
    expect(response.status).toBe(200)
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({ adultContentEnabled: false, adultContentChangeable: false, sensitiveMedia: 'warn', settingsUrl: 'https://pod-website.example/settings/moderation/rules' })
    expect(body.labelers).toEqual(labelsAnswer.data.labelers)
    expect(podCalls.find(call => call.path === '/api/dashboard/apps/moderation/labels')?.auth).toBe('Bearer pod-token')
  })

  it('PATCH sends the change to the Pod and answers with the new settings', async () => {
    const response = await send(appFor(pod.url.origin, 'pod-token-2'), 'PATCH', '/at/moderation/labels', {
      sensitiveMedia: 'hide', expandContentWarnings: true, labels: [{ labeler: null, label: 'sexual', visibility: 'hide' }],
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ sensitiveMedia: 'hide', expandContentWarnings: true })
    expect(podCalls.find(call => call.method === 'PATCH')?.body).toEqual({
      sensitiveMedia: 'hide', expandContentWarnings: true, labels: [{ labeler: null, label: 'sexual', visibility: 'hide' }],
    })
  })

  it('refuses to turn adult content on from the app, without asking the Pod, and says where it is done', async () => {
    const response = await send(appFor(pod.url.origin, 'pod-token-3'), 'PATCH', '/at/moderation/labels', { adultContentEnabled: true })
    expect(response.status).toBe(403)
    const body = await response.json() as { error: { code: string, message: string, details: { settingsUrl: string | null } } }
    expect(body.error.code).toBe('ADULT_CONTENT_WEB_ONLY')
    expect(body.error.message).toContain("Pod's own website")
    expect(body.error.details.settingsUrl).toBe('https://pod-website.example/settings/moderation/rules')
    expect(podCalls.some(call => call.path === '/api/dashboard/apps/moderation/labels')).toBe(false)
  })

  it('passes the Pod\'s own ADULT_CONTENT_WEB_ONLY refusal on the same way', async () => {
    podAnswersAdultRefusal = true
    const response = await send(appFor(pod.url.origin, 'pod-token-4'), 'PATCH', '/at/moderation/labels', { sensitiveMedia: 'off' })
    expect(response.status).toBe(403)
    expect(((await response.json()) as any).error.code).toBe('ADULT_CONTENT_WEB_ONLY')
  })

  it('without a Pod session it answers 403 asking for the moderation permission', async () => {
    const response = await send(appFor('', ''), 'GET', '/at/moderation/labels')
    expect(response.status).toBe(403)
    expect(((await response.json()) as any).error.code).toBe('MODERATION_ACCESS_REQUIRED')
  })

  it('GET /at/moderation/labelers/find refuses what is no handle', async () => {
    const response = await send(appFor('', ''), 'GET', '/at/moderation/labelers/find?handle=not-a-handle')
    expect(response.status).toBe(400)
    expect(((await response.json()) as any).error.code).toBe('INVALID_HANDLE')
  })

  it('GET /at/moderation/labelers checks the DIDs it is given', async () => {
    const response = await send(appFor('', ''), 'GET', '/at/moderation/labelers?dids=not-a-did')
    expect(response.status).toBe(400)
  })
})

// A database stand-in for the thread route: rows by the table read.
function mockThreadDb(byTable: Map<unknown, unknown[]>, executeRows: unknown[] = []) {
  const dbLike = db as unknown as Record<string, unknown>
  const original = { select: dbLike.select, execute: dbLike.execute }
  dbLike.select = () => {
    let table: unknown = null
    const chain: any = {}
    for (const name of ['where', 'orderBy', 'leftJoin', 'offset', 'groupBy']) chain[name] = () => chain
    let joined = false
    chain.from = (value: unknown) => { table = value; return chain }
    // Media read together with its post, which is public here.
    chain.innerJoin = () => { joined = true; return chain }
    chain.limit = () => chain
    chain.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
      const rows = byTable.get(table) ?? []
      return Promise.resolve(joined && table === mediaAttachments ? rows.map(row => ({ row, isPublic: true })) : rows).then(resolve, reject)
    }
    return chain
  }
  // The feed's candidate query has a connection of its own; any other raw query finds nothing.
  dbLike.execute = async () => ({ rows: [] })
  const restoreConnection = answerConnectionsWith(() => executeRows)
  return () => {
    Object.assign(dbLike, original)
    restoreConnection()
  }
}

describe('GET /at/thread keeps the moderation fields', () => {
  let restore: (() => void) | null = null
  afterEach(() => { restore?.(); restore = null })

  it('returns contentSafety, moderation and moderationWarning on the root and replies (and the counts beside them)', async () => {
    const rootUri = 'https://mastodon.example/users/alice/statuses/1'
    const replyUri = 'https://mastodon.example/users/bob/statuses/2'
    const row = (id: number, uri: string, author: string, parent: string | null) => ({
      id, content: `post ${id}`, hashtags: [], postType: 'note', title: null, summary: parent ? null : 'Spoilers',
      canonicalUrl: uri, createdAt: new Date(`2026-12-0${id}T00:00:00Z`), isPublic: true, authorId: null,
      authorName: author, authorWebId: `https://mastodon.example/users/${author}`, authorProviderEndpoint: 'mastodon.example',
      authorAvatar: null, source: 'activitypods', atUri: null, objectUri: uri, replyParentUri: parent, replyRootUri: parent,
      candidateUri: uri, threadParentAuthorId: null, threadRootAuthorId: null, threadReplyCount: 1, threadParticipantCount: 1,
      threadLastActivityAt: null,
    })
    const rows = [row(1, rootUri, 'alice', null), row(2, replyUri, 'bob', rootUri)]
    restore = mockThreadDb(new Map<unknown, unknown[]>([
      [unifiedFeedCandidatesView, rows],
      [apRemotePosts, [
        { uri: rootUri, sensitive: true, summary: 'Spoilers', postType: 'note', hasMedia: true },
        { uri: replyUri, sensitive: true, summary: null, postType: 'note', hasMedia: true },
      ]],
    ]))
    const response = await send(appFor('', ''), 'GET', `/at/thread?rootUri=${encodeURIComponent(rootUri)}`)
    expect(response.status).toBe(200)
    const body = await response.json() as any
    expect(body.root.contentSafety).toEqual({ sensitive: true, contentWarning: 'Spoilers', selfLabels: [] })
    expect(body.root.moderation).toMatchObject({ action: 'cover', blurMedia: true })
    expect(body.root.moderationWarning).toMatchObject({ reason: 'content-warning', message: 'Content warning: Spoilers' })
    expect(body.root.labels).toEqual([])
    expect(body.root.authorModeration).toEqual({ action: 'none', reasons: [] })
    expect(body.root.threadReplyCount).toBe(1)
    const reply = body.items.find((item: any) => item.objectUri === replyUri)
    expect(reply.moderation).toMatchObject({ action: 'blur-media', reasons: [{ kind: 'sensitive' }] })
    expect(reply.moderationWarning).toMatchObject({ reason: 'sensitive-media' })
  })

  it('covers a fediverse post its author did not mark for what our media pipeline found in its picture', async () => {
    forgetRemoteMediaForTests()
    const sidecar = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== '/internal/media/links') return Response.json({ subjects: [], labelers: [], globalDefinitions: [] })
        const { items } = await request.json() as { items: Array<{ url: string }> }
        return Response.json({ items: items.map(item => ({
          ...item, link: `https://media.example/media/proxy/sig/${btoa(item.url)}`, ...(item.url.endsWith('nude.jpg') ? { state: 'ready', sensitive: 'nudity' } : {}),
        })) })
      },
    })
    const saved = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
    process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
    process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
    try {
      const author = 'https://mastodon.example/users/alice'
      const uri = (id: number) => `${author}/statuses/${id}`
      const row = (id: number, parent: string | null) => ({
        id, content: `post ${id}`, hashtags: [], postType: 'note', title: null, summary: null,
        canonicalUrl: uri(id), createdAt: new Date(`2026-12-0${id}T00:00:00Z`), isPublic: true, authorId: null,
        authorName: 'alice', authorWebId: author, authorProviderEndpoint: 'mastodon.example', authorAvatar: null, source: 'activitypods',
        atUri: null, objectUri: uri(id), replyParentUri: parent, replyRootUri: parent, candidateUri: uri(id), threadParentAuthorId: null,
        threadRootAuthorId: null, threadReplyCount: 1, threadParticipantCount: 1, threadLastActivityAt: null,
      })
      const stored = (id: number, file: string) => ({
        uri: uri(id), objectUri: uri(id), author, sensitive: false, summary: null, postType: 'note', hasMedia: true,
        attachments: [{ type: 'image', url: `https://files.example/${file}.jpg` }],
      })
      restore = mockThreadDb(new Map<unknown, unknown[]>([
        [unifiedFeedCandidatesView, [row(1, null), row(2, uri(1))]],
        [apRemotePosts, [stored(1, 'nude'), stored(2, 'new')]],
      ]))
      const body = await (await send(appFor('', ''), 'GET', `/at/thread?rootUri=${encodeURIComponent(uri(1))}`)).json() as any
      expect(body.root.contentSafety).toEqual({ sensitive: true, found: 'nudity', contentWarning: null, selfLabels: [] })
      expect(body.root.moderation).toMatchObject({ action: 'blur-media', reasons: [{ kind: 'sensitive' }] })
      expect(body.root.media).toEqual([expect.objectContaining({ found: 'nudity' })])
      const reply = body.items.find((item: any) => item.objectUri === uri(2))
      expect(reply.contentSafety.sensitive).toBe(false)
      expect(reply.media).toEqual([expect.objectContaining({ unchecked: true })])
    } finally {
      process.env.FEDIFY_SIDECAR_URL = saved.url
      process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = saved.token
      sidecar.stop(true)
      forgetRemoteMediaForTests()
    }
  })
})

describe('GET /at/thread leaves out replies a sensitive-media "hide" setting hides', () => {
  let restore: (() => void) | null = null
  const savedSensitiveMedia = labelsAnswer.data.sensitiveMedia
  afterEach(() => {
    restore?.(); restore = null
    labelsAnswer.data.sensitiveMedia = savedSensitiveMedia
  })

  it('omits a sensitive Memory reply with media before paging, and leaves it out of the reply count', async () => {
    labelsAnswer.data.sensitiveMedia = 'hide'
    const uri = (id: number) => `https://pods.example/alice/posts/${id}`
    const rootUri = uri(1)
    const row = (id: number, parent: string | null) => ({
      id, content: `post ${id}`, hashtags: [], postType: 'note', title: null, summary: null,
      canonicalUrl: uri(id), createdAt: new Date(`2026-12-0${10 - id}T00:00:00Z`), isPublic: true, authorId: 5,
      authorName: 'alice', authorWebId: 'https://pods.example/alice', authorProviderEndpoint: 'pods.example',
      authorAvatar: null, source: 'activitypods', atUri: null, objectUri: uri(id), replyParentUri: parent, replyRootUri: parent,
      candidateUri: uri(id), threadParentAuthorId: null, threadRootAuthorId: null, threadReplyCount: 0, threadParticipantCount: 0,
      threadLastActivityAt: null,
    })
    const media = (postId: number) => ({
      id: postId, postId, state: 'ready', kind: 'image', canonicalUrl: `https://media.example/${postId}.avif`, sourceUrl: null,
      previewUrl: null, altText: null, width: null, height: null, blurhash: null, createdAt: new Date('2026-12-01T00:00:00Z'),
    })
    restore = mockThreadDb(new Map<unknown, unknown[]>([
      // The candidates view carries no media flag for Memory's own posts: hasMedia is absent here.
      [unifiedFeedCandidatesView, [row(1, null), row(2, rootUri), row(3, rootUri)]],
      [posts, [
        { id: 1, sensitive: false, summary: null, postType: 'note' },
        { id: 2, sensitive: true, summary: null, postType: 'note' },
        { id: 3, sensitive: false, summary: null, postType: 'note' },
      ]],
      [mediaAttachments, [media(2), media(3)]],
    ]))
    const response = await send(appFor(pod.url.origin, 'thread-hide-token'), 'GET', `/at/thread?rootUri=${encodeURIComponent(rootUri)}&limit=2`)
    expect(response.status).toBe(200)
    const body = await response.json() as any
    const ids = body.items.map((item: any) => item.id)
    // Before the fix the sensitive reply took a slot and came back with moderation.action "hide".
    expect(ids).not.toContain(2)
    expect(ids).toContain(3)
    expect(body.items.every((item: any) => item.moderation?.action !== 'hide')).toBe(true)
    expect(body.items.find((item: any) => item.id === 3).media).toHaveLength(1)
    expect(body.replyCount).toBe(1)
  })
})

describe('prepareRowsForModeration', () => {
  it('puts the safety read and both media reads on the rows, by position, before any hide decision', async () => {
    const rows = [
      { id: 1, source: 'activitypods', authorId: 3, hasMedia: false },
      { id: 2, source: 'atproto', authorId: null, hasMedia: false, atUri: 'at://did:plc:a/app.bsky.feed.post/2' },
      { id: 3, source: 'activitypods', authorId: null, hasMedia: false, objectUri: 'https://remote.example/3' },
    ] as any[]
    const media = new Map([[1, [{ type: 'image' as const, url: 'https://media.example/1.avif' }]]])
    const prepared = await prepareRowsForModeration(rows, {
      contentSafety: async input => input.map(row => ({ ...row, contentSafety: { sensitive: true, contentWarning: null, selfLabels: [] }, hasMedia: row.id === 3 })),
      atprotoMedia: async input => input.map(row => ({ ...row, hasMedia: row.id === 2 })),
      localMedia: async input => ({ rows: input.map(row => (row.id === 1 ? { ...row, hasMedia: true } : row)), media }),
    })
    expect(prepared.rows.map(row => row.hasMedia)).toEqual([true, true, true])
    expect(prepared.rows.every(row => row.contentSafety?.sensitive === true)).toBe(true)
    expect(prepared.media).toBe(media)
  })

  it('makes one of our own posts sensitive for what was found in its media, and says so only when its author did not', async () => {
    const own = (id: number, sensitive: boolean) => ({ id, source: 'activitypods', authorId: 3, hasMedia: true, contentSafety: { sensitive, contentWarning: 'Art', selfLabels: [] } })
    const picture = (found?: 'nudity' | 'graphic') => [{ type: 'image' as const, url: 'https://media.example/1.avif', ...(found ? { found } : {}) }]
    const rows = [own(1, false), own(2, true), own(3, false)] as any[]
    const prepared = await prepareRowsForModeration(rows, {
      contentSafety: async input => input,
      atprotoMedia: async input => input,
      localMedia: async input => ({ rows: input, media: new Map([[1, [...picture('nudity'), ...picture('graphic')]], [2, picture('nudity')], [3, picture()]]) }),
    })
    expect(prepared.rows.map(row => row.contentSafety)).toEqual([
      { sensitive: true, found: 'graphic', contentWarning: 'Art', selfLabels: [] },
      { sensitive: true, contentWarning: 'Art', selfLabels: [] },
      { sensitive: false, contentWarning: 'Art', selfLabels: [] },
    ])
  })

  it('keeps going when the Bluesky media read fails, and hands on a failed local read as null', async () => {
    const rows = [{ id: 1, source: 'atproto', authorId: null, hasMedia: true }] as any[]
    const prepared = await prepareRowsForModeration(rows, {
      contentSafety: async input => input,
      atprotoMedia: async () => { throw new Error('down') },
      localMedia: async input => ({ rows: input, media: null }),
    })
    expect(prepared.rows[0].hasMedia).toBe(true)
    expect(prepared.media).toBeNull()
  })
})

describe('GET /at/feed applies labels from the viewer\'s labelers', () => {
  const sidecarCalls: Array<{ path: string, auth: string | null, body: any }> = []
  const sidecar = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.json().catch(() => null) as any
      sidecarCalls.push({ path: url.pathname, auth: request.headers.get('authorization'), body })
      if (url.pathname === '/internal/labels/query') {
        return Response.json({
          subjects: body.subjects.map((subject: any) => {
            const uri = typeof subject === 'string' ? subject : subject.uri
            return {
              uri,
              labels: uri.endsWith('/p1') ? [{ src: 'did:plc:ar7c4by46qjdydhdevvrndac', uri, val: 'porn', cts: '2026-12-01T00:00:00Z' }] : [],
              unavailable: uri.endsWith('/p3') ? ['did:plc:ar7c4by46qjdydhdevvrndac'] : [],
              selfLabels: null,
            }
          }),
          labelers: [{ did: 'did:plc:ar7c4by46qjdydhdevvrndac', status: 'ok' }],
        })
      }
      return Response.json({ labelers: [], globalDefinitions: [] })
    },
  })
  const saved = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
  let restore: (() => void) | null = null
  beforeEach(() => {
    process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
    process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
  })
  afterEach(() => {
    restore?.(); restore = null
    process.env.FEDIFY_SIDECAR_URL = saved.url
    process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = saved.token
  })
  afterAll(() => sidecar.stop(true))

  it('hides a labeller\'s porn label and an adult self-label, and marks what could not be read', async () => {
    const feedRow = (n: number) => ({
      id: 300 + n, content: `Post ${n}`, hashtags: [], post_type: 'note', title: null, summary: null, canonical_url: null,
      has_media: true, created_at: new Date(Date.UTC(2026, 11, 1, 12, n)), is_public: true, author_id: null,
      author_name: `a${n}`, author_web_id: `did:plc:a${n}`, author_provider_endpoint: '', source: 'atproto',
      at_uri: `at://did:plc:a${n}/app.bsky.feed.post/p${n}`, object_uri: null, reply_parent_uri: null, reply_root_uri: null,
      candidate_uri: `at://did:plc:a${n}/app.bsky.feed.post/p${n}`, thread_reply_count: 0, like_count: 0, quote_count: 0,
    })
    restore = mockThreadDb(new Map<unknown, unknown[]>([
      [atPosts, [
        { uri: 'at://did:plc:a1/app.bsky.feed.post/p1', cid: 'bafyreione', sensitive: false, contentWarning: null, selfLabels: [] },
        { uri: 'at://did:plc:a2/app.bsky.feed.post/p2', cid: null, sensitive: true, contentWarning: null, selfLabels: ['graphic-media'] },
        { uri: 'at://did:plc:a3/app.bsky.feed.post/p3', cid: null, sensitive: false, contentWarning: null, selfLabels: [] },
      ]],
    ]), [feedRow(1), feedRow(2), feedRow(3)])

    const response = await send(appFor(pod.url.origin, 'feed-token'), 'GET', '/at/feed?limit=10&mode=chronological')
    expect(response.status).toBe(200)
    const items = await response.json() as any[]
    expect(items.map(item => item.content)).toEqual(['Post 3'])
    expect(items[0].moderation).toMatchObject({ action: 'none', labelsUnavailable: true })
    expect(items[0].contentSafety).toEqual({ sensitive: false, contentWarning: null, selfLabels: [] })

    const query = sidecarCalls.find(call => call.path === '/internal/labels/query')
    expect(query?.auth).toBe('Bearer sidecar-token')
    expect(query?.body.labelers).toEqual(['did:plc:ar7c4by46qjdydhdevvrndac'])
    expect(query?.body.subjects).toContainEqual({ uri: 'at://did:plc:a1/app.bsky.feed.post/p1', cid: 'bafyreione' })
    expect(query?.body.subjects).toContain('did:plc:a1')
  })

  it('asks no labeler when the viewer turned every labeler off, Bluesky and Blacksky included', async () => {
    podLabelers = [
      { did: 'did:plc:ar7c4by46qjdydhdevvrndac', name: 'Bluesky Moderation', enabled: false, default: true },
      { did: 'did:plc:d2mkddsbmnrgr3domzg5qexf', name: 'Blacksky Moderation', enabled: false, default: true },
    ]
    sidecarCalls.length = 0
    const feedRow = (n: number) => ({
      id: 400 + n, content: `Post ${n}`, hashtags: [], post_type: 'note', title: null, summary: null, canonical_url: null,
      has_media: true, created_at: new Date(Date.UTC(2026, 11, 1, 12, n)), is_public: true, author_id: null,
      author_name: `a${n}`, author_web_id: `did:plc:a${n}`, author_provider_endpoint: '', source: 'atproto',
      at_uri: `at://did:plc:a${n}/app.bsky.feed.post/p${n}`, object_uri: null, reply_parent_uri: null, reply_root_uri: null,
      candidate_uri: `at://did:plc:a${n}/app.bsky.feed.post/p${n}`, thread_reply_count: 0, like_count: 0, quote_count: 0,
    })
    restore = mockThreadDb(new Map<unknown, unknown[]>([
      [atPosts, [
        { uri: 'at://did:plc:a1/app.bsky.feed.post/p1', cid: 'bafyreione', sensitive: false, contentWarning: null, selfLabels: [] },
        { uri: 'at://did:plc:a2/app.bsky.feed.post/p2', cid: null, sensitive: true, contentWarning: null, selfLabels: ['graphic-media'] },
        { uri: 'at://did:plc:a3/app.bsky.feed.post/p3', cid: null, sensitive: false, contentWarning: null, selfLabels: [] },
      ]],
    ]), [feedRow(1), feedRow(2), feedRow(3)])

    const response = await send(appFor(pod.url.origin, 'labelers-off-token'), 'GET', '/at/feed?limit=10&mode=chronological')
    expect(response.status).toBe(200)
    const items = await response.json() as any[]
    // The labeler's porn label on p1 is not read; the author's own self-label on p2 still applies.
    expect(items.map(item => item.content)).toEqual(['Post 3', 'Post 1'])
    for (const item of items) {
      expect(item.moderation.action).toBe('none')
      expect(item.moderation.labelsUnavailable).toBeFalsy()
    }
    expect(sidecarCalls.filter(call => call.path.startsWith('/internal/labels/'))).toEqual([])
  })
})

describe('GET /at/feed reads media before deciding, however a row came in', () => {
  // A Bluesky image post its author marked sensitive; the viewer's Pod says "warn" for sensitive media.
  const atRow = (id: number, uri: string, author: string, extra: Record<string, unknown> = {}) => ({
    id, content: `post ${id}`, hashtags: [], postType: 'note', title: null, summary: null, canonicalUrl: null,
    createdAt: new Date(`2026-12-0${id}T00:00:00Z`), isPublic: true, authorId: null, authorName: author,
    authorWebId: author, authorProviderEndpoint: '', authorAvatar: null, source: 'atproto', atUri: uri, objectUri: null,
    replyParentUri: null, replyRootUri: null, candidateUri: uri, threadParentAuthorId: null, threadRootAuthorId: null,
    threadReplyCount: 0, threadParticipantCount: 0, threadLastActivityAt: null,
    // The candidates view and the feed view carry no media flag: hasMedia is absent, as on a real repost or anchor.
    ...extra,
  })
  const sensitiveImagePost = (uri: string) => ({
    uri, atUri: uri, cid: 'bafysensitive', sensitive: true, contentWarning: null, selfLabels: [],
    embeds: { $type: 'app.bsky.embed.images', images: [{ alt: '' }] },
  })
  let restore: (() => void) | null = null
  afterEach(() => { restore?.(); restore = null })

  it('blurs the media of a sensitive image post that comes in as a repost', async () => {
    const subjectUri = 'at://did:plc:carol/app.bsky.feed.post/img1'
    restore = mockThreadDb(new Map<unknown, unknown[]>([
      [atRecords, [{
        authorId: 'did:plc:reposter', authorDid: 'did:plc:reposter', authorDisplayName: 'reposter.example',
        collection: 'app.bsky.feed.repost', record: { subject: { uri: subjectUri, cid: 'bafysensitive' } },
        createdAt: new Date('2026-12-05T00:00:00Z'), repostUri: 'at://did:plc:reposter/app.bsky.feed.repost/r1',
      }]],
      [unifiedFeedCandidatesView, [atRow(1, subjectUri, 'did:plc:carol')]],
      [atPosts, [sensitiveImagePost(subjectUri)]],
    ]))
    const response = await send(appFor(pod.url.origin, 'repost-media-token'), 'GET', '/at/feed?limit=10&mode=chronological')
    expect(response.status).toBe(200)
    const items = await response.json() as any[]
    const repost = items.find(item => item.atUri === subjectUri)
    expect(repost?.repostCount).toBe(1)
    expect(repost.hasMedia).toBe(true)
    // Before the fix the media read was skipped for reposts: action "none", the image shown uncovered.
    expect(repost.moderation).toMatchObject({ action: 'blur-media', reasons: [{ kind: 'sensitive' }] })
  })

  it('blurs the media of a sensitive image post that comes in as a followed reply\'s thread anchor', async () => {
    const anchorUri = 'at://did:plc:carol/app.bsky.feed.post/root1'
    const replyUri = 'at://did:plc:bob/app.bsky.feed.post/reply1'
    const webId = `${pod.url.origin}/alice`
    restore = mockThreadDb(new Map<unknown, unknown[]>([
      // Alice follows Bob, so Bob's reply is shown as the thread it belongs to: Carol's root post.
      [atRecords, [{ authorDid: webId, collection: 'app.bsky.graph.follow', record: { subject: 'did:plc:bob' } }]],
      [unifiedFeedView, [atRow(1, anchorUri, 'did:plc:carol')]],
      [atPosts, [sensitiveImagePost(anchorUri)]],
    ]), [{
      id: 2, content: 'reply', hashtags: [], post_type: 'note', title: null, summary: null, canonical_url: null,
      has_media: false, created_at: new Date('2026-12-06T00:00:00Z'), is_public: true, author_id: null,
      author_name: 'bob', author_web_id: 'did:plc:bob', author_provider_endpoint: '', source: 'atproto',
      at_uri: replyUri, object_uri: null, reply_parent_uri: anchorUri, reply_root_uri: anchorUri,
      candidate_uri: replyUri, thread_reply_count: 0, like_count: 0, quote_count: 0,
    }])
    const response = await send(appFor(pod.url.origin, 'anchor-media-token'), 'GET', '/at/feed?limit=10&mode=chronological')
    expect(response.status).toBe(200)
    const items = await response.json() as any[]
    expect(items.map(item => item.atUri)).toEqual([anchorUri])
    expect(items[0].hasMedia).toBe(true)
    expect(items[0].moderation).toMatchObject({ action: 'blur-media', reasons: [{ kind: 'sensitive' }] })
  })
})

describe('atBridge.ts decides only on prepared rows', () => {
  it('calls the projection decisions only inside the wrappers that take ModerationReadyRow', () => {
    const source = readFileSync(new URL('./atBridge.ts', import.meta.url), 'utf8')
    // Each unprepared name appears twice: imported under that name, then called once inside its wrapper.
    for (const name of ['isRowHiddenForViewerUnprepared', 'applyViewerWarningFlagsUnprepared', 'filterViewerModeratedRowsUnprepared']) {
      expect(source.split(name).length - 1).toBe(2)
    }
    // No route imports or calls the projection's decisions under their own names.
    expect(source).not.toMatch(/\b(?<![.\w])(isRowHiddenForViewer|applyViewerWarningFlags|decideRow|decidePost)\(/)
  })
})
