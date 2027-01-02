import assert from 'node:assert/strict'
import { SegmentedStream } from '../../api/src/services/durableStreams'
import { readNewPosts } from '../../api/src/services/newPostsStream'

if (process.env.PAPEL_STREAM_CATCH_UP_PROOF !== 'confirmed') throw new Error('Disposable fixture required')

const [port, arm] = process.argv.slice(2)
assert.match(port ?? '', /^\d{1,5}$/)
assert.ok(arm === 'experiment' || arm === 'baseline')
process.env.DURABLE_STREAMS_URL = 'http://127.0.0.1:' + port + '/v1/stream'
process.env.DURABLE_STREAMS_TOKEN = 'disposable-catch-up-token'
const stream = new SegmentedStream('new-posts', 3_600_000, true)
const now = Date.now()
const segment = stream.segmentAt(now)
const earliest = segment + '_-1'
const alice = 'https://synthetic.invalid/actors/alice'
const bob = 'https://synthetic.invalid/actors/bob'
const signal = (actor: string) => ({ n: 'activitypods', a: [actor], at: now })
assert.equal(await stream.ensure(segment), true)
const response = await stream.call('POST', segment, {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify([...Array.from({ length: 128 }, () => signal(alice)), signal(bob)]),
})
assert.equal(response.status, 204)

async function inspect(actor: string) {
  let offset = earliest
  let pages = 0
  let count = 0
  let firstETag: string | null = null
  let firstCount: number | undefined
  for (;;) {
    const result = await readNewPosts({
      timeline: { feed: 'following', authorIds: new Set([actor]) },
      offset,
      signal: AbortSignal.timeout(5000),
    })
    const rows = await result.json() as unknown[]
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('cache-control'), 'private, no-store')
    assert.ok(rows.every(row => JSON.stringify(row) === '{"new":true}'))
    if (++pages === 1) {
      firstCount = rows.length
      firstETag = result.headers.get('etag')
      assert.ok(firstETag)
    }
    count += rows.length
    const next = result.headers.get('stream-next-offset')
    assert.ok(next && next !== offset)
    offset = next
    if (result.headers.get('stream-up-to-date') === 'true') return { count, pages, firstCount, firstETag, offset }
    assert.ok(pages < 3)
  }
}

const [aliceView, bobView] = await Promise.all([inspect(alice), inspect(bob)])
assert.equal(aliceView.count, 128)
assert.equal(bobView.count, 1)
assert.equal(aliceView.offset, bobView.offset)
assert.notEqual(aliceView.firstETag, bobView.firstETag)
assert.equal(bobView.firstCount, arm === 'experiment' ? 0 : 1)
assert.equal(bobView.pages, arm === 'experiment' ? 2 : 1)
