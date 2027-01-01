import { afterAll, afterEach, expect, test } from 'bun:test'
import { eq, inArray, like, sql } from 'drizzle-orm'
import { apRemotePosts, atPosts, movedPosts, postPairs } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { asShown, conversationRootQuery, joinThread, joinWaitingThreads, waitingThreadsStepQuery, readContinuation, readThreadTree } from './threadTree'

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
  await db.delete(movedPosts).where(like(movedPosts.copyUri, `%${run}%`))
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
  expect(await joinThread(ap('c'))).toBeNull()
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

integration('a post its author brought along has the answers to the one on the old server, and their own thread once', async () => {
  // old1 <- old2 <- a stranger, old1 <- another stranger; new1 <- new2 are the same two, brought along.
  await came('old1', null)
  await came('old2', ap('old1'), { replyRootUri: ap('old1') })
  await came('old3', ap('old2'), { replyRootUri: ap('old1') })
  await came('stranger', ap('old2'), { replyRootUri: ap('old1'), authorWebId: `${host}/eve` })
  await came('another', ap('old1'), { replyRootUri: ap('old1'), authorWebId: `${host}/eve` })
  await came('new1', null, { authorWebId: `${host}/bob-here` })
  await came('new2', ap('new1'), { replyRootUri: ap('new1'), authorWebId: `${host}/bob-here` })
  await came('since', ap('new2'), { replyRootUri: ap('new1'), authorWebId: `${host}/eve` })
  // The third was not brought along as far as Memory has seen.
  await db.insert(movedPosts).values(['1', '2', '3'].map(n => ({ copyUri: ap(`new${n}`), originalUri: ap(`old${n}`) })))
  for (const opened of ['new1', 'old1']) {
    const tree = await readThreadTree(ap(opened))
    expect([...tree.roots].sort()).toEqual([ap('new1'), ap('old1')])
    expect(tree.answers?.sort()).toEqual(['another', 'new2', 'old3', 'since', 'stranger'].map(ap))
    const rows = ['old2', 'stranger', 'another'].map(id => ({ atUri: null, objectUri: ap(id), replyParentUri: ap(id === 'stranger' ? 'old2' : 'old1'), replyRootUri: ap('old1') }))
    expect(asShown(rows, tree).map(row => [row.objectUri, row.replyParentUri, row.replyRootUri])).toEqual([
      [ap('stranger'), ap('new2'), ap(opened)], [ap('another'), ap(opened), ap(opened)],
    ])
  }
  // At the address of the first post on the other network.
  await skeet('new1', null)
  await db.insert(postPairs).values({ firstUri: ap('new1'), secondUri: at('new1') })
  const crossed = await readThreadTree(at('new1'))
  expect(crossed.roots).toEqual(expect.arrayContaining([at('new1'), ap('new1'), ap('old1')]))
  expect(crossed.answers?.sort()).toEqual(['another', 'new2', 'old3', 'since', 'stranger'].map(ap))
  // Opened in the middle of the thread.
  expect((await readThreadTree(ap('new2'))).answers?.sort()).toEqual(['old3', 'since', 'stranger'].map(ap))
  // Without the word of our Pod, two posts stay two.
  await db.delete(movedPosts).where(like(movedPosts.copyUri, `%${run}%`))
  expect((await readThreadTree(ap('new1'))).answers?.sort()).toEqual([ap('new2'), ap('since')])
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

integration('a public local and federated copy of an ancestor resolve once without losing the root', async () => {
  await own('shared', null)
  await came('shared', null)
  await came('reply', ap('shared'))
  expect(await joinThread(ap('reply'))).toBe(ap('shared'))
  expect(await rootOf('reply')).toBe(ap('shared'))
  await came('cached', ap('missing'), { replyRootUri: ap('shared') })
  expect(await joinThread(ap('cached'))).toBe(ap('shared'))
})

integration('the waiting sweep joins agreeing duplicate public parents, but never picks a conflicting root', async () => {
  await own('shared-sweep', null)
  await came('shared-sweep', null)
  await came('agreeing-child', ap('shared-sweep'))
  await own('conflicting-sweep', null)
  await came('other-root', null)
  await came('conflicting-sweep', ap('other-root'), { replyRootUri: ap('other-root') })
  await came('conflicting-child', ap('conflicting-sweep'))
  await came('self-sweep', ap('self-sweep'))
  await joinWaitingThreads()
  expect(await rootOf('agreeing-child')).toBe(ap('shared-sweep'))
  expect(await rootOf('conflicting-child')).toBeNull()
  expect(await rootOf('self-sweep')).toBeNull()
})

integration('root lookup preserves the depth bound, then repairs waiting replies when an ancestor resolves', async () => {
  await db.insert(apRemotePosts).values(Array.from({ length: 102 }, (_, i) => ({
    objectUri: ap(`chain-${i}`), authorWebId: `${host}/bob`, authorName: 'bob',
    content: `chain-${i}`, createdAt, replyParentUri: i === 0 ? null : ap(`chain-${i - 1}`),
  })))
  // At depth 101 the root is beyond the existing bound. Do not invent one.
  expect(await joinThread(ap('chain-101'))).toBeNull()
  expect(await rootOf('chain-101')).toBeNull()
  // At depth exactly 100, resolve the root and repair the waiting descendant.
  expect(await joinThread(ap('chain-100'))).toBe(ap('chain-0'))
  expect(await rootOf('chain-100')).toBe(ap('chain-0'))
  expect(await rootOf('chain-101')).toBe(ap('chain-0'))
  await came('self', ap('self'))
  expect(await joinThread(ap('self'))).toBeNull()
  expect(await rootOf('self')).toBeNull()
}, 30_000)

type PlanNode = {
  'Node Type': string
  'Relation Name'?: string
  'Index Cond'?: string
  'Shared Hit Blocks'?: number
  'Shared Read Blocks'?: number
  'Temp Written Blocks'?: number
  'Subplan Name'?: string
  'Actual Loops'?: number
  Plans?: PlanNode[]
}
function allPlanNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(allPlanNodes)]
}
function planDocument(rows: Record<string, unknown>[]): { Plan: PlanNode; 'Execution Time'?: number } {
  const value = rows[0]?.['QUERY PLAN']
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value
  if (!Array.isArray(parsed) || !parsed[0]?.Plan) throw new Error('Missing PostgreSQL EXPLAIN JSON plan')
  return parsed[0]
}

// Runs only on the isolated PostgreSQL plan lane, not the normal suite or live data.
const planIntegration = test.skipIf(
  process.env.MEMORY_REPOST_DB_TEST !== 'true' || process.env.MEMORY_THREAD_PLAN_TEST !== 'true',
)
planIntegration('conversation-root recursion uses a bounded URI lookup at representative relation size', async () => {
  const rollback = new Error('discard synthetic plan fixture')
  try {
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '120s'`)
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`)
      await tx.execute(sql`
        INSERT INTO ap_remote_posts (object_uri, author_web_id, author_name, content, created_at, is_public)
        SELECT ${host} || '/notes/plan-filler-' || n::text,
               ${host} || '/people/author-' || (n % 10000)::text,
               'Synthetic author', repeat('synthetic federated content ', 5), ${createdAt.toISOString()}::timestamptz, true
        FROM generate_series(1, 300000) n`)
      await tx.insert(apRemotePosts).values(Array.from({ length: 33 }, (_, i) => ({
        objectUri: ap(`plan-chain-${i}`), authorWebId: `${host}/bob`, authorName: 'bob',
        content: `plan chain ${i}`, createdAt, replyParentUri: i === 0 ? null : ap(`plan-chain-${i - 1}`),
      })))
      await tx.execute(sql`ANALYZE ap_remote_posts`)
      const uri = ap('plan-chain-32')
      const planned = await tx.execute(sql`EXPLAIN (FORMAT JSON) ${conversationRootQuery(uri)}`)
      const { Plan } = planDocument(planned.rows)
      const recursive = allPlanNodes(Plan).find(node => node['Node Type'] === 'Recursive Union')
      expect(recursive?.Plans?.length).toBe(2)
      const recursiveArm = recursive!.Plans![1]!
      const remoteScans = allPlanNodes(recursiveArm).filter(node => node['Relation Name'] === 'ap_remote_posts')
      expect(remoteScans.length).toBeGreaterThan(0)
      expect(remoteScans.some(node => node['Node Type'] === 'Seq Scan')).toBe(false)
      expect(remoteScans.some(node => node['Index Cond']?.includes('parent'))).toBe(true)

      // Execute only once the plan-shape guard excludes the full-table recursive scan.
      const actual = await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${conversationRootQuery(uri)}`)
      const actualPlan = planDocument(actual.rows)
      const roots = await tx.execute(conversationRootQuery(uri))
      expect(roots.rows).toEqual([{ root: ap('plan-chain-0') }])
      console.info('Conversation root synthetic PostgreSQL plan', JSON.stringify({
        unrelatedRows: 300000, ancestorDepth: 32, executionMs: actualPlan['Execution Time'],
        sharedHitBlocks: actualPlan.Plan['Shared Hit Blocks'],
        sharedReadBlocks: actualPlan.Plan['Shared Read Blocks'],
      }))
      // Compare the old and new real UPDATE on the same disposable 300k+
      // relation. Most waiting rows share a relatively small number of
      // unresolved parents; only a known parent may change a reply.
      await tx.execute(sql`
        INSERT INTO ap_remote_posts (object_uri, author_web_id, author_name, content, created_at, is_public, reply_parent_uri)
        SELECT ${host} || '/notes/plan-waiting-' || n::text,
               ${host} || '/people/author-' || (n % 100)::text, 'Synthetic author', 'waiting',
               ${createdAt.toISOString()}::timestamptz, true,
               ${host} || '/notes/never-' || (n % 64)::text
        FROM generate_series(1, 4096) n`)
      await tx.execute(sql`ANALYZE ap_remote_posts`)
      const oldStep = sql`
        UPDATE ap_remote_posts a SET reply_root_uri = COALESCE(s.root, s.uri)
        FROM (
          SELECT object_uri::text AS uri, reply_parent_uri::text AS parent, reply_root_uri::text AS root FROM ap_remote_posts WHERE is_public
          UNION ALL
          SELECT object_uri::text, reply_parent_uri::text, reply_root_uri::text FROM posts WHERE is_public
        ) s
        WHERE a.reply_root_uri IS NULL AND a.reply_parent_uri IS NOT NULL AND a.is_public
          AND s.uri = a.reply_parent_uri AND s.uri <> a.object_uri AND (s.root IS NOT NULL OR s.parent IS NULL)`
      const rootsNow = async () => (await tx.execute(sql`
        SELECT object_uri, reply_root_uri FROM ap_remote_posts
        WHERE object_uri LIKE ${host + '/notes/plan-chain-%'} OR object_uri LIKE ${host + '/notes/plan-waiting-%'}
        ORDER BY object_uri`)).rows
      await tx.execute(sql`SAVEPOINT waiting_baseline`)
      const oldPlan = planDocument((await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, WAL, TIMING OFF, FORMAT JSON) ${oldStep}`)).rows)
      const oldRoots = await rootsNow()
      await tx.execute(sql`ROLLBACK TO SAVEPOINT waiting_baseline`)
      await tx.execute(sql`RELEASE SAVEPOINT waiting_baseline`)
      const freshPlan = planDocument((await tx.execute(sql`EXPLAIN (FORMAT JSON) ${waitingThreadsStepQuery()}`)).rows)
      const resolved = allPlanNodes(freshPlan.Plan).find(n => n['Subplan Name'] === 'CTE resolved')
      expect(resolved).toBeDefined()
      const parentScans = allPlanNodes(resolved!).filter(n => n['Relation Name'] === 'ap_remote_posts')
      expect(parentScans.length).toBeGreaterThan(0)
      expect(parentScans.some(n => n['Node Type'] === 'Seq Scan')).toBe(false)
      expect(parentScans.some(n => n['Index Cond']?.includes('parent'))).toBe(true)
      const newPlan = planDocument((await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, WAL, TIMING OFF, FORMAT JSON) ${waitingThreadsStepQuery()}`)).rows)
      const newRoots = await rootsNow()
      expect(newRoots).toEqual(oldRoots)
      expect(newRoots.filter(row => row['reply_root_uri'] !== null)).toEqual([{ object_uri: ap('plan-chain-1'), reply_root_uri: ap('plan-chain-0') }])
      const metrics = (plan: ReturnType<typeof planDocument>) => ({
        executionMs: plan['Execution Time'], sharedHitBlocks: plan.Plan['Shared Hit Blocks'],
        sharedReadBlocks: plan.Plan['Shared Read Blocks'], tempWrittenBlocks: plan.Plan['Temp Written Blocks'] ?? 0,
      })
      console.info('Waiting-thread sweep synthetic PostgreSQL plan', JSON.stringify({
        unrelatedRows: 300000, waitingRows: 4128, distinctPendingParents: 96, exactRootsEqual: true,
        old: metrics(oldPlan), new: metrics(newPlan),
      }))
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
}, 240_000)
