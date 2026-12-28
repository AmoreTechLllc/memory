const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

/**
 * Changes only what comes before the last ">": there is no tag after it, and each "<" there would be searched to the
 * end, which takes seconds for a post made of them.
 */
const inTags = (html: string, change: (part: string) => string): string => {
  const end = html.lastIndexOf('>') + 1
  return change(html.slice(0, end)) + html.slice(end)
}
const withoutTags = (html: string) => inTags(html, part => part.replace(/<[^>]*>/g, ''))

/** A bio or profile field as plain text: tags out, paragraphs and line breaks kept, entities decoded. */
export function plainText(html: string | null, max = 2_000): string {
  if (!html) return ''
  const text = decodeHtmlEntities(withoutTags(inTags(html, part => part
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n'))))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
