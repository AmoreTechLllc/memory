import { afterAll, describe, expect, test } from 'bun:test'
import { createViewerModerationDecision, moderatedAccountOf, removeViewerModerationDecision } from './atBridge'

describe('moderatedAccountOf', () => {
  test('reads a Pod block or mute entry', () => {
    expect(moderatedAccountOf({
      id: 'https://pod.example/data/blocks/1',
      subjectCanonicalId: 'did:plc:abc',
      enforcement: 'settings-only',
      createdAt: '2026-12-22T00:00:00Z',
    })).toEqual({
      id: 'https://pod.example/data/blocks/1',
      subjectCanonicalId: 'did:plc:abc',
      subjectProtocol: 'atproto',
      name: null,
      handle: null,
      avatar: null,
      settingsOnly: true,
      private: false,
      createdAt: '2026-12-22T00:00:00Z',
    })
  })

  test('skips an entry with no id or subject', () => {
    expect(moderatedAccountOf({ subjectCanonicalId: 'did:plc:abc' })).toBeNull()
    expect(moderatedAccountOf({ id: 'https://pod.example/data/mutes/1' })).toBeNull()
  })
})

describe('removeViewerModerationDecision', () => {
  const seen: Array<{ method: string; path: string; resourceUri: string | null; auth: string | null }> = []
  let status = 200
  const pod = Bun.serve({
    port: 0,
    fetch(request: Request) {
      const url = new URL(request.url)
      seen.push({ method: request.method, path: url.pathname, resourceUri: url.searchParams.get('resourceUri'), auth: request.headers.get('authorization') })
      return new Response(status === 200 ? '{}' : 'no', { status })
    },
  })
  const endpoint = `http://127.0.0.1:${pod.port}`
  const user = { endpoint, token: 'pod-token' }
  afterAll(() => pod.stop(true))

  test('asks the Pod to remove the entry, with the owner\'s token', async () => {
    seen.length = 0
    status = 200
    const id = `${endpoint}/data/mutes/1`
    expect(await removeViewerModerationDecision(user, 'mute', id)).toBe('removed')
    expect(seen).toEqual([{ method: 'DELETE', path: '/api/dashboard/apps/moderation/mutes', resourceUri: id, auth: 'Bearer pod-token' }])
  })

  test('never sends the token for an entry on another host', async () => {
    seen.length = 0
    expect(await removeViewerModerationDecision(user, 'block', 'https://elsewhere.example/data/blocks/1')).toBe('not-found')
    expect(await removeViewerModerationDecision(user, 'block', 'not a url')).toBe('not-found')
    expect(seen).toEqual([])
  })

  test('says when the Pod has not granted the right', async () => {
    status = 403
    expect(await removeViewerModerationDecision(user, 'block', `${endpoint}/data/blocks/1`)).toBe('forbidden')
    status = 404
    expect(await removeViewerModerationDecision(user, 'block', `${endpoint}/data/blocks/1`)).toBe('not-found')
  })
})

describe('createViewerModerationDecision', () => {
  const seen: Array<{ path: string; body: unknown }> = []
  // A Pod from before private blocks: it doesn't know their path.
  const pod = Bun.serve({
    port: 0,
    async fetch(request: Request) {
      const path = new URL(request.url).pathname
      seen.push({ path, body: await request.json() })
      return new Response('{}', { status: path.endsWith('/blocks/private') ? 404 : 200 })
    },
  })
  afterAll(() => pod.stop(true))
  const user = { endpoint: `http://127.0.0.1:${pod.port}`, token: 'pod-token' }
  const subject = { subjectCanonicalId: 'did:plc:abc', subjectProtocol: 'atproto' }

  test('a private block is never sent where an older Pod would publish it', async () => {
    seen.length = 0
    await expect(createViewerModerationDecision(user, 'block', subject, true)).rejects.toMatchObject({ status: 404 })
    expect(seen.map(call => call.path)).toEqual(['/api/dashboard/apps/moderation/blocks/private'])
    await createViewerModerationDecision(user, 'block', subject)
    expect(seen[1]).toEqual({ path: '/api/dashboard/apps/moderation/blocks', body: { data: subject } })
  })
})
