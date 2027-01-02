import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { eq, like } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { db } from '../db/client'
import { atPosts, publicLists } from '../db/atBridgeSchema'
import { users } from '../db/schema'
import User from '../decorater/User'
import * as profiles from '../services/AccountProfiles'
import { BlueskyAppViewClient } from '../services/BlueskyAppViewClient'
import { forgetFeedSources } from '../services/feedSources'
import * as labels from '../services/recommended'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import listsPlugin from './lists'
import ownFeedsPlugin from './ownFeeds'
import setupPlugin from './setup'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const run = `l${crypto.randomUUID().slice(0, 8)}`
const ANN = `did:plc:${run}ann`
const BO = `did:plc:${run}bo`
const MAKER = `did:plc:${'m'.repeat(24)}`
const AT_LIST = `at://${MAKER}/app.bsky.graph.list/${run}`

/** A Pod that keeps lists as the real one does, as far as Memory sees it. */
let lists: Record<string, any>[] = []
let refuse: { status: number, type: string } | null = null
/** Whom the account muted. */
let mutes: string[] = []
const pod = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url)
    const mine = request.headers.get('authorization') === 'Bearer pod-token'
    if (pathname.includes('/data/people-lists/')) {
      const list = lists.find(({ uri }) => uri === request.url)
      if (!list?.isPublic) return Response.json({}, { status: 404 })
      return Response.json({ type: 'Collection', attributedTo: list.owner, name: list.name, items: [], atprotoMembers: list.members.map(({ value }: any) => value) })
    }
    if (pathname === '/api/dashboard/apps/moderation/mutes') return Response.json({ data: mutes.map(subjectCanonicalId => ({ subjectCanonicalId })) })
    if (!pathname.startsWith('/api/dashboard/lists/mine') || !mine) return Response.json({ data: [] })
    if (refuse) return Response.json({ type: refuse.type }, { status: refuse.status })
    const [id, people] = pathname.split('/').slice(5)
    const own = lists.filter(({ owner }) => owner === me)
    if (request.method === 'GET' && !id) {
      return Response.json({ data: { max: 100, lists: own.map(({ members, ...list }) => ({ ...list, memberCount: members.length, preview: members, hasMember: members.some(({ value }: any) => value === searchParams.get('member')) })) } })
    }
    const old = own.find(list => list.id === id)
    if (id && !old) return Response.json({ type: 'NOT_FOUND' }, { status: 404 })
    if (request.method === 'DELETE') { lists = lists.filter(list => list !== old); return Response.json({ data: { deleted: true } }) }
    const body = request.method === 'GET' ? {} : await request.json() as any
    const key = id ?? `n${lists.length + 1}`
    const members = people ? [...old!.members.filter(({ value }: any) => !body.remove?.some((gone: any) => gone.value === value)), ...(body.add ?? [])] : body.members ?? old?.members ?? []
    const list = { description: null, isPublic: false, atprotoUri: null, owner: me, ...old, ...(people ? {} : body), id: key, uri: `${me}/data/people-lists/${key}`, members, memberCount: members.length }
    if (request.method !== 'GET') lists = [...lists.filter(known => known.id !== key), list]
    return Response.json({ data: list })
  },
})
const me = `${pod.url.origin}/${run}`
const other = `${pod.url.origin}/${run}other`

const app = new Elysia({ aot: false }).use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User(undefined, 'pod-token')
    Object.assign(user, { userId: Number(query.id), userName: run, endpoint: pod.url.origin })
    return jwt.sign(getTokenObject(user))
  })
  .use(listsPlugin).use(ownFeedsPlugin)
let token = ''
const ask = async (method: string, path: string, body?: object) => {
  const response = await app.handle(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() as any }
}
const view = (uri: string) => ask('GET', `/lists/view?${new URLSearchParams({ uri })}`)
const search = async (q: string) => (await ask('GET', `/lists/search?${new URLSearchParams({ q })}`)).body.data
const postsOf = async (value: string) => (await ask('POST', '/feeds/mine/posts', { include: [{ type: 'list', value }] })).body

/** Accounts of this Pod provider that are gone. */
let gone: string[] = []
const realProfile = profiles.publicProfile
const spies = [
  spyOn(profiles, 'publicProfile').mockImplementation(async (id, ...more) => {
    if (!id.startsWith(pod.url.origin) && !id.startsWith('https://elsewhere.example/')) return realProfile(id, ...more)
    if (gone.includes(id)) throw new profiles.AccountNotFound()
    return { id, uri: id, did: null, name: 'Viewer', handle: `@${run}`, avatarUrl: null } as any
  }),
  spyOn(BlueskyAppViewClient.prototype, 'getList').mockImplementation(async uri => uri === AT_LIST
    ? { list: { uri, name: 'Theirs', description: 'Hi', purpose: 'curation', avatar: null, members: 2, creator: MAKER, creatorHandle: 'maker.example' }, members: [ANN, BO], cursor: null } : null),
  spyOn(BlueskyAppViewClient.prototype, 'getProfiles').mockImplementation(async dids => dids.map(did => ({ did, handle: 'maker.example' }) as any)),
]

beforeAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  const [user] = await db.insert(users).values({ name: 'viewer', webId: me, email: `v@${run}.example`, providerEndpoint: pod.url.origin, podToken: encryptToken('pod-token') }).returning({ id: users.id })
  token = await (await app.handle(new Request(`http://localhost/token?id=${user!.id}`))).text()
  await db.insert(atPosts).values([ANN, BO].map(did => ({ authorDid: did, rkey: '1', atUri: `at://${did}/app.bsky.feed.post/1`, content: 'Hello', createdAt: new Date() })))
})
beforeEach(() => { lists = []; refuse = null; gone = []; forgetFeedSources() })
afterAll(async () => {
  for (const spy of spies) spy.mockRestore()
  pod.stop(true)
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  await db.delete(publicLists)
  await db.delete(atPosts).where(like(atPosts.authorDid, `did:plc:${run}%`))
  await db.delete(users).where(eq(users.webId, me))
})

integration('a list is made, changed, read and deleted, and found only while it is public', async () => {
  const { body: { data: made } } = await ask('POST', '/lists/mine', { name: `Composers ${run}`, members: [{ value: ANN }] })
  expect(made).toMatchObject({ id: 'n1', isPublic: false, memberCount: 1, people: [{ id: ANN }] })
  expect(await search(run)).toEqual([])
  await ask('POST', '/lists/mine/n1/people', { add: [{ value: BO, handle: '@bo.example' }], remove: [{ value: ANN }] })
  expect((await ask('GET', `/lists/mine?member=${BO}`)).body.data.lists).toMatchObject([{ hasMember: true, people: [{ id: BO }] }])
  expect((await postsOf(made.uri)).items.map(({ atUri }: any) => atUri)).toEqual([`at://${BO}/app.bsky.feed.post/1`])

  expect((await ask('PATCH', '/lists/mine/n1', { isPublic: true })).body.data.isPublic).toBe(true)
  // One of few people would mostly point at them.
  expect(await search(run)).toEqual([])
  await ask('POST', '/lists/mine/n1/people', { add: ['c', 'd', 'e', 'f'].map(letter => ({ value: `did:plc:${letter.repeat(24)}` })) })
  expect(await search(run)).toMatchObject([{ uri: made.uri, members: 5 }])
  // Its public copy could not be removed: nothing changed, and it is still found.
  refuse = { status: 503, type: 'LIST_STILL_PUBLIC' }
  expect(await ask('PATCH', '/lists/mine/n1', { isPublic: false })).toMatchObject({ status: 503, body: { error: { code: 'LIST_STILL_PUBLIC' } } })
  refuse = null
  expect(await search(run)).toHaveLength(1)
  expect((await ask('DELETE', '/lists/mine/n1')).status).toBe(200)
  expect(await search(run)).toEqual([])
  expect(await ask('DELETE', '/lists/mine/n1')).toMatchObject({ status: 404, body: { error: { code: 'LIST_NOT_FOUND' } } })
})

integration('a list by someone muted or hidden by a labeler is not found by words, and opens by its address', async () => {
  const hidden = `did:plc:${'h'.repeat(24)}`
  const row = { name: `Quiet ${run}`, members: 5 }
  await db.insert(publicLists).values([{ ...row, uri: AT_LIST, creator: MAKER }, { ...row, uri: `at://${hidden}/app.bsky.graph.list/1`, creator: hidden }])
  const spy = spyOn(labels, 'labelledAccounts').mockImplementation(async (_user, ids) => new Map(ids.includes(hidden) ? [[hidden, 'hide']] : []))
  try {
    expect((await search(run)).map(({ uri }: any) => uri)).toEqual([AT_LIST])
    mutes = [MAKER]
    expect(await search(run)).toEqual([])
    expect((await ask('GET', `/feeds/sources?type=list&q=${run}`)).body.data).toEqual([])
    expect((await view(AT_LIST)).status).toBe(200)
  } finally {
    mutes = []
    spy.mockRestore()
    await db.delete(publicLists).where(like(publicLists.name, 'Quiet %'))
  }
})

integration('a list made private is not found, also when Memory was told late, nor by its copy', async () => {
  const copy = `at://${MAKER}/app.bsky.graph.list/${run}mine`
  const members = 'abcde'.split('').map(letter => ({ value: `did:plc:${letter.repeat(24)}` }))
  const row = { creator: me, name: `Late ${run}`, members: 5 }
  lists = [{ id: 'p', uri: `${me}/data/people-lists/p`, owner: me, name: row.name, description: null, isPublic: true, atprotoUri: copy, members }]
  await db.insert(publicLists).values([{ ...row, uri: copy, creator: MAKER }, { ...row, uri: lists[0]!.uri }])
  expect(await search(run)).toHaveLength(2)
  // The row knows of no copy: where it was is asked before the change.
  await ask('PATCH', '/lists/mine/p', { isPublic: false })
  expect(await db.$count(publicLists)).toBe(0)
  // The maker's account is gone.
  await ask('PATCH', '/lists/mine/p', { isPublic: true })
  expect(await search(run)).toHaveLength(1)
  gone = [me]
  expect(await search(run)).toEqual([])
  gone = []
  await ask('PATCH', '/lists/mine/p', { isPublic: false })
  // An older answer written last.
  await db.insert(publicLists).values({ ...row, uri: lists[0]!.uri })
  expect(await search(run)).toEqual([])
  expect(await db.$count(publicLists)).toBe(0)
})

integration('a list made in Paper with another provider is found and opened by its copy on ATProto', async () => {
  const row = { creator: 'https://elsewhere.example/a', name: `Afar ${run}`, members: 5 }
  await db.insert(publicLists).values([
    { ...row, uri: 'https://elsewhere.example/a/data/people-lists/x', copy: AT_LIST }, { ...row, uri: AT_LIST, creator: MAKER },
    // The copy of this one is gone, and the next has none.
    { ...row, uri: 'https://elsewhere.example/a/data/people-lists/y', copy: `at://${MAKER}/app.bsky.graph.list/none` }, { ...row, uri: 'https://elsewhere.example/a/data/people-lists/z' },
  ])
  try {
    expect((await search(run)).map(({ uri }: any) => uri)).toEqual([AT_LIST])
    expect((await view(AT_LIST)).body.data).toMatchObject({ uri: AT_LIST, atprotoUri: AT_LIST, name: 'Theirs', people: [{ id: ANN }, { id: BO }] })
  } finally {
    await db.delete(publicLists).where(like(publicLists.name, 'Afar %'))
  }
})

integration('anyone\'s public list can be opened, and nobody else\'s private one', async () => {
  expect((await view(AT_LIST)).body.data).toMatchObject({ name: 'Theirs', description: 'Hi', isMine: false, id: null, creator: { id: MAKER }, members: 2, people: [{ id: ANN }, { id: BO }] })
  const theirs = { id: 'x', uri: `${other}/data/people-lists/x`, owner: other, name: 'Private', isPublic: false, members: [{ value: ANN }] }
  lists = [theirs]
  expect((await view(theirs.uri)).status).toBe(404)
  expect(await postsOf(theirs.uri)).toMatchObject({ items: [], unread: [theirs.uri] })
  theirs.isPublic = true
  expect((await view(theirs.uri)).body.data).toMatchObject({ name: 'Private', isMine: false, id: null, people: [{ id: ANN }] })
  expect((await postsOf(theirs.uri)).items).toHaveLength(1)
  // Its copy on ATProto opens the list itself.
  const copy = `at://${MAKER}/app.bsky.graph.list/${run}copy`
  await db.insert(publicLists).values({ uri: theirs.uri, creator: other, name: 'Private', members: 1, copy })
  expect((await view(copy)).body.data).toMatchObject({ uri: theirs.uri, atprotoUri: copy, name: 'Private' })
  for (const wrong of ['https://elsewhere.example/a/data/people-lists/x', `${pod.url.origin}/admin`, `at://${MAKER}/app.bsky.graph.list/none`]) expect((await view(wrong)).status).toBe(404)
})
