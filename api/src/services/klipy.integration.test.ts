import { afterAll, beforeAll, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { mediaAttachments, users } from '../db/schema'
import type User from '../decorater/User'
import { buildOutboxPost } from '../postPayload'
import { atMediaEmbed } from './atPostMedia'
import { attachKlipyGif, isKlipyGif, klipyFile } from './klipy'
import { resolveAttachableMediaAttachments, toActivityPubMediaAttachment } from './MediaAttachments'
import { toFeedMediaItem } from './MediaReadback'
import { keyOf, linksFor } from './remotePostMedia'

const GIF = 'https://static.klipy.com/ii/abc/cat.gif'
const STILL = 'https://static.klipy.com/ii/abc/cat.jpg'
const user = { endpoint: 'https://pod.example', userName: 'ada', token: 't' } as unknown as User

test('knows Klipy\'s own files from look-alikes', () => {
  expect(isKlipyGif(GIF)).toBe(true)
  for (const other of ['https://evilklipy.com/a.gif', 'http://static.klipy.com/a.gif', 'https://u:p@klipy.com/a.gif', 'https://klipy.com:8443/a.gif', 'https://klipy.com.example/a.gif', 'nonsense', 5]) {
    expect(klipyFile(other)).toBeNull()
  }
  expect(isKlipyGif('https://klipy.com/gifs/cat')).toBe(false)
})

test('its files are loaded from Klipy, never through our own media pipeline', async () => {
  const asked = [{ url: GIF, account: 'https://other.example/bob' }]
  const known = await linksFor(asked, (() => { throw Error('asked the pipeline') }) as never)
  expect(known.get(keyOf(asked[0]))).toEqual({ link: GIF })
})

test('goes to Bluesky as a link with its shape and description; a video beside it goes out instead', async () => {
  const gif = { url: GIF, mediaType: 'image/gif', alt: 'A cat waves', width: 498, height: 280 }
  const picture = { url: 'https://pod.example/1.png', mediaType: 'image/png', alt: null }
  const never = (() => { throw Error('prepared a copy') }) as never
  expect(await atMediaEmbed(user, [picture, gif], never)).toEqual({
    $type: 'app.bsky.embed.external', external: { uri: `${GIF}?hh=280&ww=498`, title: 'A cat waves', description: 'Alt: A cat waves' },
  })
  const video = async () => ({ blob: { mimeType: 'video/mp4' } })
  expect(await atMediaEmbed(user, [gif, { url: 'https://pod.example/1.mp4', mediaType: 'video/mp4', alt: null }], video)).toMatchObject({ $type: 'app.bsky.embed.video' })
})

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
let userId = 0
const name = `gif-${crypto.randomUUID().slice(0, 8)}`
beforeAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  const [row] = await db.insert(users).values({ name, email: `${name}@example.com`, webId: `https://pod.example/${name}`, providerEndpoint: 'https://pod.example' } as never).returning()
  userId = row.id
})
afterAll(async () => {
  if (!userId) return
  await db.delete(mediaAttachments).where(eq(mediaAttachments.userId, userId))
  await db.delete(users).where(eq(users.id, userId))
})

integration('attaches to a post like an uploaded file, with its still, shape and description', async () => {
  expect(await attachKlipyGif(userId, { url: 'https://pod.example/a.gif' })).toBeNull()
  const row = (await attachKlipyGif(userId, { url: GIF, still: STILL, alt: ' A cat waves ', width: 498, height: 280 }))!
  const [attachable] = await resolveAttachableMediaAttachments(userId, [row.id])
  const note = buildOutboxPost({ user, content: 'Hi', hashtags: [], isPublic: true, attachments: [toActivityPubMediaAttachment(attachable)] } as never)
  expect(note.attachment).toEqual([{ type: 'Image', mediaType: 'image/gif', url: GIF, name: 'A cat waves', width: 498, height: 280 }])
  expect(toFeedMediaItem(attachable)).toEqual({ type: 'gif', url: GIF, alt: 'A cat waves', poster: STILL, width: 498, height: 280 })
  const strange = (await attachKlipyGif(userId, { url: GIF, still: 'https://evil.example/x.jpg' }))!
  expect(strange.previewUrl).toBeNull()
})
