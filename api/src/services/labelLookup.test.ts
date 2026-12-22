import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { LabelerDefinitionsCache, MAX_SUBJECTS_PER_PAGE, parseLabelerDefinitions, queryLabels } from './labelLookup'

const BSKY = 'did:plc:ar7c4by46qjdydhdevvrndac'
const OTHER = 'did:plc:notasked'
const quiet = { warn: () => undefined }
const saved = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN, flag: process.env.MEMORY_LABEL_LOOKUP }

beforeEach(() => {
  process.env.FEDIFY_SIDECAR_URL = 'http://sidecar.test'
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
  delete process.env.MEMORY_LABEL_LOOKUP
})
afterEach(() => {
  process.env.FEDIFY_SIDECAR_URL = saved.url
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = saved.token
  if (saved.flag === undefined) delete process.env.MEMORY_LABEL_LOOKUP
  else process.env.MEMORY_LABEL_LOOKUP = saved.flag
})

const post = (n: number) => `at://did:plc:a${n}/app.bsky.feed.post/p${n}`

function sidecar(answer: (subjects: Array<string | { uri: string, cid?: string }>) => unknown, calls: unknown[] = []) {
  return async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    calls.push({ url, auth: (init?.headers as Record<string, string>).Authorization, body })
    return Response.json(answer(body.subjects))
  }
}

describe('queryLabels', () => {
  it('sends subjects in batches of 100 with the viewer\'s labelers and the sidecar token, CIDs where known', async () => {
    const calls: any[] = []
    const subjects = Array.from({ length: 150 }, (_, n) => ({ uri: post(n), cid: n === 0 ? 'bafyreiabcdefgh' : null }))
    const index = await queryLabels(subjects, [BSKY], {
      log: quiet,
      fetchImpl: sidecar(asked => ({
        subjects: asked.map(subject => {
          const uri = typeof subject === 'string' ? subject : subject.uri
          return { uri, labels: uri === post(3) ? [{ src: BSKY, uri, val: 'porn', cts: '2026-01-01T00:00:00Z' }, { src: OTHER, uri, val: 'spam' }] : [], unavailable: [], selfLabels: null }
        }),
        labelers: [{ did: BSKY, status: 'ok' }],
      }), calls),
    })
    expect(calls.length).toBe(2)
    expect(calls.map(call => call.body.subjects.length)).toEqual([100, 50])
    expect(calls[0]).toMatchObject({ url: 'http://sidecar.test/internal/labels/query', auth: 'Bearer sidecar-token', body: { labelers: [BSKY] } })
    expect(calls[0].body.subjects[0]).toEqual({ uri: post(0), cid: 'bafyreiabcdefgh' })
    expect(calls[0].body.subjects[1]).toBe(post(1))
    // A labeler the viewer doesn't follow can't add labels.
    expect(index.bySubject.get(post(3))).toEqual([{ src: BSKY, uri: post(3), val: 'porn', cts: '2026-01-01T00:00:00Z' }])
    expect(index.unavailable.size).toBe(0)
  })

  it('asks nothing, and marks nothing unavailable, when the viewer turned every labeler off', async () => {
    const calls: any[] = []
    const index = await queryLabels([{ uri: post(1) }, { uri: 'did:plc:someone' }], [], { log: quiet, fetchImpl: sidecar(() => ({ subjects: [] }), calls) })
    expect(calls).toEqual([])
    expect(index.unavailable.size).toBe(0)
    expect([...index.checked!]).toEqual([post(1), 'did:plc:someone'])
    expect(index.bySubject.size).toBe(0)
  })

  it('asks the sidecar defaults when no settings could be had', async () => {
    const calls: any[] = []
    await queryLabels([{ uri: 'did:plc:someone' }], null, { log: quiet, fetchImpl: sidecar(() => ({ subjects: [] }), calls) })
    expect(calls[0].body.labelers).toBeUndefined()
  })

  it('fails open: a failed or late batch marks its subjects unavailable, the rest still apply', async () => {
    let call = 0
    const index = await queryLabels(Array.from({ length: 120 }, (_, n) => ({ uri: post(n) })), [BSKY], {
      log: quiet,
      waitMs: 50,
      fetchImpl: async (_url, init) => {
        call += 1
        if (call === 2) {
          return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
        }
        const body = JSON.parse(String(init?.body))
        return Response.json({ subjects: body.subjects.map((uri: string) => ({ uri, labels: [], unavailable: uri === post(5) ? [BSKY] : [] })) })
      },
    })
    expect(index.unavailable.has(post(5))).toBe(true)
    expect(index.unavailable.has(post(4))).toBe(false)
    for (let n = 100; n < 120; n += 1) expect(index.unavailable.has(post(n))).toBe(true)
  })

  it('reads nothing when it is off or not set up, and marks the page unavailable', async () => {
    process.env.MEMORY_LABEL_LOOKUP = 'off'
    let called = false
    const index = await queryLabels([{ uri: post(1) }], null, { fetchImpl: async () => { called = true; return Response.json({}) } })
    expect(called).toBe(false)
    expect(index.unavailable.has(post(1))).toBe(true)
  })

  it('asks at most a page\'s worth and skips what is not an ATProto subject', async () => {
    const calls: any[] = []
    const subjects = [{ uri: 'https://mastodon.example/@a/1' }, ...Array.from({ length: MAX_SUBJECTS_PER_PAGE + 5 }, (_, n) => ({ uri: post(n) }))]
    const index = await queryLabels(subjects, [BSKY], { log: quiet, fetchImpl: sidecar(() => ({ subjects: [] }), calls) })
    expect(calls.reduce((sum, call) => sum + call.body.subjects.length, 0)).toBe(MAX_SUBJECTS_PER_PAGE)
    expect(index.unavailable.has(post(MAX_SUBJECTS_PER_PAGE + 1))).toBe(true)
    expect(index.unavailable.has('https://mastodon.example/@a/1')).toBe(false)
  })
})

describe('labeler definitions', () => {
  const body = {
    labelers: [{
      did: BSKY,
      status: 'ok',
      labelValues: ['spam'],
      definitions: [
        { identifier: 'spam', severity: 'inform', blurs: 'none', defaultSetting: 'warn', adultOnly: false, locales: [{ lang: 'en', name: 'Spam', description: '' }] },
        { identifier: 'Bad', severity: 'inform', blurs: 'none' },
      ],
    }],
    globalDefinitions: [],
  }

  it('reads each labeler\'s definitions, dropping malformed ones', () => {
    const { definitions } = parseLabelerDefinitions(body)
    expect([...definitions.get(BSKY)!.keys()]).toEqual(['spam'])
    expect(definitions.get(BSKY)!.get('spam')).toMatchObject({ severity: 'inform', blurs: 'none', name: 'Spam' })
  })

  it('reads once for every viewer of the same labelers', async () => {
    const cache = new LabelerDefinitionsCache()
    let reads = 0
    const fetchImpl = async () => { reads += 1; return Response.json(body) }
    expect((await cache.get([BSKY], { fetchImpl }))?.definitions.get(BSKY)?.has('spam')).toBe(true)
    await cache.get([BSKY], { fetchImpl })
    expect(reads).toBe(1)
  })

  it('answers no labelers for an empty list, never sending the sidecar an empty one', async () => {
    const cache = new LabelerDefinitionsCache()
    const sent: unknown[] = []
    const fetchImpl = async (_url: string, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return Response.json(body) }
    const answer = await cache.get([], { fetchImpl })
    expect(answer?.definitions.size).toBe(0)
    expect(answer?.body).toEqual({ labelers: [], globalDefinitions: [] })
    expect(sent).toEqual([{}])
  })
})
