import { blockedAmong } from './blockMarks'
import { HTTPError } from 'ky'
import { podKy as ky, podRequest } from './podRequest'
import { missingRightIn } from './appRights'
import type User from '../decorater/User'
import { newKeywordFilters, PROVIDER_SENSITIVE_MEDIA, providerFilterFor, type SafetyChoices } from '../onboarding'
import { FEED_ORDERS } from './feedOrder'
import type { FeedEntry, FeedRules } from './ownFeeds'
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
const PASSED_ON = new Set([400, 404, 409, 410, 413, 422, 429, 503])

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
    if ((status === 403 && type === APP_CONSENT_REQUIRED) || await missingRightIn(error)) throw new ProviderAccountError(403, APP_CONSENT_REQUIRED)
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

async function call<T>(user: User, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, json?: unknown, timeout = TIMEOUT_MS): Promise<T> {
  try {
    return await ky(`${providerOrigin(user.endpoint)}${path}`, {
      method,
      headers: headers(user),
      json,
      timeout,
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

const FOLLOWED_HASHTAGS = '/api/dashboard/hashtags/follows'

type FollowedHashtagsAnswer = { data?: { canonicalAccountId?: unknown, hashtags?: unknown } } | undefined

/**
 * Refuses a list that isn't this person's. A Pod from before activity-pods #770 keeps what an app follows under the
 * app itself: one list for everybody who uses Memory, which would show people each other's hashtags.
 */
function requireOwnHashtags(user: User, result: FollowedHashtagsAnswer) {
  const owner = result?.data?.canonicalAccountId
  const plain = (webId: string) => webId.replace(/\/+$/, '')
  if (typeof owner !== 'string' || plain(owner) !== plain(user.getWebId())) throw new ProviderAccountError(502, 'HASHTAGS_OF_ANOTHER_ACCOUNT')
}

function followedHashtagsOf(user: User, result: FollowedHashtagsAnswer): string[] {
  requireOwnHashtags(user, result)
  const items = result?.data?.hashtags
  // Never an empty list for an answer that isn't one: the app would show every tag as unfollowed.
  if (!Array.isArray(items)) throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
  return [...new Set(items
    .map(item => (item as { tag?: unknown } | null)?.tag)
    .filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
    .map(tag => tag.replace(/^#/, '').toLowerCase()))]
}

/** The hashtags the account follows on its Pod, the list the provider's own pages keep: lower case, without the #. */
export async function getFollowedHashtags(user: User): Promise<string[]> {
  return followedHashtagsOf(user, await call(user, 'get', FOLLOWED_HASHTAGS))
}

/** Follows (without a notification for each post) or unfollows one hashtag; the whole list after it. */
export async function changeFollowedHashtag(user: User, tag: string, follow: boolean): Promise<string[]> {
  return followedHashtagsOf(user, follow
    ? await call(user, 'post', FOLLOWED_HASHTAGS, { data: { tag, options: { notify: false } } })
    : await call(user, 'delete', FOLLOWED_HASHTAGS, { data: { tag } }))
}

/**
 * Follows several hashtags on the Pod. Tags already followed are left as they are. Interest tags are followed
 * without a notification for each post; the person can turn one on later.
 */
export async function importFollowedHashtags(user: User, tags: string[]): Promise<void> {
  requireOwnHashtags(user, await call(user, 'post', `${FOLLOWED_HASHTAGS}/import`, { data: { tags, options: { notify: false } } }))
}

const FEATURED_HASHTAGS = '/api/dashboard/hashtags/featured'

function featuredHashtagsOf(user: User, result: FollowedHashtagsAnswer): string[] {
  requireOwnHashtags(user, result)
  const items = result?.data?.hashtags
  if (!Array.isArray(items)) throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
  return items.map(item => (item as { name?: unknown } | null)?.name).filter((name): name is string => typeof name === 'string' && name.length > 0)
}

/** The hashtags the account shows on its profile, in its order and spelling, without the #. */
export async function getFeaturedHashtags(user: User): Promise<string[]> {
  return featuredHashtagsOf(user, await call(user, 'get', FEATURED_HASHTAGS))
}

/** Replaces them (at most 10); the list as the Pod keeps it. */
export async function putFeaturedHashtags(user: User, hashtags: string[]): Promise<string[]> {
  return featuredHashtagsOf(user, await call(user, 'put', FEATURED_HASHTAGS, { data: { hashtags } }))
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

const TASTE_CHOICES = '/api/dashboard/feeds/choices'

/** A post the account wants more or less like; `reason` is what about it, if they said. */
export interface TasteChoice {
  post: string
  event: 'more' | 'less'
  reason: 'topic' | 'person' | 'post' | null
  at: string
}
export interface TasteChoices { max: number, days: number, choices: TasteChoice[] }

function tasteChoicesOf(user: User, result: { data?: { canonicalAccountId?: unknown, max?: unknown, days?: unknown, choices?: unknown } } | undefined): TasteChoices {
  requireOwnHashtags(user, result)
  const { max, days, choices } = result?.data ?? {}
  // Never an empty list for an answer that isn't one.
  if (!Array.isArray(choices) || typeof max !== 'number' || typeof days !== 'number') throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
  return {
    max,
    days,
    choices: (choices as (Partial<TasteChoice> | null)[]).flatMap(item => {
      if (typeof item?.post !== 'string' || typeof item.at !== 'string' || (item.event !== 'more' && item.event !== 'less')) return []
      const reason = item.reason === 'topic' || item.reason === 'person' || item.reason === 'post' ? item.reason : null
      return [{ post: item.post, event: item.event, reason, at: item.at }]
    }),
  }
}

/** What the account wants more and less like, newest first, kept privately on its Pod. */
export async function getTasteChoices(user: User): Promise<TasteChoices> {
  return tasteChoicesOf(user, await call(user, 'get', TASTE_CHOICES))
}

/** Keeps one choice, in place of an earlier one on the same post. */
export async function saveTasteChoice(user: User, choice: Pick<TasteChoice, 'post' | 'event' | 'reason'>): Promise<TasteChoices> {
  return tasteChoicesOf(user, await call(user, 'post', TASTE_CHOICES, { data: choice }))
}

/** Takes back the choice on one post, or all of them. */
export async function removeTasteChoice(user: User, which: { post: string } | { all: true }): Promise<TasteChoices> {
  return tasteChoicesOf(user, await call(user, 'delete', TASTE_CHOICES, { data: which }))
}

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

/** A feed the account made, as its Pod keeps it. */
export interface OwnFeed extends FeedRules {
  id: string
  name: string
  description: string | null
  onHome: boolean
  /** Its own pictures: files on the account's Pod that only the account can read. */
  avatar: string | null
  banner: string | null
  /** The at:// address of its record when everyone may see the feed. */
  publishedAs: string | null
  createdAt: string
  updatedAt: string
}
export type OwnFeedFields = Partial<Pick<OwnFeed, 'name' | 'description' | 'onHome' | 'avatar' | 'banner' | 'publishedAs' | 'include' | 'exclude' | 'together' | 'order'>>

const OWN_FEEDS = '/api/dashboard/feeds/mine'
const FEED_ENTRIES: ReadonlySet<unknown> = new Set(['word', 'account', 'list', 'pack', 'community'])

/** Only the fields and entries Memory knows; an entry of a kind it doesn't know is left out of what it shows. */
function ownFeedOf(raw: unknown): OwnFeed | null {
  const feed = raw as Partial<OwnFeed> | null
  if (!feed || typeof feed.id !== 'string' || typeof feed.name !== 'string' || !Array.isArray(feed.include) || !Array.isArray(feed.exclude)) return null
  const known = (entries: FeedEntry[]) => entries.filter(entry => FEED_ENTRIES.has(entry?.type) && typeof entry.value === 'string')
  return {
    id: feed.id,
    name: feed.name,
    description: typeof feed.description === 'string' ? feed.description : null,
    onHome: feed.onHome === true,
    avatar: typeof feed.avatar === 'string' ? feed.avatar : null,
    banner: typeof feed.banner === 'string' ? feed.banner : null,
    publishedAs: typeof feed.publishedAs === 'string' ? feed.publishedAs : null,
    include: known(feed.include),
    exclude: known(feed.exclude),
    together: feed.together === true,
    order: FEED_ORDERS.find(order => order === feed.order) ?? 'newest',
    createdAt: String(feed.createdAt ?? ''),
    updatedAt: String(feed.updatedAt ?? ''),
  }
}

const oneFeed = (result: { data?: unknown } | undefined): OwnFeed => {
  const feed = ownFeedOf(result?.data)
  if (!feed) throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
  return feed
}

/**
 * What the Pod clearly says of where a feed is published: its address, or null when it isn't or the feed is gone.
 * Undefined when that can't be told: no list, a feed without an id, or one that says nothing of it (an older Pod).
 */
export type PublishedOnPod = (id: string) => string | null | undefined

function publishedOnPod(feeds: unknown): PublishedOnPod {
  if (!Array.isArray(feeds) || !feeds.every(feed => typeof feed?.id === 'string')) return () => undefined
  const said = new Map<string, unknown>(feeds.map(feed => [feed.id, feed.publishedAs]))
  return (id) => {
    if (!said.has(id)) return null
    const publishedAs = said.get(id)
    return typeof publishedAs === 'string' || publishedAs === null ? publishedAs : undefined
  }
}

/** The feeds the account made, oldest first, and how many it can have. */
export async function getOwnFeeds(user: User): Promise<{ max: number, feeds: OwnFeed[], publishedAs: PublishedOnPod }> {
  const { data } = await call<{ data?: { max?: unknown, feeds?: unknown } }>(user, 'get', OWN_FEEDS)
  const feeds = Array.isArray(data?.feeds) ? data.feeds : []
  return { max: Number(data?.max) || 0, feeds: feeds.flatMap(feed => ownFeedOf(feed) ?? []), publishedAs: publishedOnPod(data?.feeds) }
}

export const createOwnFeed = async (user: User, fields: OwnFeedFields) => oneFeed(await call(user, 'post', OWN_FEEDS, fields))
export const updateOwnFeed = async (user: User, id: string, fields: OwnFeedFields) =>
  oneFeed(await call(user, 'patch', `${OWN_FEEDS}/${encodeURIComponent(id)}`, fields))
export const deleteOwnFeed = async (user: User, id: string): Promise<void> => { await call(user, 'delete', `${OWN_FEEDS}/${encodeURIComponent(id)}`) }

/** A picture of a feed the account made, as it is on the Pod. The time limit is for the answer to begin. */
export async function podFeedPicture(user: User, id: string, kind: 'avatar' | 'banner', signal?: AbortSignal): Promise<Response> {
  const begin = new AbortController()
  const timer = setTimeout(() => begin.abort(), 30_000)
  return podRequest(`${providerOrigin(user.endpoint)}${OWN_FEEDS}/${encodeURIComponent(id)}/pictures/${kind}`, {
    headers: { Authorization: `Bearer ${user.token}` },
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, begin.signal]) : begin.signal,
  }).finally(() => clearTimeout(timer))
}

/** A person on a list, by actor URI or DID. */
export interface PersonOnList { value: string, handle?: string }
/** A list of people the account made, as its Pod keeps it. */
export interface OwnList {
  id: string
  /** Its address on the Pod: a public list is a Collection there for anyone. */
  uri: string
  name: string
  description: string | null
  isPublic: boolean
  /** Its copy on ATProto, while it is public. */
  atprotoUri: string | null
  memberCount: number
  /** The first few people, or everyone when one list is asked for. */
  people: PersonOnList[]
  /** Whether the account asked about is on it. */
  hasMember?: boolean
  createdAt: string
  updatedAt: string
}
export type OwnListFields = Partial<Pick<OwnList, 'name' | 'description' | 'isPublic'>> & { members?: PersonOnList[] }

const OWN_LISTS = '/api/dashboard/lists/mine'
const listPath = (id: string) => `${OWN_LISTS}/${encodeURIComponent(id)}`

function ownListOf(raw: unknown): OwnList | null {
  const list = raw as (Partial<OwnList> & { members?: unknown, preview?: unknown }) | null
  if (!list || typeof list.id !== 'string' || typeof list.uri !== 'string' || typeof list.name !== 'string') return null
  const people = Array.isArray(list.members) ? list.members : Array.isArray(list.preview) ? list.preview : []
  return {
    id: list.id,
    uri: list.uri,
    name: list.name,
    description: typeof list.description === 'string' ? list.description : null,
    isPublic: list.isPublic === true,
    atprotoUri: typeof list.atprotoUri === 'string' ? list.atprotoUri : null,
    memberCount: Number(list.memberCount) || 0,
    people: people.flatMap(person => typeof person?.value === 'string' ? [{ value: person.value, ...(typeof person.handle === 'string' ? { handle: person.handle } : {}) }] : []),
    ...(typeof list.hasMember === 'boolean' ? { hasMember: list.hasMember } : {}),
    createdAt: String(list.createdAt ?? ''),
    updatedAt: String(list.updatedAt ?? ''),
  }
}

const oneList = (result: { data?: unknown } | undefined): OwnList => {
  const list = ownListOf(result?.data)
  if (!list) throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
  return list
}

/** The lists the account made, the last changed first, and how many it can have. */
export async function getOwnLists(user: User, member?: string): Promise<{ max: number, lists: OwnList[] }> {
  const { data } = await call<{ data?: { max?: unknown, lists?: unknown } }>(user, 'get', `${OWN_LISTS}${member ? `?${new URLSearchParams({ member })}` : ''}`)
  if (!Array.isArray(data?.lists)) throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
  return { max: Number(data.max) || 0, lists: data.lists.flatMap(list => ownListOf(list) ?? []) }
}

/** A list that was public is first taken off ATProto, which can take a while for a long one. */
const LIST_TIMEOUT_MS = 100_000
export const getOwnList = async (user: User, id: string) => oneList(await call(user, 'get', listPath(id)))
export const createOwnList = async (user: User, fields: OwnListFields) => oneList(await call(user, 'post', OWN_LISTS, fields))
export const updateOwnList = async (user: User, id: string, fields: OwnListFields) => oneList(await call(user, 'patch', listPath(id), fields, LIST_TIMEOUT_MS))
export const changeOwnListPeople = async (user: User, id: string, change: { add?: PersonOnList[], remove?: PersonOnList[] }) =>
  oneList(await call(user, 'post', `${listPath(id)}/members`, change))
export const deleteOwnList = async (user: User, id: string): Promise<void> => { await call(user, 'delete', listPath(id), undefined, LIST_TIMEOUT_MS) }

const TRANSLATION = '/api/translation'
/** The Pod gives its translation service 30 seconds. */
const TRANSLATION_TIMEOUT_MS = 35_000

export interface TranslationService { id: string, name: string, url: string }

/** The service that translates for this account, and its own one when it set one. The Pod never answers the key. */
export interface TranslationStatus {
  available: boolean
  service: TranslationService | null
  /** The Pod provider's service, used when the account has none of its own. */
  providerService: TranslationService | null
  own: { service: TranslationService, url: string | null, free: boolean, readable: boolean } | null
  /** The services the account can set itself; empty when the Pod takes no personal keys. */
  ownServices: TranslationService[]
}

/** A Pod provider without translation, or one from before personal keys, answers less: the rest is filled in. */
const translationStatusOf = (answer: Partial<TranslationStatus> | null): TranslationStatus => ({
  available: answer?.available === true,
  service: answer?.service ?? null,
  providerService: (answer && 'providerService' in answer ? answer.providerService : answer?.service) ?? null,
  own: answer?.own ?? null,
  // None can be set there any more, whatever a Pod from before says: Paper from before offers these.
  ownServices: [],
})

export async function translationStatus(user: User): Promise<TranslationStatus> {
  try {
    return translationStatusOf(await call(user, 'get', TRANSLATION))
  } catch (error) {
    if (error instanceof ProviderAccountError && error.status === 404) return translationStatusOf(null)
    throw error
  }
}

export const translationLanguages = (user: User) =>
  call<{ languages: { tag: string, name: string, source: boolean, target: boolean }[] }>(user, 'get', `${TRANSLATION}/languages`, undefined, TRANSLATION_TIMEOUT_MS)

export const translateTexts = (user: User, request: { texts: string[], target: string, source?: string, format?: 'text' | 'html' }) =>
  call<{ service: TranslationService, target: string, translations: { text: string, source: string | null }[] }>(user, 'post', TRANSLATION, request, TRANSLATION_TIMEOUT_MS)

export const removeOwnTranslation = async (user: User) =>
  translationStatusOf(await call(user, 'delete', `${TRANSLATION}/own`))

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

// Stories people post, kept by the Pod: see services/PodStories.ts.
const STORIES = '/api/stories'
/** The Pod answers within 170 seconds for a video: its media server makes the file every app can play first. */
const POST_STORY_TIMEOUT_MS = 200_000

export interface NewPodStory {
  /** The file on the account's Pod. */
  media: string
  type: 'image' | 'video'
  alt: string
  text?: string
  warning?: string
  seconds?: number
  width?: number
  height?: number
}

/** Whose stories come: those the account is close to (its bells, and whom it interacts with most) or all it follows. */
export const podStories = (user: User, people: 'close' | 'following') =>
  call<{ own?: unknown, people?: unknown }>(user, 'get', `${STORIES}?people=${people}`)

/** One person's live stories, by their address or their ATProto identity. */
export const podStoriesOf = (user: User, who: { uri?: string, did?: string }) =>
  call<{ account?: unknown, unseen?: unknown, items?: unknown }>(user, 'get', `${STORIES}/account?${new URLSearchParams(who)}`)

export const podPostStory = (user: User, story: NewPodStory) =>
  call<Record<string, unknown>>(user, 'post', STORIES, story, POST_STORY_TIMEOUT_MS)

export const podStoriesSeen = (user: User, author: string, to: string) =>
  call<Record<string, never>>(user, 'post', `${STORIES}/seen`, { author, to })

/** The account's own stories that are over, newest first. */
export const podPastStories = (user: User, before?: string) =>
  call<{ items?: unknown, next?: unknown }>(user, 'get', `${STORIES}/past?${new URLSearchParams({ limit: '30', ...(before ? { before } : {}) })}`)

export const podDeleteStory = (user: User, id: string) =>
  call<Record<string, never>>(user, 'delete', `${STORIES}/${encodeURIComponent(id)}`)

export interface PodAlert { uri?: unknown, did?: unknown, posts?: unknown, replies?: unknown, created_at?: unknown }

export interface PodPushSubscription { id?: unknown, endpoint?: unknown, alerts?: Record<string, unknown>, policy?: unknown }

/** The account's keyword filters, as the Pod keeps them (the AT bridge reads the same ones for feeds). */
export const keywordFilters = (user: User) => listSettings(user, 'filters')

// Encrypted Chat on the Pod (/api/chat): the account's MLS messages and KeyPackages, sending one MLS activity, the
// conversations the Pod orders, and the chat vault. All of it is ciphertext the devices made; Memory passes it on
// and never holds a key. The Pod asks for the account's Chat permission (read:chat, write:chat).
const CHAT = '/api/chat'

export interface ChatPage<T = Record<string, unknown>> { items: T[], next: string | number | null }
export interface VaultItemMeta { itemKey: string, kind: string, keyId: string, version: number, modified: string, ciphertext?: string }
export interface VaultItemInput { itemKey: string, kind: string, ciphertext: string, keyId: string, ifVersion?: number }

const query = (params: Record<string, string | number | boolean | undefined | null>) => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

function pageOf<T>(result: unknown): ChatPage<T> {
  const page = result as { items?: unknown, next?: unknown } | null
  const next = typeof page?.next === 'string' || typeof page?.next === 'number' ? page.next : null
  return { items: Array.isArray(page?.items) ? page.items as T[] : [], next }
}

export async function chatMessages(user: User, opts: { cursor?: string, limit?: number } = {}): Promise<ChatPage> {
  return pageOf(await call(user, 'get', `${CHAT}/messages${query(opts)}`))
}

export async function chatOwnKeyPackages(user: User, opts: { cursor?: string, limit?: number } = {}): Promise<ChatPage> {
  return pageOf(await call(user, 'get', `${CHAT}/key-packages${query(opts)}`))
}

export async function chatSend(user: User, activity: Record<string, unknown>): Promise<{ id: string | null }> {
  const result = await call<{ id?: unknown }>(user, 'post', `${CHAT}/outbox`, { activity })
  return { id: typeof result?.id === 'string' ? result.id : null }
}

export async function chatStartConversation(user: User, members: string[]): Promise<{ conversation: string, members: string[] }> {
  const result = await call<{ conversation?: unknown, members?: unknown }>(user, 'post', `${CHAT}/conversations`, { members })
  if (typeof result?.conversation !== 'string') throw new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE')
  return {
    conversation: result.conversation,
    members: Array.isArray(result.members) ? result.members.filter((m): m is string => typeof m === 'string') : [],
  }
}

export async function chatConversationItems(user: User, conversation: string, opts: { after?: number, limit?: number } = {}): Promise<ChatPage<{ id: string, sequence: number }>> {
  return pageOf(await call(user, 'get', `${CHAT}/conversations/items${query({ conversation, ...opts })}`))
}

export async function vaultList(user: User, opts: { kind?: string, cursor?: string, limit?: number, withCiphertext?: boolean } = {}): Promise<ChatPage<VaultItemMeta>> {
  return pageOf(await call(user, 'get', `${CHAT}/vault${query({ ...opts, withCiphertext: opts.withCiphertext ? 'true' : undefined })}`))
}

export async function vaultGet(user: User, itemKey: string): Promise<VaultItemMeta> {
  return call<VaultItemMeta>(user, 'get', `${CHAT}/vault/item${query({ itemKey })}`)
}

export async function vaultPut(user: User, item: VaultItemInput): Promise<VaultItemMeta> {
  return call<VaultItemMeta>(user, 'put', `${CHAT}/vault`, { item })
}

export async function vaultDelete(user: User, itemKey: string, ifVersion?: number): Promise<{ deleted: boolean }> {
  const result = await call<{ deleted?: unknown }>(user, 'delete', `${CHAT}/vault${query({ itemKey, ifVersion })}`)
  return { deleted: result?.deleted === true }
}

/** The account's own Bluesky DID and handle, from its identity binding on the Pod (read:chat), or null for none. */
export async function chatIdentity(user: User): Promise<{ did: string, handle: string | null } | null> {
  const result = await call<{ did?: unknown, handle?: unknown }>(user, 'get', `${CHAT}/identity`)
  if (typeof result?.did !== 'string' || !result.did) return null
  return { did: result.did, handle: typeof result.handle === 'string' && result.handle ? result.handle : null }
}

// Bluesky chat (chat.bsky.*) for people on Bluesky only, through the Pod (/api/chat/bsky): not encrypted, kept by
// Bluesky's chat service as for any Bluesky account. The Pod checks the Chat permission and allows only conversation,
// message, reaction and read-state methods.

/** The chat service's own refusal, such as a person who doesn't take messages: its error name and message. */
export class BlueskyChatRefusal extends Error {
  constructor(public readonly error: string, message: string) {
    super(message)
    this.name = 'BlueskyChatRefusal'
  }
}

// Conversations, group chats, and the account's chat status; the Pod keeps the exact list.
const BSKY_NSID = /^chat\.bsky\.(convo\.[a-zA-Z]{1,40}|group\.[a-zA-Z]{1,40}|actor\.getStatus)$/

const didsOf = (people: unknown): string[] => (Array.isArray(people) ? people : [])
  .map(person => (typeof person === 'string' ? person : (person as { did?: unknown } | null)?.did))
  .filter((did): did is string => typeof did === 'string')

/**
 * Bluesky chat with the account's blocks applied. Bluesky's chat service applies the blocks it can see, which a
 * private block never is: here a chat with someone across a block is left out, their messages in a group too, and no
 * chat is started with them.
 */
export async function blueskyChat(
  user: User,
  method: 'GET' | 'POST',
  nsid: string,
  params: Record<string, string | string[]> | Record<string, unknown>,
  blockedOf: (ids: string[]) => Promise<Set<string>> = ids => blockedAmong(user, ids),
): Promise<unknown> {
  const members = typeof params.members === 'string' ? [params.members] : didsOf(params.members)
  if (members.length && !nsid.endsWith('.removeMembers') && (await blockedOf(members)).size) {
    throw new BlueskyChatRefusal('BlockedActor', 'There is a block between these accounts')
  }
  const answer = await callBlueskyChat(user, method, nsid, params)
  if (method !== 'GET' || !answer || typeof answer !== 'object') return answer
  const body = answer as { convos?: unknown; requests?: unknown; messages?: unknown }
  type Convo = { members?: unknown; kind?: { $type?: unknown } }
  for (const field of ['convos', 'requests'] as const) {
    if (!Array.isArray(body[field])) continue
    const convos = body[field] as Convo[]
    const blocked = await blockedOf(convos.flatMap(convo => didsOf(convo?.members)))
    if (!blocked.size) continue
    // In a group the others stay reachable: only the blocked person's own messages go (below).
    const isGroup = (convo: Convo) => String(convo?.kind?.$type ?? '').includes('group') || didsOf(convo?.members).length > 2
    body[field] = convos.filter(convo => isGroup(convo) || !didsOf(convo?.members).some(did => blocked.has(did)))
  }
  if (Array.isArray(body.messages)) {
    const messages = body.messages as Array<{ sender?: { did?: string } }>
    const blocked = await blockedOf(didsOf(messages.map(message => message?.sender)))
    if (blocked.size) body.messages = messages.filter(message => !blocked.has(message?.sender?.did ?? ''))
  }
  return body
}

async function callBlueskyChat(
  user: User,
  method: 'GET' | 'POST',
  nsid: string,
  params: Record<string, string | string[]> | Record<string, unknown>,
): Promise<unknown> {
  if (!BSKY_NSID.test(nsid)) throw new ProviderAccountError(400, 'CHAT_INVALID')
  let path = `${CHAT}/bsky/${nsid}`
  if (method === 'GET') {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      for (const item of Array.isArray(value) ? value : [value]) if (typeof item === 'string') search.append(key, item)
    }
    const text = search.toString()
    if (text) path += `?${text}`
  }
  try {
    return await ky(`${providerOrigin(user.endpoint)}${path}`, {
      method: method === 'GET' ? 'get' : 'post',
      headers: headers(user),
      json: method === 'POST' ? params : undefined,
      timeout: TIMEOUT_MS,
      // A repeated send would send the message twice.
      retry: method === 'GET' ? 1 : 0,
      redirect: 'error',
    }).json()
  } catch (error) {
    if (error instanceof HTTPError) {
      const body = await error.response.clone().json().catch(() => null) as { type?: unknown, message?: unknown, data?: { error?: unknown } } | null
      if (body?.type === 'BSKY_CHAT_ERROR') {
        const name = typeof body.data?.error === 'string' ? body.data.error.slice(0, 60) : 'InvalidRequest'
        throw new BlueskyChatRefusal(name, typeof body.message === 'string' ? body.message.slice(0, 300) : '')
      }
      if (error.response.status === 404 && body?.type === 'NO_BLUESKY_ACCOUNT') throw new ProviderAccountError(404, 'NO_BLUESKY_ACCOUNT')
    }
    return asProviderError(error)
  }
}
