import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { db } from '../db/client'
import { podSessions, users } from '../db/schema'
import { decryptPodTokenForUser, toPublicUser } from './PodTokenService'
import { podKy, podRequest } from './podRequest'
import { forgetPodSessions, newDpopKey, readDpopKey, storePodSignIn } from './podSession'
import { decryptToken, encryptToken } from './TokenVault'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const name = `ps-${crypto.randomUUID().slice(0, 8)}`
const CLIENT = 'https://memory.example/activitypods/app'

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const now = () => Math.floor(Date.now() / 1000)
const thumbprintOf = (proof: string | null) => {
  if (!proof) return null
  const { jwk } = JSON.parse(Buffer.from(proof.split('.')[0], 'base64url').toString()) as { jwk: Record<string, string> }
  return new Bun.CryptoHasher('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url')
}

// A stand-in Pod: it issues tokens tied to the key that asked, and takes only the last one it issued.
let issued = 0
let accepted = new Set<string>()
let refreshes: { token: string; jkt: string | null }[] = []
let refresh: (request: { refreshToken: string; jkt: string | null }) => Response | Promise<Response>
let issuer = ''
let unavailable = false
const idToken = (jkt: string | null, claims: object = {}) => `${part({ alg: 'RS256' })}.${part({
  jti: String(++issued), webid: `${issuer}/${name}`, azp: CLIENT, iat: now(), exp: now() + 3600, ...(jkt ? { cnf: { jkt } } : {}), ...claims,
})}.c2ln`
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/token') {
      const form = new URLSearchParams(await request.text())
      const jkt = thumbprintOf(request.headers.get('dpop'))
      if (form.get('grant_type') !== 'refresh_token' || form.get('client_id') !== CLIENT) return Response.json({ error: 'invalid_request' }, { status: 400 })
      refreshes.push({ token: form.get('refresh_token')!, jkt })
      return refresh({ refreshToken: form.get('refresh_token')!, jkt })
    }
    if (unavailable) return new Response(null, { status: 503 })
    const token = request.headers.get('authorization')?.slice(7) ?? ''
    return new Response(await request.text(), { status: accepted.has(token) ? 200 : 401 })
  },
})
issuer = pod.url.origin

/** The Pod renews: a new token, and a new refresh token in place of the one used. */
const renews = ({ jkt }: { jkt: string | null }) => {
  const token = idToken(jkt)
  accepted = new Set([token])
  return Response.json({ id_token: token, refresh_token: `refresh-${issued}` })
}

let userId = 0
async function signIn(claims: object, refreshToken: string | null = 'refresh-0') {
  const dpopKey = newDpopKey()
  const token = idToken(readDpopKey(dpopKey).thumbprint, claims)
  accepted = new Set([token])
  await db.update(users).set({ podToken: encryptToken(token) }).where(eq(users.id, userId))
  await storePodSignIn(db, userId, { refreshToken, dpopKey, clientId: CLIENT, tokenEndpoint: `${issuer}/token` })
  return token
}
const load = async () => (await db.select().from(users).where(eq(users.id, userId)))[0]
const stored = async () => (await db.select().from(podSessions).where(eq(podSessions.userId, userId)))[0]
const ask = (token: string, init: RequestInit = {}) =>
  podRequest(`${issuer}/${name}/outbox`, { method: 'POST', body: 'a like', ...init, headers: { Authorization: `Bearer ${token}` } })

beforeAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  const [row] = await db.insert(users)
    .values({ name, email: `${name}@test.invalid`, webId: `${issuer}/${name}`, providerEndpoint: issuer }).returning()
  userId = row.id
})
afterEach(() => {
  forgetPodSessions()
  refreshes = []
  refresh = renews
})
afterAll(async () => {
  pod.stop(true)
  if (process.env.MEMORY_REPOST_DB_TEST === 'true') await db.delete(users).where(eq(users.name, name))
})
refresh = renews

integration('a token about to end is renewed once, whoever asks, and stored with the new refresh token', async () => {
  await signIn({ iat: now() - 3595, exp: now() + 5 })
  const token = (await decryptPodTokenForUser(await load()))!
  const answers = await Promise.all([ask(token), ask(token), ask(token)])
  expect(answers.map(answer => answer.status)).toEqual([200, 200, 200])
  const session = await stored()
  expect(refreshes).toEqual([{ token: 'refresh-0', jkt: readDpopKey(decryptToken(session.dpopKey)!).thumbprint }])
  expect(accepted.has(decryptToken((await load()).podToken)!)).toBe(true)
  expect(decryptToken(session.refreshToken)).toBe(`refresh-${issued}`)
  expect(session.renewingUntil).toBeNull()
  // A request that still holds the old token goes out with the new one.
  expect((await ask(token)).status).toBe(200)
  expect(refreshes).toHaveLength(1)
})

integration('a long-lasting token is renewed behind the scenes once it is an hour old, and not before', async () => {
  const year = 365 * 86_400
  await signIn({ iat: now() - 3000, exp: now() + year })
  expect((await ask((await decryptPodTokenForUser(await load()))!)).status).toBe(200)
  expect(refreshes).toHaveLength(0)

  const before = await signIn({ iat: now() - 3700, exp: now() + year })
  let answerNow = () => {}
  refresh = async request => {
    await new Promise<void>(resolve => { answerNow = resolve })
    const answer = renews(request)
    accepted.add(before)
    return answer
  }
  const token = (await decryptPodTokenForUser(await load()))!
  // The request does not wait for the renewal.
  expect((await ask(token)).status).toBe(200)
  while (refreshes.length === 0) await Bun.sleep(5)
  expect(decryptToken((await load()).podToken)).toBe(before)
  answerNow()
  while (decryptToken((await load()).podToken) === before) await Bun.sleep(5)
  expect((await ask(token)).status).toBe(200)
  expect(refreshes).toHaveLength(1)
})

integration('a 401 brings one renewal and one more try, with the same body', async () => {
  await signIn({ iat: now() - 600 })
  accepted = new Set()
  const token = (await decryptPodTokenForUser(await load()))!
  const answer = await ask(token)
  expect(answer.status).toBe(200)
  expect(await answer.text()).toBe('a like')
  // A Pod that refuses the new one too is not asked for another each time.
  accepted = new Set()
  expect((await ask(token)).status).toBe(401)
  expect((await ask(token)).status).toBe(401)
  expect(refreshes).toHaveLength(1)
})

integration('a refused request made with ky is tried again whole too', async () => {
  await signIn({ iat: now() - 600 })
  accepted = new Set()
  const token = (await decryptPodTokenForUser(await load()))!
  const answer = await podKy.post(`${issuer}/${name}/outbox`, { json: { type: 'Like' }, headers: { Authorization: `Bearer ${token}` }, retry: 0 }).json()
  expect(answer).toEqual({ type: 'Like' })
  expect(refreshes).toHaveLength(1)
})

integration('a streamed upload that is refused is not sent twice', async () => {
  await signIn({ iat: now() - 600 })
  accepted = new Set()
  const token = (await decryptPodTokenForUser(await load()))!
  expect((await ask(token, { body: new Blob(['a picture']).stream() })).status).toBe(401)
  expect(refreshes).toHaveLength(0)
})

integration('while another server renews it, this one waits and uses what that one stored', async () => {
  await signIn({ iat: now() - 3595, exp: now() + 5 })
  const token = (await decryptPodTokenForUser(await load()))!
  await db.update(podSessions).set({ renewingUntil: new Date(Date.now() + 10_000) }).where(eq(podSessions.userId, userId))
  const asked = ask(token)
  await Bun.sleep(300)
  const theirs = idToken(readDpopKey(decryptToken((await stored()).dpopKey)!).thumbprint)
  accepted = new Set([theirs])
  await db.update(users).set({ podToken: encryptToken(theirs) }).where(eq(users.id, userId))
  expect((await asked).status).toBe(200)
  expect(refreshes).toHaveLength(0)
})

integration('signing in again during a renewal keeps the new sign-in', async () => {
  await signIn({ iat: now() - 3595, exp: now() + 5 })
  const token = (await decryptPodTokenForUser(await load()))!
  let latest = ''
  refresh = async request => {
    const answer = renews(request)
    latest = await signIn({}, 'refresh-new')
    return answer
  }
  expect((await ask(token)).status).toBe(200)
  expect(decryptToken((await load()).podToken)).toBe(latest)
  expect(decryptToken((await stored()).refreshToken)).toBe('refresh-new')
})

integration('a sign-in the Pod ended is not renewed again; a Pod that is away is asked later', async () => {
  await signIn({ iat: now() - 3595, exp: now() + 5 })
  let token = (await decryptPodTokenForUser(await load()))!
  refresh = () => new Response(null, { status: 503 })
  expect((await ask(token)).status).toBe(200)
  expect((await ask(token)).status).toBe(200)
  expect(refreshes).toHaveLength(1)
  expect(await stored()).toMatchObject({ renewingUntil: null })
  expect(decryptToken((await stored()).refreshToken)).toBe('refresh-0')

  forgetPodSessions()
  token = (await decryptPodTokenForUser(await load()))!
  refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
  expect((await ask(token)).status).toBe(200)
  expect((await ask(token)).status).toBe(200)
  expect(refreshes).toHaveLength(2)
  expect((await stored()).refreshToken).toBeNull()
  expect(decryptToken((await load()).podToken)).toBe(token)
})

integration('a renewal that answers for another account is not used', async () => {
  const before = await signIn({ iat: now() - 3595, exp: now() + 5 })
  const token = (await decryptPodTokenForUser(await load()))!
  refresh = ({ jkt }) => Response.json({ id_token: idToken(jkt, { webid: `${issuer}/someone-else` }), refresh_token: 'theirs' })
  await ask(token)
  expect(decryptToken((await load()).podToken)).toBe(before)
  expect((await stored()).refreshToken).toBeNull()
})

integration('a provider that refuses the proof is asked without one', async () => {
  await signIn({ iat: now() - 3595, exp: now() + 5 })
  const token = (await decryptPodTokenForUser(await load()))!
  refresh = request => request.jkt ? Response.json({ error: 'invalid_dpop_proof' }, { status: 400 }) : renews(request)
  expect((await ask(token)).status).toBe(200)
  expect(refreshes.map(({ jkt }) => jkt === null)).toEqual([false, true])
})

integration('a refresh token tied to the key outlasts a Pod that cannot check proofs for a while', async () => {
  await signIn({ iat: now() - 3595, exp: now() + 5 })
  let token = (await decryptPodTokenForUser(await load()))!
  refresh = ({ jkt }) => Response.json({ error: jkt ? 'invalid_dpop_proof' : 'invalid_grant' }, { status: 400 })
  expect((await ask(token)).status).toBe(200)
  expect(decryptToken((await stored()).refreshToken)).toBe('refresh-0')
  forgetPodSessions()
  token = (await decryptPodTokenForUser(await load()))!
  refresh = renews
  expect((await ask(token)).status).toBe(200)
  expect(decryptToken((await stored()).refreshToken)).toBe(`refresh-${issued}`)
})

integration('a Pod in an outage (503) keeps the sign-in, and is not asked for a renewal over it', async () => {
  await signIn({ iat: now() - 3595, exp: now() + 5 })
  const token = (await decryptPodTokenForUser(await load()))!
  refresh = () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
  expect((await ask(token)).status).toBe(200)
  expect(refreshes).toHaveLength(1)
  expect(await stored()).toMatchObject({ renewingUntil: null })
  expect(decryptToken((await stored()).refreshToken)).toBe('refresh-0')
  // The Pod itself answering 503 to a request is no reason to renew.
  await signIn({ iat: now() - 600 })
  unavailable = true
  try {
    expect((await ask((await decryptPodTokenForUser(await load()))!)).status).toBe(503)
  } finally {
    unavailable = false
  }
  expect(refreshes).toHaveLength(1)
})

integration('a token that ended while the Pod could not renew it reads as a passing fault, not as signed out', async () => {
  await signIn({ iat: now() - 3700, exp: now() - 100 })
  accepted = new Set()
  let token = (await decryptPodTokenForUser(await load()))!
  // As the Pod answered when its Redis was full.
  refresh = () => Response.json({ error: 'server_error' }, { status: 500 })
  expect((await ask(token)).status).toBe(503)
  expect((await ask(token)).status).toBe(503)
  expect((await ask(token, { body: new Blob(['a picture']).stream() })).status).toBe(503)
  expect(refreshes).toHaveLength(1)
  expect(decryptToken((await stored()).refreshToken)).toBe('refresh-0')

  // A Pod that says the sign-in ended is believed.
  forgetPodSessions()
  token = (await decryptPodTokenForUser(await load()))!
  refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
  expect((await ask(token)).status).toBe(401)
  expect((await ask(token)).status).toBe(401)
  expect(refreshes).toHaveLength(2)
})

integration('a renewal that could not be stored at first is stored on the next try', async () => {
  await signIn({ iat: now() - 3595, exp: now() + 5 })
  const token = (await decryptPodTokenForUser(await load()))!
  const transaction = db.transaction
  let failures = 2
  db.transaction = ((...args: Parameters<typeof transaction>) =>
    failures-- > 0 ? Promise.reject(new Error('the database is away')) : transaction.apply(db, args)) as typeof transaction
  try {
    expect((await ask(token)).status).toBe(200)
  } finally {
    db.transaction = transaction
  }
  expect(failures).toBe(-1)
  expect(refreshes).toHaveLength(1)
  expect(decryptToken((await stored()).refreshToken)).toBe(`refresh-${issued}`)
  expect(accepted.has(decryptToken((await load()).podToken)!)).toBe(true)
})

integration('signing in at the Pod stores the key and refresh token, encrypted, and shows neither', async () => {
  // The one provider every deployment allows; nothing listens there, so its answers are given here.
  const provider = 'http://localhost:3000'
  const realFetch = globalThis.fetch
  const encryptionKey = process.env.MEMORY_TOKEN_ENCRYPTION_KEY
  process.env.MEMORY_TOKEN_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64url')
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.url === `${provider}/.well-known/openid-configuration`) return Response.json({ token_endpoint: `${provider}/token` })
    if (request.url !== `${provider}/token`) return new Response(null, { status: 404 })
    expect(new URLSearchParams(await request.text()).get('code_verifier')).toBe('verifier')
    return Response.json({ id_token: idToken(thumbprintOf(request.headers.get('dpop')), { webid: `${provider}/${name}` }), refresh_token: 'first-refresh' })
  }) as typeof fetch
  try {
    const { default: oidcAuthPlugin } = await import('../routes/oidcAuth')
    const response = await new Elysia({ aot: false }).use(oidcAuthPlugin).handle(new Request('http://localhost/oidc-auth/callback', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerEndpoint: provider, redirectUri: 'https://paper.example/cb', clientId: CLIENT, code: 'code', codeVerifier: 'verifier' }),
    }))
    const text = await response.text()
    expect([response.status, text.includes('first-refresh')]).toEqual([200, false])
    const [found] = await db.select().from(users).innerJoin(podSessions, eq(podSessions.userId, users.id)).where(eq(users.webId, `${provider}/${name}`))
    expect(found.pod_sessions).toMatchObject({ clientId: CLIENT, tokenEndpoint: `${provider}/token` })
    expect(decryptToken(found.pod_sessions.refreshToken)).toBe('first-refresh')
    expect(found.pod_sessions.refreshToken).not.toContain('first-refresh')
    expect(found.pod_sessions.dpopKey).toStartWith('enc:v1:')
    expect(Object.keys(toPublicUser(found.users)).sort()).toEqual(['atprotoDid', 'atprotoHandle', 'email', 'id', 'name', 'providerEndpoint', 'role', 'webId'])
  } finally {
    globalThis.fetch = realFetch
    if (encryptionKey === undefined) delete process.env.MEMORY_TOKEN_ENCRYPTION_KEY
  }
})

test('the Pod is asked for a sign-in that can be renewed', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => Response.json({ authorization_endpoint: 'http://localhost:3000/.oidc/auth/auth' })) as unknown as typeof fetch
  try {
    const { default: oidcAuthPlugin } = await import('../routes/oidcAuth')
    const app = new Elysia({ aot: false }).use(oidcAuthPlugin)
    const asked = async (signup?: boolean) => {
      const response = await app.handle(new Request('http://localhost/oidc-auth/callback', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerEndpoint: 'http://localhost:3000', redirectUri: 'https://paper.example/cb', state: 's', codeChallenge: 'c', signup }),
      }))
      const { searchParams } = new URL((await response.json() as { authorizationUrl: string }).authorizationUrl)
      return [searchParams.get('scope'), searchParams.get('prompt'), searchParams.get('is_signup')]
    }
    expect(await asked()).toEqual(['openid profile webid offline_access', 'consent', null])
    expect(await asked(true)).toEqual(['openid profile webid offline_access', 'login consent', 'true'])
  } finally {
    globalThis.fetch = realFetch
  }
})
