import { afterAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import User from '../decorater/User'
import {
  BlueskyChatRefusal,
  blueskyChat,
  chatConversationItems,
  chatMessages,
  chatSend,
  chatStartConversation,
  ProviderAccountError,
  vaultDelete,
  vaultList,
  vaultPut,
} from '../services/ProviderAccount'
import { keyPackageOf, remoteKeyPackages } from '../services/EncryptedChat'
import encryptedChatPlugin from './encryptedChat'

const ALICE = 'https://pod.example/alice'
const BOB = 'https://remote.example/users/bob'
const b64 = (n: number) => Buffer.alloc(n, 7).toString('base64')

const seen: { method: string, path: string, search: string, auth: string | null, body: unknown }[] = []
let fail: { status: number, type: string } | null = null

const pod = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const url = new URL(request.url)
    const body = request.method === 'GET' || request.method === 'DELETE' ? null : await request.json()
    seen.push({ method: request.method, path: url.pathname, search: url.search, auth: request.headers.get('authorization'), body })
    if (fail) return Response.json({ type: fail.type, message: 'recipient has disabled incoming messages', data: { error: 'InvalidRequest' } }, { status: fail.status })
    switch (`${request.method} ${url.pathname}`) {
      case 'GET /api/chat/messages': return Response.json({ items: [{ id: 'a1' }], next: 'c2' })
      case 'POST /api/chat/outbox': return Response.json({ id: `${ALICE}/activities/1` })
      case 'POST /api/chat/conversations': return Response.json({ conversation: `${ALICE}/c/1`, members: [ALICE, BOB, 7] })
      case 'GET /api/chat/conversations/items': return Response.json({ items: [{ id: 'x', sequence: 4 }], next: 4 })
      case 'GET /api/chat/vault': return Response.json({ items: [{ itemKey: 'filters', kind: 'filters', keyId: 'k', version: 2, modified: 'm' }], next: null })
      case 'PUT /api/chat/vault': return Response.json({ itemKey: 'filters', kind: 'filters', keyId: 'k', version: 3, modified: 'm' })
      case 'DELETE /api/chat/vault': return Response.json({ deleted: true })
      case 'GET /api/chat/bsky/chat.bsky.convo.listConvos': return Response.json({ convos: [{ id: 'c1' }] })
      case 'POST /api/chat/bsky/chat.bsky.convo.sendMessage': return Response.json({ id: 'm1' })
      case 'POST /api/chat/bsky/chat.bsky.group.createGroup': return Response.json({ convo: { id: 'g1' } })
      case 'GET /api/chat/bsky/chat.bsky.actor.getStatus': return Response.json({ canCreateGroups: true })
      default: return new Response('not found', { status: 404 })
    }
  },
})

afterAll(() => pod.stop(true))

const user = () => {
  const u = new User(undefined, 'pod-token')
  u.endpoint = pod.url.origin
  return u
}

test('the encrypted chat routes are part of the signed-in API and need an account', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const chain = source.slice(source.indexOf('const protectedRoutes'), source.indexOf('const apiRoutes'))
  expect(chain).toContain('.use(encryptedChatPlugin)')
  const requests: [string, string, unknown?][] = [
    ['GET', '/chat/e2ee/messages'],
    ['GET', `/chat/e2ee/key-packages/of?actor=${encodeURIComponent(BOB)}`],
    ['POST', '/chat/e2ee/outbox', { activity: { type: 'Create' } }],
    ['PUT', '/chat/e2ee/vault', { item: { itemKey: 'filters', kind: 'filters', ciphertext: 'AAAA', keyId: 'k' } }],
  ]
  for (const [method, path, body] of requests) {
    const response = await encryptedChatPlugin.handle(new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }))
    expect(response.status).toBe(401)
  }
})

test('passes the account’s requests to the Pod’s Chat API with its token, and reads the answers', async () => {
  seen.length = 0
  expect(await chatMessages(user(), { cursor: 'c1', limit: 5 })).toEqual({ items: [{ id: 'a1' }], next: 'c2' })
  expect(seen[0]).toMatchObject({ method: 'GET', path: '/api/chat/messages', search: '?cursor=c1&limit=5', auth: 'Bearer pod-token' })
  const activity = { type: 'Create', to: [BOB], object: { type: 'PrivateMessage', mediaType: 'message/mls', content: b64(9) } }
  expect(await chatSend(user(), activity)).toEqual({ id: `${ALICE}/activities/1` })
  expect(seen[1].body).toEqual({ activity })
  expect(await chatStartConversation(user(), [BOB])).toEqual({ conversation: `${ALICE}/c/1`, members: [ALICE, BOB] })
  expect(await chatConversationItems(user(), `${ALICE}/c/1`, { after: 3 })).toEqual({ items: [{ id: 'x', sequence: 4 }], next: 4 })
  expect(seen[3].search).toBe(`?conversation=${encodeURIComponent(`${ALICE}/c/1`)}&after=3`)
  await vaultList(user(), { kind: 'filters', withCiphertext: true })
  expect(seen[4].search).toBe('?kind=filters&withCiphertext=true')
  await vaultList(user(), { kind: 'history' })
  expect(seen[5].search).toBe('?kind=history')
  expect(await vaultPut(user(), { itemKey: 'filters', kind: 'filters', ciphertext: 'AAAA', keyId: 'k', ifVersion: 2 })).toMatchObject({ version: 3 })
  expect(seen[6].body).toEqual({ item: { itemKey: 'filters', kind: 'filters', ciphertext: 'AAAA', keyId: 'k', ifVersion: 2 } })
  expect(await vaultDelete(user(), 'filters', 3)).toEqual({ deleted: true })
  expect(seen[7]).toMatchObject({ method: 'DELETE', search: '?itemKey=filters&ifVersion=3' })
})

test('passes on a stale version, a full vault and a missing Chat permission as such', async () => {
  for (const [status, type, expected] of [[409, 'VAULT_VERSION_CONFLICT', 409], [413, 'VAULT_FULL', 413], [403, 'APP_CONSENT_REQUIRED', 403]] as const) {
    fail = { status, type }
    const error = await vaultPut(user(), { itemKey: 'filters', kind: 'filters', ciphertext: 'AAAA', keyId: 'k' }).catch(e => e)
    expect(error).toBeInstanceOf(ProviderAccountError)
    expect(error.status).toBe(expected)
  }
  fail = null
})

const ACTOR = { id: BOB, type: 'Person', keyPackages: `${BOB}/keyPackages` }
const keyPackage = (n: number, over: Record<string, unknown> = {}) => ({
  id: `${BOB}/kp/${n}`,
  type: 'KeyPackage',
  attributedTo: BOB,
  mediaType: 'message/mls',
  encoding: 'base64',
  content: b64(60),
  ciphersuite: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519',
  ...over,
})

test('reads only well-formed KeyPackages of that actor, from their own server', async () => {
  const docs: Record<string, unknown> = {
    [BOB]: ACTOR,
    [`${BOB}/keyPackages`]: {
      type: 'OrderedCollection',
      orderedItems: [
        keyPackage(1),
        keyPackage(2, { attributedTo: 'https://remote.example/users/eve' }),
        keyPackage(3, { mediaType: 'text/plain' }),
        `${BOB}/kp/4`,
        'https://evil.example/kp/5',
        keyPackage(6, { content: 'not base64!' }),
      ],
    },
    [`${BOB}/kp/4`]: keyPackage(4),
  }
  const fetched: string[] = []
  const sources = { fetchJson: async (url: string) => { fetched.push(url); return (docs[url] as any) ?? null }, blueskyProfile: async () => null }
  const found = await remoteKeyPackages(BOB, sources)
  expect(found.map(k => k.id)).toEqual([`${BOB}/kp/1`, `${BOB}/kp/4`])
  expect(fetched).not.toContain('https://evil.example/kp/5')
  // An actor document that is not the actor asked for, or a collection on another host, gives nothing.
  expect(await remoteKeyPackages(BOB, { ...sources, fetchJson: async () => ({ ...ACTOR, id: 'https://remote.example/users/eve' }) })).toEqual([])
  expect(await remoteKeyPackages(BOB, { ...sources, fetchJson: async (url: string) => (url === BOB ? { ...ACTOR, keyPackages: 'https://evil.example/kp' } : null) })).toEqual([])
  expect(await remoteKeyPackages('http://127.0.0.1/users/x', sources)).toEqual([])
})

test('a KeyPackage too large for the Pod’s limit is left out', () => {
  expect(keyPackageOf(keyPackage(1, { content: b64(17 * 1024) }), BOB)).toBeNull()
  expect(keyPackageOf(keyPackage(1), BOB)).toMatchObject({ id: `${BOB}/kp/1` })
})

test('Bluesky chat goes to the Pod with the query or the body, and only convo methods', async () => {
  seen.length = 0
  expect(await blueskyChat(user(), 'GET', 'chat.bsky.convo.listConvos', { limit: '20', status: ['request'] })).toEqual({ convos: [{ id: 'c1' }] })
  expect(seen[0]).toMatchObject({ method: 'GET', path: '/api/chat/bsky/chat.bsky.convo.listConvos', search: '?limit=20&status=request', auth: 'Bearer pod-token' })
  expect(await blueskyChat(user(), 'POST', 'chat.bsky.convo.sendMessage', { convoId: 'c1', message: { text: 'hi' } })).toEqual({ id: 'm1' })
  expect(seen[1]!.body).toEqual({ convoId: 'c1', message: { text: 'hi' } })
  await expect(blueskyChat(user(), 'GET', 'app.bsky.feed.getTimeline', {})).rejects.toMatchObject({ status: 400 })
  await expect(blueskyChat(user(), 'POST', 'chat.bsky.actor.deleteAccount', {})).rejects.toMatchObject({ status: 400 })
  expect(seen).toHaveLength(2)
  expect(await blueskyChat(user(), 'POST', 'chat.bsky.group.createGroup', { name: 'Pottery', members: ['did:plc:b'] })).toEqual({ convo: { id: 'g1' } })
  expect(await blueskyChat(user(), 'GET', 'chat.bsky.actor.getStatus', {})).toEqual({ canCreateGroups: true })
})

test('Bluesky chat passes on the chat service refusal and a missing Bluesky identity', async () => {
  fail = { status: 400, type: 'BSKY_CHAT_ERROR' }
  const refusal: any = await blueskyChat(user(), 'POST', 'chat.bsky.convo.sendMessage', {}).catch(e => e)
  expect(refusal).toBeInstanceOf(BlueskyChatRefusal)
  expect(refusal.error).toBe('InvalidRequest')
  fail = { status: 403, type: 'BSKY_CHAT_ERROR' }
  expect(await blueskyChat(user(), 'GET', 'chat.bsky.convo.getConvo', {}).catch(e => e)).toBeInstanceOf(BlueskyChatRefusal)
  fail = { status: 404, type: 'NO_BLUESKY_ACCOUNT' }
  await expect(blueskyChat(user(), 'GET', 'chat.bsky.convo.listConvos', {})).rejects.toMatchObject({ status: 404, type: 'NO_BLUESKY_ACCOUNT' })
  fail = { status: 403, type: 'APP_CONSENT_REQUIRED' }
  await expect(blueskyChat(user(), 'GET', 'chat.bsky.convo.listConvos', {})).rejects.toMatchObject({ status: 403 })
  fail = null
})
