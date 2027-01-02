import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences, users } from '../db/schema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import onboardingPlugin from './onboarding'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const calls: { auth: string | null, method: string, path: string, body: unknown }[] = []
const podSettings: Record<string, Record<string, unknown>[]> = { preferences: [], filters: [], mutes: [] }
let verified = false
const followedTags: string[] = []
let importFails = false
// The account has not approved Memory's moderation access on the Pod: its moderation routes refuse.
let moderationRefused = false
const sidecarCalls: { auth: string | null, body: any }[] = []

// A stand-in sidecar: its discovery index answers with one account on each protocol and one it should not keep.
const sidecar = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname.startsWith('/internal/labels/')) return Response.json({ subjects: [], labelers: [] })
    const body = await request.json().catch(() => null) as any
    sidecarCalls.push({ auth: request.headers.get('authorization'), body })
    if (new URL(request.url).pathname !== '/internal/discovery/suggestions') return Response.json({}, { status: 404 })
    return Response.json({ accounts: [
      { protocol: 'ap', actorUri: 'https://a.example/users/x', handle: '@x@a.example', displayName: 'X', reason: 'featured_tag', tags: ['art'] },
      { protocol: 'ap', actorUri: 'http://insecure.example/users/y', reason: 'popular' },
      { protocol: 'at', did: 'did:plc:abc123', handle: 'z.bsky.social', displayName: 'Z', reason: 'posts_tag', tags: ['music'] },
    ] })
  },
}) : null
if (sidecar) {
  process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = `sidecar-${run}`
}

// A stand-in Pod provider: its email verification and moderation settings routes.
const pod = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null) as any
    calls.push({ auth: request.headers.get('authorization'), method: request.method, path: url.pathname, body })
    const json = (value: unknown, status = 200) => Response.json(value, { status })
    if (moderationRefused && url.pathname.startsWith('/api/dashboard/apps/moderation/')) {
      return json({ name: 'MoleculerError', message: 'Forbidden', code: 403, type: 'APP_CONSENT_REQUIRED' }, 403)
    }
    switch (`${request.method} ${url.pathname}`) {
      case 'GET /api/email-verification/status':
        return json({ email: 'a***@example.com', verified, verifiedAt: verified ? '2026-12-19T00:00:00.000Z' : null })
      case 'POST /api/email-verification/send':
        return json({ sent: true, email: 'a***@example.com', verified: false, verifiedAt: null, expiresInSec: 900 })
      case 'POST /api/email-verification/confirm':
        if (body?.code !== '123456') return json({ name: 'MoleculerError', type: 'EMAIL_VERIFICATION_CODE_WRONG', code: 400 }, 400)
        verified = true
        return json({ email: 'a***@example.com', verified: true, verifiedAt: '2026-12-19T00:00:00.000Z' })
      case 'GET /api/dashboard/apps/moderation/preferences':
        return json({ data: podSettings.preferences })
      case 'GET /api/dashboard/apps/moderation/filters':
        return json({ data: podSettings.filters })
      case 'GET /api/dashboard/apps/moderation/blocks':
        return json({ data: [] })
      case 'GET /api/dashboard/apps/moderation/mutes':
        return json({ data: podSettings.mutes })
      case 'POST /api/dashboard/apps/moderation/preferences':
        podSettings.preferences.push({ '@id': `${url.origin}/settings/p${podSettings.preferences.length}`, ...body.data })
        return json({ data: body.data })
      case 'POST /api/dashboard/apps/moderation/filters':
        podSettings.filters.push({ '@id': `${url.origin}/settings/f${podSettings.filters.length}`, ...body.data })
        return json({ data: body.data })
      case 'POST /api/dashboard/hashtags/follows/import':
        if (importFails) return json({ name: 'MoleculerError', code: 503 }, 503)
        followedTags.push(...body.data.tags)
        return json({ data: { canonicalAccountId: `${url.origin}/${names[0]}`, added: body.data.tags.length, total: followedTags.length } })
      case 'PUT /api/dashboard/apps/moderation/preferences': {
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

const names = [`new-${run}`]
afterAll(async () => {
  pod?.stop(true)
  sidecar?.stop(true)
  if (!enabled) return
  const ids = (await db.select({ id: users.id }).from(users).where(inArray(users.name, names))).map(row => row.id)
  if (ids.length) {
    await db.delete(onboardingPreferences).where(inArray(onboardingPreferences.userId, ids))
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

  expect((await request('GET', '/onboarding')).status).toBe(401)
  expect(await (await request('GET', '/onboarding', me.token)).json()).toEqual({
    email: { email: 'a***@example.com', verified: false, verifiedAt: null },
    preferences: null,
    // This stand-in Pod has no labels route.
    safety: null,
  })

  // Email: the code goes through to the account's own provider, with the account's own Pod session.
  expect((await request('POST', '/onboarding/email/send', me.token)).status).toBe(200)
  const wrong = await request('POST', '/onboarding/email/confirm', me.token, { code: '000000' })
  expect(wrong.status).toBe(400)
  expect((await wrong.json() as any).error.code).toBe('CODE_WRONG')
  expect(await (await request('POST', '/onboarding/email/confirm', me.token, { code: '123456' })).json()).toMatchObject({ verified: true })
  expect(calls.filter(call => call.path.startsWith('/api/email-verification')).every(call => call.auth === `Bearer pod-token-new-${run}`)).toBe(true)

  // The interests are open before sign-up, each with its hashtags.
  const catalog = await (await request('GET', '/onboarding/interests')).json() as any
  expect(catalog.interests.find((interest: any) => interest.id === 'ai')).toMatchObject({ label: 'AI', tags: expect.arrayContaining(['ai', 'artificialintelligence']) })
  expect((await request('PUT', '/onboarding/preferences', me.token, { interests: ['Open Source'] })).status).toBe(400)

  // Saving interests follows their hashtags on the Pod once; a dropped interest leaves its tags followed.
  // Without the person's yes, no hashtag is followed.
  expect(await (await request('PUT', '/onboarding/preferences', me.token, { interests: ['wwe'] })).json()).toMatchObject({ interests: ['wwe'], hashtagsFollowed: null })
  expect(followedTags).toEqual([])
  // A follow the Pod didn't take is tried again on the next save with the yes, as is a yes given later.
  importFails = true
  expect(await (await request('PUT', '/onboarding/preferences', me.token, { interests: ['wwe'], followInterestHashtags: true })).json()).toMatchObject({ hashtagsFollowed: false })
  importFails = false
  expect(await (await request('PUT', '/onboarding/preferences', me.token, { interests: ['wwe'], followInterestHashtags: true })).json()).toMatchObject({ hashtagsFollowed: true })
  expect(followedTags).toEqual(expect.arrayContaining(['wwe']))
  followedTags.length = 0
  const saved = await request('PUT', '/onboarding/preferences', me.token, { interests: ['music', 'MUSIC', 'tech'], language: 'es', regions: ['europe'], followInterestHashtags: true })
  expect(await saved.json()).toMatchObject({ interests: ['music', 'tech'], language: 'es', regions: ['europe'], completedAt: null, hashtagsFollowed: true })
  expect(followedTags).toEqual(expect.arrayContaining(['music', 'nowplaying', 'tech', 'technology']))
  const followedOnce = followedTags.length
  expect(await (await request('PUT', '/onboarding/preferences', me.token, { interests: ['art', 'music'], contentWarnings: 'expanded', followInterestHashtags: true })).json())
    .toMatchObject({ interests: ['art', 'music'], language: 'en', contentWarnings: 'expanded', hashtagsFollowed: true })
  expect(followedTags.slice(followedOnce)).toEqual(expect.arrayContaining(['art', 'mastoart']))
  expect(followedTags.slice(followedOnce)).not.toContain('music')
  expect(calls.find(call => call.path === '/api/dashboard/hashtags/follows/import')?.body).toMatchObject({ data: { options: { notify: false } } })
  expect((await request('PUT', '/onboarding/preferences', me.token, { regions: ['mars'] })).status).toBe(400)

  // Safety lands in the Pod's moderation settings; repeating it changes nothing twice.
  podSettings.filters.push({ '@id': 'f-existing', pattern: 'crypto' })
  expect(await (await request('PUT', '/onboarding/safety', me.token, { sensitiveMedia: 'hide', keywordFilters: ['Crypto', 'Spoilers'] })).json())
    .toEqual({ sensitiveMedia: 'hide', keywordFiltersAdded: ['Spoilers'] })
  expect(await (await request('PUT', '/onboarding/safety', me.token, { sensitiveMedia: 'show', keywordFilters: ['Spoilers'] })).json())
    .toEqual({ sensitiveMedia: 'show', keywordFiltersAdded: [] })
  expect(podSettings.preferences).toEqual([expect.objectContaining({ category: 'sensitive-media-display', value: 'off' })])
  expect(podSettings.filters.map(filter => filter.pattern)).toEqual(['crypto', 'Spoilers'])

  // Without the account's approval of Memory's moderation access, the app is told that, not that the session ended.
  moderationRefused = true
  const refused = await request('PUT', '/onboarding/safety', me.token, { sensitiveMedia: 'hide', keywordFilters: ['Later'] })
  expect(refused.status).toBe(403)
  expect(await refused.json()).toMatchObject({
    error: { code: 'MODERATION_ACCESS_REQUIRED', details: { sensitiveMediaSaved: false, keywordFiltersAdded: [] } },
  })
  moderationRefused = false

  // Suggestions: from the sidecar, sent only the interests' hashtags, one entry per account, unsafe entries dropped.
  const suggested = await (await request('GET', '/onboarding/suggestions', me.token)).json() as any
  expect(suggested.accounts.map((a: any) => a.actorUri ?? a.did)).toEqual(['https://a.example/users/x', 'did:plc:abc123'])
  expect(suggested.accounts[1]).toMatchObject({ protocol: 'at', actorUri: null, handle: 'z.bsky.social' })
  expect(sidecarCalls.at(-1)).toMatchObject({ auth: `Bearer sidecar-${run}`, body: { tags: expect.arrayContaining(['art', 'music']), limit: 30 } })
  expect(Object.keys(sidecarCalls.at(-1)!.body).sort()).toEqual(['limit', 'tags'])
  // Someone they muted already isn't suggested.
  podSettings.mutes.push({ subjectCanonicalId: 'did:plc:abc123', subjectProtocol: 'atproto' })
  expect((await (await request('GET', '/onboarding/suggestions', me.token)).json() as any).accounts.map((a: any) => a.actorUri ?? a.did)).toEqual(['https://a.example/users/x'])
  expect((await request('GET', '/onboarding/suggestions?interests=nope', me.token)).status).toBe(400)

  expect(await (await request('POST', '/onboarding/complete', me.token)).json()).toMatchObject({ interests: ['art', 'music'], completedAt: expect.any(String) })
})
