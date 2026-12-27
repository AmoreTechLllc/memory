import { languageTag } from './utils/postLanguage'

/** Where the Pod keeps the language a person uses it in: its pages, mails and other apps read it there too. */
const FIELD = 'schema:knowsLanguage'
const FIELD_ALIASES = ['http://schema.org/knowsLanguage', 'https://schema.org/knowsLanguage']

/** The language on an account's profile, or null when none is set. */
export function profileLanguage(actor: Record<string, unknown>): string | null {
  const value = [FIELD, ...FIELD_ALIASES].map(field => actor[field]).find(found => found !== undefined)
  return languageTag(Array.isArray(value) ? value[0] : value)
}

/** The profile with this language, and everything else as it was. */
export function withProfileLanguage(actor: Record<string, unknown>, language: string): Record<string, unknown> {
  const next: Record<string, unknown> = { ...actor, [FIELD]: language }
  for (const alias of FIELD_ALIASES) delete next[alias]
  return next
}
