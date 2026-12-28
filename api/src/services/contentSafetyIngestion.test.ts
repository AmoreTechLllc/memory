import { afterEach, describe, expect, it } from 'bun:test'
import { db } from '../db/client'
import { apRemotePosts, atPosts } from '../db/atBridgeSchema'
import { ingestApRemoteActivities } from './ApRemoteIngestionService'
import { AtBridgeIngestionService } from './AtBridgeIngestionService'

type Captured = { table: unknown, values: Record<string, unknown>, set?: Record<string, unknown> }

// A stand-in database: every write is kept, every read finds nothing, every insert "adds" one row.
function mockDb() {
  const writes: Captured[] = []
  const dbLike = db as unknown as Record<string, unknown>
  const original = { insert: dbLike.insert, select: dbLike.select, update: dbLike.update, execute: dbLike.execute }
  const chain = (result: unknown, onSet?: (set: Record<string, unknown>) => void): any => {
    const self: any = {}
    for (const name of ['from', 'where', 'limit', 'orderBy', 'leftJoin', 'onConflictDoNothing', 'returning', 'set']) {
      self[name] = (arg?: unknown) => {
        if (name === 'set' && arg && onSet) onSet(arg as Record<string, unknown>)
        return self
      }
    }
    self.onConflictDoUpdate = (config: { set?: Record<string, unknown> }) => {
      if (config?.set && onSet) onSet(config.set)
      return self
    }
    self.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject)
    return self
  }
  dbLike.insert = (table: unknown) => ({
    values: (values: Record<string, unknown>) => {
      const entry: Captured = { table, values }
      writes.push(entry)
      return chain([{ id: 1 }], set => { entry.set = set })
    },
  })
  dbLike.select = () => chain([])
  dbLike.update = () => chain([])
  dbLike.execute = async () => ({ rows: [] })
  return { writes, restore: () => Object.assign(dbLike, original) }
}

let restore: (() => void) | null = null
afterEach(() => { restore?.(); restore = null })

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'

describe('ingesting what authors said about safety', () => {
  it('keeps an ActivityPub note\'s sensitive flag, its warning (summary) and whether it has media', async () => {
    const mock = mockDb(); restore = mock.restore
    const actor = 'https://mastodon.example/users/alice'
    const result = await ingestApRemoteActivities({
      type: 'Create',
      actor,
      to: [PUBLIC],
      object: {
        type: 'Note', id: `${actor}/statuses/1`, attributedTo: actor, to: [PUBLIC], published: '2026-12-01T00:00:00Z',
        content: '<p>El final</p>', contentMap: { es: '<p>El final</p>' }, summary: 'Spoilers', sensitive: true,
        attachment: [{ type: 'Document', mediaType: 'image/jpeg', url: 'https://files.example/a.jpg' }],
      },
    })
    expect(result.ingested).toBe(1)
    const post = mock.writes.find(write => write.table === apRemotePosts)
    expect(post?.values).toMatchObject({ summary: 'Spoilers', sensitive: true, hasMedia: true, language: 'es' })
  })

  it('a note without the flag or media is stored as not sensitive', async () => {
    const mock = mockDb(); restore = mock.restore
    const actor = 'https://mastodon.example/users/bob'
    await ingestApRemoteActivities({
      type: 'Create', actor, to: [PUBLIC],
      object: { type: 'Note', id: `${actor}/statuses/2`, attributedTo: actor, to: [PUBLIC], published: '2026-12-01T00:00:00Z', content: 'hi' },
    })
    expect(mock.writes.find(write => write.table === apRemotePosts)?.values).toMatchObject({ sensitive: false, hasMedia: false, language: null })
  })

  it('keeps a Bluesky post record\'s self-labels, on insert and on update', async () => {
    const mock = mockDb(); restore = mock.restore
    const ok = await new AtBridgeIngestionService().processIngressEvent({
      seq: 1, did: 'did:plc:alice', eventType: '#commit', verifiedAt: '2026-12-01T00:00:00Z', source: 'wss://relay.example',
      commit: {
        operation: 'create', collection: 'app.bsky.feed.post', rkey: '3k', cid: 'bafyreiabc',
        record: {
          $type: 'app.bsky.feed.post', text: 'photo', langs: ['pt-BR', 'en'], createdAt: '2026-12-01T00:00:00Z',
          labels: { $type: 'com.atproto.label.defs#selfLabels', values: [{ val: 'nudity' }] },
        },
      },
    } as any)
    expect(ok).toBe(true)
    const post = mock.writes.find(write => write.table === atPosts)
    expect(post?.values).toMatchObject({ selfLabels: ['nudity'], sensitive: true, language: 'pt-BR' })
    expect(post?.set).toMatchObject({ selfLabels: ['nudity'], sensitive: true, language: 'pt-BR' })
  })

  it('keeps the sidecar\'s contentSafety from a canonical post', async () => {
    const mock = mockDb(); restore = mock.restore
    const ok = await new AtBridgeIngestionService().processCanonicalIntent({
      canonicalIntentId: 'intent-1', kind: 'PostCreate', sourceProtocol: 'activitypub', sourceEventId: '7',
      sourceAccountRef: { did: 'did:plc:bob', canonicalAccountId: 'did:plc:bob' },
      createdAt: '2026-12-01T00:00:00Z', observedAt: '2026-12-01T00:00:00Z', visibility: 'public',
      provenance: { originProtocol: 'activitypub', originEventId: 'e', projectionMode: 'native' }, warnings: [],
      object: { canonicalObjectId: 'o', atUri: 'at://did:plc:bob/app.bsky.feed.post/3k', cid: 'bafyreidef' },
      content: {
        kind: 'note', plaintext: 'the twist', language: 'en', blocks: [], facets: [], attachments: [],
        contentSafety: { sensitive: true, contentWarning: 'Spoilers', selfLabels: [] },
      },
    } as any)
    expect(ok).toBe(true)
    const post = mock.writes.find(write => write.table === atPosts)
    expect(post?.values).toMatchObject({ sensitive: true, contentWarning: 'Spoilers', selfLabels: [], language: 'en' })
  })
  it('keeps a canonical post\'s hashtags, from its text and its facets, on insert and on update', async () => {
    const mock = mockDb(); restore = mock.restore
    await new AtBridgeIngestionService().processCanonicalIntent({
      canonicalIntentId: 'intent-2', kind: 'PostCreate', sourceProtocol: 'activitypub', sourceEventId: '8',
      sourceAccountRef: { did: 'did:plc:bob', canonicalAccountId: 'did:plc:bob' },
      createdAt: '2026-12-01T00:00:00Z', observedAt: '2026-12-01T00:00:00Z', visibility: 'public',
      provenance: { originProtocol: 'activitypub', originEventId: 'e', projectionMode: 'native' }, warnings: [],
      object: { canonicalObjectId: 'o', atUri: 'at://did:plc:bob/app.bsky.feed.post/3m', cid: 'bafyreidef' },
      content: {
        kind: 'note', plaintext: 'Tip-off! #NBA', blocks: [], attachments: [],
        facets: [{ features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'Hoops' }] }],
      },
    } as any)
    const post = mock.writes.find(write => write.table === atPosts)
    expect(post?.values.hashtags).toEqual(['#nba', '#hoops'])
    expect(post?.set?.hashtags).toEqual(['#nba', '#hoops'])
  })
})
