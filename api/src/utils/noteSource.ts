/**
 * A note's HTML as text that can be edited again: what `noteHtml` made, turned back into what was typed. Links written
 * by other apps come back whole (Mastodon hides part of a long address), and a mention as `@name@server`.
 */
import type { TextFormat, TextLink, TextStyle } from './noteHtml'
import { HTML_ENTITIES } from './htmlEntities'
import { placeAfterEdit } from './textMove'

/** `links`: words that lead somewhere, as other apps can write them; Memory's own links are the address itself. */
export interface NoteSource { content: string, formats: TextFormat[], links: TextLink[] }

const STYLE_OF: Record<string, TextStyle> = { strong: 'bold', b: 'bold', em: 'italic', i: 'italic', u: 'underline' }
const BLOCKS = new Set(['p', 'div', 'blockquote', 'ul', 'ol', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

export const decodeEntities = (value: string): string => value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,7}));/gi, (whole, dec, hex, name) => {
  // A space that doesn't break is typed as any other space.
  if (name) return name === 'nbsp' ? ' ' : HTML_ENTITIES.get(name) ?? HTML_ENTITIES.get(name.toLowerCase()) ?? whole
  const code = Number.parseInt(dec ?? hex, dec ? 10 : 16)
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole
})

function attribute(tag: string, name: string): string {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  return decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? '')
}

/** `mentions`: the name a mention has in the post's tags, by where it links and by the account it tells. */
export function noteSource(html: string, mentions: ReadonlyMap<string, string> = new Map()): NoteSource {
  let content = ''
  const formats: TextFormat[] = []
  const links: TextLink[] = []
  const open: Array<{ style: TextStyle, start: number }> = []
  let link: { href: string, start: number, kind: 'mention' | 'tag' | 'url' } | null = null
  /** Line breaks wait for the text that follows them, so none are left at the end. */
  let breaks = 0
  /** Inside <pre> every space and line break counts. */
  let pre = 0

  const write = (text: string) => {
    // Space between two paragraphs or lines belongs to the markup.
    if (!text || (breaks && !pre && !text.trim())) return
    if (breaks && content) {
      content += '\n'.repeat(Math.max(0, breaks - /\n*$/.exec(content.slice(-2))![0].length))
      // Spaces around a tag that ends a line belong to the markup.
      if (!pre) text = text.replace(/^[ \t]+/, '')
    }
    breaks = 0
    // A style or a link starts with its first words, after any line break before them.
    for (const entry of open) if (entry.start < 0) entry.start = content.length
    if (link && link.start < 0) link.start = content.length
    content += text
  }

  for (const [token] of html.matchAll(/<!--[\s\S]*?-->|<[^>]*>|[^<]+|</g)) {
    if (token.startsWith('<!--')) continue
    const tag = /^<(\/?)([a-z][a-z0-9]*)/i.exec(token)
    if (!tag) {
      // A line break in the markup is a space, as a browser shows it.
      write(pre ? decodeEntities(token.replace(/\r\n?/g, '\n')) : decodeEntities(token).replace(/[\t\n\r ]+/g, ' '))
      continue
    }
    const closing = tag[1] === '/'
    const name = tag[2]!.toLowerCase()
    if (name === 'br') breaks += 1
    else if (name === 'li') { if (!closing && content) breaks = Math.max(breaks, 1) }
    else if (BLOCKS.has(name)) {
      if (content) breaks = Math.max(breaks, 2)
      if (name === 'pre') pre = Math.max(0, pre + (closing ? -1 : 1))
    }
    else if (STYLE_OF[name]) {
      const style = STYLE_OF[name]
      if (!closing) open.push({ style, start: -1 })
      else {
        const index = open.findLastIndex(entry => entry.style === style)
        const [entry] = index >= 0 ? open.splice(index, 1) : []
        if (entry && entry.start >= 0 && entry.start < content.length) formats.push({ start: entry.start, end: content.length, style })
      }
    } else if (name === 'a') {
      if (!closing) {
        const classes = attribute(token, 'class').split(/\s+/)
        const href = attribute(token, 'href')
        const kind = classes.includes('hashtag') || /\btag\b/.test(attribute(token, 'rel')) ? 'tag' : classes.includes('mention') || mentions.has(href) ? 'mention' : 'url'
        write('')
        link = { href, start: -1, kind }
      } else if (link) {
        const { href, start, kind } = link
        link = null
        if (start < 0) continue
        const shown = content.slice(start)
        let whole = shown
        if (kind === 'mention') whole = mentions.get(href) ?? fullMention(shown, href)
        // An address shown cut short, or without its "https://", comes back whole; words that link somewhere stay words.
        else if (kind === 'url' && /^https?:\/\//i.test(href) && shown !== href) {
          if (isAddress(shown, href)) whole = href
          else links.push({ start, end: content.length, href })
        }
        if (whole !== shown) {
          content = content.slice(0, start) + whole
          for (const entry of open) if (entry.start > start) entry.start = start
          for (const format of formats) if (format.end > start) format.end = content.length
        }
      }
    }
  }
  return { content, formats: joined(formats), links }
}

/** The links of a note that still have their words in its new text, where those are now. */
export function keptLinks({ content, links }: NoteSource, edited: string): TextLink[] {
  let from = 0
  return links.flatMap(({ start, end, href }) => {
    const at = placeAfterEdit(content, edited, start, end, from)
    if (at === null) return []
    from = at + end - start
    return [{ start: at, end: from, href }]
  })
}

/** "@bob" with the server it links to. "@bob@example.org" and a Bluesky handle ("@bob.example") are whole already. */
function fullMention(shown: string, href: string): string {
  if (!/^@[a-z0-9_-]+$/i.test(shown)) return shown
  try {
    return `${shown}@${new URL(href).host}`
  } catch {
    return shown
  }
}

/** Whether a link's words are its own address, whole or cut short; "github" on a link to github.com is only a word. */
function isAddress(shown: string, href: string): boolean {
  const bare = (value: string) => value.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/(…|\.\.\.)$/, '').replace(/\/$/, '').toLowerCase()
  const text = bare(shown)
  return text.length > 3 && /[./]/.test(text) && bare(href).startsWith(text)
}

/** Neighbouring runs of one style as one, in the order they come in the text. */
function joined(formats: TextFormat[]): TextFormat[] {
  const result: TextFormat[] = []
  for (const format of formats.toSorted((a, b) => a.start - b.start || a.end - b.end)) {
    const last = result.findLast(entry => entry.style === format.style)
    if (last && format.start <= last.end) last.end = Math.max(last.end, format.end)
    else result.push({ ...format })
  }
  return result
}
