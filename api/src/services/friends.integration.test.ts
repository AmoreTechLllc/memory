import { afterAll, expect, test } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import friendsPlugin from '../routes/friends'
import setupPlugin from '../routes/setup'
import { getTokenObject } from './jwt'
import { friendsPage, saveFriendChoices, type Account, type FriendList, type FriendLookups } from './friends'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const names = [`owner-${run}`, `viewer-${run}`]

afterAll(async () => {
  if (enabled) await db.delete(users).where(inArray(users.name, names))
})

async function account(name: string) {
  const webId = `https://pod.example/${name}`
  const [row] = await db.insert(users).values({ name, email: `${name}@example.com`, webId, providerEndpoint: 'https://pod.example' }).returning()
  const user = new User()
  user.userId = row.id
  user.userName = name
  user.endpoint = 'https://pod.example'
  return { user, webId, me: { uri: user.getWebId(), did: null } as Account }
}

const at = (name: string): Account => ({ uri: `https://social.example/${name}`, did: null })
const list = (people: Account[], complete = true): FriendList => ({ friends: people, complete })

integration('top friends are kept in order, only for friends, and shown only to whom the owner chose', async () => {
  const owner = await account(names[0])
  const viewer = await account(names[1])
  const [ada, bo, cy] = ['ada', 'bo', 'cy'].map(at)
  let friendsOfOwner = list([ada, bo, cy])
  let friendsOfViewer = list([cy])
  let blocked = new Set<string>()
  const read = async (who: Account) => (who.uri === owner.me.uri ? friendsOfOwner : friendsOfViewer)
  const lookups: FriendLookups = {
    profile: async () => owner.me,
    friends: read,
    blocked: async () => blocked,
    people: async people => new Map(people.map(({ uri }) => [String(uri), { id: String(uri), name: String(uri).split('/').pop()!, handle: null, avatarUrl: null, protocol: 'activitypub' }])),
  }
  const seen = (who: User, q?: string) => friendsPage(who, who === owner.user ? null : owner.webId, { q }, lookups)
  const named = (people: Array<{ name: string }>) => people.map(({ name }) => name)

  // Nothing chosen: everyone sees friends as they are, people they share first.
  const plain = await seen(viewer.user)
  expect(plain).toMatchObject({ top: [], total: 3, more: false, shared: 1, cursor: null })
  expect(named(plain.items)).toEqual(['cy', 'ada', 'bo'])
  expect(plain.items.map(({ yours }) => yours)).toEqual([true, false, false])
  expect(plain).not.toHaveProperty('visibility')

  expect(await saveFriendChoices(owner.user, { top: [cy.uri!, 'https://social.example/stranger', ada.uri!, cy.uri!], visibility: 'everyone' }, read))
    .toEqual({ top: [cy.uri!, ada.uri!], visibility: 'everyone' })
  expect(named((await seen(viewer.user)).top)).toEqual(['cy', 'ada'])
  expect(await seen(owner.user)).toMatchObject({ visibility: 'everyone', shared: 0 })
  expect(named((await seen(viewer.user, 'AD')).items)).toEqual(['ada'])

  // Someone who stopped following back isn't a top friend any more; one with a block isn't shown to that viewer.
  friendsOfOwner = list([bo, cy])
  expect(named((await seen(viewer.user)).top)).toEqual(['cy'])
  blocked = new Set([cy.uri!])
  expect(await seen(viewer.user)).toMatchObject({ top: [], total: 1 })
  blocked = new Set()

  // A read that missed people doesn't drop someone chosen earlier.
  friendsOfOwner = list([bo], false)
  expect((await saveFriendChoices(owner.user, { top: [bo.uri!, cy.uri!], visibility: 'friends' }, read)).top).toEqual([bo.uri!, cy.uri!])

  // Friends only, then nobody: others are told the same as when there is no one.
  const nobody = { top: [], items: [], cursor: null, total: 0, more: false, shared: 0 }
  expect(await seen(viewer.user)).toEqual(nobody)
  friendsOfViewer = list([cy, owner.me])
  expect(named((await seen(viewer.user)).top)).toEqual(['bo', 'cy'])
  await saveFriendChoices(owner.user, { top: [bo.uri!], visibility: 'me' }, read)
  expect(await seen(viewer.user)).toEqual(nobody)
  expect(named((await seen(owner.user)).top)).toEqual(['bo'])
})

integration('the routes need a sign-in and refuse more than 16 or an unknown audience', async () => {
  const app = new Elysia({ aot: false }).use(setupPlugin)
    .get('/token', ({ jwt }: any) => {
      const user = new User()
      user.userId = 1
      user.userName = names[0]
      user.endpoint = 'https://pod.example'
      return jwt.sign(getTokenObject(user))
    })
    .use(friendsPlugin)
  const token = await (await app.handle(new Request('http://localhost/token'))).text()
  const put = async (body: unknown, signedIn = true) => (await app.handle(new Request('http://localhost/friends/top', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...(signedIn ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }))).status
  expect((await app.handle(new Request('http://localhost/accounts/friends'))).status).toBe(401)
  expect(await put({ top: [], visibility: 'everyone' }, false)).toBe(401)
  const many = Array.from({ length: 17 }, (_, i) => `https://social.example/p${i}`)
  for (const body of [{ top: many, visibility: 'everyone' }, { top: [], visibility: 'nobody' }, { top: ['x'], visibility: 'me' }]) {
    const status = await put(body)
    expect(status).toBeGreaterThanOrEqual(400)
    expect(status).toBeLessThan(500)
  }
})
