/**
 * Which stored posts belong to a hashtag: those tagged with it and, for a hashtag's own timeline, public posts that
 * use it as plain words ("NFL" for #NFL, "super bowl" for #SuperBowl): the two are one subject.
 *
 * Being found by a hashtag needs no permission: the author wrote it to be found. Being found by any word of a post
 * does on the fediverse, so a post from there only matches by its text when its author's account asks to be
 * searchable (Mastodon's `indexable`, FEP-268d's `searchableBy`) and the post doesn't say otherwise. That is
 * read again daily for the authors a timeline shows, and no longer counts after 30 days.
 */
import { sql, type SQL } from 'drizzle-orm'
import { postText } from '../db/postText'
import { normalizeHashtag } from '../utils/hashtags'

/** Hashtags by which authors keep their posts out of search. The sidecar has the same list (utils/searchConsent.ts). */
const OPT_OUT_TAGS = [
  'noai', 'noindex', 'noindexing', 'nocrawl', 'nocrawling', 'noscrape', 'noscraping',
  'nobot', 'nobots', 'robotstxt', 'nollm', 'nollms', 'nosearch',
]

/** The tables with posts: Bluesky's, the fediverse's, and those written here. */
export type PostTable = 'at_posts' | 'ap_remote_posts' | 'posts'

export interface HashtagMatch {
  /** As normalizeHashtag writes them. */
  tags: readonly string[]
  /** Also posts whose text has one of these (see hashtagSpellings); several words count one after the other. */
  words?: readonly string[]
  viewerIds?: ReadonlySet<string>
}

const textArray = (values: readonly string[]) => sql`ARRAY[${sql.join(values.map(value => sql`${value}`), sql`, `)}]::text[]`

/** Stored with one of these hashtags: fediverse posts keep their tags without the #, the others with it. */
export const taggedWith = (hashtags: SQL, ...tags: string[]): SQL =>
  sql`${hashtags} && ${textArray(tags.flatMap(tag => [tag, tag.slice(1)]))}`

/** Whether an account's bio or tags keep it out of search. */
export function hasOptOutTag(tags: Iterable<string>): boolean {
  for (const tag of tags) if (OPT_OUT_TAGS.includes(normalizeHashtag(tag)?.slice(1) ?? '')) return true
  return false
}

/** The post has one of these. */
function usesWords(table: PostTable, alias: SQL, words: readonly string[]): SQL {
  const text = postText(sql`${alias}.${sql.raw(table === 'posts' ? 'name' : 'title')}`, sql`${alias}.content`)
  const has = (some: readonly string[]) =>
    sql`to_tsvector('simple'::regconfig, ${text}) @@ (${sql.join(some.map(word => sql`phraseto_tsquery('simple'::regconfig, ${word})`), sql` || `)})`
  const isShort = (word: string) => /^[a-z]{1,6}$/.test(word)
  const plain = words.filter(word => !isShort(word))
  return sql`(${sql.join([...(plain.length ? [has(plain)] : []), ...words.filter(isShort).map(word => usesShortWord(text, has([word]), word))], sql` OR `)})`
}

function usesShortWord(text: SQL, found: SQL, word: string): SQL {
  // #IT, #US and #WHO are also everyday words, which say nothing of the hashtag: those count in capitals only.
  const inCapitals = sql`${text} ~ ${`\\m${word.toUpperCase()}\\M`}`
  return word.length < 3
    ? sql`(${found} AND ${inCapitals})`
    : sql`(${found} AND (to_tsvector('english'::regconfig, ${word}) <> ''::tsvector OR ${inCapitals}))`
}

/** The condition for a post of `table`, named `alias` in the query. */
export function matchesHashtag(table: PostTable, alias: SQL, { tags, words, viewerIds }: HashtagMatch): SQL {
  const hashtags = sql`${alias}.hashtags`
  const tagged = taggedWith(hashtags, ...tags)
  if (!words?.length) return tagged
  const word = usesWords(table, alias, words)
  // Bluesky's posts are public to search as a whole.
  if (table === 'at_posts') return sql`(${tagged} OR ${word})`
  const author = table === 'posts'
    ? sql`(SELECT writer.web_id FROM users writer WHERE writer.id = ${alias}.author_id)`
    : sql`${alias}.author_web_id`
  const searchable = sql`EXISTS (SELECT 1 FROM ap_actor_cache actor WHERE actor.actor_uri = ${author} AND actor.searchable
    AND actor.cached_at > now() - interval '30 days')`
  const own = viewerIds?.size ? sql`${author} = ANY(${textArray([...viewerIds])})` : sql`false`
  const unrefused = sql`NOT COALESCE(${taggedWith(hashtags, ...OPT_OUT_TAGS.map(tag => `#${tag}`))}, false)`
  return sql`(${tagged} OR (${word} AND ${unrefused}${table === 'ap_remote_posts' ? sql` AND ${alias}.searchable` : sql``} AND (${searchable} OR ${own})))`
}
