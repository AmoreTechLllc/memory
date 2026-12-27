import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { mediaAttachments, users } from '../db/schema'
import sharp from 'sharp'
import User from '../decorater/User'
import { shownSaved } from '../services/captions'
import { getTokenObject } from '../services/jwt'
import { stripLocation } from '../services/stripLocation'
import { encryptToken } from '../services/TokenVault'
import mediaUploadsPlugin from './mediaUploads'
import setupPlugin from './setup'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const name = `up-${crypto.randomUUID().slice(0, 8)}`

// 16 by 16 pixels at 240 and 120 fps, and a JPEG that says where it was taken.
const MP4_240_FPS = 'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAVBtZGF0AAAAD2WIhAAn//71sXwKaunrgQAAAAhBmiRsQn/+wAAAAAhBnkJ4jf/RgQAAAAgBnmF0Rf/TgAAAAAgBnmNqRf/TgQAAAA5BmmhJqEFomUwIT//+wQAAAAlBnoZFESxv0YEAAAAIAZ6ldEX/04EAAAAIAZ6nakX/04AAAAAOQZqsSahBbJlMCE///sAAAAAJQZ7KRRUsb9GBAAAACAGe6XRF/9OAAAAACAGe62pF/9OAAAAADkGa8EmoQWyZTAhH//7BAAAACUGfDkUVLG/RgQAAAAgBny10Rf/TgQAAAAgBny9qRf/TgAAAAA1BmzRJqEFsmUwI//7AAAAACUGfUkUVLG/RgQAAAAgBn3F0Rf/TgAAAAAgBn3NqRf/TgAAAAA1Bm3dJqEFsmUwIv/7BAAAACUGflUUVLF/TgAAAAAgBn7ZqRf/TgQAABCttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAZAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAADenRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAZAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAGQAAACAAAEAAAAAAvJtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAADwAAAAGAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAKdbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAACXXN0YmwAAAC9c3RzZAAAAAAAAAABAAAArWF2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgAAABIAAAAAAAAAAEMTGF2YyBsaWJ4MjY0AAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAAAzYXZjQwFkAAr/4QAWZ2QACqzZXsBEAAADAAQAAAeAPEiWWAEABmjr48siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAABmgAAAZoAAAAAYc3R0cwAAAAAAAAABAAAAGAAAAEAAAAAUc3RzcwAAAAAAAAABAAAAAQAAAMhjdHRzAAAAAAAAABcAAAABAAAAgAAAAAEAAAFAAAAAAQAAAIAAAAABAAAAAAAAAAEAAABAAAAAAQAAAUAAAAABAAAAgAAAAAEAAAAAAAAAAQAAAEAAAAABAAABQAAAAAEAAACAAAAAAQAAAAAAAAABAAAAQAAAAAEAAAFAAAAAAQAAAIAAAAABAAAAAAAAAAEAAABAAAAAAQAAAUAAAAABAAAAgAAAAAEAAAAAAAAAAQAAAEAAAAABAAABAAAAAAIAAABAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAYAAAAAQAAAHRzdHN6AAAAAAAAAAAAAAAYAAAAEwAAAAwAAAAMAAAADAAAAAwAAAASAAAADQAAAAwAAAAMAAAAEgAAAA0AAAAMAAAADAAAABIAAAANAAAADAAAAAwAAAARAAAADQAAAAwAAAAMAAAAEQAAAA0AAAAMAAAAFHN0Y28AAAAAAAAAAQAAADAAAAA9dWR0YQAAADVtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAAhpbHN0'
const MP4_120_FPS = 'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAVBtZGF0AAAAD2WIhAAn//71sXwKaunrgQAAAAhBmiRsQn/+wAAAAAhBnkJ4jf/RgQAAAAgBnmF0Rf/TgAAAAAgBnmNqRf/TgQAAAA5BmmhJqEFomUwIT//+wQAAAAlBnoZFESxv0YEAAAAIAZ6ldEX/04EAAAAIAZ6nakX/04AAAAAOQZqsSahBbJlMCE///sAAAAAJQZ7KRRUsb9GBAAAACAGe6XRF/9OAAAAACAGe62pF/9OAAAAADkGa8EmoQWyZTAhH//7BAAAACUGfDkUVLG/RgQAAAAgBny10Rf/TgQAAAAgBny9qRf/TgAAAAA1BmzRJqEFsmUwI//7AAAAACUGfUkUVLG/RgQAAAAgBn3F0Rf/TgAAAAAgBn3NqRf/TgAAAAA1Bm3dJqEFsmUwIv/7BAAAACUGflUUVLF/TgAAAAAgBn7ZqRf/TgQAABCxtb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAyAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAADe3RyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAyAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAMgAAAEAAAEAAAAAAvNtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAADwAAAAMAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAKebWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAACXnN0YmwAAAC+c3RzZAAAAAAAAAABAAAArmF2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgAAABIAAAAAAAAAAEMTGF2YyBsaWJ4MjY0AAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAAA0YXZjQwFkAAr/4QAXZ2QACqzZXsBEAAADAAQAAAMDwDxIllgBAAZo6+PLIsD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAM0AAADNAAAAAGHN0dHMAAAAAAAAAAQAAABgAAACAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAADIY3R0cwAAAAAAAAAXAAAAAQAAAQAAAAABAAACgAAAAAEAAAEAAAAAAQAAAAAAAAABAAAAgAAAAAEAAAKAAAAAAQAAAQAAAAABAAAAAAAAAAEAAACAAAAAAQAAAoAAAAABAAABAAAAAAEAAAAAAAAAAQAAAIAAAAABAAACgAAAAAEAAAEAAAAAAQAAAAAAAAABAAAAgAAAAAEAAAKAAAAAAQAAAQAAAAABAAAAAAAAAAEAAACAAAAAAQAAAgAAAAACAAAAgAAAABxzdHNjAAAAAAAAAAEAAAABAAAAGAAAAAEAAAB0c3RzegAAAAAAAAAAAAAAGAAAABMAAAAMAAAADAAAAAwAAAAMAAAAEgAAAA0AAAAMAAAADAAAABIAAAANAAAADAAAAAwAAAASAAAADQAAAAwAAAAMAAAAEQAAAA0AAAAMAAAADAAAABEAAAANAAAADAAAABRzdGNvAAAAAAAAAAEAAAAwAAAAPXVkdGEAAAA1bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdA=='
const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/4QCmRXhpZgAATU0AKgAAAAgAAwEPAAIAAAAGAAAAMgESAAMAAAABAAYAAIglAAQAAAABAAAAOAAAAABQaG9uZQAABAABAAIAAAACTgAAAAACAAUAAAADAAAAbgADAAIAAAACVwAAAAAEAAUAAAADAAAAhgAAAAAAAAAzAAAAAQAAAB4AAAABAAAAGQAAAAIAAAAAAAAAAQAAAAcAAAABAAABjwAAAAr/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDwGiiimI//2Q=='
const HEIC = 'AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAchtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAADRpbG9jAAAAAERAAAIAAQAAAAAB7AABAAAAAAAAAKEAAgAAAAACjQABAAAAAAAAAHgAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAAABAABodmMxAAAAABVpbmZlAgAAAQACAABFeGlmAAAAAA5waXRtAAAAAAABAAABB2lwcnAAAADmaXBjbwAAAHZodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQAqQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbq5Ka5uAhoMCAAAAMDIAAAAwAhYgABAAZEAcFzwIkAAAATY29scm5jbHgAAQANAAaAAAAAFGlzcGUAAAAAAAAAQAAAAEAAAAAoY2xhcAAAADAAAAABAAAAIAAAAAH////wAAAAAv///+AAAAACAAAAEHBpeGkAAAAAAwgICAAAAAlpcm90AwAAABlpcG1hAAAAAAAAAAEAAQaBAgMFhIYAAAAaaXJlZgAAAAAAAAAOY2RzYwACAAEAAQAAASFtZGF0AAAAnSgBrwY4Wve236uB///f/Pof1Zqgh8Ek38Tj779Clf/83Kijvs1SSQGAeGbUEREBeX7+3WeI2Bb2XF3yo0mqwZOMZVbiItPsYr3k6DseiTKaywCb+O3F+DVYT9e23JBD+h5QkjladxsQMeMlQDsGCED6faJmz02fx/Cu/ThsoNTNeZt9sVTDino6vKGY6ckmGbVTYvJD2HC//GX79nAAAAAGRXhpZgAATU0AKgAAAAgAAwEPAAIAAAAGAAAAMgESAAMAAAABAAYAAIglAAQAAAABAAAAOAAAAABQaG9uZQAAAgABAAIAAAACTgAAAAACAAUAAAADAAAAVgAAAAAAAAAzAAAAAQAAAB4AAAABAAAAAAAAAAE='
const bytesOf = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))

const uploads: { auth: string | null; type: string | null; bytes: Uint8Array }[] = []
// A stand-in Pod: its file container.
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname === '/api/captions') {
      const { language } = await request.json() as { language?: string }
      return language === 'xx'
        ? Response.json({ message: 'x', data: { reason: 'no-sound' } }, { status: 422 })
        : Response.json({ id: 'job.sig', status: 'waiting', progress: 0, language: null, vtt: null }, { status: 202 })
    }
    if (url.pathname === '/api/captions/job.sig') return Response.json({ id: 'job.sig', status: 'done', progress: 1, language: 'en', vtt: 'WEBVTT\n' })
    if (request.method !== 'POST' || url.pathname !== `/${name}/data/semapps/file`) return new Response(null, { status: 404 })
    uploads.push({ auth: request.headers.get('authorization'), type: request.headers.get('content-type'), bytes: await request.bytes() })
    return new Response(null, { status: 201, headers: { Location: `${url.pathname}/${uploads.length}` } })
  },
})

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = name
    user.endpoint = pod.url.origin
    user.webId = `${pod.url.origin}/${name}`
    return jwt.sign(getTokenObject(user))
  })
  .use(mediaUploadsPlugin)

afterAll(async () => {
  pod.stop(true)
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  const owner = db.select({ id: users.id }).from(users).where(eq(users.name, name))
  await db.delete(mediaAttachments).where(inArray(mediaAttachments.userId, owner))
  await db.delete(users).where(eq(users.name, name))
})

const upload = (token: string, bytes: Uint8Array, type: string) => {
  const boundary = 'memory-test-boundary'
  const text = (value: string) => new TextEncoder().encode(value)
  const body = new Uint8Array(Bun.concatArrayBuffers([
    text(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload"\r\nContent-Type: ${type}\r\n\r\n`),
    bytes,
    // The app sends the description after the file.
    text(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="altText"\r\n\r\nA test\r\n--${boundary}--\r\n`),
  ]))
  return app.handle(new Request('http://localhost/media/uploads', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  }))
}

integration('streams pictures and videos to the Pod, without a picture\'s place, and refuses what is over the limits', async () => {
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod.url.origin}/${name}`, providerEndpoint: pod.url.origin,
    podToken: encryptToken(`pod-token-${name}`),
  }).returning()
  const token = await (await app.handle(new Request(`http://localhost/token?id=${row.id}`))).text()

  const picture = await upload(token, bytesOf(JPEG), 'image/jpeg')
  expect(picture.status).toBe(200)
  const { id, size, url } = await picture.json()
  expect({ size, url }).toEqual({ size: bytesOf(JPEG).length, url: `${pod.url.origin}/${name}/data/semapps/file/1` })
  expect(uploads[0]).toMatchObject({ auth: `Bearer pod-token-${name}`, type: 'image/jpeg' })
  expect(uploads[0].bytes).toEqual(stripLocation(bytesOf(JPEG), 'image/jpeg'))
  expect(uploads[0].bytes).not.toEqual(bytesOf(JPEG))
  const [saved] = await db.select().from(mediaAttachments).where(eq(mediaAttachments.id, id))
  expect(saved).toMatchObject({ altText: 'A test', state: 'uploaded', originalFilename: 'upload' })

  expect((await upload(token, bytesOf(MP4_120_FPS), 'video/mp4')).status).toBe(200)
  expect(uploads[1].bytes).toEqual(bytesOf(MP4_120_FPS))

  expect((await upload(token, bytesOf(MP4_240_FPS), 'video/mp4')).status).toBe(422)
  expect((await upload(token, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml')).status).toBe(415)
  expect((await upload(token, new Uint8Array(0), 'image/png')).status).toBe(413)
  // A picture has a lower limit than a video.
  const large = new Uint8Array(50 * 1024 * 1024 + 1)
  large.set(bytesOf(JPEG))
  expect((await upload(token, large, 'image/jpeg')).status).toBe(413)

  // A computer often sends a HEIC photo without knowing its type. This one is 48 by 32, turned to stand upright.
  const heic = await upload(token, bytesOf(HEIC), 'application/octet-stream')
  expect(heic.status).toBe(200)
  expect(await heic.json()).toMatchObject({ mediaType: 'image/jpeg', attachment: { type: 'Image' } })
  expect(uploads[2].type).toBe('image/jpeg')
  const converted = sharp(uploads[2].bytes)
  const { format, width, height, exif } = await converted.metadata()
  expect({ format, width, height, exif }).toEqual({ format: 'jpeg', width: 32, height: 48, exif: undefined })
  // Red above blue.
  const { data } = await converted.raw().toBuffer({ resolveWithObject: true })
  expect(data[0]).toBeGreaterThan(200)
  expect(data[data.length - 1]).toBeGreaterThan(200)
  expect((await upload(token, bytesOf(HEIC).slice(0, 400), 'image/heic')).status).toBe(415)

  const voice = await upload(token, new Uint8Array([...new TextEncoder().encode('OggS'), ...new Uint8Array(60)]), 'audio/ogg')
  expect(voice.status).toBe(200)
  expect(await voice.json()).toMatchObject({ mediaType: 'audio/ogg', attachment: { type: 'Audio' } })
  expect(uploads).toHaveLength(4)
}, 20_000)

integration('captions are made, checked, saved and read back by their link', async () => {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.name, name))
  const token = await (await app.handle(new Request(`http://localhost/token?id=${row!.id}`))).text()
  const ask = (method: string, path: string, body?: unknown) => app.handle(new Request(`http://localhost/media/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  }))
  const voice = await upload(token, new Uint8Array([...new TextEncoder().encode('OggS'), ...new Uint8Array(60)]), 'audio/ogg')
  const { id } = await voice.json() as { id: string }

  expect(await (await ask('POST', `uploads/${id}/captions/make`, { language: 'en' })).json()).toMatchObject({ id: 'job.sig', status: 'waiting' })
  expect(await (await ask('GET', `uploads/${id}/captions/make/job.sig`)).json()).toMatchObject({ status: 'done', language: 'en', vtt: 'WEBVTT\n' })
  expect((await ask('POST', `uploads/${id}/captions/make`, { language: 'xx' })).status).toBe(422)
  expect((await ask('POST', `uploads/${crypto.randomUUID()}/captions/make`, {})).status).toBe(404)

  expect((await ask('PUT', `uploads/${id}/captions`, { language: 'en', cues: [{ start: 0, end: 1, text: ' ' }] })).status).toBe(422)
  expect((await ask('PUT', `uploads/${id}/captions`, { language: 'en', cues: [{ start: 0, end: 1, text: 'Hi' }] })).status).toBe(200)
  const link = shownSaved(id, { language: 'en', vtt: '' })[0]!.url
  const file = await ask('GET', link.replace('/media/', ''))
  expect(file.headers.get('content-type')).toContain('text/vtt')
  expect(await file.text()).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHi\n')
  expect(await (await ask('PATCH', `uploads/${id}`, { altText: ' Waves ' })).json()).toMatchObject({ media: { altText: 'Waves' } })
  expect((await ask('PATCH', `uploads/${crypto.randomUUID()}`, { altText: 'x' })).status).toBe(404)
  expect((await ask('DELETE', `uploads/${id}/captions`)).status).toBe(200)
  expect((await ask('GET', link.replace('/media/', ''))).status).toBe(404)
  expect((await ask('GET', 'captions/' + 'a'.repeat(50))).status).toBe(404)
})
