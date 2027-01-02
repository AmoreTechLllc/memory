import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { mediaAttachments, posts, users } from '../db/schema'
import { loadLocalPostMedia, processedFieldsFromPodFile, refreshPendingPostMedia, stillToBeLookedAt, toFeedMediaItem } from './MediaReadback'
import { privateMedia } from './privateMedia'
import { encryptToken } from './TokenVault'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const SOURCE = 'https://pods.example/alice/data/photo.png'

test('a Pod file the pipeline has not touched yet gives nothing to record', () => {
  expect(processedFieldsFromPodFile({ id: SOURCE, url: SOURCE, mediaType: 'image/png' }, SOURCE)).toBeNull()
})

test('the pipeline\'s CDN copy, size, blurhash and poster are read from the Pod file', () => {
  expect(processedFieldsFromPodFile({
    id: SOURCE,
    url: 'https://cdn.example/a/photo.avif',
    width: 1200,
    height: '800',
    blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
    icon: { type: 'Image', url: 'https://cdn.example/a/poster.webp' },
  }, SOURCE)).toEqual({
    canonicalUrl: 'https://cdn.example/a/photo.avif',
    width: 1200,
    height: 800,
    blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
    previewUrl: 'https://cdn.example/a/poster.webp',
  })
})

test('unsafe or malformed values are dropped', () => {
  expect(processedFieldsFromPodFile({
    url: 'javascript:alert(1)',
    width: -3,
    blurhash: '<script>',
    icon: 'http://insecure.example/p.png',
  }, SOURCE)).toBeNull()
  expect(processedFieldsFromPodFile({ url: SOURCE, width: 640, height: 0 }, SOURCE)).toEqual({
    canonicalUrl: SOURCE, width: 640, height: null, blurhash: null, previewUrl: null,
  })
})

test('what the pipeline found in the file is read with it, and kept on what the feed shows', () => {
  const url = 'https://cdn.example/a.avif'
  const found = (document: object) => processedFieldsFromPodFile({ url, ...document }, SOURCE)?.found
  expect(found({ mediaPipelineModerationLabels: ['nudity'] })).toBe('nudity')
  expect(found({ 'apods:mediaPipelineModerationLabel': 'nudity' })).toBe('nudity')
  expect(found({ 'apods:mediaPipelineModerationLabel': [{ '@value': 'nudity' }, 'graphic'] })).toBe('graphic')
  expect(found({ 'apods:mediaPipelineModerationLabel': ['spam'] })).toBeUndefined()
  expect(found({})).toBeUndefined()
  const row = { kind: 'image', state: 'ready', sourceUrl: SOURCE, canonicalUrl: url } as any
  expect(toFeedMediaItem({ ...row, found: 'graphic' })?.found).toBe('graphic')
  expect(toFeedMediaItem({ ...row, found: null })).not.toHaveProperty('found')
})

test('a picture with only its private copy made is read again, for a while', () => {
  const now = Date.now()
  const row = { kind: 'image', createdAt: new Date(now - 60_000) }
  expect(stillToBeLookedAt({ 'apods:mediaPipelineVisibility': 'private' }, row, now)).toBe(true)
  expect(stillToBeLookedAt({ mediaPipelineVisibility: 'public' }, row, now)).toBe(false)
  expect(stillToBeLookedAt({}, row, now)).toBe(false)
  expect(stillToBeLookedAt({ mediaPipelineVisibility: 'private' }, { ...row, kind: 'audio' }, now)).toBe(false)
  expect(stillToBeLookedAt({ mediaPipelineVisibility: 'private' }, { ...row, createdAt: new Date(now - 3_600_000) }, now)).toBe(false)
})

test('the feed shows the processed copy only once the row is ready', () => {
  const base = {
    kind: 'image', sourceUrl: SOURCE, canonicalUrl: 'https://cdn.example/a.avif', altText: 'A dog',
    previewUrl: null, width: 10, height: 20, blurhash: null,
  } as any
  expect(toFeedMediaItem({ ...base, state: 'uploaded' })).toEqual({ type: 'image', url: SOURCE, alt: 'A dog', width: 10, height: 20 })
  expect(toFeedMediaItem({ ...base, state: 'ready' })?.url).toBe('https://cdn.example/a.avif')
  expect(toFeedMediaItem({ ...base, kind: 'unknown', state: 'ready' })).toBeNull()
})

integration('media on a Memory post is read back from the Pod and shown in its processed form', async () => {
  const run = crypto.randomUUID().slice(0, 8)
  let fileDocument: Record<string, unknown> = {}
  const pod = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      if (request.headers.get('authorization') !== 'Bearer pod-token') return new Response(null, { status: 401 })
      return Response.json(fileDocument)
    },
  })
  const origin = pod.url.origin
  const name = `media${run}`
  const source = `${origin}/${name}/data/photo-${run}.png`
  const [user] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${origin}/${name}`, providerEndpoint: origin,
    podToken: encryptToken('pod-token'),
  }).returning()
  const [post] = await db.insert(posts).values({ content: 'with a photo', isPublic: true, authorId: user.id }).returning()
  const [attachment] = await db.insert(mediaAttachments).values({
    userId: user.id, postId: post.id, state: 'uploaded', kind: 'image', sourceUrl: source,
    sourceMediaType: 'image/png', sourceSize: 1234, altText: 'A photo',
    updatedAt: new Date(Date.now() - 60_000),
  }).returning()
  try {
    // Not processed yet: shown at its Pod address, and not read again for a while.
    fileDocument = { id: source, url: source, mediaType: 'image/png' }
    expect(await refreshPendingPostMedia([post.id])).toBe(0)
    expect((await loadLocalPostMedia([post.id])).get(post.id)).toEqual([{ type: 'image', url: source, alt: 'A photo' }])
    expect(await refreshPendingPostMedia([post.id])).toBe(0)

    // Not a public post: its readers get the file through Memory, as the Pod won't give it to a browser.
    await db.update(posts).set({ isPublic: false }).where(eq(posts.id, post.id))
    const [shown] = (await loadLocalPostMedia([post.id])).get(post.id)!
    expect(shown!.url).toStartWith(`/media/private/${attachment.id}.`)
    expect((await privateMedia(shown!.url.split('/').at(-1)!, undefined))).toBeNull() // The stand-in Pod answers JSON.
    await db.update(posts).set({ isPublic: true }).where(eq(posts.id, post.id))

    // Processed: the next read after the wait records the CDN copy.
    fileDocument = { id: source, url: 'https://cdn.example/photo.avif', width: 640, height: 480, blurhash: 'LKO2?U%2Tw=w]~RBVZRi};RPxuwH' }
    await db.update(mediaAttachments).set({ updatedAt: new Date(Date.now() - 60_000) }).where(eq(mediaAttachments.id, attachment.id))
    expect(await refreshPendingPostMedia([post.id])).toBe(1)
    expect((await loadLocalPostMedia([post.id])).get(post.id)).toEqual([{
      type: 'image', url: 'https://cdn.example/photo.avif', alt: 'A photo', width: 640, height: 480,
      blurhash: 'LKO2?U%2Tw=w]~RBVZRi};RPxuwH',
    }])
  } finally {
    pod.stop(true)
    await db.delete(mediaAttachments).where(eq(mediaAttachments.id, attachment.id))
    await db.delete(posts).where(eq(posts.id, post.id))
    await db.delete(users).where(eq(users.id, user.id))
  }
})
