import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import profilePlugin from './profile'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const name = `pic-${run}`
const uploads: { auth: string | null, type: string | null, path: string }[] = []
let actor: Record<string, unknown> = {}

// A stand-in Pod: its file container and the actor document.
const pod = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname === `/${name}/data/semapps/file`) {
      uploads.push({ auth: request.headers.get('authorization'), type: request.headers.get('content-type'), path: url.pathname })
      return new Response(null, { status: 201, headers: { Location: `${url.origin}/${name}/data/semapps/file/${uploads.length}` } })
    }
    if (url.pathname === `/${name}` && request.method === 'GET') return Response.json(actor)
    if (url.pathname === `/${name}` && request.method === 'PUT') {
      actor = await request.json()
      return new Response(null, { status: 204 })
    }
    return new Response('not found', { status: 404 })
  },
}) : null

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = name
    user.endpoint = pod!.url.origin
    user.webId = `${pod!.url.origin}/${name}`
    return jwt.sign(getTokenObject(user))
  })
  .use(profilePlugin)

afterAll(async () => {
  pod?.stop(true)
  if (enabled) await db.delete(users).where(inArray(users.name, [name]))
})

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52])

const upload = (token: string, kind: string, bytes: Uint8Array, type: string) => {
  const form = new FormData()
  form.append('file', new File([bytes], 'picture', { type }))
  return app.handle(new Request(`http://localhost/profile/images/${kind}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form }))
}

integration('sets the photo and header on the public actor through the Pod', async () => {
  actor = { id: `${pod!.url.origin}/${name}`, type: 'Person', name: 'Pic', summary: 'hi' }
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod!.url.origin}/${name}`, providerEndpoint: pod!.url.origin,
    podToken: encryptToken(`pod-token-${name}`),
  }).returning()
  const token = await (await app.handle(new Request(`http://localhost/token?id=${row.id}`))).text()

  const icon = await upload(token, 'icon', PNG, 'image/png')
  expect(icon.status).toBe(200)
  expect(actor).toMatchObject({ name: 'Pic', summary: 'hi', icon: { type: 'Image', mediaType: 'image/png', url: `${pod!.url.origin}/${name}/data/semapps/file/1` } })
  expect(uploads[0]).toMatchObject({ auth: `Bearer pod-token-${name}`, type: 'image/png' })

  expect((await upload(token, 'image', PNG, 'image/png')).status).toBe(200)
  expect(actor).toMatchObject({ icon: { url: `${pod!.url.origin}/${name}/data/semapps/file/1` }, image: { url: `${pod!.url.origin}/${name}/data/semapps/file/2` } })

  // Only real still images, and only the two pictures.
  expect((await upload(token, 'icon', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/png')).status).toBe(415)
  expect((await upload(token, 'attachment', PNG, 'image/png')).status).toBe(404)
  expect(uploads).toHaveLength(2)
})
