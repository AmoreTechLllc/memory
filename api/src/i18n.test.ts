import { describe, expect, test } from 'bun:test'
import { applyLocaleHeaders, localeFromHeaders, messages, resolveLocale, supportedLocales, translate } from './i18n'

describe('i18n helpers', () => {
  test('resolves supported locale prefixes from Accept-Language', () => {
    expect(resolveLocale('es-MX,es;q=0.9,en;q=0.8')).toBe('es')
    expect(resolveLocale('fr-CA,fr;q=0.9')).toBe('fr')
    expect(resolveLocale('pt-BR,en;q=0.5')).toBe('pt')
    expect(resolveLocale('ja-JP')).toBe('ja')
    expect(localeFromHeaders({ 'accept-language': 'en-US,en;q=0.9' })).toBe('en')
  })

  test('falls back to English when locale or message key is unknown', () => {
    expect(resolveLocale('de-AT,de;q=0.9')).toBe('en')
    expect(translate('es', 'missing.key')).toBe('missing.key')
  })

  test('applies locale-aware response headers', () => {
    const set = { headers: {} as Record<string, string | number | undefined> }
    applyLocaleHeaders(set, 'es')

    expect(set.headers['content-language']).toBe('es')
    expect(set.headers.vary).toContain('Accept-Language')
  })

  test('has every message in every language, with the same values to fill in', () => {
    const slots = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort()
    for (const locale of supportedLocales) {
      expect(Object.keys(messages[locale]).sort()).toEqual(Object.keys(messages.en).sort())
      for (const [key, text] of Object.entries(messages[locale])) expect([key, slots(text)]).toEqual([key, slots(messages.en[key])])
    }
  })
})
