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
    if (status === 401 || status === 403) throw new ProviderAccountError(401, 'POD_SESSION_EXPIRED')
    if (PASSED_ON.has(status)) {
      const retry = typeof body?.data?.retryAfterSec === 'number' ? body.data.retryAfterSec : undefined
      throw new ProviderAccountError(status, type, retry)
    }
  }
  throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
}

async function call<T>(user: User, method: 'get' | 'post' | 'put' | 'patch', path: string, json?: unknown): Promise<T> {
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
 */
export async function applySafetyChoices(user: User, choices: SafetyChoices) {
  const value = PROVIDER_SENSITIVE_MEDIA[choices.sensitiveMedia]
  // The Pod's labels route keeps it with the other content settings (labelers, adult content, content warnings);
  // a Pod without that route takes it as a plain preference.
  if (!await patchLabelSettings(user, { sensitiveMedia: value })) await setSensitiveMediaPreference(user, value)

  const added: string[] = []
  if (choices.keywordFilters.length) {
    const toAdd = newKeywordFilters(choices.keywordFilters, await listSettings(user, 'filters'))
    for (const term of toAdd) {
      await call(user, 'post', `${MODERATION}/filters`, { data: providerFilterFor(term) })
      added.push(term)
    }
  }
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
