import { describe, expect, test } from 'bun:test'
import { summarizeSidecarHealth } from './admin'

describe('summarizeSidecarHealth', () => {
  test('connected when ActivityPub ingress and egress are both on', () => {
    expect(summarizeSidecarHealth({
      status: 'ok',
      capabilities: [
        { id: 'ap.federation.ingress', status: 'enabled' },
        { id: 'ap.federation.egress', status: 'enabled' },
      ],
    })).toEqual({ status: 'ok', federation: 'connected' })
  })

  test('partial with one direction, offline with neither', () => {
    expect(summarizeSidecarHealth({ status: 'ok', capabilities: [{ id: 'ap.federation.ingress', status: 'enabled' }] }).federation).toBe('partial')
    expect(summarizeSidecarHealth({ status: 'ok', capabilities: [{ id: 'ap.federation.egress', status: 'disabled' }] }).federation).toBe('offline')
  })

  test('anything unexpected reads as degraded with unknown federation', () => {
    expect(summarizeSidecarHealth(null)).toEqual({ status: 'degraded', federation: 'unknown' })
    expect(summarizeSidecarHealth({ status: 'starting' })).toEqual({ status: 'degraded', federation: 'unknown' })
  })
})
