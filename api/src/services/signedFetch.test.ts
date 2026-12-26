import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { signedFetch } from './signedFetch'
import { logOutcomes } from './signedFetchOutcomes'
import { SOURCES } from './AccountProfiles'

const KEYS = ['FEDIFY_SIDECAR_URL', 'ACTIVITYPODS_SIDECAR_URL', 'SIDECAR_TOKEN', 'MEMORY_DISCOVERY_SIDECAR_TOKEN',
  'GOOGLE_SAFE_BROWSING_API_KEY', 'SAFE_BROWSING_API_KEY'] as const
const before: Record<string, string | undefined> = {}
const realFetch = globalThis.fetch
const realWarn = console.warn
// An address, so no name is looked up: these tests need no network.
const ACTOR = 'https://93.184.216.34/users/ann'
const DOCUMENT = { id: ACTOR, type: 'Person', name: 'Ann', icon: { type: 'Image', url: 'https://93.184.216.34/ann.png' } }
let asked: { url: string, init: RequestInit }[] = []
let warnings: unknown[][] = []

/** `sidecar` answers the sidecar's address; the remote server is in secure mode: 401 to a read without a signature. */
function network(sidecar: () => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input)
    asked.push({ url, init })
    if (url.startsWith('http://sidecar.test')) return sidecar()
    return new Headers(init.headers).has('signature') ? Response.json(DOCUMENT) : new Response('Request not signed', { status: 401 })
  }) as typeof fetch
}

beforeEach(() => {
  for (const key of KEYS) { before[key] = process.env[key]; delete process.env[key] }
  process.env.FEDIFY_SIDECAR_URL = 'http://sidecar.test/'
  process.env.SIDECAR_TOKEN = 'token'
  asked = []
  warnings = []
  console.warn = (...args: unknown[]) => { warnings.push(args) }
})
afterEach(() => {
  for (const key of KEYS) before[key] === undefined ? delete process.env[key] : process.env[key] = before[key]
  globalThis.fetch = realFetch
  console.warn = realWarn
})

describe('signedFetch', () => {
  test('a server that refuses unsigned reads is read through the sidecar, as this server and no person', async () => {
    network(() => Response.json({ contentType: 'application/activity+json', body: DOCUMENT, finalUrl: ACTOR }))
    const { response, finalUrl } = await signedFetch(ACTOR, { headers: { Accept: 'application/activity+json' } })
    expect(await response.json()).toEqual(DOCUMENT)
    expect(response.headers.get('content-type')).toBe('application/activity+json')
    expect(finalUrl).toBe(ACTOR)
    expect(asked.map(request => request.url)).toEqual(['http://sidecar.test/internal/ap/fetch'])
    expect(JSON.parse(asked[0].init.body as string)).toEqual({ url: ACTOR, accept: 'application/activity+json' })
    expect(new Headers(asked[0].init.headers).get('authorization')).toBe('Bearer token')
  })

  test('profiles use it for actors and not for WebFinger', async () => {
    network(() => Response.json({ contentType: 'application/activity+json', body: DOCUMENT, finalUrl: ACTOR }))
    expect(await SOURCES.fetchJson(ACTOR, 'application/activity+json')).toEqual(DOCUMENT)
    await SOURCES.fetchJson('https://93.184.216.34/.well-known/webfinger', 'application/jrd+json')
    expect(asked.map(request => new URL(request.url).host)).toEqual(['sidecar.test', '93.184.216.34'])
  })

  test('what the sidecar answers is final: no direct read follows a missing account, a block or a limit', async () => {
    for (const [status, error] of [[404, 'remote-status'], [410, 'remote-status'], [403, 'domain-blocked'], [429, 'rate-limited'], [502, 'network']] as const) {
      asked = []
      network(() => Response.json({ error }, { status }))
      expect((await signedFetch(ACTOR)).response.status).toBe(status)
      expect(asked).toHaveLength(1)
    }
  })

  test('without a working sidecar the read goes out directly, saying what it is', async () => {
    const answers = [
      () => { throw new TypeError('connection refused') },
      () => new Response('Bad gateway', { status: 502 }),
      () => Response.json({ error: 'unauthorized' }, { status: 401 }),
      () => Response.json({ error: 'Not Found' }, { status: 404 }),
    ]
    for (const answer of answers) {
      asked = []
      network(answer)
      expect((await signedFetch(ACTOR)).response.status).toBe(401)
      expect(asked).toHaveLength(2)
      const headers = new Headers(asked[1].init.headers)
      expect(headers.get('user-agent')).toStartWith('Memory/')
      expect(headers.has('authorization')).toBe(false)
    }
    delete process.env.FEDIFY_SIDECAR_URL
    asked = []
    await signedFetch(ACTOR)
    expect(asked.map(request => request.url)).toEqual([ACTOR])
  })

  test('a refusing server is logged once, by host only', async () => {
    const url = 'https://93.184.216.35/users/bob'
    network(() => Response.json({ error: 'remote-status' }, { status: 401 }))
    await signedFetch(url)
    await signedFetch(url)
    expect(warnings).toEqual([['[signedFetch] a server refused a read {"host":"93.184.216.35","status":401,"reason":"remote-status"}']])
  })

  test('private addresses never reach the sidecar, and a slow one ends the read in time', async () => {
    network(() => Response.json({}))
    await expect(signedFetch('http://127.0.0.1/users/ann')).rejects.toThrow()
    expect(asked).toHaveLength(0)
    globalThis.fetch = ((_: unknown, init: RequestInit) => {
      asked.push({ url: '', init })
      return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
    }) as typeof fetch
    await expect(signedFetch(ACTOR, { timeoutMs: 30 })).rejects.toThrow()
    expect(asked).toHaveLength(1)
  })

  test('every outcome is counted for its server, and our own blocks are not called refusals', async () => {
    const realLog = console.log
    const lines: string[] = []
    console.log = () => undefined
    logOutcomes()
    console.log = (line: string) => { lines.push(line) }
    try {
      const document = { contentType: 'application/activity+json', body: DOCUMENT, finalUrl: ACTOR }
      const answers = [
        () => Response.json(document),
        () => Response.json({ ...document, cached: true }),
        () => Response.json({ error: 'domain-blocked' }, { status: 403 }),
        () => Response.json({ error: 'remote-status', remoteStatus: 429 }, { status: 502 }),
        () => Response.json({ error: 'timeout' }, { status: 504 }),
      ]
      for (const answer of answers) {
        network(answer)
        await signedFetch(ACTOR)
      }
      expect(warnings).toEqual([])
      // Out of our own time counts; a caller that gives up doesn't.
      globalThis.fetch = ((_: unknown, init: RequestInit) =>
        new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch
      await expect(signedFetch(ACTOR, { timeoutMs: 30 })).rejects.toThrow()
      await expect(signedFetch(ACTOR, { signal: AbortSignal.timeout(30) })).rejects.toThrow()
      logOutcomes()
    } finally {
      console.log = realLog
    }
    const counts = { ok: 1, cached: 1, blocked_here: 1, limited: 1, timeout: 2 }
    expect(JSON.parse(lines[0].slice(lines[0].indexOf('{')))).toEqual({ servers: 1, unsigned: 0, ...counts })
    expect(JSON.parse(lines[1].slice(lines[1].indexOf('{')))).toEqual({ '93.184.216.34': counts })
  })
})
