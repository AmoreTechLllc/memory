import { expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { apActorCache, apRemotePosts, atPosts } from '../db/atBridgeSchema'
import { ingestApRemoteActivities } from './ApRemoteIngestionService'
import { mentionsIn, placesOf, statusPlaces } from './replyTargets'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const mention = (name: string, href = `https://social.example/@${name}`) => `<span class="h-card"><a href="${href}" class="u-url mention">@<span>${name}</span></a></span>`

test('mentions are read from the links that are nothing but a name', () => {
  expect(mentionsIn(`<p>${mention('ada')} <a class='x' href='https://b.example/u/bo?a=1&amp;b=2'>@bo@b.example</a> <a href="https://social.example/tags/art">#art</a> <a href="https://x.example">see @cy</a> @dee</p>`)).toEqual([
    { text: '@ada', href: 'https://social.example/@ada' },
    { text: '@bo@b.example', href: 'https://b.example/u/bo?a=1&b=2' },
  ])
  expect(mentionsIn('<a data-href="https://evil.example" >@ada</a><a href="javascript:x">@ada</a>')).toEqual([])
  expect(mentionsIn(mention('ada').repeat(80))).toHaveLength(50)
})

integration('replies say whom they answer, on both networks, without the thread', async () => {
  const { attachReplyTargets, attachQuotedPosts, replyTargetsOf } = await import('../routes/atBridge')
  const nobody = new Set<string>()
  const targets = (uris: string[]) => replyTargetsOf(uris, null, nobody)
  const [author, other] = [`https://social.example/${crypto.randomUUID()}`, `https://social.example/${crypto.randomUUID()}`]
  const did = `did:plc:${crypto.randomUUID().replaceAll('-', '')}`
  const [first, answer, quoting] = ['first', 'answer', 'quoting'].map(name => `${author}/${name}`)
  const at = (key: string) => `at://${did}/app.bsky.feed.post/${key}`
  const to = ['https://www.w3.org/ns/activitystreams#Public']
  const row = (extra: object) => ({ id: 1, content: '', source: 'activitypods', authorId: null, atUri: null, objectUri: null, replyParentUri: null, ...extra }) as never
  const note = (actor: string, id: string, extra: object) => ({ id: `${id}/create`, type: 'Create', actor, to, object: { id, type: 'Note', attributedTo: actor, to, content: 'words', ...extra } })
  try {
    await db.insert(apActorCache).values([{ actorUri: author }, { actorUri: other }])
    await ingestApRemoteActivities([
      note(author, first, { content: `<p>${mention('ada')} words</p>` }),
      note(other, answer, { inReplyTo: first, content: `<p>${mention('ada')} ${mention('bo')} yes</p>` }),
      note(other, quoting, { quote: answer }),
    ])
    await db.insert(atPosts).values([
      { authorDid: did, rkey: 'a', atUri: at('a'), content: '@ada first', isPublic: true, createdAt: new Date() },
      { authorDid: did, rkey: 'b', atUri: at('b'), content: '@ada yes', isPublic: true, createdAt: new Date(), replyParentUri: at('a') },
    ])
    const page = [
      row({ objectUri: answer, replyParentUri: first }),
      row({ source: 'atproto', atUri: at('b'), replyParentUri: at('a') }),
      row({ objectUri: `${author}/lost`, replyParentUri: `${author}/unknown` }),
      row({ objectUri: first }),
    ]
    const [fediverse, bluesky, lost, plain] = await attachReplyTargets(page, null, nobody)
    const ada = { text: '@ada', href: 'https://social.example/@ada' }
    expect(fediverse.replyTo).toMatchObject({ uri: first, authorId: author, mentions: [ada] })
    expect(bluesky.replyTo).toMatchObject({ uri: at('a'), authorId: did, mentions: [] })
    expect(lost).not.toHaveProperty('replyTo')
    expect(plain).not.toHaveProperty('replyTo')

    const [quote] = await attachQuotedPosts([row({ objectUri: quoting })], null, nobody)
    expect(quote.quoted?.post?.replyTo).toMatchObject({ uri: first, authorId: author })

    const places = await statusPlaces([answer, first, at('b')], targets)
    expect([...places.keys()].sort()).toEqual([answer, at('b')].sort())
    expect(places.get(at('b'))).toMatchObject({ mentions: [], replyTo: { uri: at('a'), authorId: did } })
    expect(places.get(answer)).toMatchObject({ mentions: [ada, { text: '@bo' }], replyTo: { uri: first, authorId: author, mentions: [ada] } })

    // A post that is no longer public names nobody.
    await db.update(atPosts).set({ isPublic: false }).where(eq(atPosts.atUri, at('a')))
    expect((await attachReplyTargets([page[1]], null, nobody))[0]).not.toHaveProperty('replyTo')
    await db.update(apRemotePosts).set({ isPublic: false }).where(eq(apRemotePosts.objectUri, first))
    expect((await attachReplyTargets([page[0]], null, nobody))[0]).not.toHaveProperty('replyTo')
    expect((await statusPlaces([answer], targets)).get(answer)?.replyTo).toBeNull()
    expect((await placesOf([answer], () => Promise.reject(new Error('no answer')))).size).toBe(0)
  } finally {
    await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, [first, answer, quoting]))
    await db.delete(atPosts).where(eq(atPosts.authorDid, did))
    await db.delete(apActorCache).where(inArray(apActorCache.actorUri, [author, other]))
  }
})
