import { expect, test } from 'bun:test'
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { createPublicBlocks } from './publicBlocks'

const [viewer, ada, bo] = ['did:plc:viewer', 'did:plc:ada', 'did:plc:bo']
const MINUTE = 60_000

test('blockers are found by DID and by their fediverse copy, and read once', async () => {
  const reads: string[][] = []
  const blockedBy = createPublicBlocks(async (_, others) => { reads.push(others); return new Set([ada]) })
  const copy = `https://bsky.brid.gy/ap/${ada}`
  expect(await blockedBy(viewer, [ada, copy, bo, viewer, 'https://pod.example/cy'])).toEqual(new Set([ada, copy]))
  expect(await blockedBy(viewer, [ada, bo])).toEqual(new Set([ada]))
  expect(reads).toEqual([[ada, bo]])
  expect((await blockedBy(null, [ada])).size).toBe(0)
})

test('two pages at once ask once, and a long page asks in parts', async () => {
  const reads: string[][] = []
  const blockedBy = createPublicBlocks(async (_, others) => { reads.push(others); await Bun.sleep(5); return new Set(others) })
  const many = Array.from({ length: 45 }, (_, index) => `did:plc:p${index}`)
  const [one, two] = await Promise.all([blockedBy(viewer, many), blockedBy(viewer, many)])
  expect([one.size, two.size]).toEqual([45, 45])
  expect(reads.map(read => read.length)).toEqual([30, 15])
})

test('a slow answer counts for the next page', async () => {
  const blockedBy = createPublicBlocks(async () => { await Bun.sleep(30); return new Set([ada]) }, { waitMs: 5 })
  expect((await blockedBy(viewer, [ada])).size).toBe(0)
  await Bun.sleep(40)
  expect(await blockedBy(viewer, [ada])).toEqual(new Set([ada]))
})

test('a known block holds for a day while the AppView is down, and goes when it is lifted', async () => {
  let time = 1_000_000
  let answer: () => ReadonlySet<string> = () => new Set([ada])
  const blockedBy = createPublicBlocks(async () => answer(), { now: () => time })
  expect((await blockedBy(viewer, [ada])).size).toBe(1)
  answer = () => { throw new Error('down') }
  time += 6 * MINUTE
  expect((await blockedBy(viewer, [ada, bo]))).toEqual(new Set([ada]))
  time += 25 * 60 * MINUTE
  expect((await blockedBy(viewer, [ada])).size).toBe(0)
  answer = () => new Set([ada])
  time += MINUTE
  expect((await blockedBy(viewer, [ada])).size).toBe(1)
  answer = () => new Set()
  time += 6 * MINUTE
  expect((await blockedBy(viewer, [ada])).size).toBe(0)
})

test('the AppView names blocks made one by one and through a list', async () => {
  const asked: string[] = []
  const client = new BlueskyAppViewClient({ fetchImpl: (async (url: string) => {
    asked.push(url)
    return Response.json({ actor: viewer, relationships: [
      { did: ada, blockedBy: `at://${ada}/app.bsky.graph.block/1` },
      { did: bo, blockedByList: `at://${bo}/app.bsky.graph.listblock/1` },
      { did: 'did:plc:cy', blocking: `at://${viewer}/app.bsky.graph.block/1`, followedBy: 'at://x' },
      { actor: 'did:plc:gone', notFound: true },
      null,
    ] })
  }) as unknown as typeof fetch })
  expect(await client.getBlockersAmong(viewer, [ada, bo, 'did:plc:cy', 'did:plc:gone'])).toEqual(new Set([ada, bo]))
  expect(asked[0]).toContain(`actor=${encodeURIComponent(viewer)}&others=${encodeURIComponent(ada)}&others=`)
  // An answer in another shape says nothing about blocks.
  const odd = new BlueskyAppViewClient({ maxRetries: 0, fetchImpl: (async () => Response.json({})) as unknown as typeof fetch })
  await expect(odd.getBlockersAmong(viewer, [ada])).rejects.toThrow()
})
