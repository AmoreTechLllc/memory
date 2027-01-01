import Elysia, { t } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences } from '../db/schema'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { INTERESTS, tagsForInterests } from '../interests'
import {
  interestsFromQuery,
  normalizeOnboardingPreferences,
  normalizeSafetyChoices,
  OnboardingValidationError,
} from '../onboarding'
import { DiscoveryUnavailableError, suggestAccounts, suggestPacks } from '../services/Discovery'
import {
  applyContentWarningDisplay,
  applySafetyChoices,
  confirmEmailVerificationCode,
  readContentSettings,
  emailVerificationStatus,
  ModerationAccessRequiredError,
  ProviderAccountError,
  sendEmailVerificationCode,
} from '../services/ProviderAccount'
import { followHashtags } from '../services/followedHashtags'
import { wantsAdultContent } from '../services/labelPreferences'
import { podLabelSettingsUrl } from '../services/podSettingsUrl'
import { blockedAmong } from '../services/blockMarks'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

const MAX_SUGGESTIONS = 30
const MAX_PACK_SUGGESTIONS = 12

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
  // The account has not approved Memory's moderation access on the Pod (the same code the labels routes answer).
  APP_CONSENT_REQUIRED: { status: 403, code: 'MODERATION_ACCESS_REQUIRED', key: 'onboarding.moderationAccessRequired' },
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

type PodContentSettings = Awaited<ReturnType<typeof readContentSettings>>

/** The onboarding answers for the provider's sensitive-media values (hide, warn, off). */
const ONBOARDING_SENSITIVE_MEDIA = { warn: 'blur', off: 'show', hide: 'hide' } as const

/**
 * The saved app preferences. How content warnings show is the Pod's setting (every app reads it there): the Pod's
 * value when it answered, else the copy Memory kept when it was saved (contentWarningsFrom says which).
 */
function publicPreferences(row: PreferencesRow | undefined, pod?: PodContentSettings | null) {
  if (!row) return null
  return {
    interests: row.interests,
    language: row.language,
    regions: row.regions,
    notifications: row.notifications,
    contentWarnings: pod ? (pod.expandContentWarnings ? 'expanded' : 'collapsed') : row.contentWarnings,
    contentWarningsFrom: pod ? 'pod' as const : 'memory' as const,
    reach: row.reach,
    completedAt: row.completedAt?.toISOString() ?? null,
  }
}

async function podContentSettings(user: any): Promise<PodContentSettings | null> {
  try {
    return await readContentSettings(user)
  } catch (error) {
    if (providerFailure(error) === UNAVAILABLE) console.warn('[onboarding] Pod content settings unavailable')
    return null
  }
}

async function preferencesOf(userId: number) {
  const [row] = await db.select().from(onboardingPreferences).where(eq(onboardingPreferences.userId, userId)).limit(1)
  return row
}

/**
 * Onboarding for a signed-in account: its email proof (kept by the Pod provider), its safety choices
 * (the Pod's moderation settings), its own app preferences, and follow suggestions for its interests.
 */
const onboardingPlugin = new Elysia({ name: 'onboarding' })
  .use(setupPlugin)
  // Open before sign-up: the interests step comes before the account exists.
  .get('/onboarding/interests', ({ set }: any) => {
    set.headers['cache-control'] = 'public, max-age=3600'
    return { interests: INTERESTS.map(({ id, label, tags }) => ({ id, label, tags })) }
  }, {
    detail: { description: 'The interests onboarding offers, each with the hashtags it follows. Send the ids in PUT /onboarding/preferences.' },
  })
  .get('/onboarding', async ({ user }: any) => {
    const [row, pod] = await Promise.all([preferencesOf(user.userId), podContentSettings(user)])
    let email: unknown = null
    try {
      email = await emailVerificationStatus(user)
    } catch (error) {
      // Onboarding still opens when the provider is slow; the client asks again before the code step.
      if (providerFailure(error) === UNAVAILABLE) console.warn('[onboarding] email status unavailable')
    }
    return {
      email,
      preferences: publicPreferences(row, pod),
      safety: pod ? { sensitiveMedia: ONBOARDING_SENSITIVE_MEDIA[pod.sensitiveMedia] } : null,
    }
  }, {
    ...signedIn,
    detail: { description: 'Where onboarding stands: the email proof from the Pod provider (null when it did not answer), the saved app preferences (null before the first save; contentWarnings is the Pod\'s setting when it answered, contentWarningsFrom pod, else Memory\'s copy) and the Pod\'s sensitive media setting (safety, null when it did not answer).' },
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
    let [row] = await db.insert(onboardingPreferences)
      .values({ userId: user.userId, ...values })
      .onConflictDoUpdate({ target: onboardingPreferences.userId, set: values })
      .returning()
    // Each picked interest is followed as its hashtags on the Pod, once: followedInterests keeps those the Pod
    // took, so a failed follow, or a yes given after the interests were first saved, is tried on the next save.
    // An interest dropped later keeps its tags followed: the person may have come to rely on them, and can
    // unfollow a tag themselves. Only with the person's yes (followInterestHashtags: true), asked when they pick.
    const followed = new Set(row.followedInterests ?? [])
    const toFollow = body?.followInterestHashtags === true ? choices.interests.filter(id => !followed.has(id)) : []
    const tags = tagsForInterests(toFollow)
    let hashtagsFollowed: boolean | null = null
    if (tags.length) {
      try {
        await followHashtags(user, tags)
        hashtagsFollowed = true
        ;[row] = await db.update(onboardingPreferences)
          .set({ followedInterests: [...new Set([...followed, ...toFollow])] })
          .where(eq(onboardingPreferences.userId, user.userId))
          .returning()
      } catch (error) {
        // The choices are saved either way; saving again with the yes retries the follows.
        if (providerFailure(error) === UNAVAILABLE) console.error('[onboarding] following interest hashtags failed', error)
        hashtagsFollowed = false
      }
    }
    // How content warnings show is the Pod's setting, so Paper, other apps and the Pod's pages agree; Memory keeps
    // its copy only for when the Pod can't be reached.
    let contentWarningsSaved = false
    try {
      contentWarningsSaved = await applyContentWarningDisplay(user, choices.contentWarnings === 'expanded')
    } catch (error) {
      if (providerFailure(error) === UNAVAILABLE) console.error('[onboarding] content warning setting not saved on the Pod', error)
    }
    const pod = contentWarningsSaved ? { sensitiveMedia: 'warn' as const, expandContentWarnings: choices.contentWarnings === 'expanded' } : null
    return { ...publicPreferences(row, pod), hashtagsFollowed, contentWarningsSaved }
  }, {
    ...signedIn,
    detail: { description: 'Saves the account\'s app preferences: interests (ids from GET /onboarding/interests), language, regions (up to two), notifications, contentWarnings and reach (reach is kept for later: the Pod does not apply it yet). contentWarnings (collapsed or expanded) is saved on the Pod (expand content warnings), where every app reads it; contentWarningsSaved is false when the Pod did not take it (saving again retries). With followInterestHashtags: true, newly picked interests are followed as their hashtags on the Pod; hashtagsFollowed is false when the Pod did not take them (saving again with the yes retries them) and null when there were none to follow. Errors: 400 INVALID_CHOICES.' },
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
      if (error instanceof ModerationAccessRequiredError) {
        // Not an ended session: the person approves Memory's moderation access on their Pod, then saves again.
        set.status = 403
        let settingsUrl: string | null = null
        try {
          settingsUrl = await podLabelSettingsUrl({ webId: user.getWebId(), token: user.token, endpoint: user.endpoint })
        } catch {
          settingsUrl = null
        }
        return apiError('MODERATION_ACCESS_REQUIRED', translate(locale, 'onboarding.moderationAccessRequired'), {
          settingsUrl,
          sensitiveMediaSaved: error.saved.sensitiveMediaSaved,
          keywordFiltersAdded: error.saved.keywordFiltersAdded,
        })
      }
      return failWith(set, locale, error, 'safety settings')
    }
  }, {
    ...signedIn,
    detail: { description: 'Applies sensitiveMedia (blur, show or hide) and keywordFilters to the Pod\'s moderation settings, which filter on both protocols. Existing filters stay. Errors: 400 INVALID_CHOICES, 403 MODERATION_ACCESS_REQUIRED (the account has not approved Memory\'s moderation access on its Pod; details: settingsUrl, and what was still saved: sensitiveMediaSaved, keywordFiltersAdded), 502 PROVIDER_UNAVAILABLE.' },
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
    try {
      const accounts = await suggestAccounts(tagsForInterests(interests), MAX_SUGGESTIONS)
      const blocked = await blockedAmong(user, accounts.flatMap(account => [account.actorUri, account.did]))
      return { accounts: accounts.filter(account => ![account.actorUri, account.did].some(id => id && blocked.has(id))) }
    } catch (error) {
      if (!(error instanceof DiscoveryUnavailableError)) throw error
      console.error('[onboarding] suggestions unavailable:', error.message)
      set.status = 503
      return apiError('SUGGESTIONS_UNAVAILABLE', translate(locale, 'onboarding.suggestionsUnavailable'))
    }
  }, {
    ...signedIn,
    query: t.Object({ interests: t.Optional(t.String({ maxLength: 2000 })) }),
    detail: { description: 'Accounts suggested for the given interest ids (comma separated; the saved interests when left out), on both protocols: people who feature or post the interests\' hashtags, and popular accounts, each having consented to being found. Follow one with POST /accounts/follow, by its actorUri or, when that is null, its did. Errors: 400 INVALID_CHOICES, 503 SUGGESTIONS_UNAVAILABLE.' },
  })
  .get('/onboarding/pack-suggestions', async ({ user, query, headers, set }: any) => {
    const locale = localeFromHeaders(headers)
    let interests: string[]
    try {
      interests = interestsFromQuery(query.interests)
      if (!interests.length) interests = (await preferencesOf(user.userId))?.interests ?? []
    } catch (error) {
      return invalid(set, locale, error)
    }
    if (!interests.length) return { packs: [] }
    try {
      const packs = await suggestPacks(tagsForInterests(interests), MAX_PACK_SUGGESTIONS, await wantsAdultContent(user))
      const blocked = await blockedAmong(user, packs.map(pack => pack.curator))
      return { packs: packs.filter(pack => !blocked.has(pack.curator)) }
    } catch (error) {
      if (!(error instanceof DiscoveryUnavailableError)) throw error
      console.error('[onboarding] pack suggestions unavailable:', error.message)
      set.status = 503
      return apiError('SUGGESTIONS_UNAVAILABLE', translate(locale, 'onboarding.suggestionsUnavailable'))
    }
  }, {
    ...signedIn,
    query: t.Object({ interests: t.Optional(t.String({ maxLength: 2000 })) }),
    detail: { description: 'Public starter packs and collections suggested for the given interest ids (comma separated; the saved interests when left out), on both protocols, matched by their topic, hashtags and words, from curators who consented to being found; packs for adults only when the account turned adult content on. Open one with GET /starter-packs/view?uri=. Errors: 400 INVALID_CHOICES, 503 SUGGESTIONS_UNAVAILABLE.' },
  })

export default onboardingPlugin
