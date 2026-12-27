import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Glob } from 'bun'
import { podKy, podRequest } from './podRequest'
import { forgetPodSessions, newDpopKey, readDpopKey, rememberPodSession } from './podSession'

const POD = 'https://pod.example'
const account = { id: 7, webId: `${POD}/alice`, providerEndpoint: POD }
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const now = () => Math.floor(Date.now() / 1000)
const tokenWith = (claims: object) => `${part({ alg: 'RS256' })}.${part({ webid: account.webId, iat: now() - 600, exp: now() + 3000, ...claims })}.c2ln`
const row = (dpopKey: string, refreshToken: string | null = null) => ({
  userId: account.id, sessionId: crypto.randomUUID(), clientId: 'https://memory.example/app', tokenEndpoint: `${POD}/.oidc/auth/token`,
  dpopKey, refreshToken, renewingUntil: null, updatedAt: new Date(),
})

const realFetch = globalThis.fetch
let sent: Request[] = []
let answers: Response[] = []
beforeEach(() => {
  sent = []
  answers = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push(new Request(input, init))
    return answers.shift() ?? new Response('{}')
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  forgetPodSessions()
})

/** What the Pod checks (activity-pods: utils/solid-dpop-verifier.mts). */
function readProof(proof: string) {
  const [head, body, signature] = proof.split('.')
  const header = JSON.parse(Buffer.from(head, 'base64url').toString()) as { typ: string; alg: string; jwk: Record<string, string> }
  expect(verify('sha256', new TextEncoder().encode(`${head}.${body}`),
    { key: createPublicKey({ key: header.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, new Uint8Array(Buffer.from(signature, 'base64url')))).toBe(true)
  return { header, claims: JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown> }
}

test('a token tied to our key goes out with a proof for that one request', async () => {
  const key = newDpopKey()
  const token = tokenWith({ cnf: { jkt: readDpopKey(key).thumbprint } })
  rememberPodSession(account, token, row(key))
  await podKy.post(`${POD}/alice/outbox?x=1#y`, { headers: { Authorization: `Bearer ${token}` }, json: { type: 'Like' } })
  await podRequest(`${POD}/alice/inbox`, { headers: { Authorization: `Bearer ${token}` } })

  expect(sent.map(request => request.headers.get('authorization'))).toEqual([`Bearer ${token}`, `Bearer ${token}`])
  expect(await sent[0].json()).toEqual({ type: 'Like' })
  const [first, second] = sent.map(request => readProof(request.headers.get('dpop')!))
  expect(first.header).toEqual({ typ: 'dpop+jwt', alg: 'ES256', jwk: readDpopKey(key).jwk })
  expect(first.header.jwk.d).toBeUndefined()
  expect(first.claims).toMatchObject({ htm: 'POST', htu: `${POD}/alice/outbox`, ath: createHash('sha256').update(token).digest('base64url') })
  expect(second.claims).toMatchObject({ htm: 'GET', htu: `${POD}/alice/inbox` })
  expect(first.claims.jti).not.toBe(second.claims.jti)
  expect(Math.abs(Number(first.claims.iat) - now())).toBeLessThan(3)
})

test('a token tied to no key, or to another one, goes out alone', async () => {
  for (const claims of [{}, { cnf: { jkt: 'someone-elses' } }]) {
    const token = tokenWith(claims)
    rememberPodSession(account, token, row(newDpopKey()))
    await podRequest(`${POD}/alice`, { headers: { Authorization: `Bearer ${token}` } })
    expect(sent.at(-1)!.headers.get('dpop')).toBeNull()
    expect(sent.at(-1)!.headers.get('authorization')).toBe(`Bearer ${token}`)
  }
})

test('a made-up token never stands for an account, and no proof goes to another server', async () => {
  const key = newDpopKey()
  const cnf = { jkt: readDpopKey(key).thumbprint }
  const token = tokenWith({ cnf })
  rememberPodSession(account, token, row(key))
  const madeUp = tokenWith({ cnf, exp: now() + 5 })
  await podRequest(`${POD}/alice`, { headers: { Authorization: `Bearer ${madeUp}` } })
  await podRequest('https://elsewhere.example/alice', { headers: { Authorization: `Bearer ${token}` } })
  expect(sent.map(request => request.headers.get('dpop'))).toEqual([null, null])
  expect(sent[0].headers.get('authorization')).toBe(`Bearer ${madeUp}`)
})

test('with nothing to renew it, a 401 is passed on after one try', async () => {
  const token = tokenWith({})
  rememberPodSession(account, token, row(newDpopKey()))
  answers = [new Response(null, { status: 401 })]
  expect((await podRequest(`${POD}/alice`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401)
  expect(sent).toHaveLength(1)
})

test('every file that sends an account\'s Pod token sends it with podRequest', () => {
  // Files whose Bearer is a service's own token, or that only document one.
  const others = new Set(['services/podRequest.ts'])
  const wrong: string[] = []
  for (const file of new Glob('{services,routes}/**/*.ts').scanSync(`${import.meta.dir}/..`)) {
    if (file.endsWith('.test.ts') || others.has(file)) continue
    const source = readFileSync(`${import.meta.dir}/../${file}`, 'utf8')
    if (!/Bearer \$\{(?:\w+\.token|accessToken)\}/.test(source) || /Bearer \$\{server\.token\}/.test(source)) continue
    if (!source.includes("podRequest'") || /import ky\b/.test(source)) wrong.push(file)
  }
  expect(wrong).toEqual([])
})
