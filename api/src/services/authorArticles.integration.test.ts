import { afterAll, beforeAll, expect, test } from 'bun:test'
import { inArray, like } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atPosts, creditedPages } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import { knownTo, mergeArticles, noteCredits } from './authorArticles'
import { someMissing } from './linkConversation'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const run = crypto.randomUUID().slice(0, 8)
const uri = `https://${run}.example/users/ann`
const did = `did:plc:${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
const page = (name: string) => `https://${run}.example/${name}`

const clear = async () => {
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `https://${run}.example/%`))
  await db.delete(atPosts).where(inArray(atPosts.authorDid, [did]))
  await db.delete(creditedPages).where(inArray(creditedPages.authorId, [uri, did]))
  await db.delete(posts).where(like(posts.objectUri, `https://${run}.example/%`))
  await db.delete(users).where(inArray(users.webId, [uri]))
}

beforeAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  const remote = (name: string, more: Partial<typeof apRemotePosts.$inferInsert> = {}) => ({
    objectUri: `${page(name)}#object`, authorWebId: uri, authorName: 'Ann', content: 'x', postType: 'article', title: name, canonicalUrl: page(name), createdAt: new Date('2026-12-20T00:00:00Z'), ...more,
  })
  await db.insert(apRemotePosts).values([
    remote('open'), remote('note', { postType: 'note' }), remote('followers', { isPublic: false }),
    remote('deleted', { deletedAt: new Date() }), remote('sensitive', { sensitive: true }), remote('other', { authorWebId: page('users/bob') }),
  ])
  await db.insert(atPosts).values({ authorDid: did, rkey: '1', atUri: `at://${did}/site.standard.document/1`, content: 'x', postType: 'article', title: 'record', canonicalUrl: page('record'), createdAt: new Date('2026-12-21T00:00:00Z') })
  const [ann] = await db.insert(users).values({ name: 'ann', webId: uri, email: `${run}@example.org`, providerEndpoint: `https://${run}.example` }).returning()
  const local = (name: string, more: Partial<typeof posts.$inferInsert> = {}) =>
    ({ authorId: ann.id, objectUri: `${page(name)}#object`, content: 'x', postType: 'article' as const, name, canonicalUrl: page(name), isPublic: true, ...more })
  await db.insert(posts).values([local('here'), local('here for followers', { isPublic: false }), local('here a note', { postType: 'note' })])
})
afterAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST === 'true') await clear()
})

integration('an author\'s articles are their own public ones and the shared pages confirmed to be by them', async () => {
  const account = { uri, did, handle: '@ann', name: 'Ann', avatarUrl: null, locked: false }
  const read = (title: string) => async (url: string) => ({ url, title, domain: 'x', authors: [account] })
  await noteCredits(page('tagged'), read('Tagged'))
  // Asked again within the hour: not read again.
  await noteCredits(page('tagged'), async () => { throw new Error('read twice') })
  await noteCredits(page('nobody'), async url => ({ url, title: 'Nobody', domain: 'x' }))
  const known = await knownTo({ uri, did })
  expect(known.map(({ title }) => title).sort()).toEqual(['Tagged', 'Tagged', 'here', 'open', 'record'])
  // Shared today says nothing about when it was written.
  expect(known.find(({ title }) => title === 'Tagged')?.publishedAt).toBeNull()
  expect((await knownTo({ uri, did: null })).map(({ title }) => title).sort()).toEqual(['Tagged', 'here', 'open'])
  for (let i = 0; i < 25; i += 1) await noteCredits(page(`many-${i}`), read(`Many ${i}`))
  expect(mergeArticles([(await knownTo({ uri, did })).filter(({ title }) => title.startsWith('Many'))])).toHaveLength(20)
})

integration('posts still on their way to Memory are noticed', async () => {
  const known = [`${page('open')}#object`, `at://${did}/site.standard.document/1`]
  expect(await someMissing(known)).toBe(false)
  expect(await someMissing([...known, page('coming')])).toBe(true)
  expect(await someMissing([])).toBe(false)
})
