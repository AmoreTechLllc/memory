import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { attachmentsOf, attachRemotePostMedia, checkPostMedia, findingsIn, forgetRemoteMediaForTests, keyOf, pageOf, shown, type RemoteAttachment } from './remotePostMedia'

const AUTHOR = 'https://social.example/users/ana'
const POST = 'https://social.example/users/ana/statuses/1'
const kept = { ...process.env }
const post = (extra = {}) => ({ source: 'activitypods' as const, authorId: null, objectUri: POST, hasMedia: true, ...extra })
const stored = (attachments: RemoteAttachment[] | null, warning: { sensitive?: boolean, summary?: string } = {}) => async (uris: string[]) =>
  uris.map(objectUri => ({ objectUri, author: AUTHOR, attachments, postType: 'note', sensitive: false, summary: null, ...warning }))

function sidecar(answer?: (url: string) => string | null) {
  const calls: Array<{ url: string, items: Array<{ url: string, account: string, kind?: string }>, token: string | null }> = []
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
    { type: 'image', url: `https://media.example/media/proxy/sig/${btoa('https://files.example/a.jpg')}`, unchecked: true, alt: 'A cat', width: 12, height: 8 },
    { type: 'video', url: video, pending: true, unchecked: true, poster: `${video}?variant=thumbnail` },
  ] } as never)
  expect(calls).toEqual([{
    url: 'http://sidecar.test/internal/media/links', token: 'Bearer token',
    items: [{ url: 'https://files.example/a.jpg', account: AUTHOR }, { url: 'https://files.example/b.mp4', account: AUTHOR, kind: 'video' }],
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

test('a video another server made from a GIF is shown as one, once the pipeline has fetched it', async () => {
  const now = Date.now()
  let presentation: string | undefined
  let asked = 0
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    asked++
    const { items } = JSON.parse(String(init.body))
    return Response.json({ items: items.map((item: object) => ({ ...item, link: 'https://media.example/media/proxy/sig/v', ...(presentation ? { presentation } : {}) })) })
  }) as unknown as typeof fetch
  const read = stored([{ type: 'video', url: 'https://files.example/loop.mp4' }])
  const shown = async () => ((await attachRemotePostMedia([post()], { read, fetchImpl }))[0] as { media?: Array<Record<string, unknown>> }).media?.[0]
  try {
    expect(await shown()).toMatchObject({ pending: true })
    expect(await shown()).not.toHaveProperty('presentation')
    presentation = 'gif'
    // Not asked again on every page.
    expect(await shown()).not.toHaveProperty('presentation')
    expect(asked).toBe(1)
    setSystemTime(now + 61_000)
    expect(await shown()).toMatchObject({ type: 'video', presentation: 'gif' })
    expect(await shown()).not.toHaveProperty('pending')
    setSystemTime(now + 600_000)
    expect(await shown()).toMatchObject({ presentation: 'gif' })
    expect(asked).toBe(2)
  } finally {
    setSystemTime()
  }
})

const tube = 'https://tube.example'
const file = (height: number, extra: object = {}) => ({ type: 'Link', mediaType: 'video/mp4', href: `${tube}/f/${height}.mp4`, height, width: Math.round(height * 16 / 9), size: height * 10_000, fps: 30, ...extra })
const codecs = (...values: string[]) => ({ attachment: values.map(value => ({ type: 'PropertyValue', name: 'ffprobe_codec_type', value })) })
const video = (url: unknown[], extra: object = {}) => ({
  type: 'Video', duration: 'PT120S', url: [{ type: 'Link', mediaType: 'text/html', href: `${tube}/videos/watch/1` }, ...url],
  icon: [{ type: 'Image', url: `${tube}/s.jpg`, mediaType: 'image/jpeg', width: 280 }, { type: 'Image', url: `${tube}/l.jpg`, mediaType: 'image/jpeg', width: 850 }], ...extra,
})
const playlist = (...tag: object[]) => ({ type: 'Link', mediaType: 'application/x-mpegURL', href: `${tube}/master.m3u8`, tag: [{ type: 'Infohash', name: 'x' }, ...tag] })

test('a PeerTube video: its best file our pipeline takes, wherever it lists them, with its still', () => {
  const best = { type: 'video', url: `${tube}/f/1080.mp4`, poster: `${tube}/l.jpg`, width: 1920, height: 1080, seconds: 120, notGif: true }
  expect(attachmentsOf(video([file(480), file(2160), file(1080)]))).toEqual([best] as never)
  expect(attachmentsOf(video([playlist(file(1080), file(720))]))).toEqual([best] as never)
  // Upright: the shorter side counts.
  expect(attachmentsOf(video([file(1920, { width: 1080 })]))[0]).toMatchObject({ width: 1080, height: 1920 })
  // Too big a file gives way to a smaller one.
  expect(attachmentsOf(video([file(1080, { size: 200_000_000 }), file(720)]))[0]).toMatchObject({ height: 720 })
  expect(pageOf(video([file(480)]))).toBe(`${tube}/videos/watch/1`)
})

test('a PeerTube video is left to its own page when no file would play right', () => {
  // Picture and sound apart: the picture alone would play silent.
  expect(attachmentsOf(video([playlist(file(720, codecs('video')), file(0, { width: 0, ...codecs('audio') }))]))).toEqual([])
  expect(attachmentsOf(video([playlist(file(720, codecs('video', 'audio')), file(0, { width: 0, ...codecs('audio') }))]))).toHaveLength(1)
  // A video that has no sound at all still plays.
  expect(attachmentsOf(video([file(720, codecs('video'))]))).toHaveLength(1)
  expect(attachmentsOf(video([file(720)], { duration: 'PT6299S' }))).toEqual([])
  expect(attachmentsOf(video([{ ...file(720), href: 'http://127.0.0.1/a.mp4' }]))).toEqual([])
  expect(attachmentsOf(video([]))).toEqual([])
})

test('a Funkwhale track is an audio post, named by its title', () => {
  const track = (extra: object = {}) => ({ type: 'Audio', name: 'Morning', duration: 'PT3M20S', url: [
    { type: 'Link', mediaType: 'text/html', href: 'https://audio.example/library/tracks/1' },
    { type: 'Link', mediaType: 'audio/mpeg', href: 'https://audio.example/listen/1.mp3' },
  ], ...extra })
  expect(attachmentsOf(track())).toEqual([{ type: 'audio', url: 'https://audio.example/listen/1.mp3', alt: 'Morning' }])
  expect(attachmentsOf(track({ duration: 'PT5H' }))).toEqual([])
  expect(pageOf(track())).toBe('https://audio.example/library/tracks/1')
  expect(pageOf({ url: 'https://social.example/@ana/1' })).toBe('https://social.example/@ana/1')
  expect(pageOf({ url: [{ type: 'Link', mediaType: 'text/html', href: 'javascript:alert(1)' }] })).toBeNull()
})

test('captions that a video names come with it, by our own link', async () => {
  const video = {
    type: 'Video', duration: 'PT10S', url: [{ type: 'Link', mediaType: 'video/mp4', href: 'https://tube.example/v.mp4', height: 720, width: 1280 }],
    subtitleLanguage: [{ identifier: 'fr', name: 'French', automaticallyGenerated: true, url: [{ type: 'Link', mediaType: 'text/vtt', href: 'https://tube.example/fr.vtt' }] }],
  }
  const [file] = attachmentsOf(video)
  expect(file!.captions).toEqual([{ language: 'fr', url: 'https://tube.example/fr.vtt', automatic: true }])
  const account = 'https://tube.example/accounts/a'
  const item = shown(file!, account, new Map([[keyOf({ url: file!.url, account }), { link: 'https://media.example/media/proxy/v' }]]))
  expect(item!.captions).toEqual([{ language: 'fr', url: expect.stringMatching(/^\/media\/captions\//), automatic: true }])
  // A picture has none.
  expect(attachmentsOf({ attachment: { ...video, type: 'Image', mediaType: 'image/png', url: 'https://tube.example/a.png' } })[0]).not.toHaveProperty('captions')
})

/** A pipeline that knows these files, and the others only once it was asked to fetch them. */
function pipeline(files: Record<string, { sensitive?: string, state?: string }>, later: Record<string, { sensitive?: string, state?: string }> = {}) {
  const bodies: Array<{ fetch?: boolean }> = []
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { items: Array<{ url: string }>, fetch?: boolean }
    const had = bodies.some(({ fetch }) => fetch)
    bodies.push(body)
    return Response.json({ items: body.items.map(item => ({
      ...item, link: `https://media.example/media/proxy/sig/${btoa(item.url)}`, ...(files[item.url] ?? (had ? later[item.url] : undefined)),
    })) })
  }) as unknown as typeof fetch
  return { bodies, fetchImpl }
}
const at = (name: string) => `https://files.example/${name}.jpg`
const pictures = (...names: string[]): RemoteAttachment[] => names.map(name => ({ type: 'image', url: at(name) }))

test('what the pipeline found in a file is told of its post before it is shown, and of the file', async () => {
  const { fetchImpl } = pipeline({ [at('plain')]: { state: 'ready' }, [at('nude')]: { state: 'ready', sensitive: 'nudity' }, [at('gore')]: { state: 'ready', sensitive: 'graphic' }, [at('odd')]: { state: 'ready', sensitive: 'funny' } })
  expect([...await findingsIn([
    { uri: 'a', author: AUTHOR, attachments: pictures('plain', 'odd', 'new') },
    { uri: 'b', author: AUTHOR, attachments: pictures('plain', 'nude') },
    { uri: 'c', author: AUTHOR, attachments: pictures('nude', 'gore') },
    { uri: 'd', author: AUTHOR, attachments: [{ type: 'video', url: 'https://files.example/v.mp4', poster: at('nude') }] },
    { uri: 'e', author: AUTHOR, attachments: null },
  ], fetchImpl)]).toEqual([['b', 'nudity'], ['c', 'graphic'], ['d', 'nudity']])
  const [shown] = await attachRemotePostMedia([post()], { read: stored(pictures('plain', 'nude', 'new')), fetchImpl })
  expect((shown as { media?: Array<object> }).media?.map(({ unchecked, found }: { unchecked?: boolean, found?: string }) => [unchecked, found]))
    .toEqual([[undefined, undefined], [undefined, 'nudity'], [true, undefined]])
})

test('a post whose media nobody has looked at is looked into at once, and answered when that is done', async () => {
  const { bodies, fetchImpl } = pipeline({}, { [at('nude')]: { state: 'ready', sensitive: 'nudity' }, [at('gone')]: { state: 'failed' } })
  const read = async (uris: string[]) => [{ objectUri: 'nude', attachments: pictures('nude') }, { objectUri: 'gone', attachments: pictures('gone') }, { objectUri: 'slow', attachments: pictures('slow') }, { objectUri: 'words', attachments: [] }]
    .filter(({ objectUri }) => uris.includes(objectUri)).map(entry => ({ ...entry, author: AUTHOR }))
  // The feed asked a moment ago: that doesn't keep it from being asked again.
  await findingsIn([{ uri: 'nude', author: AUTHOR, attachments: pictures('nude') }], fetchImpl)
  expect(bodies).toEqual([expect.not.objectContaining({ fetch: true })])
  expect(await checkPostMedia(['nude', 'gone', 'words', 'unknown'], { read, fetchImpl, againMs: 1 })).toEqual([
    { uri: 'nude', state: 'ready', found: 'nudity' }, { uri: 'gone', state: 'ready', found: null },
    { uri: 'words', state: 'ready', found: null }, { uri: 'unknown', state: 'ready', found: null },
  ])
  expect(bodies).toHaveLength(3)
  expect(bodies[1]).toMatchObject({ fetch: true })
  expect(await checkPostMedia(['slow'], { read, fetchImpl, waitMs: 20, againMs: 5 })).toEqual([{ uri: 'slow', state: 'waiting', found: null }])
  // One that is known doesn't wait for a slow one, when asked for what there is.
  expect(await checkPostMedia(['slow', 'nude'], { read, fetchImpl, waitMs: 60_000, againMs: 1, partial: true })).toEqual([
    { uri: 'slow', state: 'waiting', found: null }, { uri: 'nude', state: 'ready', found: 'nudity' },
  ])
  expect(await checkPostMedia(['slow'], { read: async () => { throw new Error('no database') }, fetchImpl })).toEqual([{ uri: 'slow', state: 'waiting', found: null }])
})
