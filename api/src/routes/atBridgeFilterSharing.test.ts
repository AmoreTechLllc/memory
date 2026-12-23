import { afterEach, describe, expect, it } from 'bun:test'
import { readFilterSharing, writeFilterSharing } from './atBridge'

const user = { endpoint: 'https://pod.example', token: 'token-1' }
const realFetch = globalThis.fetch
type Call = { url: string; method: string; body: unknown; auth: string | null }

function serve(preferences: Array<Record<string, unknown>>, writeStatus = 200) {
  const calls: Call[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get('authorization') })
    if (method === 'GET') return new Response(JSON.stringify({ data: preferences }), { status: 200 })
    return new Response(JSON.stringify({ data: {} }), { status: writeStatus })
  }) as typeof fetch
  return calls
}

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('keyword filter sharing', () => {
  it('is off unless the newest stored copy says true', async () => {
    serve([])
    expect(await readFilterSharing(user)).toBe(false)
    serve([
      { id: 'https://pod.example/p/1', category: 'keyword-filter-sharing', value: true, updatedAt: '2026-12-20T00:00:00Z' },
      { id: 'https://pod.example/p/2', category: 'keyword-filter-sharing', value: false, updatedAt: '2026-12-22T00:00:00Z' },
    ])
    expect(await readFilterSharing(user)).toBe(false)
  })

  it('makes the preference when there is none, with the account token', async () => {
    const calls = serve([{ id: 'https://pod.example/p/9', category: 'sensitive-media', value: 'warn' }])
    expect(await writeFilterSharing(user, true)).toEqual({ ok: true })
    const write = calls.find(call => call.method !== 'GET')!
    expect(write.method).toBe('POST')
    expect(write.url).toBe('https://pod.example/api/dashboard/apps/moderation/preferences')
    expect(write.auth).toBe('Bearer token-1')
    expect(write.body).toEqual({ data: { category: 'keyword-filter-sharing', value: true } })
  })

  it('changes the newest copy in place', async () => {
    const calls = serve([
      { id: 'https://pod.example/p/1', category: 'keyword-filter-sharing', value: true, updatedAt: '2026-12-20T00:00:00Z' },
      { id: 'https://pod.example/p/2', category: 'keyword-filter-sharing', value: true, updatedAt: '2026-12-22T00:00:00Z' },
    ])
    await writeFilterSharing(user, false)
    const write = calls.find(call => call.method !== 'GET')!
    expect(write.method).toBe('PUT')
    expect(write.body).toEqual({ resourceUri: 'https://pod.example/p/2', data: { category: 'keyword-filter-sharing', value: false } })
  })

  it('never sends the token to a copy on another server', async () => {
    const calls = serve([{ id: 'https://elsewhere.example/p/1', category: 'keyword-filter-sharing', value: true }])
    await writeFilterSharing(user, false)
    const write = calls.find(call => call.method !== 'GET')!
    expect(write.method).toBe('POST')
    expect(write.url.startsWith('https://pod.example/')).toBe(true)
  })

  it('says when the Pod has not approved the change', async () => {
    serve([], 403)
    expect(await writeFilterSharing(user, true)).toEqual({ ok: false, status: 403, message: 'Your Pod has not let Memory change filters yet' })
  })
})
