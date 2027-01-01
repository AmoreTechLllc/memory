import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { filterViewerModeratedRows, hiddenReasonOf, type ThreadProjectionRow } from '../routes/atBridgeViewerProjection'
import { AccountNotFound, follow, forgetProfiles, publicProfile, unfollow, type ProfileSources } from './AccountProfiles'
import { onBlockedServer, refreshServerBlocks, serverStanding, setServerBlocks, withoutBlockedServers } from './serverBlocks'
import { signedFetch } from './signedFetch'
import { fetchLinkPreview } from './LinkPreviewService'
import { pageAuthorsFor } from './pageAuthors'

const KEYS = ['FEDIFY_SIDECAR_URL', 'ACTIVITYPODS_SIDECAR_URL', 'SIDECAR_TOKEN', 'MEMORY_DISCOVERY_SIDECAR_TOKEN', 'SERVER_BLOCKS'] as const
const before: Record<string, string | undefined> = {}
const realFetch = globalThis.fetch
const realError = console.error
const LISTS = {
  domains: ['rejected.social', 'bad.social'],
  servers: {
    rejected: ['rejected.social'],
    suspended: [{ domain: 'bad.social' }, { domain: 'repl.co', exact: true }],
    limited: [{ domain: 'loud.social' }],
    allowed: ['good.bad.social', 'mine.rejected.social'],
  },
}

beforeEach(() => {
  for (const key of KEYS) { before[key] = process.env[key]; delete process.env[key] }
  setServerBlocks(LISTS)
  forgetProfiles()
})
afterEach(() => {
  for (const key of KEYS) before[key] === undefined ? delete process.env[key] : process.env[key] = before[key]
  globalThis.fetch = realFetch
  console.error = realError
  setServerBlocks(null)
})

const row = (authorWebId: string, more: Partial<ThreadProjectionRow> = {}): ThreadProjectionRow => ({
  authorWebId, source: 'activitypods', atUri: null, objectUri: `${authorWebId}/posts/1`, content: 'hello', title: null, summary: null, hashtags: [], createdAt: null, ...more,
})

describe('blocked servers', () => {
  test('names a server by any id of its accounts, its subdomains too', () => {
    for (const id of ['https://bad.social/users/ann', 'https://BAD.social:443/@ann', 'https://m.bad.social/x', '@ann@bad.social', 'ann@bad.social',
      '@ann.bad.social.ap.brid.gy', 'https://rejected.social/u/a', 'did:web:bad.social']) expect([id, serverStanding(id)]).toEqual([id, 'suspended'])
    expect(serverStanding('@ann@loud.social')).toBe('limited')
    for (const id of ['https://notbad.social/users/ann', 'https://someone.repl.co/a', '@bad.social@fine.social', 'did:plc:abc', 'ann.bsky.social', 'https://', '', null]) expect([id, serverStanding(id)]).toEqual([id, null])
  })

  test('the allow list corrects the block lists and not this provider’s own rules', () => {
    expect(serverStanding('https://good.bad.social/a')).toBeNull()
    expect(serverStanding('https://mine.rejected.social/a')).toBe('suspended')
  })

  test('posts that came in before the block are left out for everyone, with no settings of their own read', () => {
    const rows = [row('https://bad.social/users/ann'), row('https://fine.social/users/bo'), row('https://fine.social/users/cy', { objectUri: 'https://bad.social/p/1' })]
    expect(filterViewerModeratedRows(rows, null).visible.map(({ authorWebId }) => authorWebId)).toEqual(['https://fine.social/users/bo'])
    expect(hiddenReasonOf(rows[0]!, null)).toEqual({ reason: 'unavailable' })
    // A bridged copy is known by its handle, and a name that only looks like one proves nothing.
    const copy = row('did:plc:abc', { source: 'atproto', objectUri: null, authorName: 'ann.bad.social.ap.brid.gy' })
    const named = row('https://fine.social/users/di', { authorName: '@ann@bad.social' })
    expect(filterViewerModeratedRows([copy, named], null).visible).toEqual([named])
  })

  test('a limited server stays out of public feeds and in those of chosen people', () => {
    const rows = [row('https://bad.social/users/ann'), row('https://loud.social/users/bo'), row('https://fine.social/users/cy')]
    expect(withoutBlockedServers(rows, true).map(({ authorWebId }) => authorWebId)).toEqual(['https://fine.social/users/cy'])
    expect(withoutBlockedServers(rows, false).map(({ authorWebId }) => authorWebId)).toEqual(['https://loud.social/users/bo', 'https://fine.social/users/cy'])
  })

  test('its accounts have no profile and can’t be followed, by address, handle or a bridged copy', async () => {
    const asked: string[] = []
    const sources: ProfileSources = {
      fetchJson: async (url) => { asked.push(url); return null },
      blueskyProfile: async actor => ({ did: 'did:plc:abcdefghijklmnopqrstuvwx', handle: actor.startsWith('did:') ? 'ann.bad.social.ap.brid.gy' : actor }),
    }
    for (const id of ['https://bad.social/users/ann', '@ann@bad.social', 'ann.bad.social.ap.brid.gy', 'did:plc:abcdefghijklmnopqrstuvwx']) {
      await expect(publicProfile(id, sources)).rejects.toBeInstanceOf(AccountNotFound)
      await expect(follow({} as never, id, async () => new Set(), sources)).rejects.toBeInstanceOf(AccountNotFound)
    }
    expect(asked.filter(url => url.includes('bad.social/users') || url.includes('//bad.social'))).toEqual([])
  })

  test('someone there can still be unfollowed, a bridged copy too', async () => {
    const did = 'did:plc:abcdefghijklmnopqrstuvwx'
    const sources: ProfileSources = { fetchJson: async () => null, blueskyProfile: async () => ({ did, handle: 'ann.bad.social.ap.brid.gy' }) }
    const asked: string[] = []
    const user = { atprotoDid: 'did:plc:me', getWebId: () => 'https://fine.social/users/me' } as never
    expect(await unfollow(user, did, sources, async (_, id) => { asked.push(id); return [] })).toEqual({ following: false })
    expect(asked).toEqual([did])

    // By the address of an account on both networks, whose Bluesky side was known before the block.
    setServerBlocks(null)
    const ann = 'https://bad.social/users/ann'
    const both: ProfileSources = {
      fetchJson: async url => url === ann ? { id: ann, type: 'Person', preferredUsername: 'ann', inbox: `${ann}/inbox`, alsoKnownAs: [`at://${did}`] }
        : url.includes(did) ? { id: did, alsoKnownAs: [ann] } : null,
      blueskyProfile: async () => null,
    }
    expect((await publicProfile(ann, both)).did).toBe(did)
    setServerBlocks(LISTS)
    await unfollow(user, ann, both, async (_, id) => { asked.push(id); return ['followed'] }).catch(() => undefined)
    expect(asked).toEqual([did, did])

    // By the handle, which is looked up without reading the account.
    const read: string[] = []
    const lookup: ProfileSources = {
      ...both,
      fetchJson: async (url) => { read.push(url); return url.includes('webfinger') ? { links: [{ rel: 'self', type: 'application/activity+json', href: ann }] } : null },
    }
    await unfollow(user, '@ann@bad.social', lookup, async (_, id) => { asked.push(id); return ['followed'] }).catch(() => undefined)
    expect(asked).toEqual([did, did, did])
    expect(read.some(url => url.includes('bad.social/.well-known/webfinger'))).toBe(true)
    await unfollow(user, '@ann@elsewhere.example', lookup, async (_, id) => { asked.push(id); return ['followed'] }).catch(() => undefined)
    expect(asked).toHaveLength(4)
  })

  test('a profile kept from before the block goes with it', async () => {
    setServerBlocks(null)
    const ann = { id: 'https://bad.social/users/ann', type: 'Person', preferredUsername: 'ann', inbox: 'https://bad.social/inbox' }
    const sources: ProfileSources = { fetchJson: async url => url === ann.id ? ann : null, blueskyProfile: async () => null }
    expect((await publicProfile(ann.id, sources)).id).toBe(ann.id)
    setServerBlocks(LISTS)
    await expect(publicProfile(ann.id, sources)).rejects.toBeInstanceOf(AccountNotFound)
  })

  test('nothing is read from it, not even when the sidecar is away', async () => {
    globalThis.fetch = (() => { throw new Error('read') }) as never
    expect((await signedFetch('https://bad.social/users/ann')).response.status).toBe(403)
  })

  test('its pages have no preview, and its people are no page’s authors', async () => {
    const read: string[] = []
    const preview = (url: string) => fetchLinkPreview(url, async (asked) => { read.push(asked); return { url: asked, title: 'x', domain: 'x' } })
    await expect(preview('https://bad.social/@ann/1')).rejects.toThrow('blocked')
    expect((await preview('https://loud.social/@bo/1')).title).toBe('x')
    expect(read).toEqual(['https://loud.social/@bo/1'])
    // A short address that leads there.
    await expect(fetchLinkPreview('https://short.example/x', async () => ({ url: 'https://bad.social/@ann/1', title: 'x', domain: 'bad.social' }))).rejects.toThrow('blocked')
    const author = (uri: string, handle: string) => ({ uri, did: null, handle, name: 'x', avatarUrl: null, locked: false })
    const user = { atprotoDid: null, getWebId: () => 'https://fine.social/users/me' } as never
    const authors = await pageAuthorsFor([author('https://bad.social/users/ann', '@ann@bad.social'), author('https://fine.social/users/cy', '@cy@fine.social')], user, { followed: async () => new Set() })
    expect(authors.map(({ id }) => id)).toEqual(['https://fine.social/users/cy'])
  })

  test('the lists come from the sidecar, and the last ones stay while it is away', async () => {
    process.env.FEDIFY_SIDECAR_URL = 'http://sidecar.test/'
    process.env.SIDECAR_TOKEN = 'token'
    setServerBlocks(null)
    let answer = () => Response.json(LISTS)
    const asked: [string, string | null][] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => { asked.push([url, new Headers(init.headers).get('authorization')]); return answer() }) as never
    await refreshServerBlocks()
    expect(asked).toEqual([['http://sidecar.test/internal/moderation/domain-blocks', 'Bearer token']])
    expect(onBlockedServer('https://bad.social/a')).toBe(true)

    const said: unknown[][] = []
    console.error = (...args: unknown[]) => { said.push(args) }
    answer = () => new Response('', { status: 503 })
    await refreshServerBlocks()
    expect(onBlockedServer('https://bad.social/a')).toBe(true)
    expect(String(said[0]?.[0])).toContain('the blocked servers could not be read')

    process.env.SERVER_BLOCKS = 'false'
    await refreshServerBlocks()
    expect(onBlockedServer('https://bad.social/a')).toBe(false)
  })

  test('a sidecar from before it told the lists apart still has its blocks followed', () => {
    setServerBlocks({ domains: ['bad.social'] })
    expect(serverStanding('https://bad.social/a')).toBe('suspended')
  })
})
