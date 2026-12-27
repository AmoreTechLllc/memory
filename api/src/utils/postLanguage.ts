/**
 * The language a post says it is in: the key of ActivityPub's `contentMap`, an entry of `langs` on ATProto. Only what
 * the author declared; nothing is guessed. The sidecar reads both the same way (protocol-bridge/text/PostLanguage.ts).
 */

/** Longest language tag that is kept. */
export const MAX_LANGUAGE_TAG = 35

/** A BCP 47 tag in its usual spelling ("pt-br" is "pt-BR"); null for what is not one, and for "undetermined". */
export function languageTag(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_LANGUAGE_TAG) return null
  try {
    const tag = Intl.getCanonicalLocales(value.trim().replace(/_/g, '-'))[0] ?? null
    return !tag || tag.length > MAX_LANGUAGE_TAG || /^(?:und|mul|zxx|mis)(?:-|$)/.test(tag) ? null : tag
  } catch {
    return null
  }
}

/** The language of an ActivityPub object's `content`: with several in its `contentMap`, the one with the same words. */
export function languageOfApObject(object: Record<string, unknown>): string | null {
  const map = object['contentMap']
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null
  const entries = Object.entries(map)
  const found = entries.length === 1 ? entries[0] : entries.find(([, content]) => typeof content === 'string' && content === object['content'])
  return languageTag(found?.[0])
}

/** The first language an ATProto record names. */
export function languageOfAtRecord(record: unknown): string | null {
  const langs = (record as { langs?: unknown } | null)?.langs
  return Array.isArray(langs) ? langs.map(languageTag).find(Boolean) ?? null : null
}
