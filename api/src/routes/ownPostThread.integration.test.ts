import { afterAll, beforeAll, expect, test } from 'bun:test'
import Elysia from 'elysia'
import { eq, like } from 'drizzle-orm'
import { apRemotePosts } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import atBridgePlugin from './atBridge'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
const webId = `https://${run}.example/ada`
const uri = (id: string) => `${webId}/data/${id}`
const stranger = `https://${run}.example/bob`
const at = (minute: number) => new Date(Date.UTC(2026, 11, 26, 0, minute))

let userId = 0
beforeAll(async () => {
  if (!enabled) return
  const [user] = await db.insert(users).values({ name: 'ada', webId, email: `${run}@example.test`, providerEndpoint: `https://${run}.example` }).returning({ id: users.id })
  userId = user!.id
  const own = (id: string, minute: number, parent: string | null = null, root = parent) =>
    ({ content: id, isPublic: true, authorId: userId, objectUri: uri(id), createdAt: at(minute), replyParentUri: parent, replyRootUri: root })
  const came = (objectUri: string, authorWebId: string, minute: number, parent: string | null = null, more = {}) =>
    ({ objectUri, authorWebId, authorName: 'x', content: 'x', createdAt: at(minute), replyParentUri: parent, ...more })
  // The copies go in first, so that a read in table order would find them first.
  await db.insert(apRemotePosts).values([
    came(uri('root'), webId, 0, null, { originRepostCount: 1, originCountsAt: new Date() }),
    came(uri('reply1'), webId, 1, uri('root')),
    came(uri('reply2'), webId, 2, uri('root')),
    came(`${stranger}/data/reply`, stranger, 3, uri('root')),
    // Written in another app: this is all Memory has of it.
    came(uri('otherapp'), webId, 4, uri('root')),
  ])
  await db.insert(posts).values([own('root', 0), own('reply1', 1, uri('root')), own('reply2', 2, uri('root')),
    own('talk', 10), own('answered', 11, uri('talk')), own('answer1', 12, uri('answered'), uri('talk')), own('answer2', 13, uri('answered'), uri('talk'))])
})
afterAll(async () => {
  if (!userId) return
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `https://${run}.example/%`))
  await db.delete(posts).where(eq(posts.authorId, userId))
  await db.delete(users).where(eq(users.id, userId))
})

const thread = async (query: string, root = 'root') => {
  const app = new Elysia({ aot: false }).use(setupPlugin)
    .derive({ as: 'global' }, ({ user }: any) => {
      Object.assign(user, { userId, endpoint: '', token: '', webId, atprotoDid: null })
      return {}
    })
    .use(atBridgePlugin)
  const response = await app.handle(new Request(`http://localhost/at/thread?rootUri=${encodeURIComponent(uri(root))}${query}`))
  expect(response.status).toBe(200)
  return await response.json() as any
}

integration('an opened thread shows and counts each of a person\'s own posts once, as the one they can edit and delete', async () => {
  const page = await thread('')
  expect(page.root.authorId).toBe(userId)
  // A reading of the copy's own server says nothing about the post here.
  expect(page.root.repostCount ?? 0).toBe(0)
  expect(page.items.map((item: any) => [item.objectUri, item.authorId])).toEqual([
    [uri('otherapp'), null], [`${stranger}/data/reply`, null], [uri('reply2'), userId], [uri('reply1'), userId],
  ])
  expect(page.replyCount).toBe(4)
  expect(page.root.threadReplyCount ?? page.replyCount).toBe(4)
})

integration('a reply shows how many answers it has, the same number that opening it lists', async () => {
  const talk = await thread('', 'talk')
  expect(talk.replyCount).toBe(3)
  expect(talk.root.replyCount).toBe(3)
  expect(talk.items.map((item: any) => [item.objectUri, item.replyCount])).toEqual([[uri('answer2'), 0], [uri('answer1'), 0], [uri('answered'), 2]])
  const answered = await thread('', 'answered')
  expect(answered.items).toHaveLength(2)
  expect([answered.replyCount, answered.root.replyCount]).toEqual([2, 2])
})

integration('and once across pages', async () => {
  const seen: string[] = []
  let cursor = ''
  for (let pages = 0; pages < 6; pages++) {
    const page = await thread(`&limit=1${cursor}`)
    seen.push(...page.items.map((item: any) => item.objectUri))
    if (!page.nextCursor) break
    cursor = `&cursor=${encodeURIComponent(page.nextCursor)}`
  }
  expect(seen).toEqual([uri('otherapp'), `${stranger}/data/reply`, uri('reply2'), uri('reply1')])
})

integration('a page brings the older replies that its own answer, apart from them', async () => {
  const page = await thread('&limit=2', 'talk')
  expect(page.items.map((item: any) => item.objectUri)).toEqual([uri('answer2'), uri('answer1')])
  expect(page.parents.map((item: any) => [item.objectUri, item.replyCount, item.authorId])).toEqual([[uri('answered'), 2, userId]])
  // It still comes with its own page, and nothing is brought when everything answered is there.
  const older = await thread(`&limit=2&cursor=${encodeURIComponent(page.nextCursor)}`, 'talk')
  expect(older.items.map((item: any) => item.objectUri)).toEqual([uri('answered')])
  expect([older.parents, (await thread('')).parents]).toEqual([[], []])
})

integration('an opened answer lists what is under it at any depth, and counts it the same in the thread', async () => {
  await db.insert(apRemotePosts).values([
    { objectUri: `${stranger}/deep1`, authorWebId: stranger, authorName: 'x', content: 'x', createdAt: at(14), replyParentUri: uri('answer1') },
    { objectUri: `${stranger}/deep2`, authorWebId: stranger, authorName: 'x', content: 'x', createdAt: at(15), replyParentUri: `${stranger}/deep1` },
  ])
  const answered = await thread('', 'answered')
  expect(answered.items.map((item: any) => item.objectUri)).toEqual([`${stranger}/deep2`, `${stranger}/deep1`, uri('answer2'), uri('answer1')])
  const talk = await thread('', 'talk')
  expect(talk.replyCount).toBe(5)
  expect(talk.items.find((item: any) => item.objectUri === uri('answered')).replyCount).toBe(4)
  expect(answered.replyCount).toBe(4)
})

integration('a long thread shows each reply once across its pages, with everything they answer, and counts the same on each', async () => {
  const many = (id: string) => `${stranger}/many/${id}`
  const first = many('first')
  await db.insert(apRemotePosts).values([
    { objectUri: first, authorWebId: stranger, authorName: 'x', content: 'x', createdAt: at(0) },
    // Answered far further back than a page goes, and many in the same minute.
    ...Array.from({ length: 130 }, (_, n) => ({ objectUri: many(`asked${n}`), authorWebId: `${stranger}${n}`, authorName: 'x', content: 'x', createdAt: at(20 + Math.floor(n / 50)), replyParentUri: first })),
    ...Array.from({ length: 130 }, (_, n) => ({ objectUri: many(`answer${n}`), authorWebId: `${stranger}${n}`, authorName: 'x', content: 'x', createdAt: at(40 + Math.floor(n / 50)), replyParentUri: many(`asked${n}`) })),
  ])
  const app = new Elysia({ aot: false }).use(setupPlugin)
    .derive({ as: 'global' }, ({ user }: any) => { Object.assign(user, { userId, endpoint: '', token: '', webId, atprotoDid: null }); return {} })
    .use(atBridgePlugin)
  const seen: string[] = []
  let cursor = ''
  for (let pages = 0; pages < 20; pages++) {
    const page = await (await app.handle(new Request(`http://localhost/at/thread?limit=30&rootUri=${encodeURIComponent(first)}${cursor}`))).json() as any
    expect(page.replyCount).toBe(260)
    const here = page.items.map((item: any) => item.objectUri)
    const brought = [...here, ...page.parents.map((item: any) => item.objectUri), first]
    expect(page.items.filter((item: any) => !brought.includes(item.replyParentUri))).toEqual([])
    seen.push(...here)
    if (!page.nextCursor) break
    cursor = `&cursor=${encodeURIComponent(page.nextCursor)}`
  }
  expect([seen.length, new Set(seen).size]).toEqual([260, 260])
})
