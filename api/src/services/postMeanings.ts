/**
 * What the app needs to order For You on the phone by the posts someone wants more or less like: each post's meaning as
 * numbers that can be compared, and what it is about.
 *
 * The numbers are the sidecar's (POST /internal/discovery/meanings): it reads each public post once, with a model of
 * its own. It is sent the words and author of public posts, never who reads them or what anyone thinks of them. Who
 * wants what is known to the account's Pod and its app; here it passes through and isn't stored or logged.
 */
import { interestsForTags, INTERESTS, normalizeTag } from '../interests'
import { plainText } from '../utils/plainText'
import { discoveryRequest } from './Discovery'

/** The sidecar's limits. */
const AT_ONCE = 100
const MAX_TEXT = 2000
const AUTHOR = /^(https?:\/\/[^\s#?]{1,2040}|did:(plc|web):[a-zA-Z0-9._:%-]{1,2000})$/

/** `numbers`: 256 signed bytes in base64. `about`: Wikidata items, hashtags without one, and `interest:` and `category:` names. */
export interface PostTaste { numbers: string | null, about: string[] }
export interface ReadablePost { content: string, title?: string | null, hashtags: readonly string[], authorWebId: string, isPublic: boolean }

const ITEM_OF = new Map(INTERESTS.flatMap(({ tagItems }) => Object.entries(tagItems)))

/** What hashtags stand for: one thing however it is written or in whatever language the catalog knows it. */
export function aboutTags(hashtags: readonly string[]): string[] {
  const tags = hashtags.map(normalizeTag).filter((tag): tag is string => tag !== null)
  return [...new Set([...tags.map(tag => ITEM_OF.get(tag) ?? `#${tag}`), ...interestsForTags(tags).map(id => `interest:${id}`)])]
}

type Answer = { meanings?: ({ numbers?: unknown, category?: unknown } | null)[], complete?: unknown }

/** In the posts' order. Waits `wait` ms at most, and never throws: a post whose meaning isn't known has its hashtags alone. */
export async function tasteOfPosts(posts: readonly ReadablePost[], wait: number, request = discoveryRequest): Promise<{ tastes: PostTaste[], complete: boolean }> {
  const tastes = posts.map((post): PostTaste => ({ numbers: null, about: aboutTags(post.hashtags) }))
  const open = posts.flatMap(({ content, title, authorWebId, isPublic }, index) => {
    const text = [title, plainText(content, MAX_TEXT)].filter(Boolean).join('\n').slice(0, MAX_TEXT)
    return isPublic && text && AUTHOR.test(authorWebId) ? [{ index, text, author: authorWebId }] : []
  })
  const parts = Array.from({ length: Math.ceil(open.length / AT_ONCE) }, (_, part) => open.slice(part * AT_ONCE, (part + 1) * AT_ONCE))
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
  return { tastes, complete: answers.every(Boolean) }
}
