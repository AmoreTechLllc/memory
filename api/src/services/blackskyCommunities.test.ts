import { describe, expect, test } from 'bun:test'
import { AtprotoRepoError } from './AtprotoRepoReader'
import { blackskyCommunity, blackskyCommunityNamed, createDirectory, isBlackskyCommunity, publicOnesOf, timeOfKey } from './blackskyCommunities'

const DID = `did:plc:${'b'.repeat(24)}`
const at = (key: string, collection = 'community.blacksky.feed.config') => `at://${DID}/${collection}/${key}`
const open = { visibility: 'public', contentType: 'publicRecord' }

describe('Blacksky communities', () => {
  test('one is named by its own address, its feed\'s, or its page', async () => {
    const asked: string[] = []
    const didOf = async (actor: string) => { asked.push(actor); return actor === 'books.example' ? DID : null }
    for (const typed of [at('books'), at('books', 'app.bsky.feed.generator'), `https://blacksky.community/profile/${DID}/feed/books`, 'https://bsky.app/profile/books.example/feed/books/']) {
      expect(await blackskyCommunityNamed(typed, didOf)).toBe(at('books'))
    }
    for (const typed of ['books', at('books', 'app.bsky.graph.list'), 'https://bsky.app/profile/books.example', 'https://other.example/profile/books.example/feed/books', 'https://bsky.app/profile/nobody.example/feed/books', 'https://bsky.app/profile/%/feed/books']) {
      expect(await blackskyCommunityNamed(typed, didOf)).toBeNull()
    }
    expect(asked).toEqual(['books.example', 'nobody.example'])
    expect(isBlackskyCommunity(at('books', 'app.bsky.feed.generator'))).toBe(false)
  })

  test('only public ones of a repository are known, with their feed\'s words', async () => {
    const values: Record<string, Record<string, object>> = {
      'community.blacksky.feed.config': { books: open, secret: { visibility: 'gated', contentType: 'communityRecord' }, half: { ...open, contentType: 'communityRecord' }, feedless: open },
      'app.bsky.feed.generator': { books: { displayName: 'Café Books', description: 'We read.' }, secret: { displayName: 'Secret' }, half: { displayName: 'Half' } },
    }
    const json = async (url: string) => {
      if (url.startsWith('https://plc.directory/')) return { id: DID, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] }
      const collection = new URL(url).searchParams.get('collection')!
      return { records: [...Object.entries(values[collection]!).map(([key, value]) => ({ uri: at(key, collection), value })), { uri: `at://did:plc:else/${collection}/x`, value: open }, null] }
    }
    expect(await publicOnesOf(DID, json)).toEqual([{ uri: at('books'), text: 'cafe books\nwe read.' }])
  })

  test('the list stays while it is read anew or something is down, and one that is gone leaves it', async () => {
    let now = 0
    let answer: 'ok' | 'away' | 'nowhere' | 'gone' = 'ok'
    let reads = 0
    const other = { uri: at('other'), text: 'other' }
    const all = createDirectory(async () => ['a', 'b'], async (did) => {
      reads++
      if (did === 'b') return [other]
      if (answer === 'away') throw new Error('away')
      // plc.directory is down, which reads as an account with no server.
      if (answer === 'nowhere') throw new AtprotoRepoError('NO_PDS', 'no server')
      if (answer === 'gone') throw new AtprotoRepoError('REPO_GONE', 'HTTP 400', 400)
      return [{ uri: at('books'), text: 'books' }]
    }, () => now)
    const names = async () => (await all()).map(({ text }) => text).sort()
    expect(await names()).toEqual(['books', 'other'])
    await names()
    expect(reads).toBe(2)
    for (const [next, left] of [['away', ['books', 'other']], ['nowhere', ['books', 'other']], ['gone', ['other']]] as const) {
      answer = next
      now += 7 * 60 * 60_000
      await names()
      await Bun.sleep(5)
      expect(await names()).toEqual([...left])
    }
  })

  test('the first search goes on without a list that takes long, and the next has it', async () => {
    const read = Promise.withResolvers<{ uri: string, text: string }[]>()
    const all = createDirectory(async () => ['a'], () => read.promise)
    expect(await all(5)).toEqual([])
    read.resolve([{ uri: at('books'), text: 'books' }])
    expect((await all(1_000)).map(({ text }) => text)).toEqual(['books'])
  })

  test('one for members only is not given', async () => {
    const config = (record: unknown) => blackskyCommunity(at('books'), false, async () => record as never)
    expect(await config({ visibility: 'gated', contentType: 'communityRecord' })).toBeNull()
    expect(await config(null)).toBeNull()
    expect(await blackskyCommunity(at('books'), false, async () => { throw new AtprotoRepoError('RECORD_NOT_FOUND', 'HTTP 400', 400) })).toBeNull()
    // No answer is not the same as no community.
    await expect(blackskyCommunity(at('books'), false, async () => { throw new AtprotoRepoError('UPSTREAM', 'HTTP 502', 502) })).rejects.toThrow('502')
  })

  test('a post\'s key says when it was made', () => {
    expect(new Date(timeOfKey('at://x/app.bsky.feed.post/3jzfcijpj2z2a')!).toISOString()).toStartWith('2023-06-30T')
    expect(timeOfKey('at://x/app.bsky.feed.post/self')).toBeNull()
  })
})
