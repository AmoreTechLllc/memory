import { afterAll, beforeAll, expect, test } from 'bun:test'
import { eq, inArray, like } from 'drizzle-orm'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { apRemotePosts, atIdentities, atPosts, atRecords } from '../db/atBridgeSchema'
import { withOriginalAccounts } from '../services/bridgedCopies'
import { queryFeedCandidates } from './atBridge'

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
})
