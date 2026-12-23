import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import User from '../decorater/User'
import { alertsFor, InvalidPushSubscription, pushKey, pushStatus, PushUnavailable, subscribePush, unsubscribePush } from './PodPush'

let status = 200
let subscribed = false
const calls: Array<{ method: string, path: string, body: any }> = []

const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null)
    calls.push({ method: request.method, path: `${url.pathname}${url.search}`, body })
    if (status !== 200) return Response.json({ message: 'no' }, { status })
    if (url.pathname === '/api/notifications/push/key') return Response.json({ public_key: 'BPubKey' })
    if (url.pathname === '/api/notifications/push') {
      if (request.method === 'GET') return subscribed ? Response.json({ id: '1' }) : Response.json({}, { status: 404 })
      return Response.json({ id: '1', alerts: body?.alerts ?? {} })
    }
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
const SUB = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'BKey', auth: 'secret' } }

beforeEach(() => {
  status = 200
  subscribed = false
  calls.length = 0
})

describe('push through the Pod', () => {
  it('turns the account\'s choices into the Pod\'s kinds', () => {
    expect(alertsFor({ replies: true, followers: false, requests: true, likes: false })).toEqual({
      reply: true, mention: true, quote: true, direct: true,
      follow: false, follow_accepted: false,
      favourite: false, reaction: false, reblog: false,
      status: true,
    })
    // Posts from accounts with the bell on are pushed whatever the choices: the bell is the ask.
    const none = alertsFor({ replies: false, followers: false, requests: false, likes: false })
    expect(Object.entries(none).filter(([, on]) => on).map(([kind]) => kind)).toEqual(['status'])
  })

  it('subscribes this device with the choices saved, with the Pod token', async () => {
    const result = await subscribePush(account(), SUB, async () => ({ replies: true, followers: true, requests: false, likes: true }))
    expect(result.subscribed).toBe(true)
    const post = calls.find(c => c.method === 'POST')!
    expect(post.path).toBe('/api/notifications/push')
    expect(post.body.subscription).toEqual(SUB)
    expect(post.body.policy).toBe('all')
    expect(post.body.alerts).toMatchObject({ reply: true, follow: true, favourite: true, reblog: true })
  })

  it('reads the key, the device\'s state, and unsubscribes', async () => {
    expect(await pushKey(account())).toBe('BPubKey')
    expect(await pushStatus(account(), SUB.endpoint)).toEqual({ subscribed: false })
    subscribed = true
    expect(await pushStatus(account(), SUB.endpoint)).toEqual({ subscribed: true })
    expect(calls.some(c => c.path === `/api/notifications/push?endpoint=${encodeURIComponent(SUB.endpoint)}`)).toBe(true)
    await unsubscribePush(account(), SUB.endpoint)
    expect(calls.find(c => c.method === 'DELETE')?.body).toEqual({ endpoint: SUB.endpoint })
  })

  it('a Pod without push, or with push off, is unavailable; a refused subscription is invalid', async () => {
    status = 503
    await expect(pushKey(account())).rejects.toBeInstanceOf(PushUnavailable)
    status = 404
    await expect(pushStatus(account(), SUB.endpoint)).rejects.toBeInstanceOf(PushUnavailable)
    status = 400
    await expect(subscribePush(account(), SUB, async () => ({ replies: true, followers: true, requests: false, likes: false })))
      .rejects.toBeInstanceOf(InvalidPushSubscription)
  })
})
