import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq, like } from 'drizzle-orm'
import { apRemotePosts, atPosts, atRecords, postPairs } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { atBridgeIngestionService } from './AtBridgeIngestionService'
import { withdrawObject } from './ApRemoteIngestionService'
import { savePostPairs } from './bridgedCopies'
import { removeDeletedPairs, removePostDeletedElsewhere, removeRowsDeletedElsewhere } from './ownPostCopies'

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

integration('a post deleted before Memory knew its other version, or before that arrived, stays gone', async () => {
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
  const did = `did:plc:late${id}`
  const webId = `https://pod.example/late-${id}`
  const at = (key: string) => `at://${did}/app.bsky.feed.post/${key}`
  const ap = (key: string) => `${webId}/data/${key}`
  const event = (operation: 'create' | 'delete', key: string, source = 'own-repository') =>
    atBridgeIngestionService.processBridgeEvent({
      seq: 0, did, eventType: '#commit', verifiedAt: new Date().toISOString(), source,
      commit: { rev: '1', operation, collection: 'app.bsky.feed.post', rkey: key, cid: 'bafy',
        record: operation === 'create' ? { text: key, createdAt: new Date().toISOString() } : null, signatureValid: true },
    })
  const arrives = (key: string, author = webId) => db.insert(apRemotePosts)
    .values({ objectUri: `${author}/data/${key}`, authorWebId: author, authorName: 'x', content: key, createdAt: new Date() })
    .onConflictDoNothing({ target: apRemotePosts.objectUri })
  const shownOnFediverse = async (uri: string) => (await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, uri)))[0]?.isPublic
  const shownOnBluesky = async (key: string) => (await db.select().from(atPosts).where(eq(atPosts.atUri, at(key))))[0]?.isPublic
  const [user] = await db.insert(users).values({ name: `late-${id}`, webId, email: `${id}@example.org`, providerEndpoint: 'https://pod.example', atprotoDid: did }).returning()
  try {
    // Deleted, then the pair, then the version on the fediverse.
    await event('create', 'one')
    await event('delete', 'one')
    await savePostPairs([{ first: at('one'), second: ap('one') }])
    await arrives('one')
    assert.equal(await shownOnFediverse(ap('one')), false)

    // Deleted, then the version on the fediverse, then the pair. Memory never saw the post itself.
    await event('delete', 'two')
    await arrives('two')
    assert.equal(await shownOnFediverse(ap('two')), true)
    await savePostPairs([{ first: at('two'), second: ap('two') }])
    assert.equal(await shownOnFediverse(ap('two')), false)

    // Left from before: only a look over all pairs finds it.
    await event('delete', 'three')
    await arrives('three')
    await db.insert(postPairs).values({ firstUri: at('three'), secondUri: ap('three') })
    // Someone else's post in a wrong pair stays, and so does a post that is deleted nowhere.
    const other = `${webId}x`
    await arrives('three', other)
    await db.insert(postPairs).values({ firstUri: at('three'), secondUri: `${other}/data/three` })
    await event('create', 'four')
    await arrives('four')
    await savePostPairs([{ first: at('four'), second: ap('four') }])
    assert.ok(await removeDeletedPairs() >= 1)
    assert.equal(await shownOnFediverse(ap('three')), false)
    assert.equal(await shownOnFediverse(`${other}/data/three`), true)
    assert.equal(await shownOnFediverse(ap('four')), true)
    assert.equal(await shownOnBluesky('four'), true)

    // The other way: deleted on the fediverse, its post on ATProto goes too.
    await db.insert(posts).values({ authorId: user.id, content: 'four', objectUri: ap('four'), isPublic: true })
    await removePostDeletedElsewhere(`${webId}x`, ap('four'))
    assert.equal(await shownOnBluesky('four'), true)
    await removePostDeletedElsewhere(webId, ap('four'))
    assert.equal(await shownOnBluesky('four'), false)
    assert.deepEqual(await db.select().from(posts).where(eq(posts.authorId, user.id)), [])
    // And when the pair is learned only after that delete.
    await event('create', 'six')
    await withdrawObject(ap('six'), webId, null)
    await savePostPairs([{ first: at('six'), second: ap('six') }])
    assert.equal(await shownOnBluesky('six'), false)
    // And when the post itself comes last.
    await withdrawObject(ap('seven'), webId, null)
    await savePostPairs([{ first: at('seven'), second: ap('seven') }])
    await event('create', 'seven')
    assert.equal(await shownOnBluesky('seven'), false)
    // Memory's own row, left from before.
    await db.insert(posts).values(['eight', 'nine'].map(key => ({ authorId: user.id, content: key, objectUri: ap(key), isPublic: true })))
    await withdrawObject(ap('nine'), webId, null)
    assert.equal(await removeRowsDeletedElsewhere(), 1)
    assert.deepEqual((await db.select().from(posts).where(eq(posts.authorId, user.id))).map(row => row.content), ['eight'])
    // An outside account's delete of a post Memory never had leaves no note.
    await event('delete', 'five', 'wss://relay.example')
    assert.equal((await db.select().from(atRecords).where(eq(atRecords.atUri, at('five')))).length, 0)
    assert.equal(await removeDeletedPairs(), 0)
  } finally {
    await db.delete(atPosts).where(eq(atPosts.authorDid, did))
    await db.delete(atRecords).where(eq(atRecords.authorDid, did))
    await db.delete(postPairs).where(like(postPairs.firstUri, `at://${did}/%`))
    await db.delete(posts).where(eq(posts.authorId, user.id))
    await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `${webId}%`))
    await db.delete(users).where(eq(users.webId, webId))
  }
})
