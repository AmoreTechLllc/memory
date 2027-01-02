/**
 * What the app needs to order For You on the phone by the posts someone wants more or less like: each post's meaning as
 * numbers that can be compared, and what it is about.
 *
 * The numbers are the sidecar's (POST /internal/discovery/meanings): it reads each public post once, with a model of
 * its own. It is sent the words and author of public posts, never who reads them or what anyone thinks of them. Who
 * wants what is known to the account's Pod and its app; here it passes through and isn't stored or logged.
 *
 * For Clips it also says which other videos the same people like (POST /internal/discovery/liked-together): the phone
 * looks whether what its reader liked is among them, so nobody here learns that.
 */
import { interestsForTags, INTERESTS, normalizeTag } from '../interests'
import { plainText } from '../utils/plainText'
import { namesOf } from './entities'
import { discoveryRequest } from './Discovery'

/** The sidecar's limits. */
const AT_ONCE = 100
const MAX_TEXT = 2000
const AUTHOR = /^(https?:\/\/[^\s#?]{1,2040}|did:(plc|web):[a-zA-Z0-9._:%-]{1,2000})$/

/**
 * `numbers`: 256 signed bytes in base64. `about`: Wikidata items, hashtags without one, and `interest:` and `category:` names.
 * `near`: Bluesky videos the same people like, and how much, up to 1.
 */
export interface PostTaste { numbers: string | null, about: string[], near?: [uri: string, closeness: number][] }
export interface ReadablePost { content: string, title?: string | null, hashtags: readonly string[], authorWebId: string, isPublic: boolean, atUri?: string | null }

const ITEM_OF = new Map(INTERESTS.flatMap(({ tagItems }) => Object.entries(tagItems)))

/** What a hashtag stands for: its Wikidata item, or itself. */
export function aboutTag(hashtag: string): string | null {
  const tag = normalizeTag(hashtag)
  return tag === null ? null : ITEM_OF.get(tag) ?? `#${tag}`
}

/** What hashtags stand for: one thing however it is written or in whatever language the catalog knows it. */
export function aboutTags(hashtags: readonly string[]): string[] {
  const tags = hashtags.map(normalizeTag).filter((tag): tag is string => tag !== null)
  return [...new Set([...tags.map(tag => ITEM_OF.get(tag) ?? `#${tag}`), ...interestsForTags(tags).map(id => `interest:${id}`)])]
}

/** The Wikidata items these posts name, of those Explore's headlines made known already: Wikidata isn't asked about posts. */
const knownItems = async (texts: readonly string[]): Promise<string[][]> => (await namesOf(texts, false)).map(names => names.map(({ entity }) => entity.item))

type Together = { videos?: { uri?: unknown, near?: unknown }[] }

/** Which videos the same people like, by address. Never throws: without an answer there are none. */
async function likedTogether(uris: readonly string[], wait: number, request: typeof discoveryRequest): Promise<Map<string, NonNullable<PostTaste['near']>>> {
  if (!uris.length) return new Map()
  try {
    const { videos } = await request<Together>('liked-together', { posts: [...new Set(uris)].slice(0, AT_ONCE) }, wait, true)
    return new Map((Array.isArray(videos) ? videos : []).flatMap(({ uri, near }) => typeof uri === 'string' && Array.isArray(near)
      ? [[uri, near.filter((one): one is [string, number] => Array.isArray(one) && typeof one[0] === 'string' && typeof one[1] === 'number')] as const] : []))
  } catch {
    return new Map()
  }
}

type Answer = { meanings?: ({ numbers?: unknown, category?: unknown } | null)[], complete?: unknown }

/** In the posts' order. Waits `wait` ms at most, and never throws: a post whose meaning isn't known has its hashtags alone. */
export async function tasteOfPosts(posts: readonly ReadablePost[], wait: number, request = discoveryRequest, { near = false, items = knownItems }: { near?: boolean, items?: typeof knownItems } = {}): Promise<{ tastes: PostTaste[], complete: boolean }> {
  const tastes = posts.map((post): PostTaste => ({ numbers: null, about: aboutTags(post.hashtags) }))
  const open = posts.flatMap(({ content, title, authorWebId, isPublic }, index) => {
    const text = [title, plainText(content, MAX_TEXT)].filter(Boolean).join('\n').slice(0, MAX_TEXT)
    return isPublic && text && AUTHOR.test(authorWebId) ? [{ index, text, author: authorWebId }] : []
  })
  const parts = Array.from({ length: Math.ceil(open.length / AT_ONCE) }, (_, part) => open.slice(part * AT_ONCE, (part + 1) * AT_ONCE))
  const reading = Promise.all([
    items(open.map(({ text }) => text)),
    likedTogether(near ? posts.flatMap(({ atUri, isPublic }) => (isPublic && atUri?.startsWith('at://') ? [atUri] : [])) : [], wait, request),
  ])
  const answers = await Promise.all(parts.map(async (part) => {
    try {
      const { meanings, complete } = await request<Answer>('meanings', { posts: part.map(({ text, author }) => ({ text, author })) }, wait, true)
      if (!Array.isArray(meanings) || meanings.length !== part.length) return false
      part.forEach(({ index }, place) => {
        const meaning = meanings[place]
        const taste = tastes[index]!
        if (typeof meaning?.numbers === 'string') taste.numbers = meaning.numbers
        if (typeof meaning?.category === 'string') taste.about.push(`category:${meaning.category}`)
      })
      return complete === true
    } catch {
      return false
    }
  }))
  const [named, together] = await reading
  open.forEach(({ index }, place) => {
    const taste = tastes[index]!
    taste.about = [...new Set([...taste.about, ...named[place] ?? []])]
  })
  posts.forEach(({ atUri }, index) => {
    const others = atUri && together.get(atUri)
    if (others && others.length) tastes[index]!.near = others
  })
  return { tastes, complete: answers.every(Boolean) }
}
