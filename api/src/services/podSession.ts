import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'
import { and, eq, isNull, lt, or } from 'drizzle-orm'
import { db } from '../db/client'
import { podSessions, users } from '../db/schema'
import { decryptToken, encryptToken } from './TokenVault'

/**
 * An account's sign-in at its Pod provider, kept on the server.
 *
 * users.pod_token holds the ID token the Pod accepts. pod_sessions holds what renews it: the refresh token, and the
 * account's DPoP key (RFC 9449), which only Memory has. The Pod ties the sign-in to that key (cnf.jkt), so a token
 * that leaks is of no use without it. Both are encrypted like the ID token and never leave the server.
 *
 * A provider that gives no refresh token, or ties the token to no key, works as before: the token is sent alone
 * until it ends, and the person signs in again.
 */

const REFRESH_TIMEOUT_MS = 10_000
/** A renewal belongs to one server at a time, for longer than its two tries can take. A server that stopped halfway loses it then. */
const LEASE_MS = 30_000
const WAIT_STEP_MS = 200
/** Renewed while a request waits, this close to the end; behind the scenes a little earlier. */
const RENEW_NOW_MS = 30_000
const RENEW_SOON_MS = 5 * 60_000
/**
 * A token that lasts much longer is renewed behind the scenes once it is this old: the refresh token beside it can end
 * well before it does, and stays good only while it is used.
 */
const RENEW_AGED_MS = 60 * 60_000
/** After a renewal that failed for a passing reason, the next is tried no sooner than this. */
const RETRY_AFTER_MS = 30_000
/** A Pod that refuses a token this new refuses it for another reason than its age. */
const FRESH_MS = 60_000
/** After a renewal brought by a 401, the next 401 brings another no sooner than this. */
const REFUSED_AGAIN_MS = 5 * 60_000
/** Between tries to store a renewal: the Pod may have replaced the refresh token, and using the old one again ends the sign-in. */
const SAVE_AGAIN_MS = [250, 1_000, 3_000]
const MAX_REMEMBERED = 10_000

export type DpopKey = { privateKey: KeyObject; jwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string }; thumbprint: string }

export type PodSession = {
  userId: number
  token: string
  /** Where the token may go: the account's own provider. */
  origins: ReadonlySet<string>
  /** Set only when the Pod tied this token to our key. */
  key: DpopKey | null
  renewable: boolean
  issuedAt: number | null
  expiresAt: number | null
}

type SessionRow = typeof podSessions.$inferSelect

export type PodSignIn = {
  refreshToken?: string | null
  /** The key the code was exchanged with, as newDpopKey made it. */
  dpopKey: string
  clientId: string
  tokenEndpoint: string
}

/** A new P-256 key, as the private JWK to store. */
export function newDpopKey(): string {
  return JSON.stringify(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' }))
}

export function readDpopKey(stored: string): DpopKey {
  const { x, y, d } = JSON.parse(stored) as { x: string; y: string; d: string }
  const jwk = { kty: 'EC', crv: 'P-256', x, y } as const
  return {
    privateKey: createPrivateKey({ key: { ...jwk, d }, format: 'jwk' }),
    jwk,
    // RFC 7638: the required members in this order.
    thumbprint: createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x, y })).digest('base64url'),
  }
}

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A DPoP proof for one request (RFC 9449, 4.2), with the hash of the token sent beside it, if any. */
export function dpopProof(key: DpopKey, method: string, url: string, token?: string): string {
  const target = new URL(url)
  const signed = `${part({ typ: 'dpop+jwt', alg: 'ES256', jwk: key.jwk })}.${part({
    jti: randomUUID(),
    htm: method.toUpperCase(),
    htu: target.origin + target.pathname,
    iat: Math.floor(Date.now() / 1000),
    ...(token ? { ath: createHash('sha256').update(token).digest('base64url') } : {}),
  })}`
  return `${signed}.${sign('sha256', new TextEncoder().encode(signed), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

/** The claims of a token that came straight from its issuer. Nothing here checks a signature. */
export function tokenClaims(token: string): Record<string, unknown> | null {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as unknown
    return claims && typeof claims === 'object' && !Array.isArray(claims) ? claims as Record<string, unknown> : null
  } catch {
    return null
  }
}

const milliseconds = (claim: unknown) => typeof claim === 'number' && Number.isFinite(claim) ? claim * 1000 : null

function originsOf(...urls: (string | null | undefined)[]): Set<string> {
  const origins = new Set<string>()
  for (const url of urls) {
    try {
      if (url) origins.add(new URL(url).origin)
    } catch { /* Not an address: nothing goes there. */ }
  }
  return origins
}

// ---------------------------------------------------------------------------
// The sessions in use on this server
// ---------------------------------------------------------------------------

// Only tokens read from Memory's own database are in here, so a token that someone made up can never stand for an
// account, whatever it says.
const accountOfToken = new Map<string, number>()
const sessions = new Map<number, PodSession>()

function keep<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as K)
}

type Account = { id: number; webId: string; providerEndpoint: string }

/** Notes an account's sign-in as just read from the database, for the requests that will carry it. */
export function rememberPodSession(account: Account, token: string, row: SessionRow | null | undefined): PodSession {
  const claims = tokenClaims(token)
  let key: DpopKey | null = null
  const bound = (claims?.cnf as { jkt?: unknown } | undefined)?.jkt
  if (row && typeof bound === 'string') {
    const known = sessions.get(account.id)?.key
    if (known?.thumbprint === bound) {
      key = known
    } else {
      const stored = decryptToken(row.dpopKey)
      const read = stored ? readDpopKey(stored) : null
      if (read?.thumbprint === bound) key = read
    }
  }
  const session: PodSession = {
    userId: account.id,
    token,
    origins: originsOf(account.providerEndpoint, account.webId),
    key,
    renewable: Boolean(row?.refreshToken),
    issuedAt: milliseconds(claims?.iat),
    expiresAt: milliseconds(claims?.exp),
  }
  keep(sessions, account.id, session)
  keep(accountOfToken, token, account.id)
  return session
}

/** The sign-in behind a token that Memory read from its database, for a request to `url`; null for any other. */
export function podSessionFor(token: string, url: string): PodSession | null {
  const userId = accountOfToken.get(token)
  const session = userId === undefined ? undefined : sessions.get(userId)
  if (!session) return null
  try {
    return session.origins.has(new URL(url).origin) ? session : null
  } catch {
    return null
  }
}

/** For tests only. */
export function forgetPodSessions() {
  sessions.clear()
  accountOfToken.clear()
  renewing.clear()
  notBefore.clear()
}

// ---------------------------------------------------------------------------
// Storing a sign-in
// ---------------------------------------------------------------------------

type Tx = Pick<typeof db, 'insert' | 'delete'>

/** Puts a new sign-in in place of the account's last one. In one transaction with the change of users.pod_token. */
export async function storePodSignIn(tx: Tx, userId: number, signIn: PodSignIn): Promise<void> {
  const values = {
    sessionId: randomUUID(),
    clientId: signIn.clientId,
    tokenEndpoint: signIn.tokenEndpoint,
    dpopKey: encryptToken(signIn.dpopKey)!,
    refreshToken: encryptToken(signIn.refreshToken),
    renewingUntil: null,
    updatedAt: new Date(),
  }
  await tx.insert(podSessions).values({ userId, ...values })
    .onConflictDoUpdate({ target: podSessions.userId, set: values })
}

/** A sign-in with no key or refresh token of its own (a password sign-in) ends what the last one left. */
export async function dropPodSignIn(tx: Tx, userId: number): Promise<void> {
  await tx.delete(podSessions).where(eq(podSessions.userId, userId))
}

// ---------------------------------------------------------------------------
// Renewing
// ---------------------------------------------------------------------------

const renewing = new Map<number, Promise<PodSession | null>>()
const notBefore = new Map<number, { failed?: number; refused?: number }>()

async function readStored(userId: number) {
  const [found] = await db
    .select({
      account: { id: users.id, webId: users.webId, providerEndpoint: users.providerEndpoint },
      podToken: users.podToken,
      row: podSessions,
    })
    .from(users).leftJoin(podSessions, eq(podSessions.userId, users.id))
    .where(eq(users.id, userId)).limit(1)
  const token = found ? decryptToken(found.podToken) : null
  return found && token ? { ...found, token } : null
}

/**
 * The session to send now: this one, or a renewed one when it is about to end. One that is only old is sent while it
 * is renewed. A renewal that can't be had leaves this one in use; the Pod has the last word on it.
 */
export async function currentPodSession(session: PodSession): Promise<PodSession> {
  if (!session.renewable || session.expiresAt === null) return session
  const left = session.expiresAt - Date.now()
  // A token made to last only minutes is not renewed on every request.
  const lifetime = session.expiresAt - (session.issuedAt ?? 0)
  const aged = session.issuedAt !== null && Date.now() - session.issuedAt > RENEW_AGED_MS
  if (left > Math.min(RENEW_SOON_MS, lifetime / 5) && !aged) return session
  const renewed = renew(session)
  if (left > Math.min(RENEW_NOW_MS, lifetime / 10)) {
    void renewed
    return session
  }
  return await renewed ?? session
}

/** A new session after the Pod answered 401 to this one, or null when there is none to be had. */
export async function renewRefusedPodSession(session: PodSession): Promise<PodSession | null> {
  const latest = sessions.get(session.userId)
  if (latest && latest.token !== session.token) return latest
  if (!session.renewable) return null
  if (session.issuedAt !== null && Date.now() - session.issuedAt < FRESH_MS) return null
  if ((notBefore.get(session.userId)?.refused ?? 0) > Date.now()) return null
  const renewed = await renew(session)
  // A renewal that failed for a passing reason has a pause of its own, and the next 401 may bring another after it.
  if (!renewed && renewalFailed(session)) return null
  // The Pod may refuse the new one too (the person changed their password, or a remote server's own 401 came through
  // the Pod's proxy): no renewal for each of those.
  keep(notBefore, session.userId, { ...notBefore.get(session.userId), refused: Date.now() + REFUSED_AGAIN_MS })
  return renewed
}

/**
 * Whether the account's last renewal just failed for a passing reason, such as a Pod that answered 500 or not at all.
 * The sign-in has not ended then, whatever the Pod says of the token that could not be renewed.
 */
export function renewalFailed(session: PodSession): boolean {
  const latest = sessions.get(session.userId)
  return Boolean(latest?.renewable) && (notBefore.get(session.userId)?.failed ?? 0) > Date.now()
}

/** One renewal at a time per account, on this server and, through the lease in the database, on all of them. */
function renew(session: PodSession): Promise<PodSession | null> {
  const { userId, token } = session
  const running = renewing.get(userId)
  if (running) return running
  if ((notBefore.get(userId)?.failed ?? 0) > Date.now()) return Promise.resolve(null)
  const started = renewOnce(userId, token)
    .catch((error: unknown) => {
      keep(notBefore, userId, { ...notBefore.get(userId), failed: Date.now() + RETRY_AFTER_MS })
      console.warn('[podSession] A Pod sign-in could not be renewed', { userId, error: error instanceof Error ? error.message : String(error) })
      return null
    })
    .finally(() => { renewing.delete(userId) })
  renewing.set(userId, started)
  return started
}

async function renewOnce(userId: number, staleToken: string): Promise<PodSession | null> {
  const giveUpAt = Date.now() + LEASE_MS
  for (;;) {
    const stored = await readStored(userId)
    if (!stored) return null
    // Another server renewed it, or the person signed in again.
    if (stored.token !== staleToken) return rememberPodSession(stored.account, stored.token, stored.row)
    if (!stored.row?.refreshToken) {
      rememberPodSession(stored.account, stored.token, stored.row)
      return null
    }
    const now = new Date()
    const [lease] = await db.update(podSessions)
      .set({ renewingUntil: new Date(now.getTime() + LEASE_MS) })
      .where(and(
        eq(podSessions.userId, userId),
        eq(podSessions.sessionId, stored.row.sessionId),
        // The refresh token as read: one that was used since must not be sent again.
        eq(podSessions.refreshToken, stored.row.refreshToken),
        or(isNull(podSessions.renewingUntil), lt(podSessions.renewingUntil, now)),
      ))
      .returning()
    if (lease) return renewLeased(stored.account, lease)
    if (Date.now() >= giveUpAt) throw new Error('Another server is still renewing it')
    await new Promise(resolve => setTimeout(resolve, WAIT_STEP_MS))
  }
}

async function renewLeased(account: Account, row: SessionRow): Promise<PodSession | null> {
  const mine = and(eq(podSessions.userId, account.id), eq(podSessions.sessionId, row.sessionId))
  let answer: Awaited<ReturnType<typeof askForToken>>
  try {
    answer = await askForToken(row)
  } catch (error) {
    await db.update(podSessions).set({ renewingUntil: null }).where(mine)
    throw error
  }
  const claims = answer.idToken ? tokenClaims(answer.idToken) : null
  const good = claims !== null && (claims.webid ?? claims.sub) === account.webId && claims.azp === row.clientId
  if (!good) {
    // The Pod ended the sign-in (or answered for someone else): its token may still have time left, but nothing renews it.
    await db.update(podSessions).set({ refreshToken: null, renewingUntil: null, updatedAt: new Date() }).where(mine)
    const session = sessions.get(account.id)
    if (session) keep(sessions, account.id, { ...session, renewable: false })
    console.info('[podSession] A Pod sign-in ended and can no longer be renewed', { userId: account.id })
    return null
  }
  const save = () => db.transaction(async tx => {
    // The account first, as a new sign-in does, so the two never wait for each other.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, account.id)).for('no key update')
    const [updated] = await tx.update(podSessions)
      .set({
        // A provider that keeps the refresh token as it is may leave it out.
        ...(answer.refreshToken ? { refreshToken: encryptToken(answer.refreshToken) } : {}),
        renewingUntil: null,
        updatedAt: new Date(),
      })
      .where(mine).returning()
    if (!updated) return null
    await tx.update(users).set({ podToken: encryptToken(answer.idToken) }).where(eq(users.id, account.id))
    return updated
  })
  let saved = await save().catch(() => undefined)
  for (const wait of SAVE_AGAIN_MS) {
    if (saved !== undefined) break
    await new Promise(resolve => setTimeout(resolve, wait))
    saved = await save().catch(error => {
      if (wait === SAVE_AGAIN_MS.at(-1)) throw error
      return undefined
    })
  }
  if (saved) return rememberPodSession(account, answer.idToken!, saved)
  // The person signed in again meanwhile: that sign-in counts.
  const stored = await readStored(account.id)
  return stored ? rememberPodSession(stored.account, stored.token, stored.row) : null
}

/**
 * A request to a Pod provider's token endpoint, with a proof of the key the sign-in is tied to. A provider that can't
 * check the proof (behind a proxy it doesn't know of, say) is asked once more without one: it refuses a proof before
 * it uses up the code or refresh token, and it gives a token tied to no key only while it still allows that. When that
 * fails too, the first answer counts: a refresh token tied to the key is refused without a proof (invalid_grant), which
 * doesn't mean that it ended.
 */
export async function askTokenEndpoint(url: string, dpopKey: string, body: Record<string, string>, timeout: number): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const key = readDpopKey(dpopKey)
  const ask = async (proof: boolean) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        ...(proof ? { DPoP: dpopProof(key, 'POST', url) } : {}),
      },
      body: new URLSearchParams(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    })
    return { status: response.status, body: await response.json().catch(() => null) as Record<string, unknown> | null }
  }
  const answer = await ask(true)
  if (answer.status !== 400 || answer.body?.error !== 'invalid_dpop_proof') return answer
  console.warn('[podSession] The provider refused the DPoP proof, so it is asked without one')
  const unproven = await ask(false)
  return unproven.status === 200 ? unproven : answer
}

/** What the token endpoint answered; no idToken when it says the refresh token is no longer good. */
async function askForToken(row: SessionRow): Promise<{ idToken?: string; refreshToken?: string }> {
  const refreshToken = decryptToken(row.refreshToken)
  const key = decryptToken(row.dpopKey)
  if (!refreshToken || !key) throw new Error('The stored sign-in is not complete')
  const { status, body } = await askTokenEndpoint(row.tokenEndpoint, key, {
    grant_type: 'refresh_token', refresh_token: refreshToken, client_id: row.clientId,
  }, REFRESH_TIMEOUT_MS)
  if (status !== 200) {
    if (body?.error === 'invalid_grant') return {}
    throw new Error(`The Pod's token endpoint answered ${status}`)
  }
  if (typeof body?.id_token !== 'string') throw new Error('The Pod answered with no ID token')
  return { idToken: body.id_token, refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined }
}
