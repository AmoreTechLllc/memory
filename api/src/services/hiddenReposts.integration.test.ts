import { afterAll, expect, test } from 'bun:test'
import { inArray, like } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { atPosts, atRecords } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import atBridgePlugin from '../routes/atBridge'
import setupPlugin from '../routes/setup'
import { getTokenObject } from './jwt'
import { encryptToken } from './TokenVault'
import { bridgedCopyOf } from './AccountProfiles'
import { hiddenReposters, hidesRepostsOf, setRepostsHidden } from './hiddenReposts'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const names = [`hides-${run}`, `other-${run}`, `reads-${run}`, `bridge-${run}`]
const ada = { uri: `https://social.example/Users/Ada-${run}`, did: `did:plc:${run}ada` }
const bo = { uri: null, did: `did:plc:${run}bo` }

afterAll(async () => {
  pod?.stop(true)
  if (!enabled) return
  await db.delete(atPosts).where(like(atPosts.authorDid, `%${run}%`))
  await db.delete(atRecords).where(like(atRecords.authorDid, `%${run}%`))
  await db.delete(users).where(inArray(users.name, names))
})

integration('hiding someone\'s reposts covers both their addresses, only for the account that asked, and can be undone', async () => {
  const [me, other] = (await db.insert(users).values(names.slice(0, 2).map(name => ({ name, email: `${name}@example.com`, webId: `https://pod.example/${name}`, providerEndpoint: 'https://pod.example' }))).returning()).map(({ id }) => ({ userId: id }))
  await setRepostsHidden(me, ada, true)
  await setRepostsHidden(me, ada, true)
  const hidden = await hiddenReposters(me)
  expect(hidden.has(ada.uri.toLowerCase())).toBe(true)
  expect(hidden.has(ada.did)).toBe(true)
  // The bridge's copy of a Bluesky account is the same person.
  expect(hidden.has(`https://bsky.brid.gy/ap/${ada.did}`)).toBe(true)
  expect(await hidesRepostsOf(me, { uri: null, did: ada.did })).toBe(true)
  expect(await hidesRepostsOf(me, bo)).toBe(false)
  expect(await hidesRepostsOf(other, ada)).toBe(false)
  await setRepostsHidden(me, ada, false)
  expect((await hiddenReposters(me)).size).toBe(0)
})

integration('the Bluesky account the bridge keeps for someone is hidden with them, and comes back with them', async () => {
  const [row] = await db.insert(users).values({ name: names[3]!, email: `${names[3]}@example.com`, webId: `https://pod.example/${names[3]}`, providerEndpoint: 'https://pod.example' }).returning()
  const me = { userId: row!.id }
  const cy = { uri: `https://social.example/users/Cy-${run}`, did: null }
  const copy = `did:plc:${run}copy`
  await setRepostsHidden(me, cy, true, copy)
  expect([...await hiddenReposters(me)].sort()).toEqual([copy, `https://bsky.brid.gy/ap/${copy}`, cy.uri.toLowerCase()].sort())
  await setRepostsHidden(me, bo, true)
  await setRepostsHidden(me, cy, false)
  expect((await hiddenReposters(me)).has(copy)).toBe(false)
  expect(await hidesRepostsOf(me, bo)).toBe(true)
})

test('the bridge is only asked about someone on the fediverse who was not found by their copy', async () => {
  const asked: string[] = []
  const copy = `did:plc:${'c'.repeat(24)}`
  const ask = async (uri: string) => { asked.push(uri); return 'did:plc:found' }
  const cy = { uri: 'https://social.example/users/cy', did: null }
  expect(await bridgedCopyOf(cy, copy, ask)).toBe(copy)
  expect(await bridgedCopyOf(cy, `https://bsky.app/profile/${copy}`, ask)).toBe(copy)
  expect(await bridgedCopyOf({ uri: cy.uri, did: 'did:plc:own' }, cy.uri, ask)).toBeNull()
  expect(await bridgedCopyOf(bo, bo.did, ask)).toBeNull()
  expect(asked).toEqual([])
  expect(await bridgedCopyOf(cy, cy.uri, ask)).toBe('did:plc:found')
  expect(asked).toEqual([cy.uri])
})

const reader = `did:plc:${run}reader`
const post = `at://did:plc:${run}cy/app.bsky.feed.post/1`
const pod = enabled ? Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ data: [] }) }) : null
const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = names[2]!
    user.endpoint = pod!.url.origin
    return jwt.sign(getTokenObject(user))
  })
  .use(atBridgePlugin)

integration('a post that only came in through someone\'s repost leaves the feeds, and comes back', async () => {
  const [row] = await db.insert(users).values({ name: names[2]!, email: `${names[2]}@example.com`, webId: `${pod!.url.origin}/${names[2]}`, providerEndpoint: pod!.url.origin, atprotoDid: reader, podToken: encryptToken('t'), role: 'user' } as never).returning()
  const now = new Date()
  const record = { operation: 'create', isActive: true, createdAt: now, ingestedAt: now, sourceRelay: 'test' } as const
  await db.insert(atRecords).values([
    { ...record, authorDid: reader, collection: 'canonical.follow', rkey: '1', atUri: `at://${reader}/canonical.follow/1`, record: { subject: bo.did } },
    { ...record, authorDid: bo.did, collection: 'app.bsky.feed.repost', rkey: '1', atUri: `at://${bo.did}/app.bsky.feed.repost/1`, record: { subject: { uri: post } } },
  ])
  await db.insert(atPosts).values({ atUri: post, authorDid: `did:plc:${run}cy`, rkey: '1', content: 'tide', hashtags: [], isPublic: true, createdAt: now } as never)
  const token = await (await app.handle(new Request(`http://localhost/token?id=${row!.id}`))).text()
  const shown = async (mode: string) => {
    const response = await app.handle(new Request(`http://localhost/at/feed?mode=${mode}&limit=20&cursor=start`, { headers: { authorization: `Bearer ${token}` } }))
    expect(response.status).toBe(200)
    return (await response.json() as any).items.some((item: any) => item.atUri === post)
  }
  const both = async () => [await shown('following'), await shown('foryou')]
  expect(await both()).toEqual([true, true])
  await setRepostsHidden({ userId: row!.id }, bo, true)
  expect(await both()).toEqual([false, false])
  // The post itself isn't hidden: a feed of everything still has it, by its author.
  expect(await shown('chronological')).toBe(true)
  await setRepostsHidden({ userId: row!.id }, bo, false)
  expect(await both()).toEqual([true, true])
})
