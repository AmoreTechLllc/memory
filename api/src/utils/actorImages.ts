import { isPublicHttpUrl } from './urlGuards'

const MAX_URL_LENGTH = 3072

/**
 * The address of an ActivityPub picture (an actor's `icon` or `image`): a plain address, an Image, a Link, or a list
 * of any of these (Bridgy Fed sends lists), the first usable one. Only public addresses, since browsers load them.
 */
export function actorImageUrl(value: unknown, depth = 0): string | null {
  if (depth > 4 || value === null || value === undefined) return null
  if (typeof value === 'string') return value.length <= MAX_URL_LENGTH && isPublicHttpUrl(value) ? value : null
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 10)) {
      const url = actorImageUrl(entry, depth + 1)
      if (url) return url
    }
    return null
  }
  if (typeof value !== 'object') return null
  const image = value as Record<string, unknown>
  return actorImageUrl(image.url, depth + 1) ?? actorImageUrl(image.href, depth + 1)
}

const MAX_ALT_LENGTH = 1500

/** How an actor describes that picture (its `name`, or its `summary`), or null when it doesn't. */
export function actorImageAlt(value: unknown): string | null {
  const image = (Array.isArray(value) ? value.slice(0, 10) : [value]).find(entry => actorImageUrl(entry))
  if (!image || typeof image !== 'object') return null
  const { name, summary } = image as Record<string, unknown>
  const words = [name, summary].find((text): text is string => typeof text === 'string' && text.trim().length > 0)
  return words?.trim().slice(0, MAX_ALT_LENGTH) ?? null
}
