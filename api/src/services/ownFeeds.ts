/**
 * The feeds a person makes: their Pod keeps the rules (what goes in, what stays out), Memory finds the posts. Pure
 * matching here, over posts of both networks; the routes are in routes/ownFeeds.ts.
 *
 * What goes in is looked up in the database, as a hashtag's timeline is: a word finds the word, the phrase and the
 * hashtag, on the fediverse only by authors who allow that. What stays out is applied last, to everything a post
 * shows (its quote, the post it answers, its link, its pictures' descriptions), so that it always wins.
 */
import { normalizeHashtag } from '../utils/hashtags'
import { plainText } from '../utils/plainText'
import { withCopiesOf, withOriginalAccounts } from './bridgedCopies'
import type { FeedOrder } from './feedOrder'
import { apart, hashtagSpellings } from './hashtagSpellings'

export type FeedEntry =
  | { type: 'word', value: string, about?: { id: string, name: string } }
  | { type: 'account', value: string, handle?: string }
  | { type: 'list' | 'pack' | 'community', value: string, name?: string }
/** `about`: the one thing the word means here, by its Wikidata item ("Cloud", the character); without it, whatever it means. */
/** `together`: only posts that have one of the words and are by one of the people or in one of the communities; otherwise either is enough. */
export interface FeedRules { include: FeedEntry[], exclude: FeedEntry[], together?: boolean, order?: FeedOrder }
/** Who is in each list and starter pack, by its address; null for one that can't be read now. */
export type Members = ReadonlyMap<string, readonly string[] | null>
const NOBODY: Members = new Map()

/** The accounts an entry stands for. */
const accountsOf = (entry: FeedEntry, members: Members): readonly string[] =>
  entry.type === 'word' ? [] : entry.type === 'account' ? [entry.value] : members.get(entry.value) ?? []
/** `communities`: groups of either network; what they passed on to their members is in the feed, whoever wrote it. */
export interface FeedMatch {
  tags: string[]
  words: string[]
  authorIds: string[]
  communities: string[]
  /** Whose posts show also from a limited server, when that isn't the people in the feed: someone else chose those. */
  chosen?: ReadonlySet<string>
}

/**
 * The hashtag of a name: "Final Fantasy" is #finalfantasy. Null when it can't be one. What already is a hashtag stays
 * as it is written: some have a dot or joiner inside ("初音ミク・ライブ"). The Pod does the same.
 */
export function tagOf(word: string): string | null {
  const written = word.normalize('NFKC').trim()
  return normalizeHashtag(written.replace(/[\u00B7\u30FB\u200C]+$/u, '')) ?? normalizeHashtag(written.replace(/[^\p{L}\p{M}\p{N}_]+/gu, ''))
}

/** What to look up for what goes into a feed. */
export async function feedMatch(include: readonly FeedEntry[], members: Members = NOBODY, spellings = hashtagSpellings): Promise<FeedMatch> {
  const words = include.flatMap(entry => entry.type === 'word' ? entry.value : [])
  const tags = words.map(tagOf)
  const found = await Promise.all(words.map((word, index) => {
    const tag = tags[index]
    return tag ? spellings(tag, word) : [apart(word)].filter(Boolean)
  }))
  return {
    tags: [...new Set(tags.filter((tag): tag is string => !!tag))],
    words: [...new Set(found.flat())],
    authorIds: [...withOriginalAccounts(include.flatMap(entry => accountsOf(entry, members)))],
    communities: [...new Set(include.flatMap(entry => entry.type === 'community' ? entry.value : []))],
  }
}

/** A post as far as the rules look at it. */
export interface MatchedPost {
  content: string
  source?: 'activitypods' | 'atproto'
  /** Set on a post written in Memory. */
  authorId?: number | null
  title?: string | null
  summary?: string | null
  hashtags?: readonly string[] | null
  authorWebId: string
  media?: readonly { alt?: string | null }[]
  linkCard?: { url?: string | null, title?: string | null, description?: string | null }
  quoted?: { post: MatchedPost | null }
  answered?: { post: MatchedPost | null }
}

/** Scripts written without spaces between words, where a word is found anywhere in the text. */
export const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const LONGEST_READ = 100_000

export const wordsIn = (text: string): string[] => text.slice(0, LONGEST_READ).normalize('NFKC').match(/[\p{L}\p{M}\p{N}]+/gu) ?? []

interface Read { words: string[], lower: string[], tags: Set<string> }

const read = (texts: readonly (string | null | undefined)[], hashtags: readonly string[] = []): Read => {
  const words = texts.flatMap(text => text ? wordsIn(text) : [])
  return { words, lower: words.map(word => word.toLowerCase()), tags: new Set(hashtags.map(tag => wordsIn(tag).join('').toLowerCase())) }
}

/** HTML from the fediverse; Bluesky's posts and those written here are plain text, where "<spoilers>" is a word like any other. */
const isHtml = ({ source, authorId }: MatchedPost) => source !== 'atproto' && authorId == null

const ownTexts = (post: MatchedPost) => [post.title, isHtml(post) ? plainText(post.content, LONGEST_READ) : post.content]

/** Whether a text has the word: joined, apart or as a hashtag, never as part of another word. */
function has({ words, lower, tags }: Read, value: string): boolean {
  const parts = wordsIn(value)
  const wanted = parts.join('')
  const key = wanted.toLowerCase()
  if (!key) return false
  if (tags.has(key)) return true
  if (UNSPACED.test(key)) {
    const text = lower.join(' ')
    return text.includes(key) || text.includes(parts.join(' ').toLowerCase())
  }
  // "IT" and "US" are also everyday words: written small they say nothing. As in a hashtag's timeline.
  const inCapitals = /^[a-z]{1,2}$/.test(key)
  return lower.some((first, start) => {
    if (!key.startsWith(first)) return false
    let joined = ''
    for (let at = start; at < lower.length && joined.length < key.length; at++) joined += lower[at]
    return joined === key && (!inCapitals || words[start] === key.toUpperCase())
  })
}

/** Whether a post itself says a word, as it is looked up. */
export const saysWord = (post: MatchedPost, word: string): boolean => has(read(ownTexts(post), post.hashtags ?? []), word)

/** Everything a post shows as text, with its quote and the post it answers. */
export function shownTexts(post: MatchedPost): { text: string, hashtags: string[] } {
  const all = [post, post.quoted?.post, post.answered?.post].filter((shown): shown is MatchedPost => !!shown)
  return {
    text: all.flatMap(shown => [...ownTexts(shown), shown.summary, ...(shown.media ?? []).map(item => item.alt), shown.linkCard?.title, shown.linkCard?.description]).filter(Boolean).join('\n').slice(0, LONGEST_READ),
    hashtags: all.flatMap(shown => shown.hashtags ?? []),
  }
}

/** Which of what goes in a post is there for: the first entry that fits, to say so with the post. */
export function becauseOf(include: readonly FeedEntry[], members: Members = NOBODY): (post: MatchedPost, communities?: ReadonlySet<string>) => FeedEntry | null {
  const accounts = include.map(entry => entry.type === 'word' ? null : withOriginalAccounts(accountsOf(entry, members)))
  return (post, communities) => {
    const text = read(ownTexts(post), post.hashtags ?? [])
    return include.find((entry, index) => entry.type === 'word' ? has(text, entry.value)
      : entry.type === 'community' ? !!communities?.has(entry.value) : accounts[index]!.has(post.authorWebId)) ?? null
  }
}

/** What keeps a post out, if anything does: its author or a word anywhere in what it shows, its quote and the post it answers included. */
export function keptOutBy(exclude: readonly FeedEntry[]): (post: MatchedPost) => FeedEntry | null {
  const words = exclude.filter(entry => entry.type === 'word')
  // Both network's sides of an account, however its address is written.
  const accounts = exclude.flatMap(entry => entry.type === 'account' ? [{ entry, ids: withCopiesOf([entry.value, entry.value.toLowerCase()]) }] : [])
  const out = (post: MatchedPost): FeedEntry | null => {
    const author = accounts.find(({ ids }) => ids.has(post.authorWebId) || ids.has(post.authorWebId.toLowerCase()))
    if (author) return author.entry
    if (words.length) {
      const { linkCard } = post
      const text = read([
        ...ownTexts(post), post.summary, ...(post.media ?? []).map(item => item.alt),
        linkCard?.title, linkCard?.description,
      ], post.hashtags ?? [])
      const word = words.find(({ value }) => has(text, value))
      if (word) return word
    }
    for (const shown of [post.quoted?.post, post.answered?.post]) {
      const found = shown && out(shown)
      if (found) return found
    }
    return null
  }
  return exclude.length ? out : () => null
}

export function staysOut(exclude: readonly FeedEntry[]): (post: MatchedPost) => boolean {
  const by = keptOutBy(exclude)
  return post => by(post) !== null
}
