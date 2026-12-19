import Elysia, { t } from 'elysia'
import { asc, eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences, onboardingSuggestions } from '../db/schema'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import {
  interestsFromQuery,
  MAX_INTEREST_LENGTH,
  normalizeOnboardingPreferences,
  normalizeSafetyChoices,
  normalizeSuggestionActor,
  OnboardingValidationError,
} from '../onboarding'
import {
  applySafetyChoices,
  confirmEmailVerificationCode,
  emailVerificationStatus,
  ProviderAccountError,
  sendEmailVerificationCode,
} from '../services/ProviderAccount'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

const MAX_SUGGESTIONS = 30

// The provider's error types, as the app reports them. Anything else is the provider being unavailable.
const PROVIDER_ERRORS: Record<string, { status: number, code: string, key: string }> = {
  EMAIL_VERIFICATION_CODE_INVALID: { status: 400, code: 'CODE_INVALID', key: 'onboarding.codeInvalid' },
  EMAIL_VERIFICATION_CODE_WRONG: { status: 400, code: 'CODE_WRONG', key: 'onboarding.codeWrong' },
  EMAIL_VERIFICATION_CODE_EXPIRED: { status: 410, code: 'CODE_EXPIRED', key: 'onboarding.codeExpired' },
  EMAIL_VERIFICATION_RATE_LIMITED: { status: 429, code: 'TOO_MANY_CODES', key: 'onboarding.tooManyCodes' },
  EMAIL_VERIFICATION_PAUSED: { status: 503, code: 'EMAIL_PAUSED', key: 'onboarding.mailPaused' },
  EMAIL_UNDELIVERABLE: { status: 422, code: 'EMAIL_UNDELIVERABLE', key: 'onboarding.undeliverable' },
  EMAIL_VERIFICATION_NO_EMAIL: { status: 409, code: 'NO_EMAIL', key: 'onboarding.noEmail' },
  POD_SESSION_EXPIRED: { status: 401, code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  POD_SESSION_MISSING: { status: 401, code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
}
const UNAVAILABLE = { status: 502, code: 'PROVIDER_UNAVAILABLE', key: 'onboarding.providerUnavailable' }

export function providerFailure(error: unknown) {
  if (error instanceof ProviderAccountError) {
    const known = PROVIDER_ERRORS[error.type]
    if (known) return { ...known, retryAfterSec: error.retryAfterSec }
  }
  return UNAVAILABLE
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  const failure = providerFailure(error)
  if (failure === UNAVAILABLE) console.error(`[onboarding] ${label}: Pod provider failed`, error)
  set.status = failure.status
  if ('retryAfterSec' in failure && failure.retryAfterSec) set.headers['retry-after'] = String(failure.retryAfterSec)
  return apiError(failure.code, translate(locale, failure.key))
}

function invalid(set: any, locale: ApiLocale, error: unknown) {
  if (!(error instanceof OnboardingValidationError)) throw error
  set.status = 400
  return apiError('INVALID_CHOICES', translate(locale, 'onboarding.invalidChoices'), [{ path: error.field, message: error.message }])
}

type PreferencesRow = typeof onboardingPreferences.$inferSelect

function publicPreferences(row: PreferencesRow | undefined) {
  if (!row) return null
  return {
    interests: row.interests,
    language: row.language,
    regions: row.regions,
    notifications: row.notifications,
    contentWarnings: row.contentWarnings,
    reach: row.reach,
    completedAt: row.completedAt?.toISOString() ?? null,
  }
}

async function preferencesOf(userId: number) {
  const [row] = await db.select().from(onboardingPreferences).where(eq(onboardingPreferences.userId, userId)).limit(1)
  return row
}

function publicSuggestion(row: typeof onboardingSuggestions.$inferSelect) {
  return {
    id: row.id,
    interest: row.interest,
    actorUri: row.actorUri,
    name: row.name,
    handle: row.handle,
    avatarUrl: row.avatarUrl,
    note: row.note,
  }
}

const optionalText = (max: number) => t.Optional(t.Union([t.String({ maxLength: max }), t.Null()]))
const cleanOptional = (value: string | null | undefined) => {
  const text = value?.replace(/\s+/g, ' ').trim()
  return text ? text : null
}

/**
 * Onboarding for a signed-in account: its email proof (kept by the Pod provider), its safety choices
 * (the Pod's moderation settings), its own app preferences, and follow suggestions for its interests.
 */
const onboardingPlugin = new Elysia({ name: 'onboarding' })
  .use(setupPlugin)
  .get('/onboarding', async ({ user }: any) => {
    const row = await preferencesOf(user.userId)
    let email: unknown = null
    try {
      email = await emailVerificationStatus(user)
    } catch (error) {
      // Onboarding still opens when the provider is slow; the client asks again before the code step.
      if (providerFailure(error) === UNAVAILABLE) console.warn('[onboarding] email status unavailable')
    }
    return { email, preferences: publicPreferences(row) }
  }, {
    ...signedIn,
    detail: { description: 'Where onboarding stands: the email proof from the Pod provider (null when it did not answer) and the saved app preferences (null before the first save).' },
  })
  .post('/onboarding/email/send', async ({ user, headers, set }: any) => {
    const locale = localeFromHeaders(headers)
    try {
      return await sendEmailVerificationCode(user)
    } catch (error) {
      return failWith(set, locale, error, 'send code')
    }
  }, {
    ...signedIn,
    detail: { description: 'Has the Pod provider email a new 6-digit code to the account address. Errors: 409 NO_EMAIL, 422 EMAIL_UNDELIVERABLE, 429 TOO_MANY_CODES (Retry-After), 503 EMAIL_PAUSED, 502 PROVIDER_UNAVAILABLE.' },
  })
  .post('/onboarding/email/confirm', async ({ user, body, headers, set }: any) => {
    const locale = localeFromHeaders(headers)
    try {
      return await confirmEmailVerificationCode(user, body.code)
    } catch (error) {
      return failWith(set, locale, error, 'confirm code')
    }
  }, {
    ...signedIn,
    body: t.Object({ code: t.String({ minLength: 1, maxLength: 16 }) }),
    detail: { description: 'Checks a code with the Pod provider, which records the address as proven. Errors: 400 CODE_INVALID / CODE_WRONG, 410 CODE_EXPIRED, 502 PROVIDER_UNAVAILABLE.' },
  })
  .put('/onboarding/preferences', async ({ user, body, headers, set }: any) => {
    const locale = localeFromHeaders(headers)
    let choices
    try {
      choices = normalizeOnboardingPreferences(body)
    } catch (error) {
      return invalid(set, locale, error)
    }
    const values = { ...choices, updatedAt: new Date() }
    const [row] = await db.insert(onboardingPreferences)
      .values({ userId: user.userId, ...values })
      .onConflictDoUpdate({ target: onboardingPreferences.userId, set: values })
      .returning()
    return publicPreferences(row)
  }, {
    ...signedIn,
    detail: { description: 'Saves the account\'s app preferences: interests, language, regions (up to two), notifications, contentWarnings and reach. Errors: 400 INVALID_CHOICES.' },
  })
  .put('/onboarding/safety', async ({ user, body, headers, set }: any) => {
    const locale = localeFromHeaders(headers)
    let choices
    try {
      choices = normalizeSafetyChoices(body)
    } catch (error) {
      return invalid(set, locale, error)
    }
    try {
      return await applySafetyChoices(user, choices)
    } catch (error) {
      return failWith(set, locale, error, 'safety settings')
    }
  }, {
    ...signedIn,
    detail: { description: 'Applies sensitiveMedia (blur, show or hide) and keywordFilters to the Pod\'s moderation settings, which filter on both protocols. Existing filters stay. Errors: 400 INVALID_CHOICES, 502 PROVIDER_UNAVAILABLE.' },
  })
  .post('/onboarding/complete', async ({ user }: any) => {
    const now = new Date()
    const existing = await preferencesOf(user.userId)
    if (existing?.completedAt) return publicPreferences(existing)
    const defaults = normalizeOnboardingPreferences({})
    const [row] = await db.insert(onboardingPreferences)
      .values({ userId: user.userId, ...defaults, completedAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: onboardingPreferences.userId, set: { completedAt: now, updatedAt: now } })
      .returning()
    return publicPreferences(row)
  }, {
    ...signedIn,
    detail: { description: 'Marks onboarding finished. Safe to repeat.' },
  })
  .get('/onboarding/suggestions', async ({ user, query, headers, set }: any) => {
    const locale = localeFromHeaders(headers)
    let interests: string[]
    try {
      interests = interestsFromQuery(query.interests)
      if (!interests.length) interests = (await preferencesOf(user.userId))?.interests ?? []
    } catch (error) {
      return invalid(set, locale, error)
    }
    if (!interests.length) return { accounts: [] }
    const lowered = interests.map(interest => interest.toLocaleLowerCase())
    const rows = await db.select().from(onboardingSuggestions)
      .where(inArray(onboardingSuggestions.interest, lowered))
      .orderBy(asc(onboardingSuggestions.id))
      .limit(MAX_SUGGESTIONS * 2)
    // One entry per account, under the first of the person's interests it was suggested for.
    const seen = new Set<string>()
    const accounts = []
    for (const row of rows) {
      if (seen.has(row.actorUri)) continue
      seen.add(row.actorUri)
      accounts.push(publicSuggestion(row))
      if (accounts.length >= MAX_SUGGESTIONS) break
    }
    return { accounts }
  }, {
    ...signedIn,
    query: t.Object({ interests: t.Optional(t.String({ maxLength: 2000 })) }),
    detail: { description: 'Accounts that admins suggest for the given interests (comma separated; the saved interests when left out). Follow one with POST /follows.' },
  })
  // Admins choose the suggestions; nobody is suggested from what they did in Memory.
  .get('/admin/onboarding/suggestions', async () => {
    const rows = await db.select().from(onboardingSuggestions).orderBy(asc(onboardingSuggestions.interest), asc(onboardingSuggestions.id))
    return { suggestions: rows.map(publicSuggestion) }
  }, { requireRole: 'admin', detail: { description: 'Every follow suggestion. Admins only.' } })
  .post('/admin/onboarding/suggestions', async ({ user, body, headers, set }: any) => {
    const locale = localeFromHeaders(headers)
    const actorUri = normalizeSuggestionActor(body.actorUri)
    const interest = cleanOptional(body.interest)?.toLocaleLowerCase()
    const avatarUrl = body.avatarUrl ? normalizeSuggestionActor(body.avatarUrl) : null
    if (!actorUri || !interest || interest.length > MAX_INTEREST_LENGTH || (body.avatarUrl && !avatarUrl)) {
      set.status = 400
      return apiError('INVALID_SUGGESTION', translate(locale, 'onboarding.suggestionInvalid'))
    }
    const values = {
      interest,
      actorUri,
      name: cleanOptional(body.name),
      handle: cleanOptional(body.handle),
      avatarUrl,
      note: cleanOptional(body.note),
      addedBy: user.userId,
    }
    const [row] = await db.insert(onboardingSuggestions).values(values)
      .onConflictDoUpdate({
        target: [onboardingSuggestions.interest, onboardingSuggestions.actorUri],
        set: { name: values.name, handle: values.handle, avatarUrl: values.avatarUrl, note: values.note },
      })
      .returning()
    return publicSuggestion(row)
  }, {
    requireRole: 'admin',
    body: t.Object({
      interest: t.String({ minLength: 1, maxLength: MAX_INTEREST_LENGTH }),
      actorUri: t.String({ minLength: 9, maxLength: 2048 }),
      name: optionalText(200),
      handle: optionalText(320),
      avatarUrl: optionalText(2048),
      note: optionalText(280),
    }),
    detail: { description: 'Adds (or updates) an account suggested for an interest. The actor must be an https address that POST /follows can follow. Admins only.' },
  })
  .delete('/admin/onboarding/suggestions/:id', async ({ params, headers, set }: any) => {
    const deleted = await db.delete(onboardingSuggestions).where(eq(onboardingSuggestions.id, params.id)).returning()
    if (!deleted.length) {
      set.status = 404
      return apiError('NOT_FOUND', translate(localeFromHeaders(headers), 'onboarding.suggestionNotFound'))
    }
    return { deleted: true }
  }, {
    requireRole: 'admin',
    params: t.Object({ id: t.Numeric({ minimum: 1 }) }),
    detail: { description: 'Removes a follow suggestion. Admins only.' },
  })

export default onboardingPlugin
