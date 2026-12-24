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
    await marks.markBlocks(OWNER, [entry({ enforcement: 'settings-only' }), { subjectProtocol: 'atproto-list', subjectCanonicalId: 'at://did:plc:x/app.bsky.graph.list/1' }], { keys: new Set(), complete: true })
    expect(await marks.blockersOf(TARGET)).toEqual(new Set())
  })

  describe('between people who use Memory', () => {
    const LISTED = { webId: 'https://pod.example/Listed-marks', did: 'did:plc:listedmarks' }
    const list = { subjectProtocol: 'atproto-list', subjectCanonicalId: 'at://did:plc:x/app.bsky.graph.list/2' }
    let remove: () => Promise<unknown>
    beforeAll(async () => {
      const { db } = await import('../db/client')
      const { users } = await import('../db/schema')
      const { eq } = await import('drizzle-orm')
      remove = () => db.delete(users).where(eq(users.webId, LISTED.webId))
      await remove()
      await db.insert(users).values({ name: 'listed', webId: LISTED.webId, email: 'listed@marks.test', providerEndpoint: 'https://pod.example', atprotoDid: LISTED.did })
    })
    afterAll(() => remove?.())

    test('a member of a blocked list no longer sees the blocker, by either id, and others on it are not marked', async () => {
      await marks.markBlocks(OWNER, [list], { keys: new Set([LISTED.did, TARGET.did]), complete: true })
      expect(await marks.blockersOf({ webId: LISTED.webId, did: null })).toEqual(new Set([OWNER.webId.toLowerCase(), OWNER.did]))
      expect(await marks.blockersOf(TARGET)).toEqual(new Set())
    })

    test('a list that could not be read keeps its marks; leaving it lifts them', async () => {
      await marks.markBlocks(OWNER, [list], { keys: new Set(), complete: false })
      expect((await marks.blockersOf(LISTED)).size).toBe(2)
      await marks.markBlocks(OWNER, [], { keys: new Set(), complete: true })
      expect(await marks.blockersOf(LISTED)).toEqual(new Set())
    })

    test('a block stands between both, whichever side asks and whichever id is named', async () => {
      await marks.markBlocks(OWNER, [entry({ subjectCanonicalId: LISTED.did })])
      expect(await marks.blockedBetween(OWNER, [LISTED.webId, TARGET.webId])).toEqual(new Set([LISTED.webId]))
      expect(await marks.blockedBetween(LISTED, [OWNER.did, TARGET.did])).toEqual(new Set([OWNER.did]))
      expect(await marks.blockedBetween(TARGET, [OWNER.did, LISTED.did])).toEqual(new Set())
    })

    test('without the Pod, noted blocks still hide, and an account is never blocked from itself', async () => {
      await marks.markBlocks(OWNER, [entry({ subjectCanonicalId: LISTED.did }), entry({ subjectCanonicalId: OWNER.did })])
      const marked = (await marks.markedBy(OWNER)).with(['did:plc:named'])
      expect([marked.has(LISTED.did), marked.has('did:plc:named'), marked.has(TARGET.did), marked.has(OWNER.did)]).toEqual([true, true, false, false])
    })
  })
})
