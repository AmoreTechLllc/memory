import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { apRemotePosts, atPosts, atRecords, postPairs } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { atBridgeIngestionService } from './AtBridgeIngestionService'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')

integration('what an account does in a Bluesky app reaches its posts here, and nobody else can change them', async () => {
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
  const did = `did:plc:own${id}`
  const objectUri = `https://pod.example/own-${id}/data/1`
  const rkey = '3kpair' + id.slice(0, 6)
  const event = (operation: 'create' | 'update' | 'delete', key: string, record: Record<string, unknown> | null, by = did) =>
    atBridgeIngestionService.processBridgeEvent({
      seq: 0, did: by, eventType: '#commit', verifiedAt: new Date().toISOString(), source: 'own-repository',
      commit: { rev: '1', operation, collection: 'app.bsky.feed.post', rkey: key, cid: 'bafy', record, signatureValid: true },
    })
  const written = async () => (await db.select({ content: posts.content }).from(posts).where(eq(posts.objectUri, objectUri)))[0]?.content
  const [user] = await db.insert(users).values({
    name: `own-${id}`, webId: `https://pod.example/own-${id}`, email: `${id}@example.org`,
    providerEndpoint: 'https://pod.example', atprotoDid: did,
  }).returning()
  try {
    await db.insert(posts).values({ authorId: user.id, content: '<p>Written here</p>', objectUri, isPublic: true })
    await db.insert(postPairs).values([
      { firstUri: objectUri, secondUri: `at://${did}/app.bsky.feed.post/${rkey}` },
      { firstUri: objectUri, secondUri: `at://${did}x/app.bsky.feed.post/${rkey}` },
    ])

    assert.equal(await event('create', '3kpicture', { text: '', embed: { $type: 'app.bsky.embed.images', images: [] }, createdAt: new Date().toISOString() }), true)
    const [picture] = await db.select().from(atPosts).where(eq(atPosts.atUri, `at://${did}/app.bsky.feed.post/3kpicture`))
    assert.equal(picture?.content, '')
    assert.equal(picture?.isPublic, true)

    // Another account whose post is paired with this one, wrongly, has no say over it.
    await event('update', rkey, { text: 'Not mine' }, `${did}x`)
    await event('delete', rkey, null, `${did}x`)
    assert.equal(await written(), '<p>Written here</p>')

    await event('update', rkey, { text: 'Edited <there>' })
    assert.equal(await written(), '<p>Edited &lt;there&gt;</p>')
    await event('delete', rkey, null)
    assert.equal(await written(), undefined)

    // Written in the Bluesky app: once deleted there, the same post on the fediverse goes too.
    const there = `https://pod.example/own-${id}/data/2`
    await db.insert(postPairs).values({ firstUri: `at://${did}/app.bsky.feed.post/3kpicture`, secondUri: there })
    await db.insert(apRemotePosts).values({ objectUri: there, authorWebId: user.webId, authorName: 'x', content: 'x', createdAt: new Date() })
    await event('delete', '3kpicture', null)
    const [copy] = await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, there))
    assert.equal(copy?.isPublic, false)
  } finally {
    for (const author of [did, `${did}x`]) {
      await db.delete(atPosts).where(eq(atPosts.authorDid, author))
      await db.delete(atRecords).where(eq(atRecords.authorDid, author))
    }
    await db.delete(postPairs).where(eq(postPairs.firstUri, objectUri))
    await db.delete(postPairs).where(eq(postPairs.firstUri, `at://${did}/app.bsky.feed.post/3kpicture`))
    await db.delete(apRemotePosts).where(eq(apRemotePosts.authorWebId, user.webId))
    await db.delete(posts).where(eq(posts.authorId, user.id))
    await db.delete(users).where(eq(users.id, user.id))
  }
})
