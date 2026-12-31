import { afterAll, expect, test } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import friendsPlugin from '../routes/friends'
import setupPlugin from '../routes/setup'
import { getTokenObject } from './jwt'
import { dropTopFriend, friendsPage, FriendsUnavailable, saveFriendChoices, type Account, type FriendList, type FriendLookups } from './friends'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const names = [`owner-${run}`, `viewer-${run}`, `keeper-${run}`, `reader-${run}`, `finder-${run}`]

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

integration('the choices hold when lists can not be read, and leave out who was unfollowed or blocked', async () => {
  const owner = await account(names[2])
  const viewer = await account(names[3])
  const [ada, bo] = ['ada', 'bo'].map(at)
  let friendsOfOwner = list([ada, bo])
  const blocks = new Map<string, string>()
  const lookups: FriendLookups = {
    profile: async () => owner.me,
    friends: async who => (who.uri === owner.me.uri ? friendsOfOwner : list([owner.me])),
    blocked: async (who) => {
      const { webId, getWebId } = who as { webId?: string, getWebId?: () => string }
      const by = getWebId?.call(who) ?? webId ?? ''
      return new Set(blocks.has(by) ? [blocks.get(by)!] : [])
    },
    people: async people => new Map(people.map(({ uri }) => [String(uri), { id: String(uri), name: String(uri).split('/').pop()!, handle: null, avatarUrl: null, protocol: 'activitypub' }])),
  }
  const seen = (who: User) => friendsPage(who, who === owner.user ? null : owner.webId, {}, lookups)
  const named = (people: Array<{ name: string }>) => people.map(({ name }) => name)
  const down = async () => { throw new FriendsUnavailable() }

  await saveFriendChoices(owner.user, { top: [ada.uri!, bo.uri!], visibility: 'everyone' }, async () => friendsOfOwner)

  // Hiding them works while the follow lists can't be read; adding someone waits until they can.
  expect(await saveFriendChoices(owner.user, { top: [bo.uri!, ada.uri!], visibility: 'friends' }, down)).toEqual({ top: [bo.uri!, ada.uri!], visibility: 'friends' })
  await expect(saveFriendChoices(owner.user, { top: ['https://social.example/new'], visibility: 'me' }, down)).rejects.toThrow()

  // The viewer's word that they are friends isn't enough when the owner's full list says otherwise.
  expect(await seen(viewer.user)).toMatchObject({ top: [], items: [], total: 0 })
  friendsOfOwner = list([ada, bo, viewer.me])
  expect(named((await seen(viewer.user)).top)).toEqual(['bo', 'ada'])

  // Someone the owner blocks isn't put first for others, nor on the owner's own list.
  friendsOfOwner = list([], false)
  blocks.set(owner.webId, bo.uri!)
  expect(named((await seen(viewer.user)).top)).toEqual(['ada'])
  expect(named((await seen(owner.user)).items)).toEqual(['ada'])
  blocks.clear()

  // Unfollowed: gone for everyone, also while the list is hidden.
  await dropTopFriend(owner.user, ada.uri!, async () => ada)
  expect(named((await seen(viewer.user)).top)).toEqual(['bo'])
  await dropTopFriend(owner.user, 'x', down)
  expect(named((await seen(owner.user)).top)).toEqual(['bo'])
})

integration('a search goes on past its first page', async () => {
  const { user } = await account(names[4])
  const lookups: FriendLookups = {
    profile: async () => ({ uri: null, did: null }),
    friends: async () => list(Array.from({ length: 150 }, (_, index) => at(`${index % 2 ? 'ada' : 'bo'}${index}`))),
    blocked: async () => new Set(),
    people: async people => new Map(people.map(({ uri }) => [String(uri), { id: String(uri), name: String(uri).split('/').pop()!, handle: null, avatarUrl: null, protocol: 'activitypub' }])),
  }
  const first = await friendsPage(user, null, { q: 'ada' }, lookups)
  expect([first.items.length, first.cursor]).toEqual([60, '60'])
  const rest = await friendsPage(user, null, { q: 'ada', cursor: first.cursor! }, lookups)
  expect([rest.items.length, rest.cursor]).toEqual([15, null])
  expect(new Set([...first.items, ...rest.items].map(({ name }) => name)).size).toBe(75)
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
