import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import Elysia from 'elysia'
import { db } from '../db/client'
import setupPlugin from './setup'
import { signedInGuard } from './elysiaCompat'
import { getTokenObject } from '../services/jwt'
import { signInFromHeaders } from '../services/session'
import User from '../decorater/User'
import { users } from '../db/schema'

type DbLike = Record<string, unknown>

// An empty users lookup, so signing in needs no database.
function emptyQuery() {
  const chain: Record<string, unknown> = {
    from: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    limit: () => chain,
    then: (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve)
  }
  return chain
}

const guardedModule = new Elysia({ name: 'test-guarded' })
  .use(setupPlugin)
  .get('/open', ({ user, status }: any) => ({ userId: user.userId, statusType: typeof status }))
  .guard(signedInGuard)
  .get('/private', ({ user }: any) => ({ userId: user.userId }))

const laterModule = new Elysia({ name: 'test-later' })
  .use(setupPlugin)
  .get('/webhook', () => ({ reached: true }))

// Mirrors index.ts: optional sign-in for every route, guards inside modules.
function createApp() {
  return new Elysia({ aot: false })
    .use(setupPlugin)
    .onBeforeHandle(async ({ headers, jwt, user }: any) => {
      await signInFromHeaders(headers, jwt, user)
    })
    .get('/token', ({ jwt }: any) => {
      const user = new User()
      user.userId = 42
      user.userName = 'alice'
      return jwt.sign(getTokenObject(user))
    })
    .use(guardedModule)
    .use(laterModule)
}

const request = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, { headers })

describe('setupPlugin sessions and guard', () => {
  let originalSelect: unknown

  beforeEach(() => {
    originalSelect = (db as unknown as DbLike).select
    ;(db as unknown as DbLike).select = () => emptyQuery()
  })

  afterEach(() => {
    ;(db as unknown as DbLike).select = originalSelect
  })

  it('rejects a guarded route without a token, as a JSON 401', async () => {
    const response = await createApp().handle(request('/private'))
    expect(response.status).toBe(401)
    expect((await response.json()).error.code).toBe('UNAUTHORIZED')
  })

  it('signs in a guarded route with a Bearer token', async () => {
    const app = createApp()
    const token = await (await app.handle(request('/token'))).text()
    const response = await app.handle(request('/private', { authorization: `Bearer ${token}` }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ userId: 42 })
  })

  it('still accepts the legacy auth header', async () => {
    const app = createApp()
    const token = await (await app.handle(request('/token'))).text()
    const response = await app.handle(request('/private', { auth: token }))
    expect(await response.json()).toEqual({ userId: 42 })
  })

  it('does not carry a signed-in user into the next anonymous request', async () => {
    const app = createApp()
    const token = await (await app.handle(request('/token'))).text()
    await app.handle(request('/private', { authorization: `Bearer ${token}` }))

    expect(await (await app.handle(request('/open'))).json()).toMatchObject({ userId: 0 })
    expect((await app.handle(request('/private'))).status).toBe(401)
  })

  it('rejects a token signed with another secret', async () => {
    const forged = await new Elysia()
      .use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: 'not-the-secret' }))
      .get('/t', ({ jwt }: any) => jwt.sign({ user: JSON.stringify({ userId: 42 }), sessionVersion: 2 }))
      .handle(request('/t'))
      .then(r => r.text())
    expect((await createApp().handle(request('/private', { authorization: `Bearer ${forged}` }))).status).toBe(401)
  })

  it('gives module routes the status helper', async () => {
    const response = await createApp().handle(request('/open'))
    expect((await response.json()).statusType).toBe('function')
  })

  it('does not guard routes in modules registered after a guarded one', async () => {
    const response = await createApp().handle(request('/webhook'))
    expect(response.status).toBe(200)
  })
})

describe('requireRole', () => {
  let originalSelect: unknown
  let storedRole: string | null = 'user'

  // Answers the users lookup with the stored role; every other lookup (revoked sessions,
  // the Pod token) finds nothing.
  // The one row, in the shape of either query: the role's, and the signed-in user's with the Pod sign-in.
  function account(role: string) {
    const row = { webId: 'https://pod.example/alice', role }
    return { ...row, dbUser: { id: 42, name: 'alice', providerEndpoint: 'https://pod.example', podToken: null, ...row }, session: null }
  }

  function roleQuery() {
    let table: unknown
    const chain: Record<string, unknown> = {
      from: (from: unknown) => { table = from; return chain },
      leftJoin: () => chain,
      where: () => chain,
      limit: () => chain,
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(
        table === users && storedRole !== null ? [account(storedRole)] : [],
      ).then(resolve),
    }
    return chain
  }

  const adminModule = new Elysia({ name: 'test-admin' })
    .use(setupPlugin)
    .get('/staff', ({ user }: any) => ({ userId: user.userId }), { requireRole: 'moderator' })
    .get('/admin', ({ user }: any) => ({ userId: user.userId }), { requireRole: 'admin' })

  const app = () => new Elysia({ aot: false })
    .use(setupPlugin)
    .get('/token', ({ jwt }: any) => {
      const user = new User()
      user.userId = 42
      user.userName = 'alice'
      user.webId = 'https://pod.example/alice'
      return jwt.sign(getTokenObject(user))
    })
    .use(adminModule)

  beforeEach(() => {
    originalSelect = (db as unknown as DbLike).select
    ;(db as unknown as DbLike).select = () => roleQuery()
  })

  afterEach(() => {
    ;(db as unknown as DbLike).select = originalSelect
    delete process.env.MEMORY_ADMIN_WEBIDS
  })

  async function get(path: string, role: string | null) {
    storedRole = role
    const instance = app()
    const token = await (await instance.handle(request('/token'))).text()
    return instance.handle(request(path, { authorization: `Bearer ${token}` }))
  }

  it('needs a session', async () => {
    const response = await app().handle(request('/admin'))
    expect(response.status).toBe(401)
    expect((await response.json()).error.code).toBe('UNAUTHORIZED')
  })

  it('refuses a plain user, and an account that no longer exists, with a JSON 403', async () => {
    for (const role of ['user', null]) {
      const response = await get('/admin', role)
      expect(response.status).toBe(403)
      expect((await response.json()).error.code).toBe('FORBIDDEN')
    }
  })

  it('lets a moderator into staff routes but not admin ones', async () => {
    expect((await get('/staff', 'moderator')).status).toBe(200)
    expect((await get('/admin', 'moderator')).status).toBe(403)
  })

  it('lets an admin in, and a WebID listed in MEMORY_ADMIN_WEBIDS', async () => {
    expect(await (await get('/admin', 'admin')).json()).toEqual({ userId: 42 })
    process.env.MEMORY_ADMIN_WEBIDS = 'https://pod.example/alice'
    expect((await get('/admin', 'user')).status).toBe(200)
  })
})
