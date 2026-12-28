/**
 * The picture of a web page, for its preview. Most pages name one for sharing (Open Graph, Twitter's cards). An article
 * without that often still has one: in its schema.org data, in older markup, or as the first picture of its text.
 */
import { tagsIn, without } from '../utils/htmlTags'
import { ARTICLE, isNode, pageNodes, typesOf } from './pageKind'

const NAMED = ['og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src', 'thumbnail']
/** Narrower or lower than this is an icon or a button, not what an article shows. */
const LEAST_SIDE = 200
const MAX_TEXT_PICTURES = 30
const DECORATION = /\b(?:avatar|gravatar|logo|icon|emoji|badge|pixel|spacer|sprite|button|author|byline|profile|share|advert|ads?)\b/i

type Attributes = ReadonlyMap<string, string>
type Reader = (tag: string) => Attributes

/** A picture in JSON-LD: an address, an ImageObject, or a list of these. */
function named(value: unknown, depth = 0): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (depth > 2) return null
  if (Array.isArray(value)) return value.slice(0, 5).map(one => named(one, depth + 1)).find(Boolean) ?? null
  return isNode(value) ? named(value.url, depth + 1) ?? named(value.contentUrl, depth + 1) : null
}

/** The widest picture of a `srcset`, whose addresses may hold commas themselves. */
function widest(set: string | undefined): string | null {
  let best: { url: string, size: number } | null = null
  let url = ''
  for (const word of (set ?? '').split(/\s+/)) {
    const [, size, next] = /^(\d+(?:\.\d+)?)[wx](?:,(.*))?$/.exec(word) ?? []
    if (!size) {
      if (word !== ',') url = word
      continue
    }
    if (url && Number(size) > (best?.size ?? 0)) best = { url, size: Number(size) }
    url = next ?? ''
  }
  return best?.url ?? null
}

/** The text of the page's article, or of its main part. */
function articleText(html: string): string | null {
  const lower = html.toLowerCase()
  for (const name of ['article', 'main']) {
    const start = lower.search(new RegExp(`<${name}[\\s>]`))
    const end = lower.lastIndexOf(`</${name}>`)
    if (start >= 0 && end > start) return html.slice(start, end)
  }
  return null
}

/** The first picture of an article's text that isn't part of the page's furniture. */
function inText(html: string, read: Reader): string | null {
  const text = articleText(html)
  if (!text) return null
  const own = without(text, /<(?:nav|aside|footer|noscript|script|style)(?=[\s>])/g, open => `</${open.slice(1)}>`)
  let tried = 0
  for (const tag of tagsIn(own, /<img\s/gi)) {
    if (++tried > MAX_TEXT_PICTURES) return null
    const attributes = read(tag)
    const small = ['width', 'height'].some(side => Number.parseInt(attributes.get(side) ?? '', 10) < LEAST_SIDE)
    const url = [widest(attributes.get('srcset') ?? attributes.get('data-srcset')), attributes.get('data-src'), attributes.get('src')]
      .find(address => address && !address.startsWith('data:'))
    if (!url || small || /\.(?:svg|gif)(?:[?#]|$)/i.test(url)) continue
    const about = `${attributes.get('class') ?? ''} ${attributes.get('id') ?? ''} ${url.split(/[?#]/)[0]!.split('/').at(-1)}`.replace(/[_-]/g, ' ')
    if (!DECORATION.test(about)) return url
  }
  return null
}

/** The address as the page writes it, which may be relative to the page. `read` gives a tag's attributes. */
export function pagePicture(html: string, meta: ReadonlyMap<string, string>, read: Reader): string | null {
  const said = NAMED.map(name => meta.get(name)).find(Boolean)
  if (said) return said
  const plain = without(html, /<!--/g, () => '-->')
  const about = pageNodes(plain).filter(node => typesOf(node).some(type => ARTICLE.test(type)))
  const structured = about.map(node => named(node.image) ?? named(node.thumbnailUrl)).find(Boolean)
  if (structured) return structured
  for (const tag of tagsIn(plain, /<(?:link|meta|img)\s/gi)) {
    const attributes = read(tag)
    const older = attributes.get('rel')?.toLowerCase() === 'image_src' || attributes.get('itemprop')?.toLowerCase() === 'image'
    const url = older ? attributes.get('href') ?? attributes.get('content') ?? attributes.get('src') : null
    if (url && !url.startsWith('data:')) return url
  }
  return inText(plain, read)
}
