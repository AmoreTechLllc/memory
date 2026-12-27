import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import User from '../decorater/User'
import { listActivity, markActivityRead, PodNotificationsUnavailable, unreadActivity, type ActivityLookups } from './PodNotifications'

const MY_POST = 'https://pod.example/alice/posts/1'
const BOB = 'https://social.example/users/bob'
const CAROL_DID = 'did:plc:carolcarolcarol'

let groups: unknown[] = []
let unread: unknown[] = []
let filters: unknown[] = []
let notFound = false
let marker = '0'
const calls: Array<{ method: string, path: string, body: any }> = []

const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null)
    calls.push({ method: request.method, path: `${url.pathname}${url.search}`, body })
    if (url.pathname.startsWith('/api/notifications') && notFound) return Response.json({ message: 'Not found' }, { status: 404 })
    if (url.pathname === '/api/notifications/grouped') return Response.json({ notification_groups: groups, next_max_id: '41' })
    if (url.pathname === '/api/notifications/marker') {
      if (request.method === 'POST') marker = body.last_read_id
      return Response.json({ last_read_id: marker })
    }
    if (url.pathname === '/api/notifications/unread_count') return Response.json({ count: 500 })
    if (url.pathname === '/api/notifications') {
      const limit = Number(url.searchParams.get('limit'))
      return Response.json(unread.slice(0, limit))
    }
    if (url.pathname === '/api/dashboard/apps/moderation/filters') return Response.json({ data: filters })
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

const lookups: ActivityLookups = {
  people: async accounts => new Map(accounts.map(a => {
    const id = String(a.uri ?? a.did)
    return [id, { id, name: id === BOB ? 'Bob' : 'Carol', handle: null, avatarUrl: null, protocol: a.uri ? 'activitypub' : 'atproto' }] as const
  })),
  postTexts: async uris => new Map(uris.filter(uri => uri === MY_POST).map(uri => [uri, 'Low water at Denge'])),
}

const group = (over: Record<string, unknown>) => ({
  group_key: 'favourite:x', type: 'favourite', notifications_count: 1, unread_count: 1, most_recent_notification_id: '50',
  latest_page_notification_at: '2026-12-22T10:00:00.000Z', sample_accounts: [{ uri: BOB, did: null, handle: null }],
  subject: { uri: MY_POST, at_uri: null }, status: null, emoji: null, ...over,
})

beforeEach(() => {
  groups = []
  unread = []
  filters = []
  notFound = false
  marker = '0'
  calls.length = 0
})

describe('activity from the Pod’s notification list', () => {
  it('maps the Pod’s groups to what Paper shows, with names and the post they are about', async () => {
    groups = [
      group({ group_key: 'reaction:x:🌊', type: 'reaction', notifications_count: 3, unread_count: 2, emoji: { name: '🌊', url: null },
        sample_accounts: [{ uri: BOB }, { uri: null, did: CAROL_DID, handle: 'carol.bsky.social' }] }),
      group({ group_key: 'reply:y', type: 'reply', status: { uri: `${BOB}/statuses/9`, excerpt: 'Nice light' } }),
      group({ group_key: 'follow_accepted:z', type: 'follow_accepted', subject: null }),
      group({ group_key: 'direct:d', type: 'direct', status: { uri: `${BOB}/statuses/10`, excerpt: 'Private words' } }),
    ]
    const { items, nextMaxId } = await listActivity(account(), null, lookups)
    expect(nextMaxId).toBe('41')
    expect(items.map(i => i.kind)).toEqual(['react', 'reply', 'accepted'])
    expect(items[0]).toMatchObject({ count: 3, unreadCount: 2, emoji: { name: '🌊', url: null }, post: { uri: MY_POST, text: 'Low water at Denge' }, text: null })
    expect(items[0].people.map(p => p.name)).toEqual(['Bob', 'Carol'])
    expect(items[1]).toMatchObject({ text: 'Nice light', statusUri: `${BOB}/statuses/9`, warning: null })
    expect(calls[0].path).toBe('/api/notifications/grouped?limit=30')
  })

  it('says whom their post answers, asking only for posts with words of their own', async () => {
    groups = [
      group({ group_key: 'reply:a', type: 'reply', status: { uri: 'u1', excerpt: '@alice @bo yes' } }),
      group({ group_key: 'favourite:b', status: { uri: 'u2', excerpt: '@alice mine' } }),
      group({ group_key: 'mention:c', type: 'mention', status: { uri: 'u3', excerpt: '@alice hi' } }),
      group({ group_key: 'reply:d', type: 'reply', status: { uri: 'u4', excerpt: 'yes @alice' } }),
    ]
    const place = { mentions: [{ text: '@alice', href: 'https://a.example/@alice' }], replyTo: null }
    const asked: unknown[] = []
    const { items } = await listActivity(account(), null, { ...lookups, places: async (uris) => { asked.push(...uris); return new Map([['u1', place]]) } })
    expect(asked).toEqual(['u1', 'u3'])
    expect(items[0]).toMatchObject({ text: '@alice @bo yes', place })
    expect(items[2]).not.toHaveProperty('place')
  })

  it('a hide keyword filter for notifications leaves a reply out; a warn filter marks it; a feed-only filter does nothing', async () => {
    filters = [
      { action: 'hide', terms: ['spoilers'], contexts: ['notifications'] },
      { action: 'warn', terms: ['politics'], contexts: ['notifications'], title: 'Politics' },
      { action: 'hide', terms: ['light'], contexts: ['home'] },
    ]
    groups = [
      group({ group_key: 'reply:a', type: 'reply', status: { uri: 'u1', excerpt: 'No spoilers please' } }),
      group({ group_key: 'reply:b', type: 'reply', status: { uri: 'u2', excerpt: 'Talking politics again' } }),
      group({ group_key: 'reply:c', type: 'reply', status: { uri: 'u3', excerpt: 'Nice light' } }),
    ]
    const { items } = await listActivity(account(), '60', lookups)
    expect(items.map(i => [i.id, i.warning])).toEqual([['reply:b', 'Politics'], ['reply:c', null]])
    expect(calls.find(c => c.path.startsWith('/api/notifications/grouped'))?.path).toBe('/api/notifications/grouped?limit=30&max_id=60')
  })

  it('a filter that matches hashtags only reads the hashtags in the notification’s text', async () => {
    filters = [{ action: 'hide', terms: ['spoilers'], contexts: ['notifications'], scope: 'tags' }]
    groups = [
      group({ group_key: 'reply:t', type: 'reply', status: { uri: 'u1', excerpt: 'Please avoid #Spoilers here' } }),
      group({ group_key: 'reply:w', type: 'reply', status: { uri: 'u2', excerpt: 'No spoilers, only words' } }),
    ]
    const { items } = await listActivity(account(), null, lookups)
    expect(items.map(i => i.id)).toEqual(['reply:w'])
  })

  it('counts unread after the marker, without direct messages or hidden replies', async () => {
    marker = '40'
    filters = [{ action: 'hide', terms: ['spoilers'], contexts: ['notifications'] }]
    unread = [
      { id: '45', type: 'favourite', status: null },
      { id: '44', type: 'direct', status: { excerpt: 'hi' } },
      { id: '43', type: 'reply', status: { excerpt: 'spoilers ahead' } },
      { id: '42', type: 'follow', status: null },
    ]
    expect(await unreadActivity(account())).toEqual({ count: 2, more: false })
    expect(calls.some(c => c.path === '/api/notifications?since_id=40&limit=80')).toBe(true)
  })

  it('past 80 unread, the Pod’s count less what this page left out', async () => {
    unread = Array.from({ length: 80 }, (_, i) => ({ id: String(200 - i), type: i === 0 ? 'direct' : 'favourite', status: null }))
    expect(await unreadActivity(account())).toEqual({ count: 499, more: true })
  })

  it('marks read up to the given notification, or the newest one', async () => {
    await markActivityRead(account(), '50')
    expect(marker).toBe('50')
    unread = [{ id: '77', type: 'favourite' }]
    await markActivityRead(account(), null)
    expect(marker).toBe('77')
  })

  it('a Pod with no notification list says so', async () => {
    notFound = true
    await expect(listActivity(account(), null, lookups)).rejects.toBeInstanceOf(PodNotificationsUnavailable)
  })
})
