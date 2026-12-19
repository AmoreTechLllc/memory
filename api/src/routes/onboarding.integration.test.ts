import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences, onboardingSuggestions, users } from '../db/schema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import onboardingPlugin from './onboarding'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const calls: { auth: string | null, method: string, path: string, body: unknown }[] = []
const podSettings: Record<string, Record<string, unknown>[]> = { preferences: [], filters: [] }
let verified = false

// A stand-in Pod provider: its email verification and moderation settings routes.
const pod = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null) as any
    calls.push({ auth: request.headers.get('authorization'), method: request.method, path: url.pathname, body })
    const json = (value: unknown, status = 200) => Response.json(value, { status })
    switch (`${request.method} ${url.pathname}`) {
      case 'GET /api/email-verification/status':
        return json({ email: 'a***@example.com', verified, verifiedAt: verified ? '2026-12-19T00:00:00.000Z' : null })
      case 'POST /api/email-verification/send':
        return json({ sent: true, email: 'a***@example.com', verified: false, verifiedAt: null, expiresInSec: 900 })
      case 'POST /api/email-verification/confirm':
        if (body?.code !== '123456') return json({ name: 'MoleculerError', type: 'EMAIL_VERIFICATION_CODE_WRONG', code: 400 }, 400)
        verified = true
        return json({ email: 'a***@example.com', verified: true, verifiedAt: '2026-12-19T00:00:00.000Z' })
      case 'GET /api/dashboard/settings/preferences':
        return json({ data: podSettings.preferences })
      case 'GET /api/dashboard/settings/filters':
        return json({ data: podSettings.filters })
      case 'POST /api/dashboard/settings/preferences':
        podSettings.preferences.push({ '@id': `${url.origin}/settings/p${podSettings.preferences.length}`, ...body.data })
        return json({ data: body.data })
      case 'POST /api/dashboard/settings/filters':
        podSettings.filters.push({ '@id': `${url.origin}/settings/f${podSettings.filters.length}`, ...body.data })
        return json({ data: body.data })
      case 'PUT /api/dashboard/settings': {
        const entry = podSettings.preferences.find(item => item['@id'] === body.resourceUri)
        if (entry) Object.assign(entry, body.data)
        return json({ data: entry })
      }
    }
    return json({ message: 'not found' }, 404)
  },
}) : null

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = query.name
    user.endpoint = pod!.url.origin
    return jwt.sign(getTokenObject(user))
  })
  .use(onboardingPlugin)

const names = [`new-${run}`, `admin-${run}`]
afterAll(async () => {
  pod?.stop(true)
  if (!enabled) return
  const ids = (await db.select({ id: users.id }).from(users).where(inArray(users.name, names))).map(row => row.id)
  if (ids.length) {
    await db.delete(onboardingPreferences).where(inArray(onboardingPreferences.userId, ids))
    await db.delete(onboardingSuggestions).where(inArray(onboardingSuggestions.addedBy, ids))
  }
  await db.delete(users).where(inArray(users.name, names))
})

async function account(name: string, role: 'user' | 'admin' = 'user') {
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod!.url.origin}/${name}`, providerEndpoint: pod!.url.origin,
    podToken: encryptToken(`pod-token-${name}`), role,
  }).returning()
  const token = await (await app.handle(new Request(`http://localhost/token?id=${row.id}&name=${name}`))).text()
  return { row, token }
}

const request = (method: string, path: string, token?: string, body?: unknown) => app.handle(new Request(`http://localhost${path}`, {
  method,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
}))

integration('onboarding end to end, with the provider holding the email proof and moderation settings', async () => {
  const me = await account(`new-${run}`)
  const admin = await account(`admin-${run}`, 'admin')

  expect((await request('GET', '/onboarding')).status).toBe(401)
  expect(await (await request('GET', '/onboarding', me.token)).json()).toEqual({
    email: { email: 'a***@example.com', verified: false, verifiedAt: null },
    preferences: null,
  })

  // Email: the code goes through to the account's own provider, with the account's own Pod session.
  expect((await request('POST', '/onboarding/email/send', me.token)).status).toBe(200)
  const wrong = await request('POST', '/onboarding/email/confirm', me.token, { code: '000000' })
  expect(wrong.status).toBe(400)
  expect((await wrong.json() as any).error.code).toBe('CODE_WRONG')
  expect(await (await request('POST', '/onboarding/email/confirm', me.token, { code: '123456' })).json()).toMatchObject({ verified: true })
  expect(calls.filter(call => call.path.startsWith('/api/email-verification')).every(call => call.auth === `Bearer pod-token-new-${run}`)).toBe(true)

  // App preferences are saved, and saved again on a second PUT.
  const saved = await request('PUT', '/onboarding/preferences', me.token, { interests: ['Music', 'music', 'Tech'], language: 'es', regions: ['europe'] })
  expect(await saved.json()).toMatchObject({ interests: ['Music', 'Tech'], language: 'es', regions: ['europe'], completedAt: null })
  expect(await (await request('PUT', '/onboarding/preferences', me.token, { interests: ['Art'], contentWarnings: 'expanded' })).json())
    .toMatchObject({ interests: ['Art'], language: 'en', contentWarnings: 'expanded' })
  expect((await request('PUT', '/onboarding/preferences', me.token, { regions: ['mars'] })).status).toBe(400)

  // Safety lands in the Pod's moderation settings; repeating it changes nothing twice.
  podSettings.filters.push({ '@id': 'f-existing', pattern: 'crypto' })
  expect(await (await request('PUT', '/onboarding/safety', me.token, { sensitiveMedia: 'hide', keywordFilters: ['Crypto', 'Spoilers'] })).json())
    .toEqual({ sensitiveMedia: 'hide', keywordFiltersAdded: ['Spoilers'] })
  expect(await (await request('PUT', '/onboarding/safety', me.token, { sensitiveMedia: 'show', keywordFilters: ['Spoilers'] })).json())
    .toEqual({ sensitiveMedia: 'show', keywordFiltersAdded: [] })
  expect(podSettings.preferences).toEqual([expect.objectContaining({ category: 'sensitive-media-display', value: 'off' })])
  expect(podSettings.filters.map(filter => filter.pattern)).toEqual(['crypto', 'Spoilers'])

  // Suggestions: only what an admin added, once per account, for the asked or saved interests.
  expect((await request('POST', '/admin/onboarding/suggestions', me.token, { interest: 'Art', actorUri: 'https://a.example/users/x' })).status).toBe(403)
  expect((await request('POST', '/admin/onboarding/suggestions', admin.token, { interest: 'Art', actorUri: 'http://a.example/users/x' })).status).toBe(400)
  const added = await (await request('POST', '/admin/onboarding/suggestions', admin.token, { interest: 'Art', actorUri: 'https://a.example/users/x', name: 'X' })).json() as any
  expect(added).toMatchObject({ interest: 'art', actorUri: 'https://a.example/users/x', name: 'X' })
  await request('POST', '/admin/onboarding/suggestions', admin.token, { interest: 'music', actorUri: 'https://a.example/users/x', name: 'X' })
  await request('POST', '/admin/onboarding/suggestions', admin.token, { interest: 'Music', actorUri: 'https://b.example/@y', name: 'Y' })
  expect((await (await request('GET', '/onboarding/suggestions', me.token)).json() as any).accounts.map((a: any) => a.actorUri))
    .toEqual(['https://a.example/users/x'])
  expect((await (await request('GET', '/onboarding/suggestions?interests=Art,Music', me.token)).json() as any).accounts.map((a: any) => a.actorUri))
    .toEqual(['https://a.example/users/x', 'https://b.example/@y'])

  expect(await (await request('POST', '/onboarding/complete', me.token)).json()).toMatchObject({ interests: ['Art'], completedAt: expect.any(String) })
  expect((await request('DELETE', `/admin/onboarding/suggestions/${added.id}`, admin.token)).status).toBe(200)
  expect((await request('DELETE', `/admin/onboarding/suggestions/${added.id}`, admin.token)).status).toBe(404)
})
