import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { suggestedPeople } from './Explore'

const user = (name: string) => `https://a.example/users/${name}`
const account = (id: string) => (id.startsWith('did:')
  ? { protocol: 'at', did: id, handle: 'someone.bsky.social' }
  : { protocol: 'ap', actorUri: id, handle: `@${id.split('/').at(-1)}@a.example` })

const asked: { path: string, body: any }[] = []
let lists: Record<string, string[] | 'hidden'> = {}
let matches: any[] = []
let popular: any[] = []
let refused = new Set<string>()
let down = new Set<string>()
const sidecar = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname.split('/').at(-1)!
    const body = await request.json() as any
    asked.push({ path, body })
    if (down.has(path)) return Response.json({}, { status: 500 })
    if (path === 'follows') {
      const list = lists[body.actorUri ?? body.did]
      return Response.json(list === undefined || list === 'hidden' ? { ok: false, reason: 'hidden' } : { ok: true, follows: list })
    }
    if (path === 'consent') {
      return Response.json({ results: body.accounts.map((entry: any) => {
        const id = entry.actorUri ?? entry.did
        return refused.has(id) ? { ...entry, ok: false, reason: 'not_indexable' } : { ...entry, ok: true, account: account(id) }
      }) })
    }
    return Response.json({ accounts: body.popularOnly ? popular : matches })
  },
})
const names = ['FEDIFY_SIDECAR_URL', 'MEMORY_DISCOVERY_SIDECAR_TOKEN', 'FRIEND_SUGGESTIONS_ENABLED'] as const
const before = names.map(name => process.env[name])
beforeEach(() => {
  asked.length = 0
  lists = {}
  matches = []
  popular = []
  refused = new Set()
  down = new Set()
  process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
  process.env.FRIEND_SUGGESTIONS_ENABLED = 'true'
})
afterAll(() => {
  sidecar.stop(true)
  names.forEach((name, index) => {
    if (before[index] === undefined) delete process.env[name]
    else process.env[name] = before[index]
  })
})

const viewer = (followed: string[], hidden: string[] = []) => ({ followed: new Set(followed), hidden: new Set(hidden) })
const shown = (people: { id: string, followedByCount?: number }[]) => people.map(({ id, followedByCount }) => [id, followedByCount])
const [bo, cy, di] = [user('bo'), user('cy'), user('di')]
const DID = 'did:plc:shared'

describe('followed by people you follow', () => {
  test('is off by default: nothing is asked about anyone the account follows', async () => {
    delete process.env.FRIEND_SUGGESTIONS_ENABLED
    lists = { [bo]: [user('x')], [cy]: [user('x')] }
    matches = [{ ...account(user('match')), tags: ['art'] }]
    expect(shown(await suggestedPeople(['art'], 20, viewer([bo, cy])))).toEqual([[user('match'), undefined]])
    expect(asked.map(({ path }) => path)).toEqual(['suggestions'])
  })

  test('counts accounts at least two people share, on both networks, most first', async () => {
    lists = { [bo]: [user('x'), DID, user('one')], [cy]: [user('x'), DID], [di]: [user('x')] }
    expect(shown(await suggestedPeople([], 20, viewer([bo, cy, di])))).toEqual([[user('x'), 3], [DID, 2]])
  })

  test('leaves out the account itself, those it follows, blocks or mutes, those not asking to be found, and hidden lists', async () => {
    const all = [user('Me'), bo, user('Blocked'), user('shy'), 'did:plc:followed', user('ok')]
    lists = { [bo]: all, [cy]: all, [di]: 'hidden' }
    refused = new Set([user('shy')])
    // The viewer follows the bridged copy of did:plc:followed.
    const people = await suggestedPeople([], 20, viewer(
      [bo, cy, di, 'https://bsky.brid.gy/ap/did:plc:followed'], [user('me'), user('blocked')],
    ))
    expect(shown(people)).toEqual([[user('ok'), 2]])
  })

  test('a blocked account\'s own list does not count', async () => {
    lists = { [bo]: [user('x')], [cy]: [user('x')] }
    expect(await suggestedPeople([], 20, viewer([bo, cy], [cy]))).toEqual([])
    expect(asked.filter(({ path }) => path === 'follows').map(({ body }) => body)).toEqual([{ actorUri: bo }])
  })

  test('asks about one followed account at a time and never says who is asking', async () => {
    lists = { [bo]: [user('x')], [cy]: [user('x')], [DID]: [user('x')] }
    await suggestedPeople(['art'], 20, viewer([bo, cy, DID], [user('me')]))
    const follows = asked.filter(({ path }) => path === 'follows').map(({ body }) => body)
    expect(follows).toHaveLength(3)
    for (const body of follows) expect(Object.keys(body)).toHaveLength(1)
    expect(JSON.stringify(asked)).not.toContain(user('me'))
  })

  test('puts interest matches and shared follows in one list, then popular accounts', async () => {
    const [both, match, popularOne] = [user('both'), user('match'), user('popular')]
    matches = [{ ...account(match), tags: ['art'] }, { ...account(both), tags: ['art'] }, { ...account(popularOne), reason: 'popular', tags: [] }]
    const friends = Array.from({ length: 6 }, (_, index) => user(`friend${index}`))
    lists = Object.fromEntries(friends.map((friend, index) => [friend, index < 2 ? [both, user('many')] : [user('many')]]))
    expect(shown(await suggestedPeople(['art'], 20, viewer(friends)))).toEqual([
      [both, 2], [user('many'), 6], [match, undefined], [popularOne, undefined],
    ])
  })

  test('reads at most 40 lists', async () => {
    await suggestedPeople([], 20, viewer(Array.from({ length: 100 }, (_, index) => user(`f${index}`))))
    expect(asked.filter(({ path }) => path === 'follows')).toHaveLength(40)
  })

  test('falls back to what there is when a part fails', async () => {
    lists = { [bo]: [user('x')], [cy]: [user('x')] }
    matches = [{ ...account(user('match')), tags: ['art'] }]
    down = new Set(['consent'])
    expect(shown(await suggestedPeople(['art'], 20, viewer([bo, cy])))).toEqual([[user('match'), undefined]])
    down = new Set(['suggestions'])
    expect(shown(await suggestedPeople(['art'], 20, viewer([bo, cy])))).toEqual([[user('x'), 2]])
    down = new Set(['follows', 'suggestions'])
    await expect(suggestedPeople(['art'], 20, viewer([bo, cy]))).rejects.toThrow()
  })
})
