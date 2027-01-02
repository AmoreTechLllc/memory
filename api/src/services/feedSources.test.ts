import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import User from '../decorater/User'
import { BlueskyAppViewClient, type BlueskyListView } from './BlueskyAppViewClient'
import { forgetFeedSources, MOST_FROM_ONE, sourceAt, sourceMembers, takeInCommunities } from './feedSources'

const MAKER = 'did:plc:abcdefghijklmnopqrstuvwx'
const LIST = `at://${MAKER}/app.bsky.graph.list/3k`
const PACK = `at://${MAKER}/app.bsky.graph.starterpack/3k`
const view = (purpose: BlueskyListView['purpose'] = 'curation'): BlueskyListView =>
  ({ uri: LIST, name: 'Composers', purpose, avatar: null, members: 2, creator: MAKER, creatorHandle: 'maker.example' })
const user = new User(undefined, 'token')
const read = async () => (await sourceMembers(user, [{ type: 'list', value: LIST }])).get(LIST)

let getList = spyOn(BlueskyAppViewClient.prototype, 'getList')
beforeEach(() => { forgetFeedSources(); getList = spyOn(BlueskyAppViewClient.prototype, 'getList') })
afterEach(() => { getList.mockRestore() })

test('a list is read to its end, once for everyone who asks meanwhile', async () => {
  getList.mockImplementation(async (_uri, cursor) => ({ list: view(), members: cursor ? ['did:plc:bo'] : ['did:plc:ann'], cursor: cursor ? null : 'next' }))
  expect(await Promise.all([read(), read()])).toEqual([['did:plc:ann', 'did:plc:bo'], ['did:plc:ann', 'did:plc:bo']])
  expect(await read()).toHaveLength(2)
  expect(getList).toHaveBeenCalledTimes(2)
})

test('a very long list is cut', async () => {
  let page = 0
  getList.mockImplementation(async () => ({ list: view(), members: Array.from({ length: 100 }, (_, i) => `did:plc:${page}x${i}`), cursor: String(++page) }))
  expect(await read()).toHaveLength(MOST_FROM_ONE)
})

test('a moderation list, one that is gone and one that fails are said to be unread', async () => {
  for (const answer of [async () => ({ list: view('moderation'), members: ['did:plc:ann'], cursor: null }), async () => null, async () => { throw new Error('down') }]) {
    forgetFeedSources()
    getList.mockImplementation(answer)
    expect(await read()).toBeNull()
  }
})

test('a list whose pages never end or say anything is given up on', async () => {
  let page = 0
  getList.mockImplementation(async () => ({ list: view(), members: [], cursor: String(++page) }))
  expect(await read()).toEqual([])
  expect(getList.mock.calls.length).toBeLessThan(20)
})

test('a list that fails is not asked for again at once', async () => {
  getList.mockImplementation(async () => { throw new Error('down') })
  expect([await read(), await read()]).toEqual([null, null])
  expect(getList).toHaveBeenCalledTimes(1)
})

test('a community is read once for everyone who looks meanwhile, and one that fails is left alone for a while', async () => {
  let asked = 0
  const sidecar = Bun.serve({ port: 0, fetch: async () => { asked++; await Bun.sleep(50); return Response.json({ posts: [], read: false }) } })
  const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.SIDECAR_TOKEN }
  Object.assign(process.env, { FEDIFY_SIDECAR_URL: sidecar.url.origin, SIDECAR_TOKEN: 'test' })
  try {
    const games = 'https://lemmy.example/c/games'
    expect(await Promise.all([takeInCommunities([games]), takeInCommunities([games])])).toEqual([[games], [games]])
    expect(await takeInCommunities([games])).toEqual([games])
    expect(asked).toBe(1)
  } finally {
    sidecar.stop(true)
    for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['SIDECAR_TOKEN', before.token]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('links and addresses stand for what they open', async () => {
  const didOf = async (actor: string) => actor === 'maker.example' ? MAKER : null
  const at = (text: string) => sourceAt(text, didOf)
  expect(await at(LIST)).toEqual({ type: 'list', value: LIST })
  expect(await at('https://bsky.app/profile/maker.example/lists/3k')).toEqual({ type: 'list', value: LIST })
  expect(await at(`https://bsky.app/profile/${MAKER}/lists/3k?x=1`)).toEqual({ type: 'list', value: LIST })
  expect(await at('https://bsky.app/starter-pack/maker.example/3k')).toEqual({ type: 'pack', value: PACK })
  expect(await at('https://bsky.app/start/maker.example/3k')).toEqual({ type: 'pack', value: PACK })
  expect(await at('https://social.example/collections/7')).toEqual({ type: 'pack', value: 'https://social.example/collections/7' })
  expect(await at('at://maker.example/app.bsky.graph.list/3k')).toEqual({ type: 'list', value: LIST })
  expect(await at('game composers')).toBeNull()
  for (const wrong of ['https://bsky.app/profile/maker.example', 'https://bsky.app/profile/nobody.example/lists/3k', 'https://bsky.app/profile/%E0%A4%A/lists/3k', 'at://nobody.example/app.bsky.graph.list/3k']) await expect(at(wrong)).rejects.toThrow()
})
