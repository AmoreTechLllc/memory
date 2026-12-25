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
