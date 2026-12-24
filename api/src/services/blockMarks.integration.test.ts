import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const OWNER = { webId: 'https://pod.example/Blocker-marks', did: 'did:plc:blockermarks' }
const TARGET = { webId: 'https://pod.example/target-marks', did: 'did:plc:targetmarks' }

describe.skipIf(!enabled)('block marks', () => {
  let marks: typeof import('./blockMarks')
  let clear: () => Promise<unknown>
  beforeAll(async () => {
    marks = await import('./blockMarks')
    const { db } = await import('../db/client')
    const { blockMarks } = await import('../db/atBridgeSchema')
    const { eq } = await import('drizzle-orm')
    clear = () => db.delete(blockMarks).where(eq(blockMarks.ownerWebId, OWNER.webId.toLowerCase()))
    await clear()
  })
  afterAll(() => clear?.())

  const entry = (extra: Record<string, unknown>) => ({ subjectProtocol: 'atproto', subjectCanonicalId: TARGET.did, ...extra })

  test('the blocked person finds the blocker, on either network, until the block goes', async () => {
    await marks.markBlocks(OWNER, [entry({ enforcement: 'private' })])
    const both = new Set([OWNER.webId.toLowerCase(), OWNER.did])
    expect(await marks.blockersOf({ webId: null, did: TARGET.did })).toEqual(both)
    expect(await marks.blockersOf({ webId: TARGET.webId, did: null })).toEqual(new Set())
    await marks.markBlocks(OWNER, [entry({}), { subjectProtocol: 'ap', subjectCanonicalId: '@t@pod.example', subjectActorUri: TARGET.webId }])
    expect(await marks.blockersOf({ webId: TARGET.webId, did: null })).toEqual(both)
    await marks.markBlocks(OWNER, [])
    expect(await marks.blockersOf(TARGET)).toEqual(new Set())
  })

  test('the table does not say who is blocked', async () => {
    await marks.markBlocks(OWNER, [entry({ enforcement: 'private' })])
    const { db } = await import('../db/client')
    const { blockMarks } = await import('../db/atBridgeSchema')
    const rows = await db.select().from(blockMarks)
    expect(JSON.stringify(rows)).not.toContain(TARGET.did)
  })

  test('lists and settings-only entries are no marks', async () => {
    await marks.markBlocks(OWNER, [entry({ enforcement: 'settings-only' }), { subjectProtocol: 'atproto-list', subjectCanonicalId: 'at://did:plc:x/app.bsky.graph.list/1' }])
    expect(await marks.blockersOf(TARGET)).toEqual(new Set())
  })
})
