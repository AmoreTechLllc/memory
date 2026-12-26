import { afterAll, beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq, inArray, like } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atPosts, postPairs } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import User from '../decorater/User'
import { deleteOwnPost, publishPost, PublishError, type PublishInput } from './publishPost'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
const AUTHOR = 'https://remote.example/users/bob'
const PARENT = 'https://remote.example/notes/1'

const outbox: any[] = []
const stored = new Map<string, any>()
const policy: { value: Record<string, unknown> } = { value: {} }
let server: ReturnType<typeof Bun.serve>
let user: User

// A Pod: the reply policy route, the outbox and the stored objects.
beforeAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === '/api/reply-policies/resolve') return Response.json({ authorityUri: AUTHOR, mayReply: true, requiresApproval: false, ...policy.value })
      if (path === '/api/atproto/records') {
        const body = await request.json() as any
        outbox.push(body)
        return Response.json({ uri: `at://${user.atprotoDid}/${body.collection}/${body.rkey}`, cid: 'bafyquote' })
      }
      if (request.method === 'POST' && path.endsWith('/outbox')) {
        const activity = await request.json() as any
        outbox.push(activity)
        if (activity.type !== 'Create') return new Response(null, { status: 201 })
        const id = `${server.url.origin}/${user.userName}/data/${crypto.randomUUID()}`
        stored.set(id, { ...activity.object, id })
        return Response.json({ ...activity, object: { ...activity.object, id } }, { status: 201 })
      }
      const object = stored.get(request.url)
      return object ? Response.json(object) : new Response(null, { status: 404 })
    },
  })
  user = new User()
  user.userName = `publish${crypto.randomUUID().slice(0, 8)}`
  user.endpoint = server.url.origin
  user.webId = `${user.endpoint}/${user.userName}`
  user.token = 'fixture'
  user.atprotoDid = `did:plc:${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
  const [row] = await db.insert(users).values({
    name: user.userName, webId: user.webId, email: `${user.userName}@example.org`, providerEndpoint: user.endpoint,
  }).returning()
  user.userId = row.id
})
afterAll(async () => {
  if (!server) return
  server.stop(true)
  await db.delete(posts).where(eq(posts.authorId, user.userId))
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `${user.webId}/%`))
  await db.delete(postPairs).where(like(postPairs.firstUri, `${user.webId}/%`))
  await db.delete(atPosts).where(eq(atPosts.authorDid, user.atprotoDid!))
  await db.delete(users).where(eq(users.id, user.userId))
})

const publish = (input: Partial<PublishInput> & { content: string }) => publishPost(user, { audience: 'public', ...input })
const refusal = async (work: Promise<unknown>) => {
  try {
    await work
    return 'ok'
  } catch (error) {
    assert.ok(error instanceof PublishError, String(error))
    return `${error.status} ${error.translationKey}`
  }
}

integration('a post is published and kept as HTML, with its warning and hashtags', async () => {
  const published = await publish({ content: 'One <b>\nTwo #Cats', summary: 'Pets', formats: [{ start: 0, end: 3, style: 'bold' }] })
  assert.ok(published.network === 'activitypods')
  const note = outbox.at(-1).object
  assert.equal(note.content, published.post.content)
  assert.match(note.content, /^<p><strong>One<\/strong> &lt;b&gt;<br>Two <a href="[^"]+\/tags\/cats"/)
  assert.equal(note.summary, 'Pets')
  assert.equal(note.sensitive, true)
  assert.deepEqual(note.to, [`${user.webId}/followers`, PUBLIC])
})

integration('a reply reaches the author it answers and hangs under the post', async () => {
  const published = await publish({ content: 'Agreed', replyTo: PARENT })
  assert.ok(published.network === 'activitypods')
  const { object } = outbox.at(-1)
  assert.equal(object.inReplyTo, PARENT)
  assert.deepEqual(object.cc, [AUTHOR])
  assert.deepEqual(object.tag, [{ type: 'Mention', href: AUTHOR, name: '@bob@remote.example' }])
  assert.equal(published.post.replyParentUri, PARENT)
  assert.equal(published.post.replyRootUri, PARENT)

  const second = await publish({ content: 'And again', replyTo: published.post.objectUri })
  assert.ok(second.network === 'activitypods')
  assert.equal(second.post.replyRootUri, PARENT)
})

integration('a reply the author has to approve goes to the author alone, and one not allowed goes nowhere', async () => {
  policy.value = { requiresApproval: true, policyLabel: 'Followers can reply' }
  const published = await publish({ content: 'May I?', replyTo: PARENT })
  assert.ok(published.network === 'activitypods' && published.pendingApproval)
  assert.deepEqual(outbox.at(-1).object.to, [AUTHOR])
  assert.equal(outbox.at(-1).object.cc, undefined)
  assert.equal(published.post.isPublic, false)

  policy.value = { mayReply: false }
  const sent = outbox.length
  assert.equal(await refusal(publish({ content: 'Hm', replyTo: PARENT })), '403 reply.notAllowed')
  assert.equal(outbox.length, sent)
  policy.value = {}
})

integration('followers and mentioned posts never name the public, and a stranger is never let in by mistake', async () => {
  await publish({ content: 'Just us', audience: 'followers' })
  assert.deepEqual(outbox.at(-1).object.to, [`${user.webId}/followers`])
  const sent = outbox.length
  assert.equal(await refusal(publish({ content: 'Nobody here', audience: 'mentioned' })), '422 posts.mentionRequired')
  assert.equal(await refusal(publish({ content: 'Hi @bob@nobody.invalid', audience: 'mentioned' })), '422 posts.mentionUnknown')
  assert.equal(outbox.length, sent)
  await publish({ content: 'Psst', audience: 'mentioned', replyTo: PARENT })
  assert.deepEqual(outbox.at(-1).object.to, [AUTHOR])
})

integration('a retry with the same key publishes once, and the key belongs to one post', async () => {
  const first = await publish({ content: 'Once', idempotencyKey: 'k1' })
  const sent = outbox.length
  const again = await publish({ content: 'Once', idempotencyKey: 'k1' })
  assert.ok(first.network === 'activitypods' && again.network === 'activitypods')
  assert.equal(again.post.id, first.post.id)
  assert.equal(outbox.length, sent)
  assert.equal(await refusal(publish({ content: 'Other', idempotencyKey: 'k1' })), '409 posts.idempotencyKeyConflict')
})

integration('a quote of a Bluesky post is a Bluesky record; a private one or one with pictures is refused', async () => {
  const uri = `at://${user.atprotoDid}/app.bsky.feed.post/3kquoted`
  await db.insert(atPosts).values({ authorDid: user.atprotoDid!, rkey: '3kquoted', atUri: uri, cid: 'bafyq', content: 'Quoted' })
  const published = await publish({ content: 'Look #Cats', quoteOf: uri, summary: 'Pets' })
  assert.ok(published.network === 'atproto')
  const { record } = outbox.at(-1)
  assert.equal(record.text, 'CW: Pets\n\nLook #Cats')
  assert.deepEqual(record.embed, { $type: 'app.bsky.embed.record', record: { uri, cid: 'bafyq' } })
  assert.deepEqual(record.facets[0].index, { byteStart: 15, byteEnd: 20 })
  assert.equal(await refusal(publish({ content: 'x', quoteOf: uri, audience: 'followers' })), '422 posts.atPublicOnly')
  assert.equal(await refusal(publish({ content: 'x', quoteOf: uri, attachmentIds: [crypto.randomUUID()] })), '422 posts.atMediaUnsupported')
})

integration('only the author deletes a post, and it leaves Memory once the Pod took it', async () => {
  const published = await publish({ content: 'Oops' })
  assert.ok(published.network === 'activitypods')
  const uri = published.post.objectUri!
  const stranger = new User()
  stranger.loadUser({ ...user, userId: user.userId + 1_000_000 })
  assert.equal(await refusal(deleteOwnPost(stranger, uri)), '403 posts.deleteForbidden')
  await deleteOwnPost(user, uri)
  const last = outbox.at(-1)
  assert.equal(last.type, 'Delete')
  assert.equal(last.object, uri)
  assert.deepEqual(last.to, [`${user.webId}/followers`, PUBLIC])
  assert.equal((await db.select().from(posts).where(inArray(posts.objectUri, [uri]))).length, 0)
})

const cameBack = (objectUri: string, authorWebId = user.webId) =>
  ({ objectUri, authorWebId, authorName: user.userName, content: 'Oops', createdAt: new Date() })
const shownCopy = async (uri: string) =>
  (await db.select({ visible: apRemotePosts.isPublic }).from(apRemotePosts).where(eq(apRemotePosts.objectUri, uri)))[0]?.visible

integration('a deleted post also goes where it had come back over either network, and a late copy stays out', async () => {
  const published = await publish({ content: 'Oops again' })
  assert.ok(published.network === 'activitypods')
  const uri = published.post.objectUri!
  const twin = `at://${user.atprotoDid}/app.bsky.feed.post/3ktwin`
  const stranger = `${user.endpoint}/someone/data/1`
  await db.insert(apRemotePosts).values([cameBack(uri), cameBack(stranger, `${user.endpoint}/someone`)])
  await db.insert(atPosts).values({ authorDid: user.atprotoDid!, rkey: '3ktwin', atUri: twin, content: 'Oops again' })
  await db.insert(postPairs).values([{ firstUri: uri, secondUri: twin }, { firstUri: uri, secondUri: stranger }])
  try {
    await deleteOwnPost(user, uri)
    assert.equal(await shownCopy(uri), false)
    assert.equal((await db.select().from(atPosts).where(eq(atPosts.atUri, twin)))[0]?.isPublic, false)
    // A pair can't take out what isn't theirs.
    assert.equal(await shownCopy(stranger), true)
  } finally {
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, stranger))
  }

  const early = await publish({ content: 'Gone before it came back' })
  assert.ok(early.network === 'activitypods')
  await deleteOwnPost(user, early.post.objectUri!)
  await db.insert(apRemotePosts).values(cameBack(early.post.objectUri!)).onConflictDoNothing()
  assert.equal(await shownCopy(early.post.objectUri!), false)
})

integration('their own post from another app can be deleted here, someone else\'s cannot', async () => {
  const mine = `${user.webId}/data/elsewhere`
  const theirs = `${user.endpoint}/someone/data/2`
  stored.set(mine, { id: mine, type: 'Note', to: [PUBLIC] })
  await db.insert(apRemotePosts).values([cameBack(mine), cameBack(theirs, `${user.endpoint}/someone`)])
  try {
    assert.equal(await refusal(deleteOwnPost(user, theirs)), '404 posts.editNotFound')
    await deleteOwnPost(user, mine)
    assert.equal(outbox.at(-1).object, mine)
    assert.equal(await shownCopy(mine), false)
    assert.equal(await refusal(deleteOwnPost(user, mine)), '404 posts.editNotFound')
  } finally {
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, theirs))
  }
})
