import { afterAll, beforeAll, expect, test } from 'bun:test'
import { like } from 'drizzle-orm'
import { db } from '../db/client'
import { atPosts, atRecords } from '../db/atBridgeSchema'
import { queryFeedCandidates } from './atBridge'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = `newest-reposts-${crypto.randomUUID().slice(0, 8)}`
const author = `did:plc:${run}`
const tag = run.replaceAll('-', '')
const uri = (id: string) => `at://${author}/app.bsky.feed.post/${id}`
// Ahead of anything else in the database, so only these are among the newest.
const soon = (minutes: number) => new Date(Date.now() + 3_600_000 + minutes * 60_000)

const clear = async () => {
  await db.delete(atRecords).where(like(atRecords.atUri, `%${run}%`))
  await db.delete(atPosts).where(like(atPosts.atUri, `%${run}%`))
}

beforeAll(async () => {
  if (!enabled) return
  const post = (id: string) => ({ atUri: uri(id), authorDid: author, rkey: id, cid: 'bafyfixture', content: `${id} #${tag}`, hashtags: [`#${tag}`], isPublic: true, createdAt: new Date(Date.now() - 86_400_000) })
  await db.insert(atPosts).values(['here', 'bluesky', 'undone', 'eleventh'].map(post) as any)
  const repost = (id: string, minutes: number, kind: 'app.bsky.feed.repost' | 'canonical.share', by = 'one', isActive = true) => ({
    authorDid: `did:plc:${run}-${by}`, collection: kind, rkey: `${id}-${by}`, atUri: `at://did:plc:${run}-${by}/${kind}/${id}`, isActive, createdAt: soon(minutes),
    record: kind === 'canonical.share' ? { object: { canonicalObjectId: uri(id) } } : { subject: { uri: uri(id) } },
  })
  await db.insert(atRecords).values([
    repost('here', 20, 'canonical.share'), repost('bluesky', 19, 'app.bsky.feed.repost'), repost('undone', 21, 'canonical.share', 'one', false),
    // Eight more of one kind push the oldest of the other out of the ten newest.
    ...Array.from({ length: 8 }, (_, n) => repost('bluesky', 10 + n, 'app.bsky.feed.repost', `more${n}`)), repost('eleventh', 1, 'canonical.share'),
  ] as any)
})
afterAll(async () => { if (enabled) await clear() })

integration('a feed takes the newest reposts of both kinds together', async () => {
  const rows = await queryFeedCandidates({ fetchLimit: 2, hashtag: tag })
  // Two posts asked for: the ten newest reposts are read.
  expect(rows.map(row => [row.atUri, row.repostCount])).toEqual([[uri('here'), 1], [uri('bluesky'), 9]])
  // With room for more, the eleventh is there too, and the one taken back is not a repost.
  const more = await queryFeedCandidates({ fetchLimit: 20, hashtag: tag })
  expect(more.filter(row => row.repostGroup).map(row => row.atUri)).toEqual([uri('here'), uri('bluesky'), uri('eleventh')])
  // Those of the people someone follows are found by who made them.
  const followed = await queryFeedCandidates({ fetchLimit: 20, followedAuthorIds: [`did:plc:${run}-one`] })
  expect(followed.map(row => [row.atUri, row.repostCount])).toEqual([[uri('here'), 1], [uri('bluesky'), 1], [uri('eleventh'), 1]])
})
