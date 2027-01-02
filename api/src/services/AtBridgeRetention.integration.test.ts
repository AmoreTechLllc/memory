import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atPosts, atRecords } from '../db/atBridgeSchema'
import { bookmarks, posts, users } from '../db/schema'
import { readAtBridgeRetentionConfig, reportAtBridgeRetention, runAtBridgeRetention, unhurried } from './AtBridgeRetentionService'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'

class Rollback extends Error {}

test.skipIf(!enabled)('old posts from other servers go, unless someone here wrote, saved, answered or liked them', async () => {
  const id = crypto.randomUUID().replace(/-/g, '')
  const did = `did:plc:me${id}`
  const webId = `https://pod.example/${id}`
  const there = (name: string) => `https://remote.example/${id}/${name}`
  const sky = (name: string, author = `did:plc:other${id}`) => `at://${author}/app.bsky.feed.post/${name}`
  const old = new Date('2000-01-01T00:00:00Z')

  await db.transaction(async tx => {
    const before = await reportAtBridgeRetention(tx)
    const [me] = await tx.insert(users).values({
      name: 'me', webId, email: `${id}@example.com`, providerEndpoint: 'https://pod.example', atprotoDid: did,
    }).returning()
    const mine = `${webId}/note`
    await tx.insert(posts).values([
      { content: 'mine', isPublic: true, authorId: me.id, objectUri: mine },
      { content: 'my answer', isPublic: true, authorId: me.id, replyParentUri: there('answered'), replyRootUri: there('thread') },
    ])
    await tx.insert(bookmarks).values([
      { userId: me.id, objectUri: there('saved'), source: 'activitypods' },
      { userId: me.id, atUri: sky('saved'), source: 'atproto' },
    ])

    const apPost = (name: string, extra: Partial<typeof apRemotePosts.$inferInsert> = {}) => ({
      objectUri: there(name), authorWebId: there('author'), authorName: 'a', content: 'x', createdAt: old, ingestedAt: old, ...extra,
    })
    await tx.insert(apRemotePosts).values([
      apPost('gone'), apPost('gone-too', { replyParentUri: there('someone-else') }),
      apPost('saved'), apPost('answered'), apPost('thread'), apPost('liked'), apPost('reposted'),
      apPost('answers-me', { replyParentUri: mine }), apPost('quotes-me', { quotedPostUri: mine }),
      apPost('by-me', { authorWebId: webId }), apPost('new', { ingestedAt: new Date() }),
      apPost('deleted', { deletedAt: old, content: '', isPublic: false }),
    ])

    const atPost = (name: string, extra: Partial<typeof atPosts.$inferInsert> = {}) => ({
      authorDid: `did:plc:other${id}`, rkey: name, atUri: sky(name), content: 'x', ingestedAt: old, ...extra,
    })
    const myPost = sky('mine', did)
    await tx.insert(atPosts).values([
      atPost('gone'), atPost('saved'), atPost('quoted'), atPost('new', { ingestedAt: new Date() }),
      atPost('answers-me', { replyRootUri: myPost }), atPost('quotes-me', { embeds: { record: { uri: myPost } } }),
      atPost('mine', { authorDid: did, atUri: myPost, embeds: { record: { record: { uri: sky('quoted') } } } }),
    ])

    const record = (name: string, extra: Partial<typeof atRecords.$inferInsert> = {}) => ({
      authorDid: `did:plc:other${id}`, collection: 'app.bsky.feed.post', rkey: name, atUri: `at://record/${id}/${name}`,
      record: { text: 'x' }, ingestedAt: old, ...extra,
    })
    await tx.insert(atRecords).values([
      record('gone'), record('gone-announce', { collection: 'canonical.share', record: { object: { canonicalObjectId: there('gone') } } }),
      record('gone-inactive', { isActive: false }),
      record('follow', { collection: 'app.bsky.graph.follow' }),
      record('likes-me', { collection: 'app.bsky.feed.like', record: { subject: { uri: myPost } } }),
      record('reposts-me', { collection: 'canonical.share', record: { object: { canonicalObjectId: mine } } }),
      record('saved', { atUri: sky('saved') }),
      record('my-like', { authorDid: did, collection: 'canonical.reaction', record: { subject: { uri: there('liked') } } }),
      record('my-repost', { authorDid: webId, collection: 'canonical.share', record: { object: { canonicalObjectId: there('reposted') } } }),
      record('my-undone', { authorDid: did, isActive: false }),
    ])

    // The old rows date from 2000 and the windows from after it, so whatever else is in the tables is left alone.
    const config = {
      ...readAtBridgeRetentionConfig(Object.fromEntries(['AP_POSTS', 'AT_POSTS', 'AT_RECORDS', 'INACTIVE_RECORDS']
        .map(name => [`AT_BRIDGE_RETENTION_${name}_DAYS`, '9000'])) as unknown as NodeJS.ProcessEnv),
      batchSize: 1,
    }
    const expected = { deletedApPosts: 2, deletedAtPosts: 1, deletedStoryAtRecords: 0, deletedActiveAtRecords: 2, deletedInactiveAtRecords: 1 }
    expect(await runAtBridgeRetention({ ...config, dryRun: true }, tx)).toEqual(expected)
    const report = await reportAtBridgeRetention(tx)
    const added = (table: keyof typeof report) => ({
      rows: report[table].rows - before[table].rows, lastDay: report[table].lastDay - before[table].lastDay,
      removable: report[table].wouldRemove['30d'] - before[table].wouldRemove['30d'],
    })
    expect(added('ap_remote_posts')).toEqual({ rows: 12, lastDay: 1, removable: 2 })
    expect(added('at_posts')).toEqual({ rows: 7, lastDay: 1, removable: 1 })
    expect(added('at_records')).toEqual({ rows: 10, lastDay: 0, removable: 2 })

    expect(await runAtBridgeRetention(config, tx)).toEqual(expected)
    const left = async (query: ReturnType<typeof sql>) => (await tx.execute(query) as unknown as { rows: { k: string }[] }).rows.map(row => row.k).sort()
    expect(await left(sql`SELECT split_part(object_uri, '/', 5) AS k FROM ap_remote_posts WHERE object_uri LIKE ${there('') + '%'}`))
      .toEqual(['answered', 'answers-me', 'by-me', 'deleted', 'liked', 'new', 'quotes-me', 'reposted', 'saved', 'thread'])
    expect(await left(sql`SELECT rkey AS k FROM at_posts WHERE at_uri LIKE ${`%${id}%`}`)).toEqual(['answers-me', 'mine', 'new', 'quoted', 'quotes-me', 'saved'])
    expect(await left(sql`SELECT rkey AS k FROM at_records WHERE at_uri LIKE ${`%${id}%`}`))
      .toEqual(['follow', 'likes-me', 'my-like', 'my-repost', 'my-undone', 'reposts-me', 'saved'])
    throw new Rollback()
  }).catch(error => { if (!(error instanceof Rollback)) throw error })
})

test.skipIf(!enabled)('posts of followed people, and what those shared, quoted or answered, stay for the longer window', async () => {
  const id = crypto.randomUUID().replace(/-/g, '')
  const there = (name: string) => `https://remote.example/${id}/${name}`
  const friendDid = `did:plc:friend${id}`
  const sky = (name: string, author = `did:plc:other${id}`) => `at://${author}/app.bsky.feed.post/${name}`
  const old = new Date('2000-01-01T00:00:00Z')

  await db.transaction(async tx => {
    const apPost = (name: string, extra: Partial<typeof apRemotePosts.$inferInsert> = {}) => ({
      objectUri: there(name), authorWebId: there('stranger'), authorName: 'a', content: 'x', createdAt: old, ingestedAt: old, ...extra,
    })
    await tx.insert(apRemotePosts).values([
      apPost('gone'), apPost('shared'), apPost('answered'), apPost('quoted'),
      apPost('friend', { authorWebId: there('them'), replyParentUri: there('answered'), quotedPostUri: there('quoted') }),
    ])
    const atPost = (name: string, extra: Partial<typeof atPosts.$inferInsert> = {}) => ({
      authorDid: `did:plc:other${id}`, rkey: name, atUri: sky(name), content: 'x', ingestedAt: old, ...extra,
    })
    await tx.insert(atPosts).values([
      atPost('gone'), atPost('shared'), atPost('quoted'),
      atPost('friend', { authorDid: friendDid, atUri: sky('friend', friendDid), embeds: { record: { uri: sky('quoted') } } }),
    ])
    const record = (name: string, extra: Partial<typeof atRecords.$inferInsert> = {}) => ({
      authorDid: friendDid, collection: 'app.bsky.feed.post', rkey: name, atUri: `at://record/${id}/${name}`,
      record: { text: 'x' }, ingestedAt: old, ...extra,
    })
    await tx.insert(atRecords).values([
      record('gone', { authorDid: `did:plc:other${id}` }), record('friend'),
      record('friend-like', { collection: 'app.bsky.feed.like', record: { subject: { uri: sky('gone') } } }),
      record('friend-repost', { collection: 'app.bsky.feed.repost', record: { subject: { uri: sky('shared') } } }),
      record('friend-share', { authorDid: there('them'), collection: 'canonical.share', record: { object: { canonicalObjectId: there('shared') } } }),
    ])

    const config = {
      ...readAtBridgeRetentionConfig(Object.fromEntries(['AP_POSTS', 'AT_POSTS', 'AT_RECORDS', 'INACTIVE_RECORDS']
        .map(name => [`AT_BRIDGE_RETENTION_${name}_DAYS`, '9000'])) as unknown as NodeJS.ProcessEnv),
      followedRetentionDays: 20_000,
    }
    const followed = { ids: [there('them'), friendDid], complete: true, missing: [] }
    const removed = (deletedApPosts: number, deletedAtPosts: number, deletedActiveAtRecords: number) =>
      ({ deletedApPosts, deletedAtPosts, deletedStoryAtRecords: 0, deletedActiveAtRecords, deletedInactiveAtRecords: 0 })

    // While the follows aren't all known, nothing goes before the longer window ends.
    expect(await runAtBridgeRetention(config, tx, { ...followed, complete: false })).toEqual(removed(0, 0, 0))
    expect(await runAtBridgeRetention({ ...config, dryRun: true }, tx, followed)).toEqual(removed(1, 1, 2))
    const [alone, known] = [await reportAtBridgeRetention(tx), await reportAtBridgeRetention(tx, followed)]
    expect(['ap_remote_posts', 'at_posts', 'at_records'].map(table => {
      const [before, after] = [alone[table as keyof typeof alone], known[table as keyof typeof known]]
      return [after.followed - before.followed, before.wouldRemove['30d'] - after.wouldRemove['30d']]
    })).toEqual([[4, 4], [3, 3], [3, 3]])

    expect(await runAtBridgeRetention(config, tx, followed)).toEqual(removed(1, 1, 2))
    const left = async (query: ReturnType<typeof sql>) => (await tx.execute(query) as unknown as { rows: { k: string }[] }).rows.map(row => row.k).sort()
    expect(await left(sql`SELECT split_part(object_uri, '/', 5) AS k FROM ap_remote_posts WHERE object_uri LIKE ${there('') + '%'}`))
      .toEqual(['answered', 'friend', 'quoted', 'shared'])
    expect(await left(sql`SELECT rkey AS k FROM at_posts WHERE at_uri LIKE ${`%${id}%`}`)).toEqual(['friend', 'quoted', 'shared'])
    expect(await left(sql`SELECT rkey AS k FROM at_records WHERE at_uri LIKE ${`%${id}%`}`)).toEqual(['friend', 'friend-repost', 'friend-share'])
    // Once the longer window has passed they go too.
    expect(await runAtBridgeRetention({ ...config, followedRetentionDays: 90 }, tx, followed)).toEqual(removed(4, 3, 3))
    throw new Rollback()
  }).catch(error => { if (!(error instanceof Rollback)) throw error })
})

test.skipIf(!enabled)('a statement over a whole table gets more time and one core, and other queries keep theirs', async () => {
  const settings = sql`SELECT current_setting('statement_timeout') AS limit, current_setting('max_parallel_workers_per_gather') AS workers`
  const rowOf = (result: unknown) => (result as { rows: { limit: string, workers: string }[] }).rows[0]
  const before = rowOf(await db.execute(settings))
  expect(rowOf(await unhurried(db, settings))).toEqual({ limit: '20min', workers: '0' })
  expect(rowOf(await db.execute(settings))).toEqual(before)
})
