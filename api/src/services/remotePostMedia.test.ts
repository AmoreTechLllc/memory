import { afterEach, beforeEach, expect, test } from 'bun:test'
import { attachmentsOf, attachRemotePostMedia, forgetRemoteMediaForTests, type RemoteAttachment } from './remotePostMedia'

const AUTHOR = 'https://social.example/users/ana'
const POST = 'https://social.example/users/ana/statuses/1'
const kept = { ...process.env }
const post = (extra = {}) => ({ source: 'activitypods' as const, authorId: null, objectUri: POST, hasMedia: true, ...extra })
const stored = (attachments: RemoteAttachment[] | null, warning: { sensitive?: boolean, summary?: string } = {}) => async (uris: string[]) =>
  uris.map(objectUri => ({ objectUri, author: AUTHOR, attachments, postType: 'note', sensitive: false, summary: null, ...warning }))

function sidecar(answer?: (url: string) => string | null) {
  const calls: Array<{ url: string, items: Array<{ url: string, account: string }>, token: string | null }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const { items } = JSON.parse(String(init.body))
    calls.push({ url, items, token: new Headers(init.headers).get('authorization') })
    return Response.json({ items: items.flatMap((item: { url: string }) => {
      const link = answer ? answer(item.url) : `https://media.example/media/proxy/sig/${btoa(item.url)}`
      return link ? [{ ...item, link }] : []
    }) })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

beforeEach(() => {
  forgetRemoteMediaForTests()
  process.env.FEDIFY_SIDECAR_URL = 'http://sidecar.test'
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'token'
})
afterEach(() => { process.env = { ...kept } })

test('reads what Mastodon, Pixelfed, Pleroma and Lemmy attach', () => {
  expect(attachmentsOf({ attachment: [
    { type: 'Document', mediaType: 'image/jpeg', url: 'https://files.example/a.jpg', name: ' A cat ', width: 1200, height: 800, blurhash: 'UBL_:rOpGG-oBUNG,qRj2so|=eE1w^n4S5NH' },
    { type: 'Document', mediaType: 'video/mp4', url: 'https://files.example/b.mp4', name: null, icon: { type: 'Image', url: 'https://files.example/b.png' } },
    { type: 'Document', mediaType: 'image/png', url: [{ type: 'Link', href: 'https://files.example/c.png', mediaType: 'image/png', width: 10, height: 20 }] },
    { type: 'Image', url: 'https://files.example/d' },
    { type: 'Document', mediaType: 'image/gif', url: 'https://files.example/e.gif' },
    { type: 'Audio', mediaType: 'audio/mpeg', url: 'https://files.example/f.mp3' },
  ] })).toEqual([
    { type: 'image', url: 'https://files.example/a.jpg', alt: 'A cat', width: 1200, height: 800, blurhash: 'UBL_:rOpGG-oBUNG,qRj2so|=eE1w^n4S5NH' },
    { type: 'video', url: 'https://files.example/b.mp4', poster: 'https://files.example/b.png' },
    { type: 'image', url: 'https://files.example/c.png', width: 10, height: 20 },
    { type: 'image', url: 'https://files.example/d' },
    { type: 'gif', url: 'https://files.example/e.gif' },
    { type: 'audio', url: 'https://files.example/f.mp3' },
  ])
  expect(attachmentsOf({ attachment: { type: 'Image', url: 'https://files.example/one.jpg' } })).toHaveLength(1)
})

test('leaves out what is no media, what it cannot trust, repeats and playlists', () => {
  expect(attachmentsOf({})).toEqual([])
  expect(attachmentsOf({ attachment: [
    null, 'https://files.example/bare.jpg',
    { type: 'Link', mediaType: 'text/html', href: 'https://news.example/story' },
    { type: 'PropertyValue', name: 'Site', value: 'x' },
    { type: 'Document', mediaType: 'application/pdf', url: 'https://files.example/a.pdf' },
    { type: 'Image', mediaType: 'image/svg+xml', url: 'https://files.example/a.svg' },
    { type: 'Image', url: 'javascript:alert(1)' },
    { type: 'Image', url: 'http://127.0.0.1/a.jpg' },
    { type: 'Video', url: [{ type: 'Link', mediaType: 'application/x-mpegURL', href: 'https://tube.example/a.m3u8' }] },
    { type: 'Image', url: 'https://files.example/same.jpg' },
    { type: 'Image', url: 'https://files.example/same.jpg' },
  ] })).toEqual([{ type: 'image', url: 'https://files.example/same.jpg' }])
  expect(attachmentsOf({ attachment: Array.from({ length: 30 }, (_, i) => ({ type: 'Image', url: `https://files.example/${i}.jpg` })) })).toHaveLength(10)
})

test('shows the pipeline’s links, signed for the author, and asks once for each file', async () => {
  const { calls, fetchImpl } = sidecar()
  const read = stored([
    { type: 'image', url: 'https://files.example/a.jpg', alt: 'A cat', width: 12, height: 8 },
    { type: 'video', url: 'https://files.example/b.mp4' },
  ])
  const [shown] = await attachRemotePostMedia([post()], { read, fetchImpl })
  const video = `https://media.example/media/proxy/sig/${btoa('https://files.example/b.mp4')}`
  expect(shown).toEqual({ ...post(), media: [
    { type: 'image', url: `https://media.example/media/proxy/sig/${btoa('https://files.example/a.jpg')}`, alt: 'A cat', width: 12, height: 8 },
    { type: 'video', url: video, poster: `${video}?variant=thumbnail` },
  ] } as never)
  expect(calls).toEqual([{
    url: 'http://sidecar.test/internal/media/links', token: 'Bearer token',
    items: [{ url: 'https://files.example/a.jpg', account: AUTHOR }, { url: 'https://files.example/b.mp4', account: AUTHOR }],
  }])
  await attachRemotePostMedia([post()], { read, fetchImpl })
  expect(calls).toHaveLength(1)
})

test('our own media is linked as it is, without a still it does not have', async () => {
  const { fetchImpl } = sidecar(url => url)
  const [shown] = await attachRemotePostMedia([post()], { read: stored([{ type: 'video', url: 'https://cdn.example/b.mp4' }]), fetchImpl })
  expect((shown as { media?: unknown }).media).toEqual([{ type: 'video', url: 'https://cdn.example/b.mp4' }])
})

test('never links to the other server: no link, no media, and a failing sidecar is left alone for a while', async () => {
  const read = stored([{ type: 'image', url: 'https://files.example/a.jpg' }])
  const refusing = sidecar(() => null)
  expect(await attachRemotePostMedia([post()], { read, fetchImpl: refusing.fetchImpl })).toEqual([post()])
  let asked = 0
  const failing = (async () => { asked++; return new Response(null, { status: 503 }) }) as unknown as typeof fetch
  expect(await attachRemotePostMedia([post()], { read, fetchImpl: failing })).toEqual([post()])
  expect(await attachRemotePostMedia([post()], { read, fetchImpl: failing })).toEqual([post()])
  expect(asked).toBe(1)
})

test('reads nothing for posts of other kinds, or whose media flag was not read', async () => {
  const items = [post({ hasMedia: false }), post({ authorId: 4 }), { ...post(), source: 'atproto' as const }, post({ objectUri: null })]
  const read = async () => { throw new Error('not asked') }
  expect(await attachRemotePostMedia(items, { read })).toEqual(items)
})

test('a post from before attachments were kept is read again, without the page waiting', async () => {
  const again: string[] = []
  const readAgain = (posts: Array<{ objectUri: string }>) => { again.push(...posts.map(entry => entry.objectUri)); return new Promise(() => {}) }
  expect(await attachRemotePostMedia([post()], { read: stored(null), readAgain })).toEqual([post()])
  expect(again).toEqual([POST])
})

test('media whose warning came after the page read them waits for the next load', async () => {
  const { fetchImpl } = sidecar()
  const picture: RemoteAttachment[] = [{ type: 'image', url: 'https://files.example/a.jpg' }]
  const safety = { sensitive: false, contentWarning: null, selfLabels: [] }
  const mediaOf = async (warning: object, contentSafety: object | null) =>
    ((await attachRemotePostMedia([post({ contentSafety })], { read: stored(picture, warning), fetchImpl }))[0] as { media?: unknown[] }).media?.length ?? 0
  expect(await mediaOf({ sensitive: true }, safety)).toBe(0)
  expect(await mediaOf({ summary: 'Spiders' }, null)).toBe(0)
  expect(await mediaOf({ sensitive: true }, { ...safety, sensitive: true })).toBe(1)
  expect(await mediaOf({ summary: 'Spiders' }, { ...safety, contentWarning: 'Spiders' })).toBe(1)
  expect(await mediaOf({}, safety)).toBe(1)
})
