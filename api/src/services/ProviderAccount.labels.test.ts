import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import User from '../decorater/User'
import { applyContentWarningDisplay, applySafetyChoices, readContentSettings } from './ProviderAccount'

const calls: Array<{ method: string, path: string, body: any }> = []
let hasLabelsRoute = true
const prefs: Array<Record<string, unknown>> = []
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null)
    calls.push({ method: request.method, path: url.pathname, body })
    if (url.pathname === '/api/dashboard/apps/moderation/labels') {
      if (!hasLabelsRoute) return Response.json({ message: 'not found' }, { status: 404 })
      return Response.json({ data: { labelers: [], labels: [], adultContentEnabled: false, sensitiveMedia: 'off', expandContentWarnings: true, ...(body ?? {}) } })
    }
    if (url.pathname === '/api/dashboard/apps/moderation/preferences') {
      if (request.method === 'POST') prefs.push(body.data)
      return Response.json({ data: prefs })
    }
    if (url.pathname === '/api/dashboard/apps/moderation/filters') return Response.json({ data: [] })
    return Response.json({}, { status: 404 })
  },
})
afterAll(() => pod.stop(true))

function account() {
  const user = new User()
  user.userId = 1
  user.endpoint = pod.url.origin
  user.token = 'pod-token'
  user.webId = `${pod.url.origin}/alice`
  return user
}

beforeEach(() => {
  calls.length = 0
  prefs.length = 0
  hasLabelsRoute = true
})

describe('onboarding writes content settings to the Pod', () => {
  it('sets sensitive media on the Pod labels route', async () => {
    expect(await applySafetyChoices(account(), { sensitiveMedia: 'hide', keywordFilters: [] })).toEqual({ sensitiveMedia: 'hide', keywordFiltersAdded: [] })
    expect(calls).toEqual([{ method: 'PATCH', path: '/api/dashboard/apps/moderation/labels', body: { sensitiveMedia: 'hide' } }])
  })

  it('falls back to the plain preference on a Pod without the labels route', async () => {
    hasLabelsRoute = false
    await applySafetyChoices(account(), { sensitiveMedia: 'blur', keywordFilters: [] })
    expect(prefs).toEqual([{ category: 'sensitive-media-display', value: 'warn' }])
  })

  it('saves how content warnings show, and reads both settings back from the Pod', async () => {
    expect(await applyContentWarningDisplay(account(), true)).toBe(true)
    expect(calls.at(-1)).toEqual({ method: 'PATCH', path: '/api/dashboard/apps/moderation/labels', body: { expandContentWarnings: true } })
    expect(await readContentSettings(account())).toEqual({ sensitiveMedia: 'off', expandContentWarnings: true })
    hasLabelsRoute = false
    expect(await applyContentWarningDisplay(account(), false)).toBe(false)
  })
})
