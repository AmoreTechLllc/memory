import { afterAll, beforeAll, expect, test } from 'bun:test'
import { eq, like } from 'drizzle-orm'
import { db } from '../db/client'
import { apActorCache, atIdentities } from '../db/atBridgeSchema'
import { AtBridgeIngestionService } from './AtBridgeIngestionService'
import { storedProfilesOf } from './profileDirectory'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
const did = (name: string) => `did:plc:${run}${name}`
const actor = `https://${run}.example/users/carol`

const intent = (name: string, handle?: string) => ({
  canonicalIntentId: `${run}-${name}`, kind: 'ProfileUpdate', sourceProtocol: 'atproto', sourceEventId: '1',
  sourceAccountRef: { did: did(name), canonicalAccountId: did(name), handle },
  createdAt: '2026-12-01T00:00:00Z', observedAt: '2026-12-01T00:00:00Z', visibility: 'public',
  provenance: { originProtocol: 'atproto', originEventId: 'e', projectionMode: 'native' }, warnings: [],
}) as any
const handleOf = async (name: string) =>
  (await db.select({ handle: atIdentities.handle }).from(atIdentities).where(eq(atIdentities.did, did(name))))[0]?.handle

beforeAll(async () => {
  if (!enabled) return
  await db.insert(atIdentities).values([
    { did: did('ada'), handle: 'ada.bsky.social', displayName: 'Ada', avatarUrl: 'https://cdn.example/a.jpg' },
    { did: did('old'), handle: did('old') },
  ])
  await db.insert(apActorCache).values({ actorUri: actor, preferredUsername: 'carol', displayName: 'Carol', avatarUrl: null })
})
afterAll(async () => {
  if (!enabled) return
  await db.delete(atIdentities).where(like(atIdentities.did, `did:plc:${run}%`))
  await db.delete(apActorCache).where(eq(apActorCache.actorUri, actor))
})

integration('an event that names an account only by its address leaves the handle Memory has', async () => {
  const service = new AtBridgeIngestionService()
  expect(await service.processCanonicalIntent(intent('ada'))).toBe(true)
  expect(await handleOf('ada')).toBe('ada.bsky.social')
  await service.processCanonicalIntent(intent('ada', 'ada.example'))
  expect(await handleOf('ada')).toBe('ada.example')
  await service.processCanonicalIntent(intent('new'))
  expect(await handleOf('new')).toBeNull()
})

integration('a DID stored as a handle by earlier versions is not taken for one', async () => {
  const found = await storedProfilesOf([did('old'), actor])
  expect(found.get(did('old'))).toEqual({ name: null, handle: null, avatar: null })
  expect(found.get(actor)).toEqual({ name: 'Carol', handle: `@carol@${run}.example`, avatar: null })
})
