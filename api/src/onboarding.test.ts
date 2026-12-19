import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_NOTIFICATIONS,
  DEFAULT_REACH,
  interestsFromQuery,
  MAX_INTERESTS,
  newKeywordFilters,
  normalizeOnboardingPreferences,
  normalizeSafetyChoices,
  normalizeSuggestionActor,
  OnboardingValidationError,
  PROVIDER_SENSITIVE_MEDIA,
  providerFilterFor,
} from './onboarding'
import { providerFailure } from './routes/onboarding'
import { ProviderAccountError, providerOrigin } from './services/ProviderAccount'

const invalidField = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(OnboardingValidationError)
    return (error as OnboardingValidationError).field
  }
  throw new Error('expected a validation error')
}

describe('onboarding preferences', () => {
  test('an empty body gets the defaults', () => {
    expect(normalizeOnboardingPreferences({})).toEqual({
      interests: [],
      language: 'en',
      regions: [],
      notifications: DEFAULT_NOTIFICATIONS,
      contentWarnings: 'collapsed',
      reach: DEFAULT_REACH,
    })
  })

  test('cleans interests: trimmed, collapsed, deduplicated without regard to case', () => {
    const prefs = normalizeOnboardingPreferences({ interests: ['  Open   Source ', 'open source', 'Photography', ''] })
    expect(prefs.interests).toEqual(['Open Source', 'Photography'])
  })

  test('limits interests and their length', () => {
    expect(invalidField(() => normalizeOnboardingPreferences({ interests: Array.from({ length: MAX_INTERESTS + 1 }, (_, i) => `t${i}`) }))).toBe('interests')
    expect(invalidField(() => normalizeOnboardingPreferences({ interests: ['x'.repeat(41)] }))).toBe('interests')
    expect(invalidField(() => normalizeOnboardingPreferences({ interests: [42] }))).toBe('interests')
    expect(invalidField(() => normalizeOnboardingPreferences({ interests: 'Music' }))).toBe('interests')
  })

  test('language is a tag, regions are known and at most two', () => {
    expect(normalizeOnboardingPreferences({ language: 'pt-BR', regions: ['Europe', 'asia'] })).toMatchObject({ language: 'pt-BR', regions: ['europe', 'asia'] })
    expect(invalidField(() => normalizeOnboardingPreferences({ language: 'English' }))).toBe('language')
    expect(invalidField(() => normalizeOnboardingPreferences({ regions: ['mars'] }))).toBe('regions')
    expect(invalidField(() => normalizeOnboardingPreferences({ regions: ['europe', 'asia', 'africa'] }))).toBe('regions')
  })

  test('switches must be booleans; unknown keys are dropped', () => {
    const prefs = normalizeOnboardingPreferences({ notifications: { likes: true, extra: true } })
    expect(prefs.notifications).toEqual({ ...DEFAULT_NOTIFICATIONS, likes: true })
    expect(invalidField(() => normalizeOnboardingPreferences({ notifications: { likes: 'yes' } }))).toBe('notifications.likes')
    expect(invalidField(() => normalizeOnboardingPreferences({ reach: [] }))).toBe('reach')
  })

  test('follow back only counts when followers need approval', () => {
    expect(normalizeOnboardingPreferences({ reach: { followBack: false } }).reach.followBack).toBe(true)
    expect(normalizeOnboardingPreferences({ reach: { approveFollowers: true, followBack: false } }).reach.followBack).toBe(false)
  })

  test('content warnings are collapsed or expanded', () => {
    expect(normalizeOnboardingPreferences({ contentWarnings: 'expanded' }).contentWarnings).toBe('expanded')
    expect(invalidField(() => normalizeOnboardingPreferences({ contentWarnings: 'open' }))).toBe('contentWarnings')
    expect(invalidField(() => normalizeOnboardingPreferences(null))).toBe('body')
  })
})

describe('onboarding safety', () => {
  test('maps the sensitive media choice to the provider values', () => {
    expect(PROVIDER_SENSITIVE_MEDIA).toEqual({ blur: 'warn', show: 'off', hide: 'hide' })
    expect(normalizeSafetyChoices({})).toEqual({ sensitiveMedia: 'blur', keywordFilters: [] })
    expect(invalidField(() => normalizeSafetyChoices({ sensitiveMedia: 'warn' }))).toBe('sensitiveMedia')
  })

  test('filters: a phrase when it has a space, warn, hashtag variants', () => {
    expect(providerFilterFor('Spoilers')).toMatchObject({ pattern: 'Spoilers', terms: ['Spoilers'], matchType: 'word', action: 'warn', includeHashtagVariants: true })
    expect(providerFilterFor('season finale').matchType).toBe('phrase')
  })

  test('adds only keywords the Pod does not already filter', () => {
    const existing = [{ pattern: 'crypto' }, { terms: ['Politics'] }, null, 'junk']
    expect(newKeywordFilters(['Crypto', 'politics', 'Spoilers'], existing)).toEqual(['Spoilers'])
  })
})

describe('suggestions', () => {
  test('interests from a query string', () => {
    expect(interestsFromQuery('Music, music,Tech')).toEqual(['Music', 'Tech'])
    expect(interestsFromQuery(undefined)).toEqual([])
  })

  test('actors must be https without credentials', () => {
    expect(normalizeSuggestionActor('https://mastodon.example/users/ada#main')).toBe('https://mastodon.example/users/ada')
    expect(normalizeSuggestionActor('http://mastodon.example/users/ada')).toBeNull()
    expect(normalizeSuggestionActor('https://user:pw@mastodon.example/users/ada')).toBeNull()
    expect(normalizeSuggestionActor('did:plc:abc')).toBeNull()
  })
})

describe('provider calls', () => {
  test('always go to the origin of the account provider', () => {
    expect(providerOrigin('https://pods.example.org/some/path/')).toBe('https://pods.example.org')
    expect(() => providerOrigin('file:///etc/passwd')).toThrow()
  })

  test('provider errors keep their meaning; anything else is unavailable', () => {
    expect(providerFailure(new ProviderAccountError(429, 'EMAIL_VERIFICATION_RATE_LIMITED', 3600))).toMatchObject({ status: 429, code: 'TOO_MANY_CODES', retryAfterSec: 3600 })
    expect(providerFailure(new ProviderAccountError(410, 'EMAIL_VERIFICATION_CODE_EXPIRED'))).toMatchObject({ status: 410, code: 'CODE_EXPIRED' })
    expect(providerFailure(new ProviderAccountError(401, 'POD_SESSION_EXPIRED'))).toMatchObject({ status: 401 })
    expect(providerFailure(new ProviderAccountError(404, 'SOMETHING_ELSE'))).toMatchObject({ status: 502, code: 'PROVIDER_UNAVAILABLE' })
    expect(providerFailure(new Error('boom'))).toMatchObject({ status: 502 })
  })
})
