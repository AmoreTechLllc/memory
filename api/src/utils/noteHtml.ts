/**
 * What someone typed in the composer, as the HTML a Note carries: paragraphs and line breaks kept, everything else
 * escaped, web addresses, hashtags and resolved mentions linked, and bold, italic and underline where they were set.
 * ActivityPub's `content` is HTML, so text sent as it was typed loses its line breaks and anything after a "<".
 */
import { normalizeHashtag } from './hashtags'

export type TextStyle = 'bold' | 'italic' | 'underline'
/** A styled part of the text, by UTF-16 offsets into it (as JavaScript counts). */
export interface TextFormat { start: number, end: number, style: TextStyle }

/** Words that lead to an address. */
export interface TextLink { start: number, end: number, href: string }

export interface NoteHtmlOptions {
  /** The address of a hashtag's page, for a tag such as "#cats". */
  tagHref: (tag: string) => string
  /** Mentions found in the text, by how they are written there ("@bob@example.org"), with where each links. */
  mentions?: ReadonlyMap<string, string>
  formats?: readonly TextFormat[]
  links?: readonly TextLink[]
}

const STYLE_TAGS: Record<TextStyle, string> = { bold: 'strong', italic: 'em', underline: 'u' }
const STYLES = Object.keys(STYLE_TAGS) as TextStyle[]

export const escapeHtml = (value: string): string => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

const URL_RE = /https?:\/\/[^\s<>"]+/giu
const TAG_RE = /(?<![\p{L}\p{M}\p{N}_&/#])#[\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_\u00B7\u30FB\u200C]{0,62}[\p{L}\p{M}\p{N}_])?/gu
/** `@user@host.tld`, or a Bluesky-style `@handle.tld`. */
const MENTION_RE = /(?<![\p{L}\p{N}_@/.])@(?:[a-z0-9_](?:[a-z0-9_.-]{0,62}[a-z0-9_])?@)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9](?![\p{L}\p{N}_@])/giu

interface Entity { start: number, end: number, kind: 'url' | 'tag' | 'mention', text: string }
/** `href`: where the words lead when that isn't what they say. */
type Linked = Entity & { href?: string }

/** A web address without the punctuation that ends the sentence, or a bracket opened before it. */
function trimUrl(url: string): string {
  let end = url
  for (;;) {
    const last = end.at(-1) ?? ''
    if (/[.,;:!?'*_~|]/u.test(last)) end = end.slice(0, -1)
    else if (last === ')' && (end.match(/\(/g)?.length ?? 0) < (end.match(/\)/g)?.length ?? 0)) end = end.slice(0, -1)
    else return end
  }
}

/** The addresses, hashtags and mentions of a text, in order and never overlapping. */
export function textEntities(text: string): Entity[] {
  const entities: Entity[] = []
  const free = (start: number, end: number) => !entities.some(entity => start < entity.end && end > entity.start)
  for (const match of text.matchAll(URL_RE)) {
    const url = trimUrl(match[0])
    try {
      if (!new URL(url).hostname) continue
    } catch {
      continue
    }
    entities.push({ start: match.index, end: match.index + url.length, kind: 'url', text: url })
  }
  for (const [kind, pattern] of [['mention', MENTION_RE], ['tag', TAG_RE]] as const) {
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length
      if (free(match.index, end)) entities.push({ start: match.index, end, kind, text: match[0] })
    }
  }
  return entities.sort((a, b) => a.start - b.start)
}

/** The mentions written in a text, each once, as typed. */
export const mentionsIn = (text: string): string[] =>
  [...new Set(textEntities(text).filter(entity => entity.kind === 'mention').map(entity => entity.text))]

/** The text's own addresses, tags and mentions, with the links set on words. An address longer than such words wins. */
function withLinks(text: string, links: readonly TextLink[]): Linked[] {
  let entities: Linked[] = textEntities(text)
  for (const { start, end, href } of links) {
    if (!(start >= 0 && start < end && end <= text.length) || !/^https?:\/\//i.test(href) || /\n[^\S\n]*\n/.test(text.slice(start, end))) continue
    const over = entities.filter(entity => start < entity.end && end > entity.start)
    if (over.some(entity => entity.start < start || entity.end > end)) continue
    entities = [...entities.filter(entity => !over.includes(entity)), { start, end, kind: 'url', text: text.slice(start, end), href }]
  }
  return entities.sort((a, b) => a.start - b.start)
}

export function noteHtml(text: string, { tagHref, mentions, formats = [], links = [] }: NoteHtmlOptions): string {
  const entities = withLinks(text, links)
  const styled = formats.filter(({ start, end, style }) =>
    Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= text.length && start < end && style in STYLE_TAGS)

  /** Text from `start` to `end`, each run in its styles. */
  const runs = (start: number, end: number): string => {
    const cuts = [...new Set([start, end, ...styled.flatMap(format => [format.start, format.end])])]
      .filter(cut => cut >= start && cut <= end)
      .sort((a, b) => a - b)
    return cuts.slice(1).map((to, index) => {
      const from = cuts[index]
      const tags = STYLES.filter(style => styled.some(format => format.style === style && format.start <= from && format.end >= to))
        .map(style => STYLE_TAGS[style])
      const inner = escapeHtml(text.slice(from, to)).replace(/\n/g, '<br>')
      return `${tags.map(tag => `<${tag}>`).join('')}${inner}${tags.toReversed().map(tag => `</${tag}>`).join('')}`
    }).join('')
  }
  const link = (entity: Linked): string => {
    const inner = runs(entity.start, entity.end)
    if (entity.kind === 'url') {
      return `<a href="${escapeHtml(entity.href ?? entity.text)}" rel="nofollow noopener noreferrer" target="_blank">${inner}</a>`
    }
    if (entity.kind === 'mention') {
      const href = mentions?.get(entity.text)
      return href ? `<a href="${escapeHtml(href)}" class="u-url mention">${inner}</a>` : inner
    }
    const tag = normalizeHashtag(entity.text)
    return tag ? `<a href="${escapeHtml(tagHref(tag))}" class="mention hashtag" rel="tag">${inner}</a>` : inner
  }

  const paragraphs: string[] = []
  // Paragraphs are parted by an empty line; an address or tag never spans one.
  for (const match of text.matchAll(/(?:(?!\n[^\S\n]*\n)[\s\S])+/g)) {
    let start = match.index
    let end = start + match[0].length
    while (start < end && /\s/u.test(text[start])) start += 1
    while (end > start && /\s/u.test(text[end - 1])) end -= 1
    if (start === end) continue
    let html = ''
    let at = start
    for (const entity of entities) {
      if (entity.end <= start || entity.start >= end) continue
      html += runs(at, entity.start) + link(entity)
      at = entity.end
    }
    paragraphs.push(`<p>${html}${runs(at, end)}</p>`)
  }
  return paragraphs.join('')
}
