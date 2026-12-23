import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import User from '../decorater/User'
import { AlertsNotAllowed, AlertsUnavailable, listAlerts, listStories, setAlert, setAlertSettings } from './PodAlerts'

let status = 200
let errorType = ''
const calls: Array<{ method: string, path: string, body: any }> = []
const BOB = 'https://remote.example/users/bob'
const DID = 'did:plc:abcdefghijklmnopqrstuvwx'

const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null)
    calls.push({ method: request.method, path: `${url.pathname}${url.search}`, body })
    if (status !== 200) return Response.json({ type: errorType, message: 'no' }, { status })
    if (url.pathname === '/api/notifications/alerts' && request.method === 'GET') {
      if (url.searchParams.get('cursor') === '2') return Response.json({ items: [{ uri: null, did: DID, posts: true, replies: true }], next: null })
      return Response.json({ items: [{ uri: BOB, did: null, posts: true, replies: false }], next: '2' })
    }
    if (url.pathname === '/api/notifications/alerts') return Response.json({ uri: body?.uri, did: body?.did, posts: body?.posts, replies: body?.replies })
    if (url.pathname === '/api/notifications/alerts/settings') return Response.json({ delivery: body?.delivery ?? 'notifications', allow: body?.allow ?? 'followers' })
    if (url.pathname === '/api/notifications/alerts/stories') {
      return Response.json({ people: [{
        subject: BOB,
        account: { uri: BOB, did: null, handle: 'bob@remote.example' },
        items: [
          { id: '9', status: { uri: `${BOB}/statuses/9`, excerpt: 'Low tide at four' }, created_at: '2026-12-23T01:00:00Z', unseen: true },
          { id: '8', status: { uri: `${BOB}/statuses/8`, excerpt: 'buy crypto now' }, created_at: '2026-12-23T00:00:00Z', unseen: false },
        ],
      }] })
    }
    // Keyword filters: hide "crypto" in notifications.
    if (url.pathname.startsWith('/api/dashboard')) return Response.json({ items: [], 'ldp:contains': [] })
    return Response.json({}, { status: 404 })
  },
})
afterAll(() => pod.stop(true))

function account() {
  const user = new User()
  user.userId = 1
  user.endpoint = pod.url.origin
  user.token = 'pod-token'
  user.webId = `${pod.url.origin}/alice`
  return user
}
const people = async (accounts: any[]) =>
  new Map(accounts.map(a => [a.uri ?? a.did, { id: a.uri ?? a.did, name: 'Bob', handle: '@bob@remote.example', avatarUrl: null, protocol: a.uri ? 'activitypub' : 'atproto' } as const]))

beforeEach(() => {
  status = 200
  errorType = ''
  calls.length = 0
})

describe('account alerts through the Pod', () => {
  it('lists every page, with names', async () => {
    const list = await listAlerts(account(), people as any)
    expect(list.map(entry => [entry.uri ?? entry.did, entry.posts, entry.replies, entry.person.name])).toEqual([
      [BOB, true, false, 'Bob'],
      [DID, true, true, 'Bob'],
    ])
    expect(calls.map(call => call.path)).toEqual(['/api/notifications/alerts?limit=100', '/api/notifications/alerts?cursor=2&limit=100'])
  })

  it('sets the bell with the Pod token, and says when the Pod refuses it', async () => {
    expect(await setAlert(account(), { uri: BOB }, { posts: true, replies: false })).toEqual({ uri: BOB, did: null, posts: true, replies: false })
    expect(calls[0]).toMatchObject({ method: 'PUT', path: '/api/notifications/alerts', body: { uri: BOB, did: null, posts: true, replies: false } })
    status = 403
    errorType = 'ALERTS_NOT_ALLOWED'
    await expect(setAlert(account(), { did: DID }, { posts: true, replies: false })).rejects.toBeInstanceOf(AlertsNotAllowed)
    status = 404
    await expect(setAlertSettings(account(), { delivery: 'stories' })).rejects.toBeInstanceOf(AlertsUnavailable)
  })

  it('stories keep the Pod order and seen state', async () => {
    const stories = await listStories(account(), people as any)
    expect(stories).toHaveLength(1)
    expect(stories[0]).toMatchObject({ subject: BOB, unseen: true })
    expect(stories[0]!.items.map(item => [item.id, item.unseen])).toEqual([['9', true], ['8', false]])
  })
})
