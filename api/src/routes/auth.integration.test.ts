import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { HTTPError } from 'ky'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { revokedSessions, users } from '../db/schema'
import { atIdentities } from '../db/atBridgeSchema'
import ActivityPod from '../services/ActivityPod'
import authRoutes from './auth'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const run = crypto.randomUUID().slice(0, 8)
const originalSignIn = ActivityPod.signIn
const originalSignup = ActivityPod.signup

// A stand-in pod serving the actor document; alsoKnownAs is set once the DID "exists".
let did: string | null = null
const pod = enabled
  ? Bun.serve({
    port: 0,
    fetch: request => Response.json({
      id: request.url,
      type: 'Person',
      ...(did ? { alsoKnownAs: [`at://${did}`] } : {}),
    }),
  })
  : null
const webId = () => `http://127.0.0.1:${pod!.port}/auth-${run}`

const app = new Elysia({ aot: false })
  .use(authRoutes)
  .use(setupPlugin)
  .get('/me', ({ user }: any) => ({ id: user.userId, did: user.atprotoDid }), { isSignedIn: true })

const post = (path: string, body: unknown, token?: string) => app.handle(new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
}))
const me = (token: string) => app.handle(new Request('http://localhost/me', { headers: { authorization: `Bearer ${token}` } }))
const signIn = () => post('/signin', { username: `auth-${run}`, password: 'secret-password', providerEndpoint: 'http://localhost:3000' })

afterAll(async () => {
  ActivityPod.signIn = originalSignIn
  ActivityPod.signup = originalSignup
  pod?.stop(true)
  if (!enabled) return
  await db.delete(atIdentities).where(eq(atIdentities.did, `did:plc:auth${run}`))
  await db.delete(users).where(eq(users.name, `auth-${run}`))
})

test.skipIf(!enabled)('sessions expire, logout ends only its own session, and the DID is linked once it appears', async () => {
  ActivityPod.signIn = async () => ({ token: 'pod-token', webId: webId(), newUser: false })

  // Sign in before the DID exists: the session works, with no DID yet.
  const first = await signIn()
  expect(first.status).toBe(200)
  const session = await first.json() as { token: string, expiresAt: string, user: { id: number, atprotoDid: string | null } }
  expect(session.user.atprotoDid).toBeNull()
  const ttl = Date.parse(session.expiresAt) - Date.now()
  expect(ttl).toBeGreaterThan(29 * 86_400_000)
  expect(ttl).toBeLessThanOrEqual(30 * 86_400_000)

  // The DID appears; the next signed-in request links it in the background.
  did = `did:plc:auth${run}`
  expect((await me(session.token)).status).toBe(200)
  let linked: string | null = null
  for (let i = 0; i < 50 && !linked; i++) {
    await Bun.sleep(50)
    const [row] = await db.select().from(users).where(eq(users.id, session.user.id))
    linked = row?.atprotoDid ?? null
  }
  expect(linked).toBe(did)
  expect(await (await me(session.token)).json()).toEqual({ id: session.user.id, did })
  // The client's copy of the user from sign-in still has no DID; GET /session gives the account as it is now.
  const current = await app.handle(new Request('http://localhost/session', { headers: { authorization: `Bearer ${session.token}` } }))
  expect(current.status).toBe(200)
  expect(current.headers.get('cache-control')).toBe('no-store')
  const body = await current.json() as { user: { id: number, atprotoDid: string | null } & Record<string, unknown> }
  expect(body.user.id).toBe(session.user.id)
  expect(body.user.atprotoDid).toBe(did)
  expect(body.user).not.toHaveProperty('podToken')
  expect((await app.handle(new Request('http://localhost/session'))).status).toBe(401)

  // A second session, then logging out the first: only the first stops working.
  const second = (await (await signIn()).json() as { token: string }).token
  expect((await post('/logout', {}, session.token)).status).toBe(200)
  expect((await me(session.token)).status).toBe(401)
  expect((await app.handle(new Request('http://localhost/session', { headers: { authorization: `Bearer ${session.token}` } }))).status).toBe(401)
  expect((await post('/logout', {}, session.token)).status).toBe(401)
  expect((await me(second)).status).toBe(200)
  const revoked = await db.select().from(revokedSessions)
  expect(revoked.every(row => row.expiresAt.getTime() > Date.now())).toBe(true)
})

test.skipIf(!enabled)('GET /session links the DID from the account\'s own Pod when the WebID profile names none', async () => {
  const podDid = `did:plc:pod${run}`
  let asked = 0
  // A Pod whose WebID lists no DID, and whose Chat API says which identity the account has. Sign-in only takes
  // the providers Memory knows, so it stands in for the local one.
  const provider = Bun.serve({
    port: 3000,
    fetch: request => {
      const url = new URL(request.url)
      if (url.pathname === '/api/chat/identity') {
        asked += 1
        if (request.headers.get('authorization') !== 'Bearer pod-token') return new Response(null, { status: 401 })
        return Response.json({ did: podDid, handle: `pod-${run}.example.com` })
      }
      return Response.json({ id: request.url, type: 'Person' })
    },
  })
  const name = `podid-${run}`
  try {
    ActivityPod.signIn = async () => ({ token: 'pod-token', webId: `http://127.0.0.1:${provider.port}/${name}`, newUser: false })
    const signin = await post('/signin', { username: name, password: 'secret-password', providerEndpoint: 'http://localhost:3000' })
    expect(signin.status).toBe(200)
    const { token } = await signin.json() as { token: string }
    const current = await app.handle(new Request('http://localhost/session', { headers: { authorization: `Bearer ${token}` } }))
    expect(current.status).toBe(200)
    const body = await current.json() as { user: { atprotoDid: string | null, atprotoHandle: string | null } }
    expect(body.user.atprotoDid).toBe(podDid)
    expect(body.user.atprotoHandle).toBe(`pod-${run}.example.com`)
    expect(asked).toBeGreaterThan(0)
  } finally {
    provider.stop(true)
    await db.delete(atIdentities).where(eq(atIdentities.did, podDid))
    await db.delete(users).where(eq(users.name, name))
  }
})

test.skipIf(!enabled)('pod provider failures come back as clear client errors', async () => {
  const providerError = (status: number, message: string) => new HTTPError(
    Response.json({ message }, { status }),
    new Request('http://localhost:3000/auth', { method: 'POST' }),
    {} as any,
  )
  ActivityPod.signup = async () => { throw providerError(500, 'username.already.exists') }
  const taken = await post('/signup', { username: 'taken', password: 'secret-password', email: 'a@example.test', providerEndpoint: 'http://localhost:3000' })
  expect(taken.status).toBe(409)
  expect(await taken.json()).toEqual({ error: { code: 'USERNAME_TAKEN', message: 'That username is already taken' } })

  ActivityPod.signIn = async () => { throw providerError(403, 'Forbidden') }
  const wrong = await signIn()
  expect(wrong.status).toBe(401)
  expect(((await wrong.json()) as any).error.code).toBe('INVALID_CREDENTIALS')

  const short = await post('/signup', { username: 'shorty', password: 'short', email: 's@example.test', providerEndpoint: 'http://localhost:3000' })
  expect(short.status).toBe(422)
})
