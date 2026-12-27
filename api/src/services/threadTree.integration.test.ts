import { afterAll, afterEach, expect, test } from 'bun:test'
import { eq, inArray, like } from 'drizzle-orm'
import { apRemotePosts, atPosts, postPairs } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { asShown, joinThread, joinWaitingThreads, readContinuation, readThreadTree } from './threadTree'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
const host = `https://${run}.example`
const ap = (id: string) => `${host}/notes/${id}`
const did = `did:plc:${run}`
const at = (id: string) => `at://${did}/app.bsky.feed.post/${id}`
const createdAt = new Date('2026-12-26T00:00:00Z')

const came = (id: string, parent: string | null, more = {}) => db.insert(apRemotePosts).values(
  { objectUri: ap(id), authorWebId: `${host}/bob`, authorName: 'bob', content: id, createdAt, replyParentUri: parent, ...more })
const skeet = (id: string, parent: string | null, root = parent) => db.insert(atPosts).values(
  { atUri: at(id), rkey: id, authorDid: did, content: id, createdAt, replyParentUri: parent, replyRootUri: root } as typeof atPosts.$inferInsert)
const rootOf = async (id: string) =>
  (await db.select({ root: apRemotePosts.replyRootUri }).from(apRemotePosts).where(eq(apRemotePosts.objectUri, ap(id))))[0]?.root

const users_: number[] = []
const clear = async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `${host}/%`))
  await db.delete(atPosts).where(eq(atPosts.authorDid, did))
  await db.delete(postPairs).where(like(postPairs.firstUri, `%${run}%`))
  if (users_.length) {
    await db.delete(posts).where(inArray(posts.authorId, users_))
    await db.delete(users).where(inArray(users.id, users_.splice(0)))
  }
}
afterEach(clear)
afterAll(clear)

const own = async (id: string, parent: string | null, root = parent) => {
  if (!users_.length) {
    const [user] = await db.insert(users).values({ name: 'ada', webId: `${host}/ada`, email: `${run}@example.test`, providerEndpoint: host }).returning({ id: users.id })
    users_.push(user!.id)
  }
  await db.insert(posts).values({ content: id, isPublic: true, authorId: users_[0]!, objectUri: ap(id), createdAt, replyParentUri: parent, replyRootUri: root })
}

integration('a thread is joined whatever order its posts came in, also one that starts here', async () => {
  await came('c', ap('b'))
  await came('d', ap('c'))
  expect(await joinThread(ap('d'))).toBeNull()
  await came('b', ap('a'))
  expect(await joinThread(ap('b'))).toBeNull()
  await own('a', null)
  await came('b2', ap('a'))
  expect(await joinThread(ap('b'))).toBe(ap('a'))
  expect([await rootOf('b'), await rootOf('c'), await rootOf('d'), await rootOf('b2')]).toEqual([ap('a'), ap('a'), ap('a'), null])
  await joinWaitingThreads()
  expect(await rootOf('b2')).toBe(ap('a'))
})

integration('the sweep walks down the threads, repairs our own replies, and is not held up by a circle or a missing post', async () => {
  await came('a', null)
  await came('b', ap('a'))
  await came('c', ap('b'))
  await came('lost', ap('never'))
  await came('x', ap('y'))
  await came('y', ap('x'))
  await own('mine', ap('b'), ap('b'))
  await joinWaitingThreads()
  expect([await rootOf('a'), await rootOf('b'), await rootOf('c'), await rootOf('lost'), await rootOf('x')]).toEqual([null, ap('a'), ap('a'), null, null])
  expect((await db.select({ root: posts.replyRootUri }).from(posts).where(eq(posts.objectUri, ap('mine'))))[0]?.root).toBe(ap('a'))
  expect(await joinThread(ap('x'))).toBeNull()
})

integration('a post for fewer people than everyone joins nothing and is not among the answers', async () => {
  await came('a', null)
  await came('b', ap('a'), { isPublic: false })
  await came('c', ap('b'))
  await joinWaitingThreads()
  expect(await rootOf('c')).toBeNull()
  expect((await readThreadTree(ap('a'))).answers).toEqual([])
})

integration('an opened answer has everything under it, and posts answering in a circle end', async () => {
  await came('a', null)
  for (const [id, parent] of [['b', 'a'], ['c', 'b'], ['d', 'c'], ['e', 'a']] as const) await came(id, ap(parent), { replyRootUri: ap('a') })
  expect((await readThreadTree(ap('b'))).answers?.sort()).toEqual([ap('c'), ap('d')])
  expect((await readThreadTree(ap('a'))).answers).toHaveLength(4)
  await came('x', ap('y'))
  await came('y', ap('x'))
  expect((await readThreadTree(ap('x'))).answers).toEqual([ap('y')])
})

integration('a post on both networks has the answers of both, each once and under what it answers', async () => {
  await came('a', null)
  await skeet('a', null)
  await came('b', ap('a'))
  await skeet('b', at('a'))
  await skeet('only', at('b'), at('a'))
  await came('deep', ap('b'))
  await db.insert(postPairs).values([{ firstUri: ap('a'), secondUri: at('a') }, { firstUri: ap('b'), secondUri: at('b') }])
  for (const opened of [ap('a'), at('a')]) {
    const tree = await readThreadTree(opened)
    expect(tree.roots.slice(0, 2).sort()).toEqual([at('a'), ap('a')].sort())
    expect(tree.answers?.sort()).toEqual([at('only'), ap('b'), ap('deep')].sort())
    const rows = [
      { atUri: at('b'), objectUri: null, replyParentUri: at('a'), replyRootUri: at('a') },
      { atUri: at('only'), objectUri: null, replyParentUri: at('b'), replyRootUri: at('a') },
      { atUri: null, objectUri: ap('b'), replyParentUri: ap('a'), replyRootUri: ap('a') },
    ]
    expect(asShown(rows, tree).map(row => [row.atUri ?? row.objectUri, row.replyParentUri, row.replyRootUri]))
      .toEqual([[at('only'), ap('b'), opened], [ap('b'), opened, opened]])
  }
})

integration('answers to an address Memory has no post at are under the answer all the same', async () => {
  await skeet('a', null)
  await skeet('b', at('a'))
  await came('r', `https://bsky.brid.gy/convert/ap/${at('b')}`)
  await came('q', ap('unseen'))
  await db.insert(postPairs).values([{ firstUri: ap('unseen'), secondUri: at('b') }])
  const tree = await readThreadTree(at('a'))
  expect(tree.answers?.sort()).toEqual([at('b'), ap('r'), ap('q')].sort())
  const row = (id: string, parent: string) => ({ atUri: null, objectUri: ap(id), replyParentUri: parent, replyRootUri: null })
  expect(asShown([row('r', `https://bsky.brid.gy/convert/ap/${at('b')}`), row('q', ap('unseen'))], tree).map(({ replyParentUri }) => replyParentUri))
    .toEqual([at('b'), at('b')])
})

integration('an answer whose copy was copied again is listed once', async () => {
  const again = `https://bsky.brid.gy/convert/ap/${at('b')}`
  await came('a', null)
  await came('b', ap('a'))
  await skeet('b', at('a'))
  await db.insert(apRemotePosts).values({ objectUri: again, authorWebId: `${host}/bob`, authorName: 'bob', content: 'b', createdAt, replyParentUri: ap('a') })
  await db.insert(postPairs).values([{ firstUri: ap('b'), secondUri: at('b') }])
  try {
    const { answers, shownAs } = await readThreadTree(ap('a'))
    expect(answers).toEqual([ap('b')])
    expect(shownAs.get(again)).toBe(ap('b'))
  } finally {
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, again))
  }
})

integration('what joined a thread at an answer moves to its first post once that is known', async () => {
  await came('b', ap('a'))
  await own('mine', ap('b'), ap('b'))
  await came('c', ap('mine'))
  expect(await joinThread(ap('c'))).toBe(ap('b'))
  await came('a', null)
  await joinWaitingThreads()
  expect([await rootOf('b'), await rootOf('c')]).toEqual([ap('a'), ap('a')])
  expect((await db.select({ root: posts.replyRootUri }).from(posts).where(eq(posts.objectUri, ap('mine'))))[0]?.root).toBe(ap('a'))
})

integration('the author\'s own thread is their first answer to each part, on either network', async () => {
  const by = (author: string) => ({ authorWebId: `${host}/${author}` })
  await came('a', null)
  await came('x', ap('a'), { ...by('eve'), createdAt: new Date('2026-12-26T00:01:00Z') })
  await came('late', ap('a'), { createdAt: new Date('2026-12-26T09:00:00Z') })
  await came('p2', ap('a'), { createdAt: new Date('2026-12-26T00:02:00Z') })
  await came('p3', ap('p2'), { createdAt: new Date('2026-12-26T00:03:00Z') })
  await came('y', ap('p3'), by('eve'))
  expect(await readContinuation(await readThreadTree(ap('a')))).toEqual([ap('p2'), ap('p3')])
  expect(await readContinuation(await readThreadTree(ap('y')))).toEqual([])
  await skeet('s', null)
  await skeet('s2', at('s'))
  expect(await readContinuation(await readThreadTree(at('s')))).toEqual([at('s2')])
})
