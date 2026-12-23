import ky, { HTTPError } from 'ky'
import type User from '../decorater/User'
import { newKeywordFilters, PROVIDER_SENSITIVE_MEDIA, providerFilterFor, type SafetyChoices } from '../onboarding'
import { LABELS_PATH, labelSettingsCache, parseLabelSettings, sessionKey } from './labelPreferences'

/**
 * Calls to the signed-in account's own Pod provider for what the provider owns: the account's email proof
 * and its moderation settings. Always the provider the account signed in with (user.endpoint, one of the
 * configured providers), never an address from a request, with the account's own Pod session.
 */

const TIMEOUT_MS = 10_000
const SENSITIVE_MEDIA_CATEGORY = 'sensitive-media-display'

export interface EmailVerificationStatus {
  email: string | null
  verified: boolean
  verifiedAt: string | null
  sent?: boolean
  expiresInSec?: number
}

/** A provider answer that the app passes on: its status and its error type (EMAIL_VERIFICATION_*). */
export class ProviderAccountError extends Error {
  constructor(public readonly status: number, public readonly type: string, public readonly retryAfterSec?: number) {
    super(type)
    this.name = 'ProviderAccountError'
  }
}

/** The Pod's answer when the account has not granted the app the permission a route needs. */
export const APP_CONSENT_REQUIRED = 'APP_CONSENT_REQUIRED'

export function isConsentRefusal(error: unknown): error is ProviderAccountError {
  return error instanceof ProviderAccountError && error.status === 403 && error.type === APP_CONSENT_REQUIRED
}

/** What applySafetyChoices saved when the Pod refused part of it. */
export interface PartlySavedSafetyChoices {
  sensitiveMediaSaved: boolean
  keywordFiltersAdded: string[]
}

/**
 * The Pod refused part of the safety choices because the account has not approved Memory's moderation access;
 * `saved` is what it did take, so the app can say what is left once the access is granted.
 */
export class ModerationAccessRequiredError extends ProviderAccountError {
  constructor(public readonly saved: PartlySavedSafetyChoices) {
    super(403, APP_CONSENT_REQUIRED)
    this.name = 'ModerationAccessRequiredError'
  }
}

// Statuses whose meaning the app can show the person; anything else is the provider being unavailable.
const PASSED_ON = new Set([400, 404, 409, 410, 422, 429, 503])

export function providerOrigin(endpoint: string): string {
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Pod provider endpoint must be http(s)')
  return url.origin
}

function headers(user: User) {
  if (!user.token) throw new ProviderAccountError(401, 'POD_SESSION_MISSING')
  return { Authorization: `Bearer ${user.token}`, Accept: 'application/json' }
}

async function asProviderError(error: unknown): Promise<never> {
  if (error instanceof HTTPError) {
    const status = error.response.status
    const body = await error.response.clone().json().catch(() => null) as { type?: unknown, data?: { retryAfterSec?: unknown } } | null
    const type = typeof body?.type === 'string' ? body.type : 'PROVIDER_ERROR'
    // The session is fine, but the account has not approved this app's access to that part of the Pod (the
    // permission is asked for on the Pod's app approval screen): not an ended session, so not a 401.
    if (status === 403 && type === APP_CONSENT_REQUIRED) throw new ProviderAccountError(403, APP_CONSENT_REQUIRED)
    // The bell can't be turned on: the account doesn't follow that person, or they don't allow alerts.
    if (status === 403 && type === 'ALERTS_NOT_ALLOWED') throw new ProviderAccountError(403, 'ALERTS_NOT_ALLOWED')
    if (status === 401 || status === 403) throw new ProviderAccountError(401, 'POD_SESSION_EXPIRED')
    if (PASSED_ON.has(status)) {
      const retry = typeof body?.data?.retryAfterSec === 'number' ? body.data.retryAfterSec : undefined
      throw new ProviderAccountError(status, type, retry)
    }
  }
  throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
}

async function call<T>(user: User, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, json?: unknown): Promise<T> {
  try {
    return await ky(`${providerOrigin(user.endpoint)}${path}`, {
      method,
      headers: headers(user),
      json,
      timeout: TIMEOUT_MS,
      // Only reads are retried: a repeated send mails a second code.
      retry: method === 'get' ? 1 : 0,
      redirect: 'error',
    }).json<T>()
  } catch (error) {
    if (error instanceof ProviderAccountError) throw error
    return asProviderError(error)
  }
}

export const emailVerificationStatus = (user: User) =>
  call<EmailVerificationStatus>(user, 'get', '/api/email-verification/status')

export const sendEmailVerificationCode = (user: User) =>
  call<EmailVerificationStatus>(user, 'post', '/api/email-verification/send', {})

export const confirmEmailVerificationCode = (user: User, code: string) =>
  call<EmailVerificationStatus>(user, 'post', '/api/email-verification/confirm', { code })

type SettingsEntry = Record<string, unknown> & { '@id'?: string, id?: string }

// The provider's moderation routes for apps (the same ones the AT bridge reads): they take the owner's own
// session and an app acting for the owner alike.
const MODERATION = '/api/dashboard/apps/moderation'

async function listSettings(user: User, container: 'preferences' | 'filters'): Promise<SettingsEntry[]> {
  const result = await call<{ data?: unknown }>(user, 'get', `${MODERATION}/${container}`)
  return Array.isArray(result?.data) ? result.data as SettingsEntry[] : []
}

/**
 * Applies the onboarding safety choices to the Pod's moderation settings: the sensitive-media preference is
 * set (created or updated), and each keyword not already filtered is added. Nothing already on the Pod is
 * removed, so a person who set filters elsewhere keeps them.
 *
 * A part the Pod refuses for want of the account's approval of Memory's moderation access does not stop the other
 * parts; once they are done, ModerationAccessRequiredError says what was saved. (The plain preference fallback is
 * not tried then: the Pod asks the same permission for it.)
 */
export async function applySafetyChoices(user: User, choices: SafetyChoices) {
  const value = PROVIDER_SENSITIVE_MEDIA[choices.sensitiveMedia]
  let refused = false
  const refusedOnly = (error: unknown) => {
    if (!isConsentRefusal(error)) throw error
    refused = true
  }

  let sensitiveMediaSaved = false
  try {
    // The Pod's labels route keeps it with the other content settings (labelers, adult content, content
    // warnings); a Pod without that route takes it as a plain preference.
    if (!await patchLabelSettings(user, { sensitiveMedia: value })) await setSensitiveMediaPreference(user, value)
    sensitiveMediaSaved = true
  } catch (error) {
    refusedOnly(error)
  }

  const added: string[] = []
  if (choices.keywordFilters.length) {
    try {
      const toAdd = newKeywordFilters(choices.keywordFilters, await listSettings(user, 'filters'))
      for (const term of toAdd) {
        await call(user, 'post', `${MODERATION}/filters`, { data: providerFilterFor(term) })
        added.push(term)
      }
    } catch (error) {
      refusedOnly(error)
    }
  }
  if (refused) throw new ModerationAccessRequiredError({ sensitiveMediaSaved, keywordFiltersAdded: added })
  return { sensitiveMedia: choices.sensitiveMedia, keywordFiltersAdded: added }
}

/** PATCH the Pod's labels route; false when the Pod has no such route (older Pods), so the caller falls back. */
async function patchLabelSettings(user: User, change: Record<string, unknown>): Promise<boolean> {
  try {
    await call(user, 'patch', LABELS_PATH, change)
  } catch (error) {
    if (error instanceof ProviderAccountError && error.status === 404) return false
    throw error
  } finally {
    forgetLabelSettings(user)
  }
  return true
}

/** The Mastodon-style settings the Pod keeps: sensitive media (hide / warn / off) and expand content warnings. */
export async function readContentSettings(user: User): Promise<{ sensitiveMedia: 'hide' | 'warn' | 'off', expandContentWarnings: boolean }> {
  const settings = parseLabelSettings(await call<unknown>(user, 'get', LABELS_PATH))
  if (!settings) throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
  return { sensitiveMedia: settings.sensitiveMedia, expandContentWarnings: settings.expandContentWarnings }
}

/** Whether content warnings start expanded, on the Pod, where every app and the Pod's own pages read it. */
export async function applyContentWarningDisplay(user: User, expanded: boolean): Promise<boolean> {
  return patchLabelSettings(user, { expandContentWarnings: expanded })
}

function forgetLabelSettings(user: User) {
  const key = sessionKey(user)
  if (key) labelSettingsCache.forget(key)
}

async function setSensitiveMediaPreference(user: User, value: string) {
  const preferences = await listSettings(user, 'preferences')
  const existing = preferences.find(entry => entry.category === SENSITIVE_MEDIA_CATEGORY)
  const resourceUri = existing?.['@id'] ?? existing?.id
  if (typeof resourceUri === 'string') {
    if (existing?.value !== value) {
      await call(user, 'put', `${MODERATION}/preferences`, { resourceUri, data: { category: SENSITIVE_MEDIA_CATEGORY, value } })
    }
  } else {
    await call(user, 'post', `${MODERATION}/preferences`, { data: { category: SENSITIVE_MEDIA_CATEGORY, value } })
  }
}

/**
 * Follows hashtags on the Pod, the same followed-hashtag list the provider's own pages keep, so they apply on
 * both protocols. Tags already followed are left as they are. Interest tags are followed without a notification
 * for each post; the person can turn one on later.
 */
export async function followHashtags(user: User, tags: string[]) {
  if (!tags.length) return { added: 0 }
  const result = await call(user, 'post', '/api/dashboard/hashtags/follows/import', {
    data: { tags, options: { notify: false } },
  }) as { data?: { added?: unknown } } | undefined
  return { added: typeof result?.data?.added === 'number' ? result.data.added : 0 }
}

/** One saved feed, as Bluesky keeps it (savedFeedsPrefV2): a feed generator, a list, or the Following timeline. */
export interface SavedFeed {
  id: string
  type: 'feed' | 'list' | 'timeline'
  value: string
  pinned: boolean
}

export type SavedFeedChange =
  | { type: SavedFeed['type'], value: string, pinned: boolean }
  | { type: SavedFeed['type'], value: string, remove: true }

const SAVED_FEEDS = '/api/dashboard/feeds/saved'

function savedFeedsOf(result: { data?: { items?: unknown } } | undefined): SavedFeed[] {
  const items = Array.isArray(result?.data?.items) ? result.data.items as unknown[] : []
  return items.filter((item): item is SavedFeed => {
    const entry = item as Partial<SavedFeed> | null
    return !!entry && typeof entry.id === 'string' && typeof entry.value === 'string' && typeof entry.pinned === 'boolean'
      && (entry.type === 'feed' || entry.type === 'list' || entry.type === 'timeline')
  })
}

/** The account's saved and pinned feeds, the same list a Bluesky app signed in to the Pod shows. */
export async function getSavedFeeds(user: User): Promise<SavedFeed[]> {
  return savedFeedsOf(await call<{ data?: { items?: unknown } }>(user, 'get', SAVED_FEEDS))
}

/** Saves, pins, unpins or removes one feed; the provider changes one feed at a time. */
export async function changeSavedFeed(user: User, change: SavedFeedChange): Promise<SavedFeed[]> {
  return savedFeedsOf(await call<{ data?: { items?: unknown } }>(user, 'post', SAVED_FEEDS, { data: change }))
}

// The account's notifications, kept by the Pod for both protocols, its mutes and blocks already applied.
const NOTIFICATIONS = '/api/notifications'

/** One page of the Pod's grouped notifications (Mastodon 4.3 shape), newest first. */
export function podNotificationGroups(user: User, query: { limit?: number, maxId?: string | null }) {
  const params = new URLSearchParams()
  if (query.limit) params.set('limit', String(query.limit))
  if (query.maxId) params.set('max_id', query.maxId)
  const search = params.size > 0 ? `?${params}` : ''
  return call<{ notification_groups?: unknown, next_max_id?: unknown }>(user, 'get', `${NOTIFICATIONS}/grouped${search}`)
}

/** The Pod's notifications after its read marker (ungrouped, newest first), for the unread count. */
export function podUnreadNotifications(user: User, sinceId: string, limit: number) {
  const params = new URLSearchParams({ since_id: sinceId, limit: String(limit) })
  return call<unknown>(user, 'get', `${NOTIFICATIONS}?${params}`)
}

export const podNotificationMarker = (user: User) =>
  call<{ last_read_id?: unknown }>(user, 'get', `${NOTIFICATIONS}/marker`)

export const podUnreadNotificationCount = (user: User) =>
  call<{ count?: unknown }>(user, 'get', `${NOTIFICATIONS}/unread_count`)

/** Moves the Pod's read marker forward (never back) to this notification. */
export const setPodNotificationMarker = (user: User, lastReadId: string) =>
  call<{ last_read_id?: unknown }>(user, 'post', `${NOTIFICATIONS}/marker`, { last_read_id: lastReadId })

/** The key a browser subscribes to the Pod's Web Push with (PushManager.subscribe's applicationServerKey). */
export const podPushKey = (user: User) => call<{ public_key?: unknown }>(user, 'get', `${NOTIFICATIONS}/push/key`)

/** This device's push subscription on the Pod; a 404 when it has none. */
export const podPushSubscription = (user: User, endpoint: string) =>
  call<PodPushSubscription>(user, 'get', `${NOTIFICATIONS}/push?endpoint=${encodeURIComponent(endpoint)}`)

/** Subscribes (or re-subscribes) this device, for the kinds in alerts. */
export const podPushSubscribe = (
  user: User,
  subscription: { endpoint: string, keys: { p256dh: string, auth: string } },
  alerts: Record<string, boolean>,
) => call<PodPushSubscription>(user, 'post', `${NOTIFICATIONS}/push`, { subscription, alerts, policy: 'all' })

export const podPushUnsubscribe = (user: User, endpoint: string) =>
  call<Record<string, never>>(user, 'delete', `${NOTIFICATIONS}/push`, { endpoint })

/** The people the account gets alerts from (the bell), newest first. */
export function podAlerts(user: User, cursor?: string | null) {
  const search = cursor ? `?${new URLSearchParams({ cursor, limit: '100' })}` : '?limit=100'
  return call<{ items?: unknown, next?: unknown }>(user, 'get', `${NOTIFICATIONS}/alerts${search}`)
}

export function podAlertFor(user: User, subject: { uri?: string | null, did?: string | null }) {
  const params = new URLSearchParams()
  if (subject.uri) params.set('uri', subject.uri)
  if (subject.did) params.set('did', subject.did)
  return call<PodAlert>(user, 'get', `${NOTIFICATIONS}/alerts/subject?${params}`)
}

/** Whether the account has a follow request to the actor that is not answered yet: { pending, since }. */
export const podSentFollowRequest = (user: User, target: string) =>
  call<{ pending?: unknown, since?: unknown }>(user, 'get', `${NOTIFICATIONS}/follow-requests/sent?${new URLSearchParams({ target })}`)

/** Turns the account's alerts for one person on or off; 403 ALERTS_NOT_ALLOWED when it may not. */
export const podSetAlert = (
  user: User,
  subject: { uri?: string | null, did?: string | null },
  alerts: { posts: boolean, replies: boolean },
) => call<PodAlert>(user, 'put', `${NOTIFICATIONS}/alerts`, { uri: subject.uri ?? null, did: subject.did ?? null, ...alerts })

export const podAlertSettings = (user: User) =>
  call<{ delivery?: unknown, allow?: unknown }>(user, 'get', `${NOTIFICATIONS}/alerts/settings`)

export const podSetAlertSettings = (user: User, change: { delivery?: string, allow?: string }) =>
  call<{ delivery?: unknown, allow?: unknown }>(user, 'put', `${NOTIFICATIONS}/alerts/settings`, change)

/** New posts from the people the account gets alerts from, for Stories. */
export const podAlertStories = (user: User) => call<{ people?: unknown }>(user, 'get', `${NOTIFICATIONS}/alerts/stories?limit=30`)

export const podMarkStorySeen = (user: User, subject: string, id: string) =>
  call<Record<string, never>>(user, 'post', `${NOTIFICATIONS}/alerts/stories/seen`, { subject, id })

export interface PodAlert { uri?: unknown, did?: unknown, posts?: unknown, replies?: unknown, created_at?: unknown }

export interface PodPushSubscription { id?: unknown, endpoint?: unknown, alerts?: Record<string, unknown>, policy?: unknown }

/** The account's keyword filters, as the Pod keeps them (the AT bridge reads the same ones for feeds). */
export const keywordFilters = (user: User) => listSettings(user, 'filters')
