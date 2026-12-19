import { describe, expect, test } from 'bun:test'
import { summarizeSidecarHealth } from './admin'

const caps = (...on: string[]) => ({ status: 'ok', capabilities: [
  'ap.federation.ingress', 'ap.federation.egress', 'at.xrpc.server', 'at.xrpc.repo',
].map(id => ({ id, status: on.includes(id) ? 'enabled' : 'disabled' })) })

describe('summarizeSidecarHealth', () => {
  test('each protocol is connected when all of its capabilities are on', () => {
    expect(summarizeSidecarHealth(caps('ap.federation.ingress', 'ap.federation.egress', 'at.xrpc.server', 'at.xrpc.repo')))
      .toEqual({ status: 'ok', federation: { activitypub: 'connected', atproto: 'connected' } })
  })

  test('each protocol is judged on its own: partial with some, offline with none', () => {
    expect(summarizeSidecarHealth(caps('ap.federation.ingress', 'at.xrpc.server', 'at.xrpc.repo')).federation)
      .toEqual({ activitypub: 'partial', atproto: 'connected' })
    expect(summarizeSidecarHealth(caps('ap.federation.ingress', 'ap.federation.egress', 'at.xrpc.repo')).federation)
      .toEqual({ activitypub: 'connected', atproto: 'partial' })
    expect(summarizeSidecarHealth(caps()).federation).toEqual({ activitypub: 'offline', atproto: 'offline' })
  })

  test('anything unexpected reads as degraded with unknown federation', () => {
    const unknown = { activitypub: 'unknown', atproto: 'unknown' } as const
    expect(summarizeSidecarHealth(null)).toEqual({ status: 'degraded', federation: unknown })
    expect(summarizeSidecarHealth({ status: 'starting' })).toEqual({ status: 'degraded', federation: unknown })
  })
})
