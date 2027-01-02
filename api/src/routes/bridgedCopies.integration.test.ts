import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import { eq, inArray, like, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { apRemotePosts, atIdentities, atPosts, atRecords, postPairs } from '../db/atBridgeSchema'
import { handleFromServer, recordsCopiedFrom, savePostPairs, withOriginalAccounts } from '../services/bridgedCopies'
import type { ShownPost } from '../services/countsRefresh'
import { attachOriginCounts, recordOriginCounts } from '../services/originCounts'
import { queryFeedCandidates } from './atBridge'
import atBridgeWebhookPlugin from './atBridgeWebhook'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
const host = `${run}.example`
const did = (name: string) => `did:plc:${run}${name}`
const post = (author: string, rkey: string) => `at://${did(author)}/app.bsky.feed.post/${rkey}`
const copyOf = (uri: string) => `https://bsky.brid.gy/convert/ap/${uri}`
const copiedAccount = (name: string) => `https://bsky.brid.gy/ap/${did(name)}`
const at = new Date()

const ada = `https://${host}/users/ada`
const note = (id: string) => `${ada}/statuses/${id}`
const noteUrl = (id: string) => `https://${host}/@ada/${id}`
const own = `https://${host}/pod/note/1`

const atRow = (author: string, rkey: string, more = {}) =>
  ({ authorDid: did(author), rkey, atUri: post(author, rkey), content: rkey, createdAt: at, ...more })
const apRow = (objectUri: string, authorWebId: string, more = {}) =>
  ({ objectUri, authorWebId, authorName: 'x', authorDomain: new URL(authorWebId).host, content: 'x', createdAt: at, ...more })
const record = (author: string, rkey: string, value: object, collection = 'app.bsky.feed.post') =>
  ({ authorDid: did(author), collection, rkey, atUri: `at://${did(author)}/${collection}/${rkey}`, record: value, createdAt: at })

let userId = 0
beforeAll(async () => {
  if (!enabled) return
  const [user] = await db.insert(users).values({ name: run, webId: `https://${host}/pod`, email: `${run}@example.test`, password: '', providerName: 'x', providerEndpoint: `https://${host}` } as never).returning({ id: users.id })
  userId = user!.id
  await db.insert(posts).values({ content: 'own', isPublic: true, authorId: userId, objectUri: own, createdAt: at })
  await db.insert(atIdentities).values([
    { did: did('bob'), handle: `bob.${run}.test` },
    { did: did('adacopy'), handle: `ada.${host}.ap.brid.gy` },
    { did: did('liar'), handle: `liar.${run}.test` },
    { did: did('elsewhere'), handle: 'ada.other.example.ap.brid.gy' },
  ])
  await db.insert(atPosts).values([
    atRow('bob', 'both', { hashtags: ['#tides'] }), atRow('bob', 'gone', { isPublic: false }), atRow('bob', 'untagged'),
    atRow('adacopy', 'copy1'), atRow('adacopy', 'nooriginal'), atRow('adacopy', 'ownpost'),
    atRow('liar', 'claim'), atRow('elsewhere', 'claim'),
  ])
  await db.insert(atRecords).values([
    record('adacopy', 'copy1', { bridgyOriginalUrl: noteUrl('1') }),
    record('adacopy', 'nooriginal', { bridgyOriginalUrl: noteUrl('404') }),
    record('adacopy', 'ownpost', { bridgyOriginalUrl: own }),
    record('liar', 'claim', { bridgyOriginalUrl: noteUrl('1') }),
    record('elsewhere', 'claim', { bridgyOriginalUrl: noteUrl('1') }),
    record('fan', 'r1', { subject: { uri: copyOf(post('bob', 'both')) } }, 'app.bsky.feed.repost'),
    record('fan', 'r2', { subject: { uri: post('adacopy', 'copy1') } }, 'app.bsky.feed.repost'),
    record('fan', 'r3', { subject: { uri: post('liar', 'claim') } }, 'app.bsky.feed.repost'),
  ])
  await db.insert(apRemotePosts).values([
    apRow(note('1'), ada, { canonicalUrl: noteUrl('1') }),
    apRow(copyOf(post('bob', 'both')), copiedAccount('bob'), { hashtags: ['tides'] }),
    apRow(copyOf(post('bob', 'gone')), copiedAccount('bob')),
    apRow(copyOf(post('bob', 'untagged')), copiedAccount('bob'), { hashtags: ['tides'] }),
    apRow(copyOf(post('bob', 'notstored')), copiedAccount('bob')),
    // Not the bridge's actor for that account.
    apRow(copyOf(post('bob', 'both')) + '#x', copiedAccount('liar')),
  ])
})
afterAll(async () => {
  if (!userId) return
  await db.delete(postPairs).where(like(postPairs.secondUri, `%${run}%`))
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `%${run}%`))
  await db.delete(atPosts).where(like(atPosts.authorDid, `%${run}%`))
  await db.delete(atRecords).where(like(atRecords.authorDid, `%${run}%`))
  await db.delete(atIdentities).where(inArray(atIdentities.did, ['bob', 'adacopy', 'liar', 'elsewhere'].map(did)))
  await db.delete(posts).where(eq(posts.authorId, userId))
  await db.delete(users).where(eq(users.id, userId))
})

const shown = async (params: Partial<Parameters<typeof queryFeedCandidates>[0]> = {}) =>
  (await queryFeedCandidates({ fetchLimit: 300, ...params })).filter(row => (row.atUri ?? row.objectUri ?? '').includes(run))
const addresses = (rows: Awaited<ReturnType<typeof shown>>) => rows.map(row => row.atUri ?? row.objectUri!).sort()
const sorted = (...uris: string[]) => uris.sort()

integration('Following both an account and its Bridgy Fed copy shows each post once, as the original', async () => {
  const rows = await shown({ followedAuthorIds: [did('bob'), copiedAccount('bob'), ada, did('adacopy')] })
  expect(addresses(rows)).toEqual(sorted(
    post('bob', 'both'), post('bob', 'untagged'), note('1'),
    // Memory doesn't have these originals, or they are no longer public: the copy is all there is.
    copyOf(post('bob', 'gone')), copyOf(post('bob', 'notstored')), post('adacopy', 'nooriginal'), post('adacopy', 'ownpost'),
  ))
})

integration('Following only the copy keeps showing its posts', async () => {
  expect(addresses(await shown({ followedAuthorIds: [did('adacopy')] })))
    .toEqual(sorted(post('adacopy', 'copy1'), post('adacopy', 'nooriginal'), post('adacopy', 'ownpost')))
  // Through a Bluesky account's fediverse copy, the original account's posts come in its place.
  const followed = [...withOriginalAccounts([copiedAccount('bob')])]
  expect(addresses(await shown({ followedAuthorIds: followed }))).toContain(post('bob', 'both'))
  expect(addresses(await shown({ followedAuthorIds: followed }))).not.toContain(copyOf(post('bob', 'both')))
})

integration('a feed of everything leaves out copies, and only what the bridge made', async () => {
  const all = addresses(await shown())
  for (const copy of [copyOf(post('bob', 'both')), post('adacopy', 'copy1'), post('adacopy', 'ownpost')]) expect(all).not.toContain(copy)
  for (const kept of [post('bob', 'both'), note('1'), own, post('liar', 'claim'), post('elsewhere', 'claim')]) expect(all).toContain(kept)
})

integration('one network\'s feed, a hashtag the original lacks and a post asked for by address keep the copy', async () => {
  const copy = copyOf(post('bob', 'both'))
  expect(addresses(await shown({ source: 'activitypods' }))).toContain(copy)
  expect(addresses(await shown({ uris: [copy] }))).toEqual([copy])
  const tagged = addresses(await shown({ hashtag: 'tides' }))
  expect(tagged).toEqual(sorted(post('bob', 'both'), copyOf(post('bob', 'untagged'))))
})

integration('a repost of a copy shows on the original, but not on a post someone only claims to have copied', async () => {
  const reposted = (await shown()).filter(row => row.repostGroup)
  expect(addresses(reposted)).toEqual(sorted(post('bob', 'both'), note('1'), post('liar', 'claim')))
  const following = await shown({ followedAuthorIds: [did('fan')] })
  expect(addresses(following)).toEqual(sorted(post('bob', 'both'), note('1'), post('liar', 'claim')))
  // Whoever hides that person's reposts doesn't get them, in the feed of everyone they follow or of everything.
  const hiddenReposters = new Set([did('fan').toLowerCase()])
  expect(await shown({ followedAuthorIds: [did('fan')], hiddenReposters })).toEqual([])
  const all = await shown({ hiddenReposters })
  expect(all.filter(row => row.repostGroup?.actors.some(actor => actor.actorId === did('fan')))).toEqual([])
  expect(addresses(all)).toContain(post('bob', 'both'))
})

integration('a post our own account has on both networks shows once, as it was first written', async () => {
  const eve = `https://${host}/eve`
  const eveNote = (id: string) => `${eve}/data/${id}`
  const names = ['app', 'pod', 'mine', 'hidden', 'swapped']
  await db.insert(atPosts).values([...names.map(name => atRow('eve', name)), atRow('mia', 'mine')])
  await db.insert(apRemotePosts).values(names.map(name => apRow(eveNote(name), eve)).concat(apRow(eveNote('gone'), eve)))
  await db.insert(atRecords).values(record('fan', 'r9', { subject: { uri: post('eve', 'pod') } }, 'app.bsky.feed.repost'))
  await db.update(atPosts).set({ isPublic: false }).where(eq(atPosts.atUri, post('eve', 'hidden')))

  const before = process.env.AP_BRIDGE_SECRET
  process.env.AP_BRIDGE_SECRET = before || 'a-secret-of-this-test-alone-000000000'
  const secret = process.env.FIREHOSE_BRIDGE_SECRET || process.env.AP_BRIDGE_SECRET
  const send = async (pairs: object[], given = secret) => atBridgeWebhookPlugin.handle(new Request('http://localhost/at/webhook/same-posts', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-secret': given }, body: JSON.stringify({ pairs }),
  }))
  const pairs = [
    { first: post('eve', 'app'), second: eveNote('app') },
    { first: eveNote('pod'), second: post('eve', 'pod') },
    { first: own, second: post('mia', 'mine') },
    // Its first is no longer public: the other one is all there is.
    { first: post('eve', 'hidden'), second: eveNote('hidden') },
    { first: post('eve', 'swapped'), second: eveNote('swapped') },
  ]
  expect((await send(pairs, 'wrong')).status).toBe(401)
  expect(await (await send([...pairs, { first: eveNote('pod'), second: eveNote('app') }, { first: post('eve', 'x'), second: `${eve}/${'x'.repeat(2100)}` }])).json())
    .toEqual({ saved: 5, ignored: 2 })
  // Said again, and one of them the other way round: never both hidden.
  expect((await send([pairs[0]!, { first: eveNote('swapped'), second: post('eve', 'swapped') }])).status).toBe(200)
  if (before === undefined) delete process.env.AP_BRIDGE_SECRET

  const mine = (uris: string[]) => uris.filter(uri => uri.includes(`${run}eve`) || uri.startsWith(eve) || uri.includes(`${run}mia`) || uri === own)
  const once = sorted(post('eve', 'app'), eveNote('pod'), eveNote('hidden'), eveNote('swapped'), eveNote('mine'), post('eve', 'mine'), eveNote('gone'))
  const all = await shown()
  expect(mine(addresses(all))).toEqual(sorted(...once, own))
  // A repost of the one left out shows on the other.
  expect(addresses(all.filter(row => row.repostGroup))).toContain(eveNote('pod'))
  expect(addresses(await shown({ followedAuthorIds: [eve, did('eve')] }))).toEqual(once)
  // Followed on one network only: that network's post is the one the feed can hold.
  expect(addresses(await shown({ followedAuthorIds: [did('eve')] }))).toContain(post('eve', 'pod'))
  expect(addresses(await shown({ followedAuthorIds: [eve] }))).toContain(eveNote('app'))
  expect(addresses(await shown({ uris: [post('eve', 'pod')] }))).toEqual([post('eve', 'pod')])
})

integration('A post on both networks counts everyone on either, and someone on both once', async () => {
  const [bobs, note1] = [post('bob', 'both'), note('1')]
  const native = `https://${host}/onlyhere`
  const both = `https://${host}/onboth`
  const people = await db.insert(users).values([native, both].map((webId, i) =>
    ({ name: 'p', webId, email: `${run}-${i}@example.test`, password: '', providerName: 'x', providerEndpoint: `https://${host}`, atprotoDid: i ? did('person') : null })) as never).returning({ id: users.id })
  const reacted = (person: string, uri: string, kind: 'canonical.reaction' | 'canonical.share') => ({
    ...record('x', 'x', kind === 'canonical.share' ? { object: { canonicalObjectId: uri } } : { subject: { uri }, _ingestContract: 'MemoryLike' }, kind),
    authorDid: person, rkey: 'x', atUri: `urn:${run}:${kind}:${person}:${uri}`,
  })
  const counted = (uri: string, like: number, reposts = 1) => db.execute(sql`UPDATE at_posts SET origin_like_count = ${like}, origin_repost_count = ${reposts}, origin_reply_count = 0, origin_counts_at = now() WHERE at_uri = ${uri}`)
  try {
    await Promise.all([counted(bobs, 100), counted(post('adacopy', 'copy1'), 40, 3)])
    await db.execute(sql`UPDATE ap_remote_posts SET origin_like_count = 60, origin_repost_count = 4, origin_counts_at = now() WHERE object_uri = ${note1}`)
    await db.insert(atRecords).values([
      // Bob's Bluesky post: one person who isn't there likes it, one who is, and two people boost its fediverse copy.
      reacted(native, bobs, 'canonical.reaction'), reacted(both, bobs, 'canonical.reaction'),
      reacted(ada, copyOf(bobs), 'canonical.share'), reacted(copiedAccount('fan'), copyOf(bobs), 'canonical.share'),
      // Ada's fediverse post, which has a copy on Bluesky.
      reacted(native, note1, 'canonical.reaction'), reacted(both, note1, 'canonical.reaction'),
      // One repost, as made here and as it came back over ActivityPub.
      reacted(did('person'), note1, 'canonical.share'), reacted(both, note1, 'canonical.share'),
    ])
    await db.insert(apRemotePosts).values(apRow(note('reply'), ada, { replyParentUri: copyOf(bobs) }))
    const bob = { source: 'atproto', authorId: null, objectUri: null, atUri: bobs, isPublic: true, createdAt: at, likeCount: 2 }
    const refresh = mock(async (_shown: readonly ShownPost[]) => new Map())
    const bridgedAmong = mock((_people: readonly string[]) => new Set<string>())
    const [first, second] = await attachOriginCounts([bob, { source: 'activitypods', authorId: null, objectUri: note1, atUri: null, isPublic: true, createdAt: at, likeCount: 2 }], { refresh, bridgedAmong })
    expect(first).toMatchObject({ likeCount: 101, repostCount: 2, replyCount: 1 })
    expect(second).toMatchObject({ likeCount: 99, repostCount: 6 })
    expect(refresh.mock.calls[0]![0].map(({ uri }) => uri).sort()).toEqual([bobs, note1, post('adacopy', 'copy1')].sort())

    // Only people of other servers are asked about, and only for the post whose own numbers can't tell.
    expect(bridgedAmong.mock.calls).toEqual([[[ada, ada]]])
    // Ada uses the bridge, so her boost and her reply are in Bluesky's count already.
    const [once] = await attachOriginCounts([{ ...bob, replyCount: 0 }], { refresh, bridgedAmong: () => new Set([ada]) })
    expect(once).toMatchObject({ likeCount: 101, repostCount: 1, replyCount: 0 })
    // The sidecar found that the bridge carried 25 of the 60 likes over; one of the other 35 is by an account of ours.
    await recordOriginCounts(note1, ada, { likeCount: 60, outsideLikeCount: 35, readAt: new Date() })
    const [carried] = await attachOriginCounts([{ source: 'activitypods', authorId: null, objectUri: note1, likeCount: 2 }], { refresh, bridgedAmong })
    expect(carried).toMatchObject({ likeCount: 74, repostCount: 6 })
    // The same when the copy is shown, and both are read again.
    refresh.mockClear()
    const [copy] = await attachOriginCounts([{ ...bob, atUri: post('adacopy', 'copy1') }], { refresh, bridgedAmong })
    expect(copy).toMatchObject({ likeCount: 74, repostCount: 6 })
    expect(refresh.mock.calls[0]![0].map(({ uri }) => uri).sort()).toEqual([note1, post('adacopy', 'copy1')].sort())
    // And for the fediverse copy of Bob's Bluesky post, whose server states no numbers.
    refresh.mockClear()
    const [fediverseCopy] = await attachOriginCounts([{ source: 'activitypods', authorId: null, objectUri: copyOf(bobs), isPublic: true, createdAt: at, likeCount: 1 }], { refresh, bridgedAmong })
    expect(fediverseCopy).toMatchObject({ likeCount: 101, repostCount: 2 })
    expect(refresh.mock.calls[0]![0].map(({ uri }) => uri)).toEqual([bobs])
    // Someone else's claim to be that copy gets nothing from it.
    expect((await attachOriginCounts([{ ...bob, atUri: post('liar', 'claim') }], { refresh, bridgedAmong }))[0]).toMatchObject({ likeCount: 2 })

    // Numbers a page came with take the place of the stored ones, kind by kind, and aren't asked for again.
    refresh.mockClear()
    const [given] = await attachOriginCounts([bob], { refresh, bridgedAmong, bluesky: new Map([[bobs, { like: 200, repost: null }]]) })
    expect(given).toMatchObject({ likeCount: 201, repostCount: 2 })
    expect(refresh).not.toHaveBeenCalled()

    // Written in a Bluesky app by an account of ours: the Pod's copy knows who is of another server.
    await savePostPairs([{ first: post('bob', 'untagged'), second: note('pod') }])
    await db.insert(apRemotePosts).values(apRow(note('pod'), ada))
    await recordOriginCounts(note('pod'), ada, { likeCount: 7, outsideLikeCount: 3, readAt: new Date() })
    await counted(post('bob', 'untagged'), 10)
    expect((await attachOriginCounts([{ ...bob, atUri: post('bob', 'untagged') }], { refresh, bridgedAmong }))[0]).toMatchObject({ likeCount: 13 })
    expect((await attachOriginCounts([{ source: 'activitypods', authorId: null, objectUri: note('pod') }], { refresh, bridgedAmong }))[0]).toMatchObject({ likeCount: 13 })
    // The other way round, written in another app on the Pod.
    await savePostPairs([{ first: note('pod'), second: post('bob', 'untagged') }])
    expect((await attachOriginCounts([{ source: 'activitypods', authorId: null, objectUri: note('pod') }], { refresh, bridgedAmong }))[0]).toMatchObject({ likeCount: 13 })
    expect((await attachOriginCounts([{ ...bob, atUri: post('bob', 'untagged') }], { refresh, bridgedAmong }))[0]).toMatchObject({ likeCount: 13 })
  } finally {
    await db.delete(atRecords).where(like(atRecords.atUri, `urn:${run}:%`))
    await db.delete(users).where(inArray(users.id, people.map(({ id }) => id)))
  }
})

test.skipIf(!enabled || process.env.MEMORY_THREAD_PLAN_TEST !== 'true')('a post\'s copy on Bluesky is found by its address, not by reading every record or account', async () => {
  const rollback = new Error('discard the made-up records')
  // As the counts of a page of posts ask it: for each post, by addresses that aren't known while the query is planned.
  const lookup = sql`SELECT copy.at_uri FROM ap_remote_posts p LEFT JOIN LATERAL (
    SELECT r.at_uri FROM ${recordsCopiedFrom(sql`p.object_uri, p.canonical_url`)} r
    WHERE ${handleFromServer(sql`r.handle`, sql`p.author_domain`)} ORDER BY r.at_uri LIMIT 1) copy ON true WHERE p.object_uri = ${note('1')}`
  let plan = ''
  await db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO at_records (author_did, collection, rkey, at_uri, operation, record, is_active)
      SELECT 'did:plc:plan' || n % 20000, 'app.bsky.feed.post', 'r' || n, 'at://did:plc:plan' || n % 20000 || '/app.bsky.feed.post/r' || n, 'create',
        CASE WHEN n % 4 = 0 THEN jsonb_build_object('text', repeat('x', 300), 'bridgyOriginalUrl', 'https://plan.example/s/' || n) ELSE jsonb_build_object('text', repeat('x', 300)) END, true
      FROM generate_series(1, 300000) n`)
    await tx.execute(sql`INSERT INTO at_identities (did, handle) SELECT 'did:plc:plan' || n, 'u' || n || CASE WHEN n % 4 = 0 THEN '.srv' || n % 300 || '.example.ap.brid.gy' ELSE '.example' END FROM generate_series(0, 19999) n`)
    await tx.execute(sql`ANALYZE at_records, at_identities`)
    plan = JSON.stringify((await tx.execute(sql`EXPLAIN (FORMAT JSON) ${lookup}`)).rows)
    throw rollback
  }).catch((error: unknown) => { if (error !== rollback) throw error })
  expect(plan).toContain('at_records_bridgy_original_idx')
  expect(plan).not.toContain('at_records_at_uri_unique')
  // The carousel asks this for thousands of posts at once: going through the accounts for each takes longer than a query may.
  expect(plan).toContain('at_identities_did_unique')
  expect(plan).not.toMatch(/"Node Type":"Seq Scan"[^{}]*"Relation Name":"at_identities"/)
}, 120_000)
