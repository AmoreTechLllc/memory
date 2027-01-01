import { afterAll, describe, expect, it } from 'bun:test'
import {
  callPodLabels,
  LabelSettingsCache,
  labelersToQuery,
  parseLabelSettings,
  PodLabelsError,
  sessionKey,
  viewerLabelSettings,
  wantsAdultContent,
} from './labelPreferences'

const podAnswer = {
  data: {
    labelers: [
      { did: 'did:plc:ar7c4by46qjdydhdevvrndac', name: 'Bluesky Moderation', enabled: true, default: true },
      { did: 'did:plc:off', name: 'Paused', enabled: false },
      { did: 'not-a-did', name: 'Bad' },
    ],
    labels: [
      { labeler: null, label: 'sexual', visibility: 'hide' },
      { labeler: 'did:plc:ar7c4by46qjdydhdevvrndac', label: 'spam', visibility: 'ignore' },
      { labeler: null, label: 'BAD', visibility: 'hide' },
      { labeler: null, label: 'nudity', visibility: 'show' },
    ],
    globalLabels: [],
    adultContentEnabled: 'yes',
    adultContentChangeable: false,
    sensitiveMedia: 'hide',
    expandContentWarnings: true,
  },
}

describe('Pod label settings', () => {
  it("doesn't take the Pod's stand-in for a labeler's name", () => {
    const did = 'did:plc:e4elbtctnfqocyfcml6h2lf7'
    const names = (name: string) => parseLabelSettings({ data: { labels: [], labelers: [{ did, name }] } })?.labelers[0].name
    expect(names(`ATProto labeler ${did}`)).toBeNull()
    expect(names(' Skywatch Blue ')).toBe('Skywatch Blue')
  })

  it('reads the Pod answer, keeping only well-formed entries; adult content only on an explicit true', () => {
    expect(parseLabelSettings(podAnswer)).toEqual({
      labelers: [
        { did: 'did:plc:ar7c4by46qjdydhdevvrndac', name: 'Bluesky Moderation', enabled: true },
        { did: 'did:plc:off', name: 'Paused', enabled: false },
      ],
      labels: [
        { labeler: null, label: 'sexual', visibility: 'hide' },
        { labeler: 'did:plc:ar7c4by46qjdydhdevvrndac', label: 'spam', visibility: 'ignore' },
      ],
      adultContentEnabled: false,
      sensitiveMedia: 'hide',
      expandContentWarnings: true,
    })
    expect(parseLabelSettings({ data: { nothing: true } })).toBeNull()
  })

  it('keeps saved settings for label values with digits, the same syntax labels are read with', () => {
    const parsed = parseLabelSettings({ data: { labels: [
      { labeler: null, label: 'test2', visibility: 'warn' },
      { labeler: null, label: 'rule-34b', visibility: 'hide' },
      { labeler: null, label: '!hide', visibility: 'ignore' },
      { labeler: null, label: '2fast', visibility: 'hide' },
      { labeler: null, label: 'a_b', visibility: 'hide' },
    ] } })
    expect(parsed?.labels.map(pref => pref.label)).toEqual(['test2', 'rule-34b', '!hide'])
  })

  it('asks the enabled labelers; the sidecar defaults only when no settings could be had', () => {
    expect(labelersToQuery(parseLabelSettings(podAnswer))).toEqual(['did:plc:ar7c4by46qjdydhdevvrndac'])
    expect(labelersToQuery(null)).toBeNull()
  })

  it('holds an explicit "none": every labeler turned off, or none listed, asks no labeler (not the defaults)', () => {
    const allOff = parseLabelSettings({ data: { labels: [], labelers: [
      { did: 'did:plc:ar7c4by46qjdydhdevvrndac', name: 'Bluesky Moderation', enabled: false, default: true },
      { did: 'did:plc:d2mkddsbmnrgr3domzg5qexf', name: 'Blacksky Moderation', enabled: false, default: true },
    ] } })
    expect(labelersToQuery(allOff)).toEqual([])
    expect(labelersToQuery(parseLabelSettings({ data: { labels: [], labelers: [] } }))).toEqual([])
  })

  it('keeps the default labelers when the Pod answer says nothing about labelers', () => {
    const parsed = parseLabelSettings({ data: { labels: [{ labeler: null, label: 'porn', visibility: 'hide' }] } })
    expect(labelersToQuery(parsed)).toEqual(['did:plc:ar7c4by46qjdydhdevvrndac', 'did:plc:d2mkddsbmnrgr3domzg5qexf'])
  })

  it('keeps one copy per session, never shared between tokens', () => {
    const a = sessionKey({ endpoint: 'https://pod.example/', token: 'one' })
    const b = sessionKey({ endpoint: 'https://pod.example', token: 'two' })
    expect(a).not.toBe(b)
    expect(a?.startsWith('https://pod.example\n')).toBe(true)
    expect(a).not.toContain('one')
    expect(sessionKey({ endpoint: 'https://pod.example', token: '' })).toBeNull()
  })
})

describe('LabelSettingsCache', () => {
  const settings = parseLabelSettings(podAnswer)!

  it('answers a fresh copy at once and an older one at once while it reads again', async () => {
    let now = 0
    const cache = new LabelSettingsCache(() => now)
    let reads = 0
    const read = async () => { reads += 1; return settings }
    expect(await cache.get('k', read)).toBe(settings)
    now = 10_000
    expect(await cache.get('k', read)).toBe(settings)
    expect(reads).toBe(1)
    now = 60_000
    let release!: () => void
    const slow = () => new Promise<typeof settings>(resolve => { reads += 1; release = () => resolve(settings) })
    expect(await cache.get('k', slow, 50)).toBe(settings)
    release()
    expect(reads).toBe(2)
  })

  it('waits only so long without a copy, and the late answer serves the next request', async () => {
    const cache = new LabelSettingsCache()
    let release!: () => void
    const slow = () => new Promise<ReturnType<typeof parseLabelSettings> & {}>(resolve => { release = () => resolve(settings) })
    const started = Date.now()
    expect(await cache.get('k', slow, 30)).toBeNull()
    expect(Date.now() - started).toBeLessThan(500)
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(await cache.get('k', async () => { throw new Error('not asked') })).toBe(settings)
  })

  it('does not ask again for a while after a failure, and a change made here replaces the copy', async () => {
    let now = 0
    const cache = new LabelSettingsCache(() => now)
    let reads = 0
    const failing = async () => { reads += 1; throw new Error('down') }
    expect(await cache.get('k', failing)).toBeNull()
    expect(await cache.get('k', failing)).toBeNull()
    expect(reads).toBe(1)
    cache.put('k', settings)
    expect(await cache.get('k', failing)).toBe(settings)
  })
})

describe('packs for adults', () => {
  const user = { endpoint: 'https://pod.example', token: 'adult' }
  const wants = (change: object) => {
    const cache = new LabelSettingsCache()
    cache.put(sessionKey(user)!, { ...parseLabelSettings(podAnswer)!, labels: [], adultContentEnabled: true, ...change })
    return wantsAdultContent(user, { cache })
  }

  it('are only for an account that turned adult content on and doesn\'t hide it everywhere', async () => {
    expect(await wants({})).toBe(true)
    expect(await wants({ adultContentEnabled: false })).toBe(false)
    expect(await wants({ labels: [{ labeler: null, label: 'porn', visibility: 'hide' }] })).toBe(false)
    expect(await wants({ labels: [{ labeler: null, label: 'porn', visibility: 'warn' }, { labeler: null, label: 'spam', visibility: 'hide' }] })).toBe(true)
  })

  it('stay out when the settings can\'t be read', async () => {
    const fetchImpl = async () => { throw new Error('down') }
    expect(await wantsAdultContent(user, { cache: new LabelSettingsCache(), fetchImpl })).toBe(false)
    expect(await wantsAdultContent({ endpoint: '', token: 'x' })).toBe(false)
  })
})

describe('the Pod labels route', () => {
  const calls: Array<{ method: string, path: string, auth: string | null, body: unknown }> = []
  const pod = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === 'GET' ? null : await request.json().catch(() => null)
      calls.push({ method: request.method, path: url.pathname, auth: request.headers.get('authorization'), body })
      if (request.headers.get('authorization') === 'Bearer refused') {
        return Response.json({ name: 'MoleculerError', message: 'Forbidden', code: 403, type: 'APP_CONSENT_REQUIRED' }, { status: 403 })
      }
      return Response.json(podAnswer)
    },
  })
  afterAll(() => pod.stop(true))

  it('reads with the account\'s own Pod session', async () => {
    const settings = await viewerLabelSettings({ endpoint: pod.url.origin, token: 'tok' }, { cache: new LabelSettingsCache() })
    expect(settings?.sensitiveMedia).toBe('hide')
    expect(calls.at(-1)).toMatchObject({ method: 'GET', path: '/api/dashboard/apps/moderation/labels', auth: 'Bearer tok' })
  })

  it('passes the Pod\'s refusal on with its type, and goes on with the defaults for a feed', async () => {
    const error = await callPodLabels({ endpoint: pod.url.origin, token: 'refused' }, 'PATCH', { sensitiveMedia: 'off' }).catch(e => e)
    expect(error).toBeInstanceOf(PodLabelsError)
    expect(error).toMatchObject({ status: 403, type: 'APP_CONSENT_REQUIRED' })
    expect(calls.at(-1)?.body).toEqual({ sensitiveMedia: 'off' })
    expect(await viewerLabelSettings({ endpoint: pod.url.origin, token: 'refused' }, { cache: new LabelSettingsCache() })).toBeNull()
    expect(await viewerLabelSettings({ endpoint: '', token: 'x' })).toBeNull()
  })
})
