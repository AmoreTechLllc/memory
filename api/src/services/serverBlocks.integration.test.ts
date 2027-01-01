import { afterAll, beforeAll, expect, test } from 'bun:test'
import { like } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts } from '../db/atBridgeSchema'
import { queryFeedCandidates } from '../routes/atBridge'
import { blockedAmong } from './blockMarks'
import { setServerBlocks } from './serverBlocks'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = `server-blocks-${crypto.randomUUID().slice(0, 8)}`
const tag = run.replaceAll('-', '')
const hosts = ['bad', 'loud', 'fine'].map(name => `${name}-${run}.social`)
const author = (host: string) => `https://${host}/users/ann`
const post = (host: string) => `${author(host)}/posts/1`

beforeAll(async () => {
  if (!enabled) return
  await db.insert(apRemotePosts).values(hosts.map(host => ({
    objectUri: post(host), authorWebId: author(host), authorDomain: host, authorName: 'Ann', content: `#${tag}`, hashtags: [tag], isPublic: true, createdAt: new Date(Date.now() - 60_000 * (1 + hosts.indexOf(host))), ingestedAt: new Date(),
  })) as any)
  setServerBlocks({ domains: [], servers: { rejected: [], suspended: [{ domain: hosts[0] }], limited: [{ domain: hosts[1] }], allowed: [] } })
})
afterAll(async () => {
  setServerBlocks(null)
  if (enabled) await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `%${run}%`))
})

const shown = async (params: Partial<Parameters<typeof queryFeedCandidates>[0]>) =>
  (await queryFeedCandidates({ fetchLimit: 20, ...params })).map(row => row.objectUri).sort()

integration('posts stored before a server was blocked are in no feed, and a limited server’s in none that is public', async () => {
  const [, loud, fine] = hosts as [string, string, string]
  expect(await shown({ hashtag: tag })).toEqual([post(fine)])
  expect(await shown({ followedAuthorIds: hosts.map(author) })).toEqual([post(fine), post(loud)].sort())
  expect(await shown({ uris: hosts.map(post) })).toEqual([post(fine), post(loud)].sort())
})

integration('a page isn’t used up by posts that don’t show', async () => {
  const [, , fine] = hosts as [string, string, string]
  // The blocked and limited servers' posts are the newest.
  expect((await queryFeedCandidates({ fetchLimit: 1, hashtag: tag })).map(row => row.objectUri)).toEqual([post(fine)])
})

integration('its people are left out of every list, and can’t be followed or written to', async () => {
  const viewer = { webId: `https://fine-${run}.social/users/me`, atprotoDid: null }
  expect([...await blockedAmong(viewer, hosts.map(author))]).toEqual([author(hosts[0]!)])
})
