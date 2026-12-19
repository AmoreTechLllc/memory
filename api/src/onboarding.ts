/**
 * What a new account chooses during onboarding, checked before anything is saved.
 *
 * Where each choice lives (no copy is kept twice):
 * - The email proof is the Pod provider's (POST /api/email-verification/*): the address belongs to the account.
 * - Sensitive media and keyword filters are the Pod's moderation settings (/api/dashboard/settings), the same
 *   ones the provider's own settings pages and its feed filtering read, so they apply on both protocols.
 * - Interests, language, regions, notification choices, content-warning display and the reach settings are
 *   Memory's own app preferences (onboarding_preferences).
 */

export const REGIONS = ['europe', 'north_america', 'south_america', 'asia', 'africa', 'oceania'] as const
export type Region = (typeof REGIONS)[number]

export const MAX_INTERESTS = 30
export const MAX_INTEREST_LENGTH = 40
export const MAX_REGIONS = 2
export const MAX_KEYWORD_FILTERS = 50
export const MAX_KEYWORD_LENGTH = 100

export type SensitiveMedia = 'blur' | 'show' | 'hide'
/** The provider's sensitive-media-display values (pod-provider ModerationPage: hide, warn, off). */
export const PROVIDER_SENSITIVE_MEDIA: Record<SensitiveMedia, 'warn' | 'off' | 'hide'> = { blur: 'warn', show: 'off', hide: 'hide' }

export interface NotificationChoices { replies: boolean, followers: boolean, requests: boolean, likes: boolean }
export interface ReachChoices {
  approveFollowers: boolean
  followBack: boolean
  quietNewAccounts: boolean
  followersOnlyMessages: boolean
  allowQuotes: boolean
}

export interface OnboardingPreferences {
  interests: string[]
  language: string
  regions: Region[]
  notifications: NotificationChoices
  contentWarnings: 'collapsed' | 'expanded'
  reach: ReachChoices
}

export interface SafetyChoices {
  sensitiveMedia: SensitiveMedia
  keywordFilters: string[]
}

export const DEFAULT_NOTIFICATIONS: NotificationChoices = { replies: true, followers: true, requests: false, likes: false }
export const DEFAULT_REACH: ReachChoices = {
  approveFollowers: false,
  followBack: true,
  quietNewAccounts: false,
  followersOnlyMessages: false,
  allowQuotes: true,
}

export class OnboardingValidationError extends Error {
  constructor(public readonly field: string, message: string) {
    super(message)
    this.name = 'OnboardingValidationError'
  }
}

const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const CONTROL = /[\u0000-\u001f\u007f]/

function fail(field: string, message: string): never {
  throw new OnboardingValidationError(field, message)
}

/** Trimmed, whitespace collapsed, deduplicated without regard to case, first spelling kept. */
function cleanTextList(value: unknown, field: string, max: number, maxLength: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail(field, `${field} must be a list`)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') fail(field, `${field} must contain only text`)
    const text = item.replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (text.length > maxLength || CONTROL.test(text)) fail(field, `${field} entries must be at most ${maxLength} characters`)
    const key = text.toLocaleLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
  }
  if (out.length > max) fail(field, `${field} can have at most ${max} entries`)
  return out
}

function booleans<T extends object>(value: unknown, defaults: T, field: string): T {
  if (value === undefined) return { ...defaults }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(field, `${field} must be an object`)
  const input = value as Record<string, unknown>
  const out = { ...defaults } as Record<string, boolean>
  for (const key of Object.keys(defaults)) {
    if (input[key] === undefined) continue
    if (typeof input[key] !== 'boolean') fail(`${field}.${key}`, `${field}.${key} must be true or false`)
    out[key] = input[key] as boolean
  }
  return out as T
}

export function normalizeOnboardingPreferences(body: unknown): OnboardingPreferences {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('body', 'Send the onboarding choices as an object')
  const input = body as Record<string, unknown>

  const language = input.language === undefined ? 'en' : input.language
  if (typeof language !== 'string' || !LANGUAGE_TAG.test(language.trim())) fail('language', 'language must be a language tag such as en or pt-BR')

  const regions = cleanTextList(input.regions, 'regions', MAX_REGIONS, 20).map(r => r.toLowerCase())
  for (const region of regions) {
    if (!(REGIONS as readonly string[]).includes(region)) fail('regions', `Unknown region ${region}`)
  }

  const contentWarnings = input.contentWarnings === undefined ? 'collapsed' : input.contentWarnings
  if (contentWarnings !== 'collapsed' && contentWarnings !== 'expanded') fail('contentWarnings', 'contentWarnings must be collapsed or expanded')

  const reach = booleans(input.reach, DEFAULT_REACH, 'reach')
  // Follow back only means something when followers need approval.
  if (!reach.approveFollowers) reach.followBack = DEFAULT_REACH.followBack

  return {
    interests: cleanTextList(input.interests, 'interests', MAX_INTERESTS, MAX_INTEREST_LENGTH),
    language: language.trim(),
    regions: regions as Region[],
    notifications: booleans(input.notifications, DEFAULT_NOTIFICATIONS, 'notifications'),
    contentWarnings,
    reach,
  }
}

export function normalizeSafetyChoices(body: unknown): SafetyChoices {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('body', 'Send the safety choices as an object')
  const input = body as Record<string, unknown>
  const sensitiveMedia = input.sensitiveMedia === undefined ? 'blur' : input.sensitiveMedia
  if (sensitiveMedia !== 'blur' && sensitiveMedia !== 'show' && sensitiveMedia !== 'hide') {
    fail('sensitiveMedia', 'sensitiveMedia must be blur, show or hide')
  }
  return {
    sensitiveMedia,
    keywordFilters: cleanTextList(input.keywordFilters, 'keywordFilters', MAX_KEYWORD_FILTERS, MAX_KEYWORD_LENGTH),
  }
}

/** A Pod moderation filter for one keyword: a phrase when it has a space, hidden behind a warning. */
export function providerFilterFor(term: string) {
  return {
    pattern: term,
    terms: [term],
    matchType: /\s/.test(term) ? 'phrase' : 'word',
    action: 'warn',
    includeHashtagVariants: true,
    duration: 'indefinite',
  }
}

/** The keywords not already filtered on the Pod (compared without regard to case). */
export function newKeywordFilters(wanted: string[], existing: unknown[]): string[] {
  const have = new Set<string>()
  for (const entry of existing) {
    if (!entry || typeof entry !== 'object') continue
    const { pattern, terms } = entry as { pattern?: unknown, terms?: unknown }
    if (typeof pattern === 'string') have.add(pattern.toLocaleLowerCase())
    if (Array.isArray(terms)) for (const t of terms) if (typeof t === 'string') have.add(t.toLocaleLowerCase())
  }
  return wanted.filter(term => !have.has(term.toLocaleLowerCase()))
}

/** Interests from a query string (comma separated), checked like the saved list. */
export function interestsFromQuery(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) return []
  return cleanTextList(value.split(','), 'interests', MAX_INTERESTS, MAX_INTEREST_LENGTH)
}

/** A follow suggestion's actor: an https URI with no credentials, which /follows can follow. */
export function normalizeSuggestionActor(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' || url.username || url.password) return null
    url.hash = ''
    return url.toString()
  } catch {
    return null
  }
}
