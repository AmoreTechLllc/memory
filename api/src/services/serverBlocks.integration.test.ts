import { afterAll, beforeAll, expect, test } from 'bun:test'
import { like } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atIdentities, atPosts, atRecords } from '../db/atBridgeSchema'
import { recordCommunityPosts } from './ApRemoteIngestionService'
import { queryFeedCandidates } from '../routes/atBridge'
import { blockedAmong } from './blockMarks'
import { repostersOf } from './Highlights'
import { setServerBlocks } from './serverBlocks'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = `server-blocks-${crypto.randomUUID().slice(0, 8)}`
const tag = run.replaceAll('-', '')
const hosts = ['bad', 'loud', 'fine'].map(name => `${name}-${run}.social`)
const sub = `m.${hosts[0]}`
const freed = `fine.${hosts[0]}`
const alone = `someone.shared-${run}.dev`
const copy = `did:plc:${run}`
const author = (host: string) => `https://${host}/users/ann`
const post = (host: string) => `${author(host)}/posts/1`

beforeAll(async () => {
  if (!enabled) return
  await db.insert(apRemotePosts).values(hosts.map(host => ({
    objectUri: post(host), authorWebId: author(host), authorDomain: host, authorName: 'Ann', content: `#${tag}`, hashtags: [tag], isPublic: true, createdAt: new Date(Date.now() - 60_000 * (1 + hosts.indexOf(host))), ingestedAt: new Date(),
  })) as any)
  // Newer than those: a subdomain of the blocked server, a bridged copy from there, and hosts that are not blocked.
  await db.insert(apRemotePosts).values([sub, freed, alone].map(host => ({
    objectUri: post(host), authorWebId: author(host), authorDomain: host, authorName: 'Ann', content: 'x', hashtags: [`${tag}more`], isPublic: true, createdAt: new Date(host === sub ? Date.now() : Date.now() - 300_000), ingestedAt: new Date(),
  })) as any)
  await db.insert(atIdentities).values([{ did: copy, handle: `ann.${hosts[0]}.ap.brid.gy` }] as any)
  await db.insert(atPosts).values({ atUri: `at://${copy}/app.bsky.feed.post/1`, authorDid: copy, rkey: '1', cid: 'bafyfixture', content: 'x', hashtags: [`#${tag}more`], isPublic: true, createdAt: new Date() } as any)
  setServerBlocks({ domains: [], servers: { rejected: [], suspended: [{ domain: hosts[0] }, { domain: `shared-${run}.dev`, exact: true }], limited: [{ domain: hosts[1] }], allowed: [freed] } })
})
afterAll(async () => {
  setServerBlocks(null)
  if (!enabled) return
  await db.delete(atRecords).where(like(atRecords.atUri, `%${run}%`))
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `%${run}%`))
  await db.delete(atPosts).where(like(atPosts.authorDid, `%${run}%`))
  await db.delete(atIdentities).where(like(atIdentities.did, `%${run}%`))
})

const shown = async (params: Partial<Parameters<typeof queryFeedCandidates>[0]>) =>
  (await queryFeedCandidates({ fetchLimit: 20, ...params })).map(row => row.objectUri).sort()

integration('posts stored before a server was blocked are in no feed, and a limited server’s in none that is public', async () => {
  const [, loud, fine] = hosts as [string, string, string]
  expect(await shown({ hashtag: tag })).toEqual([post(fine)])
  expect(await shown({ followedAuthorIds: hosts.map(author) })).toEqual([post(fine), post(loud)].sort())
  expect(await shown({ uris: hosts.map(post) })).toEqual([post(fine), post(loud)].sort())
  // Picked for everyone, as what is popular is.
  expect(await shown({ uris: hosts.map(post), publicFeed: true })).toEqual([post(fine)])
})

integration('what a community passes on shows a limited server’s posts only by people who were chosen', async () => {
  const [, loud, fine] = hosts as [string, string, string]
  const community = `https://${fine}/c/${run}`
  await recordCommunityPosts(community, hosts.map(host => ({ uri: post(host), at: new Date().toISOString() })))
  const inside = { communities: [community], reposts: false }
  expect(await shown(inside)).toEqual([post(fine)])
  expect(await shown({ ...inside, followedAuthorIds: [author(fine)] })).toEqual([post(fine)])
  expect(await shown({ ...inside, followedAuthorIds: [author(fine)], anyHashtag: [tag] })).toEqual([post(fine)])
  expect(await shown({ ...inside, followedAuthorIds: [author(loud)] })).toEqual([post(fine), post(loud)].sort())
  // Looked up again by address, as originals of copies are.
  expect(await shown({ ...inside, uris: hosts.map(post) })).toEqual([post(fine)])
  // They don't use up the page either.
  expect((await queryFeedCandidates({ fetchLimit: 1, ...inside, followedAuthorIds: [author(fine)] })).map(row => row.objectUri)).toEqual([post(fine)])
  await db.delete(atRecords).where(like(atRecords.authorDid, community))
})

integration('a page isn’t used up by posts that don’t show', async () => {
  const [, , fine] = hosts as [string, string, string]
  // The blocked and limited servers' posts are the newest.
  expect((await queryFeedCandidates({ fetchLimit: 1, hashtag: tag })).map(row => row.objectUri)).toEqual([post(fine)])
  expect((await queryFeedCandidates({ fetchLimit: 2, hashtag: `${tag}more` })).map(row => row.objectUri).sort()).toEqual([post(freed), post(alone)].sort())
})

integration('a repost shows neither a limited server’s post to those who only follow the reposter, nor a reposter of a blocked server', async () => {
  const [, loud, fine] = hosts as [string, string, string]
  const friend = `did:plc:friend${run}`
  const repost = (by: string, subject: string) => ({
    authorDid: by, collection: 'app.bsky.feed.repost', rkey: crypto.randomUUID(), atUri: `at://${by}/app.bsky.feed.repost/${crypto.randomUUID()}`, record: { subject: { uri: subject } }, isActive: true, createdAt: new Date(),
  })
  await db.insert(atRecords).values([repost(friend, post(loud)), repost(friend, post(fine)), repost(copy, post(fine)), repost(copy, post(freed))] as any)
  const following = async (...ids: string[]) => (await queryFeedCandidates({ fetchLimit: 20, followedAuthorIds: ids }))
  expect((await following(friend)).map(row => row.objectUri)).toEqual([post(fine)])
  expect((await following(friend, author(loud))).map(row => row.objectUri).sort()).toEqual([post(fine), post(loud)].sort())
  // The copy's handle names the blocked server it is a copy from.
  expect((await following(friend, copy)).map(row => [row.objectUri, row.repostGroup?.actors.map(({ actorId }) => actorId)])).toEqual([[post(fine), [friend]]])
  expect((await repostersOf([post(fine)])).get(post(fine))).toEqual([friend])
})

integration('a list of many thousand servers fits in a query', async () => {
  const many = Array.from({ length: 12_000 }, (_, index) => `s${index}.${run}.net`)
  setServerBlocks({ domains: [], servers: { rejected: many, suspended: [{ domain: hosts[0] }], limited: [{ domain: hosts[1] }], allowed: [freed] } })
  expect(await shown({ hashtag: tag })).toEqual([post(hosts[2]!)])
})

integration('its people are left out of every list, and can’t be followed or written to', async () => {
  const viewer = { webId: `https://fine-${run}.social/users/me`, atprotoDid: null }
  expect([...await blockedAmong(viewer, hosts.map(author))]).toEqual([author(hosts[0]!)])
  // By its stored handle, and by a handle alone.
  expect([...await blockedAmong(viewer, [copy, 'did:plc:unknown', `bo.${hosts[0]}.ap.brid.gy`])]).toEqual([copy, `bo.${hosts[0]}.ap.brid.gy`])
})
