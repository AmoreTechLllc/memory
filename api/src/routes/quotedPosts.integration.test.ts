import { expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { apActorCache, apRemotePosts, atPosts } from '../db/atBridgeSchema'
import { ingestApRemoteActivities } from '../services/ApRemoteIngestionService'
import { forgetAskedQuotes } from '../services/quotedPosts'
import { attachQuotedPosts } from './atBridge'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const to = ['https://www.w3.org/ns/activitystreams#Public']
const nobody = new Set<string>()

integration('posts show the posts they quote on both networks, with the quoted post’s own warning', async () => {
  const author = `https://social.example/${crypto.randomUUID()}`
  const did = `did:plc:${crypto.randomUUID().replaceAll('-', '')}`
  const [quoted, quoting, gone] = ['quoted', 'quoting', 'gone'].map(name => `${author}/${name}`)
  const [atQuoted, atQuoting] = ['a', 'b'].map(key => `at://${did}/app.bsky.feed.post/${key}`)
  const asked: string[][] = []
  const kept = { fetch: globalThis.fetch, url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
  process.env.FEDIFY_SIDECAR_URL = 'http://sidecar.test'
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'token'
  globalThis.fetch = (async (input: Request) => {
    asked.push(((await input.json()) as { uris: string[] }).uris)
    return Response.json({ asked: 1 }, { status: 202 })
  }) as unknown as typeof fetch
  forgetAskedQuotes()
  const row = (extra: object) => ({ id: 1, content: '', source: 'activitypods', authorId: null, atUri: null, objectUri: null, ...extra }) as never
  try {
    await db.insert(apActorCache).values({ actorUri: author })
    const note = (id: string, extra: object) => ({ id: `${id}/create`, type: 'Create', actor: author, to, object: { id, type: 'Note', attributedTo: author, to, content: 'words', ...extra } })
    await ingestApRemoteActivities([
      note(quoted, { sensitive: true, summary: 'Spiders' }),
      note(quoting, { quote: quoted }),
      note(gone, { quoteUrl: `${author}/unknown` }),
    ])
    await db.insert(atPosts).values([
      { authorDid: did, rkey: 'a', atUri: atQuoted, content: 'first', isPublic: true, createdAt: new Date() },
      { authorDid: did, rkey: 'b', atUri: atQuoting, content: 'second', isPublic: true, createdAt: new Date(), embeds: { $type: 'app.bsky.embed.record', record: { uri: atQuoted, cid: 'x' } } },
    ])
    const line = `<p class="quote-inline">RE: ${quoted}</p><p>words</p>`
    const page = [row({ objectUri: quoting, content: line }), row({ source: 'atproto', atUri: atQuoting }), row({ objectUri: gone, content: line }), row({ objectUri: quoted })]
    const [fediverse, bluesky, missing, plain] = await attachQuotedPosts(page, null, nobody)
    expect(fediverse).toMatchObject({ content: '<p>words</p>', quoted: { uri: quoted, post: { objectUri: quoted, contentSafety: { contentWarning: 'Spiders' } } } })
    expect(bluesky.quoted).toMatchObject({ uri: atQuoted, post: { atUri: atQuoted, content: 'first' } })
    // Not here yet: its address stays readable in the text, and it is asked for once.
    expect(missing).toMatchObject({ content: line, quoted: { uri: `${author}/unknown`, post: null } })
    expect(plain).not.toHaveProperty('quoted')
    await attachQuotedPosts(page, null, nobody)
    await Bun.sleep(50)
    expect(asked).toEqual([[`${author}/unknown`]])

    // A post that is no longer public isn't shown through a quote either.
    await db.update(atPosts).set({ isPublic: false }).where(eq(atPosts.atUri, atQuoted))
    expect((await attachQuotedPosts([page[1]], null, nobody))[0].quoted).toEqual({ uri: atQuoted, post: null })
  } finally {
    globalThis.fetch = kept.fetch
    for (const [name, value] of [['FEDIFY_SIDECAR_URL', kept.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', kept.token]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await db.delete(atPosts).where(eq(atPosts.authorDid, did))
    await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, [quoted, quoting, gone]))
    await db.delete(apActorCache).where(eq(apActorCache.actorUri, author))
  }
})
