import { afterAll, expect, test } from 'bun:test'
import { eq, like } from 'drizzle-orm'
import { apRemotePosts, atPosts } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { readFacts } from './replyLimits'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
const host = `https://${run}.example`
const did = `did:plc:${'a'.repeat(12)}${run.replace(/[^a-f]/g, 'b')}`
const createdAt = new Date('2027-01-01T00:00:00Z')

afterAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `${host}/%`))
  await db.delete(atPosts).where(eq(atPosts.authorDid, did))
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.webId, `${host}/ada`))
  if (user) {
    await db.delete(posts).where(eq(posts.authorId, user.id))
    await db.delete(users).where(eq(users.id, user.id))
  }
})

integration('says who wrote each post and what it answers, on both networks', async () => {
  const [user] = await db.insert(users).values({ name: 'ada', webId: `${host}/ada`, email: `${run}@example.test`, providerEndpoint: host }).returning({ id: users.id })
  const root = `${host}/notes/root`
  const at = `at://${did}/app.bsky.feed.post/1`
  await db.insert(posts).values({ content: 'root', isPublic: true, authorId: user!.id, objectUri: root, createdAt })
  await db.insert(apRemotePosts).values([
    { objectUri: `${host}/notes/bob`, authorWebId: `${host}/bob`, authorName: 'bob', content: 'x', createdAt, replyParentUri: root, replyRootUri: root },
    { objectUri: `${host}/notes/copy`, authorWebId: `${host}/ap/${did}`, authorName: 'copy', content: 'x', createdAt, replyParentUri: root },
  ])
  await db.insert(atPosts).values({ atUri: at, rkey: '1', authorDid: did, content: 'x', createdAt, replyParentUri: 'at://a/b/c', replyRootUri: 'at://a/b/c' } as typeof atPosts.$inferInsert)
  const facts = await readFacts([root, at, `${host}/notes/bob`, `${host}/notes/copy`, `${host}/notes/none`])
  expect(new Map(facts.map(({ uri, ...fact }) => [uri, fact]))).toEqual(new Map([
    [root, { parent: null, root: null, did: null, actor: `${host}/ada`, own: true, createdAt }],
    [at, { parent: 'at://a/b/c', root: 'at://a/b/c', did, actor: null, own: false, createdAt }],
    [`${host}/notes/bob`, { parent: root, root, did: null, actor: `${host}/bob`, own: false, createdAt }],
    [`${host}/notes/copy`, { parent: root, root: null, did, actor: `${host}/ap/${did}`, own: false, createdAt }],
  ]))
})
