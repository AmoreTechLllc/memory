/**
 * The ways people write what a hashtag means, so that #FinalFantasy, #finalfantasy, "final fantasy" and
 * "finalfantasy" all find the same posts. Joined words are taken apart where capitals show it (#FinalFantasy), as
 * others capitalise the same hashtag in their posts, and, as nothing may show it, at each place that leaves two
 * longer words.
 */
import { sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { normalizeHashtag } from '../utils/hashtags'
import { taggedWith } from './hashtagMatch'

/** Shorter halves are too often words of their own: "again" isn't "a gain", nor "therapist" "the rapist". */
const SHORTEST_HALF = 4
const LONGEST_GUESSED = 30
/** Words that start or end other words, and stand beside any: "overtime" isn't "over time". */
const EVERYWHERE = /^(?:about|after|been|before|down|from|have|here|into|just|more|most|once|only|other|over|same|some|such|than|that|them|then|there|these|they|this|those|time|under|until|very|were|what|when|where|which|while|will|with|your)$/

/** Words as a search takes them: "FinalFantasy" as "final fantasy", "WorldCup2026" as "world cup 2026", "NFLDraft" as "nfl draft". */
export function apart(text: string): string {
  return text.trim().replace(/^[#＃]/, '')
    // A name such as iPhone or eBay is one word.
    .replace(/(?<=\p{L}\p{Ll})(?=\p{Lu})|(?<=\p{N})(?=\p{Lu}\p{Ll})/gu, ' ')
    .replace(/(?<=\p{Lu})(?=\p{Lu}\p{Ll}{2})/gu, ' ')
    .replace(/(?<=\p{L}{3})(?=\p{N})/gu, ' ')
    .replace(/[^\p{L}\p{M}\p{N}\u00B7\u30FB\u200C]+/gu, ' ').trim().toLowerCase()
}

/** Every way to cut one long word in two. */
export function halves(word: string): string[] {
  if (!/^\p{L}+$/u.test(word)) return []
  const letters = [...word]
  if (letters.length > LONGEST_GUESSED) return []
  const cuts: string[][] = []
  for (let at = SHORTEST_HALF; at <= letters.length - SHORTEST_HALF; at++) cuts.push([letters.slice(0, at).join(''), letters.slice(at).join('')])
  return cuts.filter(cut => !cut.some(half => EVERYWHERE.test(half))).map(cut => cut.join(' '))
}

const KEPT_MS = 10 * 60_000
const MOST_KEPT = 1000
const kept = new Map<string, { at: number; words: Promise<string | null> }>()

/** How most people who capitalise the hashtag take it apart; null when fewer than two do, so that nobody decides it alone. */
async function readCapitalised(tag: string): Promise<string | null> {
  const recent = (table: string, author: SQL) => sql`(SELECT ${author} AS author, left(p.content, 20000) AS content FROM ${sql.raw(table)} p
    WHERE p.is_public = true AND ${taggedWith(sql`p.hashtags`, tag)} AND p.created_at > now() - interval '90 days'
    ORDER BY p.created_at DESC LIMIT 200)`
  const { rows } = await db.execute(sql`${recent('at_posts', sql`p.author_did`)} UNION ALL
    ${recent('ap_remote_posts', sql`p.author_web_id`)} UNION ALL ${recent('posts', sql`p.author_id::text`)}`)
  const authors = new Map<string, Set<string>>()
  for (const { author, content } of rows as { author: string; content: string }[]) {
    // Mastodon writes #<span>FinalFantasy</span>.
    for (const [, written] of content.replace(/<[^>]*>/g, '').matchAll(/[#＃]([\p{L}\p{M}\p{N}_]+)/gu)) {
      if (normalizeHashtag(written!) !== tag) continue
      const words = apart(written!)
      if (words.includes(' ')) authors.set(words, (authors.get(words) ?? new Set()).add(author))
    }
  }
  const [most] = [...authors].sort(([a, by], [b, others]) => others.size - by.size || (a < b ? -1 : 1))
  return most && most[1].size > 1 ? most[0] : null
}

function capitalised(tag: string): Promise<string | null> {
  const known = kept.get(tag)
  if (known && Date.now() - known.at < KEPT_MS) return known.words
  const words = readCapitalised(tag).catch((error) => {
    kept.delete(tag)
    console.warn('[hashtags] could not read how a hashtag is capitalised:', error instanceof Error ? error.message : error)
    return null
  })
  kept.delete(tag)
  kept.set(tag, { at: Date.now(), words })
  if (kept.size > MOST_KEPT) kept.delete(kept.keys().next().value!)
  return words
}

/** What to look for in posts' text for a hashtag (as normalizeHashtag writes it) that was opened or searched as `words`. Never throws. */
export async function hashtagSpellings(tag: string, words: string): Promise<string[]> {
  if (!words.trim()) return []
  const joined = tag.slice(1).replace(/_/g, '')
  return [...new Set([apart(words), apart(tag), joined, await capitalised(tag) ?? '', ...halves(joined)])].filter(Boolean)
}
