/**
 * What a reader is interested in, as hashtags, and whether a post is about it: the interests they chose in onboarding,
 * the hashtags they follow and those they feature on their profile. A post is about a topic by its hashtags, or by the
 * words that it and the page it leads to use.
 */
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences } from '../db/schema'
import type User from '../decorater/User'
import { INTERESTS, interestById } from '../interests'
import { extractHashtagsFromText } from '../utils/hashtags'
import { followedHashtags } from './followedHashtags'
import { getFeaturedHashtags } from './ProviderAccount'

export interface Topics {
  /** Hashtags the reader follows or features, lower case without the #. */
  own: ReadonlySet<string>
  /** The hashtags of each interest they chose. */
  interests: readonly (readonly string[])[]
}
export const NO_TOPICS: Topics = { own: new Set(), interests: [] }

/** What a text is about, as far as its hashtags and words tell. */
export interface Signals { tags: ReadonlySet<string>, words: ReadonlySet<string> }

/** `strength` is 1 for a hashtag on the post and less for a word; `tag` is the topic's hashtag, without the #. */
export interface TopicMatch { tag: string, strength: number }

const WORD_STRENGTH = 0.5
const MAX_TEXT = 5_000
/** A post with more hashtags than this is after readers, not about all of them: each then counts as a word. */
const MOST_TAGS = 12
/** "machine learning" in a text is #machinelearning. */
const LONGEST_PHRASE = 3
/** Too short to be told from a word of another language ("ai" is one in French), unless written in capitals. */
const SHORT = 2

/** Hashtags that are everyday words too: alone in a text they say little about it. */
const EVERYDAY = new Set([
  'photo', 'photos', 'reading', 'books', 'film', 'tv', 'television', 'news', 'international', 'policy', 'running', 'business',
  'research', 'design', 'art', 'apple', 'nature', 'history', 'sport', 'bluesky', 'mastodon', 'beauty', 'parents', 'vacation',
  'travel', 'food', 'illustration', 'wellbeing', 'socialmedia',
])

const bare = (tag: string) => tag.trim().replace(/^#+/, '').normalize('NFKC').toLowerCase()

export function signalsOf(texts: readonly (string | null | undefined)[], hashtags: readonly string[] = []): Signals {
  const tags = new Set(hashtags.slice(0, 200).map(bare).filter(Boolean))
  const words = new Set<string>()
  for (const given of texts) {
    if (!given) continue
    const text = given.slice(0, MAX_TEXT).normalize('NFKC').replace(/<[^<>]*>/g, ' ').replace(/https?:\/\/\S+/g, ' ')
    for (const tag of extractHashtagsFromText(text)) tags.add(bare(tag))
    // A phrase doesn't go on past the end of a sentence.
    for (const part of text.split(/[.,;:!?()[\]"“”|\n]+/)) {
      const found = part.match(/[\p{L}\p{M}\p{N}_'’]+/gu) ?? []
      found.forEach((word, at) => {
        if (word.length > SHORT || word === word.toUpperCase()) words.add(word.toLowerCase())
        for (let length = 2; length <= LONGEST_PHRASE && at + length <= found.length; length += 1) words.add(found.slice(at, at + length).join('').toLowerCase())
      })
    }
  }
  return tags.size > MOST_TAGS ? { tags: new Set(), words: new Set([...words, ...tags]) } : { tags, words }
}

export const allSignals = (all: readonly Signals[]): Signals => ({
  tags: new Set(all.flatMap(({ tags }) => [...tags])), words: new Set(all.flatMap(({ words }) => [...words])),
})

/** The topic of the reader's that this is most clearly about, or null. */
export function topicOf({ tags, words }: Signals, { own, interests }: Topics): TopicMatch | null {
  for (const tag of own) if (tags.has(tag)) return { tag, strength: 1 }
  for (const interest of interests) {
    const tag = interest.find(name => tags.has(name))
    if (tag) return { tag, strength: 1 }
  }
  for (const tag of own) if (words.has(tag) && !EVERYDAY.has(tag)) return { tag, strength: WORD_STRENGTH }
  for (const interest of interests) {
    const said = interest.filter(name => words.has(name))
    const telling = said.find(name => !EVERYDAY.has(name)) ?? (said.length > 1 ? said[0] : undefined)
    if (telling) return { tag: telling, strength: WORD_STRENGTH }
  }
  return null
}

// --- What a reader chose ---------------------------------------------------------------------------------------

const FEATURED_KEPT_MS = 5 * 60_000
const FAILURE_KEPT_MS = 60_000
const WAIT_MS = 1_500
const MAX_KEPT = 2_000
const featured = new Map<string, { until: number, tags: Promise<string[]> }>()

/** The hashtags the reader features, from their Pod. Never throws: without them, or before they arrive, there are none. */
async function featuredTags(user: User, read: (user: User) => Promise<string[]>): Promise<string[]> {
  const webId = user.token && user.endpoint ? user.getWebId() : null
  if (!webId) return []
  let known = featured.get(webId)
  if (!known || known.until <= Date.now()) {
    const entry = { until: Date.now() + FEATURED_KEPT_MS, tags: Promise.resolve<string[]>([]) }
    entry.tags = read(user).catch((error) => {
      console.warn('[topics] featured hashtags unavailable:', error instanceof Error ? error.message : error)
      entry.until = Date.now() + FAILURE_KEPT_MS
      return []
    })
    featured.delete(webId)
    if (featured.size >= MAX_KEPT) featured.delete(featured.keys().next().value as string)
    featured.set(webId, entry)
    known = entry
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<string[]>((resolve) => { timer = setTimeout(() => resolve([]), WAIT_MS) })
  return Promise.race([known.tags, late]).finally(() => clearTimeout(timer))
}

/** The ids of the interests an account chose in onboarding. */
export async function savedInterests(userId: number): Promise<string[]> {
  const [saved] = await db.select({ interests: onboardingPreferences.interests }).from(onboardingPreferences)
    .where(eq(onboardingPreferences.userId, userId)).limit(1)
  return saved?.interests ?? []
}

const LIVE = { interests: savedInterests, followed: followedHashtags, featured: getFeaturedHashtags }

/** The reader's topics. Never throws: what can't be read is left out. */
export async function readerTopics(user: User, sources: typeof LIVE = LIVE): Promise<Topics> {
  const [interests, followed, shown] = await Promise.all([
    sources.interests(user.userId).catch((error) => {
      console.warn('[topics] interests unavailable:', error instanceof Error ? error.message : error)
      return [] as string[]
    }),
    sources.followed(user),
    featuredTags(user, sources.featured),
  ])
  // Onboarding follows the hashtags of the interests picked there, so those are the interest's, not one by one the reader's own.
  const chosen = new Set(interests.flatMap(id => interestById(id)?.tags ?? []))
  return {
    own: new Set([...[...followed].map(bare).filter(tag => !chosen.has(tag)), ...shown.map(bare)]),
    interests: INTERESTS.filter(({ id }) => interests.includes(id)).map(({ tags }) => tags),
  }
}
