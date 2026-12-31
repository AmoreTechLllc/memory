import { beforeEach, expect, test } from 'bun:test'
import { allRepoFollows, forgetRepoFollows, noteFollow, noteUnfollow, readRepoFollows, repoFollows, type RepoFollows } from './repoFollowing'

const ME = 'did:plc:aliceaaaaaaaaaaaaaaaaaaa'
const BOB = 'did:plc:bobbbbbbbbbbbbbbbbbbbbbb'
const CAT = 'did:plc:catcccccccccccccccccccccc'
const record = (rkey: string, subject: string, collection = 'app.bsky.graph.follow') => ({ uri: `at://${ME}/${collection}/${rkey}`, cid: 'bafy', value: { subject } })

beforeEach(forgetRepoFollows)

test('reads every page of the follow records from the account\'s own PDS', async () => {
  const asked: string[] = []
  const follows = await readRepoFollows(ME, async (url) => {
    asked.push(url)
    if (url.startsWith('https://plc.directory/')) {
      return { id: ME, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] }
    }
    return new URL(url).searchParams.get('cursor')
      ? { records: [record('3c', BOB), record('3d', 'not a did')] }
      : { records: [record('3a', BOB), record('3b', CAT)], cursor: 'next' }
  }, async () => null)
  expect([...follows]).toEqual([[BOB, ['3a', '3c']], [CAT, ['3b']]])
  expect(asked.slice(1).every(url => url.startsWith('https://pds.example/xrpc/com.atproto.repo.listRecords?'))).toBe(true)
})

test('a follow or unfollow made here counts at once, also over a read that began before it', async () => {
  let end = (_: RepoFollows) => {}
  const sources = { read: () => new Promise<RepoFollows>((resolve) => { end = resolve }), stored: async () => new Map() as RepoFollows }
  const reading = repoFollows(ME, {}, sources)
  await Bun.sleep(2)
  noteFollow(ME, BOB, '3new')
  noteUnfollow(ME, CAT)
  end(new Map([[CAT, ['3old']]]))
  expect([...await reading]).toEqual([[BOB, ['3new']]])
  expect([...await repoFollows(ME, {}, sources)]).toEqual([[BOB, ['3new']]])
  // Once a later read is in, the repository alone says who is followed.
  await Bun.sleep(2)
  const fresh = repoFollows(ME, { fresh: true }, sources)
  end(new Map([[CAT, ['3again']]]))
  expect([...await fresh]).toEqual([[CAT, ['3again']]])
})

test('uses what Memory has while the repository can\'t be read', async () => {
  const sources = { read: async () => { throw new Error('down') }, stored: async () => new Map([[CAT, ['3b']]]) as RepoFollows }
  expect([...(await repoFollows(ME, {}, sources)).keys()]).toEqual([CAT])
  noteFollow(ME, BOB, '3new')
  expect([...(await repoFollows(ME, {}, sources)).keys()]).toEqual([CAT, BOB])
})

test('says when the follows are not all of them: an older read, what Memory has, or a list that was cut', async () => {
  let up = false
  const sources = { read: async () => { if (up) return new Map([[BOB, ['3a']]]) as RepoFollows; throw new Error('down') }, stored: async () => new Map([[CAT, ['3b']]]) as RepoFollows }
  const all = async () => { const { follows, complete } = await allRepoFollows(ME, sources); return [[...follows.keys()], complete] }
  expect(await all()).toEqual([[CAT], false])
  up = true
  expect(await all()).toEqual([[BOB], true])
  up = false
  expect(await all()).toEqual([[BOB], false])

  forgetRepoFollows()
  let page = 0
  const endless = { ...sources, read: () => readRepoFollows(ME, async url => url.startsWith('https://plc.directory/')
    ? { id: ME, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] }
    : { records: [record(`3${page}`, BOB)], cursor: `next${++page}` }, async () => null) }
  expect((await allRepoFollows(ME, endless)).complete).toBe(false)
  expect(page).toBe(50)
})
