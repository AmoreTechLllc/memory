import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import User from '../decorater/User'
import { applyContentWarningDisplay, applySafetyChoices, ModerationAccessRequiredError, readContentSettings } from './ProviderAccount'

const calls: Array<{ method: string, path: string, body: any }> = []
let hasLabelsRoute = true
// Which moderation routes refuse for want of the account's approval of Memory's moderation access.
let refused = new Set<string>()
let refusal = { status: 403, type: 'APP_CONSENT_REQUIRED' }
const prefs: Array<Record<string, unknown>> = []
const filters: Array<Record<string, unknown>> = []
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null)
    calls.push({ method: request.method, path: url.pathname, body })
    if (refused.has(url.pathname.split('/').at(-1)!)) {
      return Response.json({ name: 'MoleculerError', message: 'Forbidden', code: refusal.status, type: refusal.type }, { status: refusal.status })
    }
    if (url.pathname === '/api/dashboard/apps/moderation/labels') {
      if (!hasLabelsRoute) return Response.json({ message: 'not found' }, { status: 404 })
      return Response.json({ data: { labelers: [], labels: [], adultContentEnabled: false, sensitiveMedia: 'off', expandContentWarnings: true, ...(body ?? {}) } })
    }
    if (url.pathname === '/api/dashboard/apps/moderation/preferences') {
      if (request.method === 'POST') prefs.push(body.data)
      return Response.json({ data: prefs })
    }
    if (url.pathname === '/api/dashboard/apps/moderation/filters') {
      if (request.method === 'POST') filters.push(body.data)
      return Response.json({ data: filters })
    }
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
  filters.length = 0
  hasLabelsRoute = true
  refused = new Set()
  refusal = { status: 403, type: 'APP_CONSENT_REQUIRED' }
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

describe('a Pod that has not been given Memory\'s moderation access', () => {
  it('still saves the keyword filters when only the labels route refuses, then says access is needed', async () => {
    refused = new Set(['labels'])
    const error = await applySafetyChoices(account(), { sensitiveMedia: 'hide', keywordFilters: ['Spoilers'] }).catch(e => e)
    expect(error).toBeInstanceOf(ModerationAccessRequiredError)
    expect(error).toMatchObject({ status: 403, type: 'APP_CONSENT_REQUIRED', saved: { sensitiveMediaSaved: false, keywordFiltersAdded: ['Spoilers'] } })
    expect(filters).toHaveLength(1)
    // The plain preference asks the same permission, so it is not tried as a fallback.
    expect(calls.some(call => call.path.endsWith('/preferences'))).toBe(false)
  })

  it('says what was saved when the filters are refused after the sensitive media setting went through', async () => {
    refused = new Set(['filters'])
    const error = await applySafetyChoices(account(), { sensitiveMedia: 'blur', keywordFilters: ['Spoilers'] }).catch(e => e)
    expect(error).toMatchObject({ status: 403, saved: { sensitiveMediaSaved: true, keywordFiltersAdded: [] } })
  })

  it('is never reported as an ended session, and other errors still stop the save', async () => {
    refused = new Set(['labels', 'filters', 'preferences'])
    const error = await applySafetyChoices(account(), { sensitiveMedia: 'show', keywordFilters: ['x'] }).catch(e => e)
    expect(error).toMatchObject({ status: 403, type: 'APP_CONSENT_REQUIRED', saved: { sensitiveMediaSaved: false, keywordFiltersAdded: [] } })
    expect(await readContentSettings(account()).catch(e => e)).toMatchObject({ status: 403, type: 'APP_CONSENT_REQUIRED' })
    expect(await applyContentWarningDisplay(account(), true).catch(e => e)).toMatchObject({ status: 403, type: 'APP_CONSENT_REQUIRED' })

    refusal = { status: 401, type: 'Unauthorized' }
    calls.length = 0
    const expired = await applySafetyChoices(account(), { sensitiveMedia: 'show', keywordFilters: ['x'] }).catch(e => e)
    expect(expired).not.toBeInstanceOf(ModerationAccessRequiredError)
    expect(expired).toMatchObject({ status: 401, type: 'POD_SESSION_EXPIRED' })
    expect(calls.some(call => call.path.endsWith('/filters'))).toBe(false)
  })
})
