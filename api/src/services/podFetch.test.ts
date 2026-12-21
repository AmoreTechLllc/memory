import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { clearProxyUrlCacheForTests, fetchThroughPod, isOnUserPod } from './podFetch'
import { resolveInboxActivity } from './ActivityPodsNotifications'

const POD = 'https://pod.example'
const user = { id: 7, name: 'alice', providerEndpoint: POD, webId: `${POD}/alice`, podToken: null } as any
const TOKEN = 'pod-token'

type Call = { url: string; method: string; auth: string | null; body: unknown }
let calls: Call[]
const realFetch = globalThis.fetch

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/ld+json' } })
}

function serve(documents: Record<string, unknown>, proxied: Record<string, unknown> = {}) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const url = request.url
    const body = request.method === 'POST' ? await request.formData().catch(() => null) : null
    calls.push({ url, method: request.method, auth: request.headers.get('authorization'), body })
    if (url === `${POD}/alice/proxy` && request.method === 'POST') {
      const id = String((body as FormData).get('id'))
      return id in proxied ? json(proxied[id]) : new Response('no', { status: 404 })
    }
    return url in documents ? json(documents[url]) : new Response('no', { status: 404 })
  }) as typeof fetch
}

beforeEach(() => {
  calls = []
  clearProxyUrlCacheForTests()
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const actor = { id: `${POD}/alice`, type: 'Person', endpoints: { proxyUrl: `${POD}/alice/proxy` } }

describe('isOnUserPod', () => {
  test('is true only under the user’s own path on the Pod origin', () => {
    expect(isOnUserPod(user, `${POD}/alice/data/1`)).toBe(true)
    expect(isOnUserPod(user, `${POD}/alice`)).toBe(true)
    expect(isOnUserPod(user, `${POD}/alicex/data/1`)).toBe(false)
    expect(isOnUserPod(user, `${POD}/bob/data/1`)).toBe(false)
    expect(isOnUserPod(user, 'https://pod.example.evil/alice/1')).toBe(false)
    expect(isOnUserPod(user, `https://u:p@pod.example/alice/1`)).toBe(false)
  })
})

describe('fetchThroughPod', () => {
  test('reads a document on the user’s Pod with the token', async () => {
    serve({ [`${POD}/alice/data/a1`]: { id: `${POD}/alice/data/a1`, type: 'Create' } })
    expect(await fetchThroughPod(user, TOKEN, `${POD}/alice/data/a1`)).toMatchObject({ type: 'Create' })
    expect(calls).toEqual([{ url: `${POD}/alice/data/a1`, method: 'GET', auth: `Bearer ${TOKEN}`, body: null }])
  })

  test('reads a remote document through the Pod proxy and never sends the token elsewhere', async () => {
    const remote = 'https://social.example/notes/1'
    serve({ [`${POD}/alice`]: actor, [remote]: { id: remote, type: 'Note' } }, { [remote]: { id: remote, type: 'Note' } })
    expect(await fetchThroughPod(user, TOKEN, remote)).toMatchObject({ type: 'Note' })
    expect(calls.every(call => new URL(call.url).origin === POD)).toBe(true)
    const proxyCall = calls.find(call => call.url === `${POD}/alice/proxy`)
    expect((proxyCall?.body as FormData).get('id')).toBe(remote)
    expect((proxyCall?.body as FormData).get('method')).toBe('GET')
  })

  test('refuses a proxy endpoint outside the user’s Pod', async () => {
    const remote = 'https://social.example/notes/1'
    serve({ [`${POD}/alice`]: { ...actor, endpoints: { proxyUrl: 'https://elsewhere.example/proxy' } } })
    expect(await fetchThroughPod(user, TOKEN, remote)).toBeNull()
    expect(calls.map(call => call.url)).toEqual([`${POD}/alice`])
  })

  test('refuses a document whose id is not the one asked for', async () => {
    serve({ [`${POD}/alice/data/a1`]: { id: `${POD}/alice/data/other`, type: 'Create' } })
    expect(await fetchThroughPod(user, TOKEN, `${POD}/alice/data/a1`)).toBeNull()
  })

  test('does not fetch a plain-http remote document', async () => {
    serve({ [`${POD}/alice`]: actor })
    expect(await fetchThroughPod(user, TOKEN, 'http://social.example/notes/1')).toBeNull()
    expect(calls).toEqual([])
  })
})

describe('resolveInboxActivity', () => {
  test('reads the activity and its object for an Add notification', async () => {
    const activityUri = 'https://social.example/activities/1'
    const noteUri = 'https://social.example/notes/1'
    const activity = { id: activityUri, type: 'Create', actor: 'https://social.example/users/bob', object: noteUri }
    const note = { id: noteUri, type: 'Note', content: 'hi', to: ['https://www.w3.org/ns/activitystreams#Public'] }
    serve({ [`${POD}/alice`]: actor }, { [activityUri]: activity, [noteUri]: note })
    const withToken = { ...user, podToken: null }
    const resolved = await resolveInboxActivity(withToken, { type: 'Add', object: activityUri, target: `${POD}/alice/inbox` }, async () => TOKEN)
    expect(resolved).toMatchObject({ id: activityUri, type: 'Create', object: { id: noteUri, type: 'Note' } })
  })

  test('uses an embedded activity as it is, and ignores anything but Add', async () => {
    serve({})
    const embedded = { id: 'https://social.example/a#1', type: 'Accept', actor: 'https://social.example/users/bob' }
    expect(await resolveInboxActivity(user, { type: 'Add', object: embedded }, async () => TOKEN)).toEqual(embedded)
    expect(await resolveInboxActivity(user, { type: 'Remove', object: embedded }, async () => TOKEN)).toBeNull()
    expect(calls).toEqual([])
  })
})
