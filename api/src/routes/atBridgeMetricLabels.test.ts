import { afterAll, describe, expect, it } from 'bun:test'
import { attachMetricRowLabels, attachPageLabels, MAX_METRIC_LABEL_ROWS } from './atBridge'
import { buildViewerThreadMetrics, isRowHiddenForViewer, type ViewerModerationState } from './atBridgeViewerProjection'

type UnifiedFeedRow = Parameters<typeof attachMetricRowLabels>[0][number]

const BSKY = 'did:plc:ar7c4by46qjdydhdevvrndac'
const reply = (n: number): UnifiedFeedRow => ({
  id: n,
  source: 'atproto',
  atUri: `at://did:plc:author${n}/app.bsky.feed.post/r${n}`,
  authorWebId: `did:plc:author${n}`,
  replyRootUri: 'at://did:plc:root/app.bsky.feed.post/root',
  createdAt: new Date(Date.UTC(2026, 11, 1, 0, n)),
  isPublic: true,
}) as unknown as UnifiedFeedRow
const stateWith = (labelIndex?: ViewerModerationState['labelIndex']): ViewerModerationState => ({
  hiddenSubjectKeys: new Set(),
  filters: [],
  sensitiveMediaAction: 'warn',
  labelSettings: null,
  labelDefinitions: new Map(),
  ...(labelIndex !== undefined ? { labelIndex } : {}),
}) as ViewerModerationState

// A stand-in sidecar: reply 2 carries Bluesky's porn label (hidden by default, adult content off).
const asked: string[][] = []
const sidecar = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const body = await request.json() as { subjects: Array<string | { uri: string }> }
    const uris = body.subjects.map(subject => typeof subject === 'string' ? subject : subject.uri)
    asked.push(uris)
    return Response.json({
      subjects: uris.map(uri => ({ uri, labels: uri === reply(2).atUri ? [{ src: BSKY, uri, val: 'porn' }] : [], unavailable: [] })),
    })
  },
})
const saved = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
process.env.FEDIFY_SIDECAR_URL = `http://127.0.0.1:${sidecar.port}`
process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'test-token'
afterAll(() => {
  sidecar.stop(true)
  if (saved.url === undefined) delete process.env.FEDIFY_SIDECAR_URL; else process.env.FEDIFY_SIDECAR_URL = saved.url
  if (saved.token === undefined) delete process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN; else process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = saved.token
})

describe('thread metric labels', () => {
  it('a reply a labeler hides is left out of the counts, though the page never looked it up', async () => {
    const rows = [reply(3), reply(2), reply(1)]
    const state = stateWith()
    // Without its labels, the labelled reply would be counted.
    expect(rows.filter(row => !isRowHiddenForViewer(row, state)).length).toBe(3)

    const { labelsIncomplete } = await attachMetricRowLabels(rows, state)
    expect(labelsIncomplete).toBe(false)
    const visible = rows.filter(row => !isRowHiddenForViewer(row, state))
    expect(visible.map(row => row.id)).toEqual([3, 1])
    expect(buildViewerThreadMetrics(visible).replyCount).toBe(2)
    expect(buildViewerThreadMetrics(visible).participantCount).toBe(2)
  })

  it('skips replies this request already looked up, labelled or not', async () => {
    const state = stateWith()
    await attachPageLabels([reply(1), reply(2)], state)
    const calls = asked.length
    await attachMetricRowLabels([reply(1), reply(2)], state)
    expect(asked.length).toBe(calls)
  })

  it('keeps every answer when two parts of a page read their first labels at the same time', async () => {
    const state = stateWith()
    await Promise.all([attachPageLabels([reply(1)], state), attachPageLabels([reply(2)], state)])
    const calls = asked.length
    await attachPageLabels([reply(1), reply(2)], state)
    expect(asked.length).toBe(calls)
    expect(isRowHiddenForViewer(reply(2), state)).toBe(true)
  })

  it('looks up at most the cap, newest first, and says the rest went without labels', async () => {
    const rows = Array.from({ length: MAX_METRIC_LABEL_ROWS + 5 }, (_, i) => reply(1000 + i))
    const seen: UnifiedFeedRow[][] = []
    const { labelsIncomplete } = await attachMetricRowLabels(rows, stateWith(), async batch => { seen.push(batch) })
    expect(labelsIncomplete).toBe(true)
    expect(seen.length).toBe(1)
    expect(seen[0].length).toBe(MAX_METRIC_LABEL_ROWS)
    expect(seen[0][0].id).toBe(1000)
  })

  it('fails open when the lookup throws, and does nothing without a viewer state', async () => {
    const failing = await attachMetricRowLabels([reply(1)], stateWith(), async () => { throw new Error('down') })
    expect(failing.labelsIncomplete).toBe(true)
    let called = false
    expect((await attachMetricRowLabels([reply(1)], null, async () => { called = true })).labelsIncomplete).toBe(false)
    expect(called).toBe(false)
  })
})
