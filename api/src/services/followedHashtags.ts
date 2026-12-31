/**
 * The hashtags an account follows, kept in its own Pod: the list the Pod's pages and Paper share. A short cache keeps
 * the For You feed and its live signal from asking the Pod on every page.
 *
 * Tags are lower case without the #, as the Pod keeps them.
 */
import type User from '../decorater/User'
import { normalizeHashtag } from '../utils/hashtags'
import { takeInTagPosts } from './Discovery'
import { changeFollowedHashtag, getFollowedHashtags, importFollowedHashtags } from './ProviderAccount'

const CACHE_TTL_MS = 60_000
const FAILURE_TTL_MS = 15_000
const MAX_CACHED_ACCOUNTS = 2_000
/** A feed waits this long at most for a first read; the read goes on and fills the cache. */
const FIRST_READ_WAIT_MS = 2_500
/** Tags followed at once (from interests), or put in a feed, whose recent posts are taken in right away. */
export const MAX_TAGS_TAKEN_IN = 10

type Entry = {
  /** When the tags below are due for a fresh read. */
  expiresAt: number
  /** The last tags read, served while a fresh read runs. */
  tags: ReadonlySet<string> | null
  /** The read under way, if any. */
  reading: Promise<ReadonlySet<string>> | null
}
const cache = new Map<string, Entry>()
const NONE: ReadonlySet<string> = new Set()

function keep(webId: string, entry: Entry): Entry {
  cache.delete(webId)
  if (cache.size >= MAX_CACHED_ACCOUNTS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(webId, entry)
  return entry
}

const webIdOf = (user: User): string | null => (user.token && user.endpoint ? user.getWebId() || null : null)

/** What the Pod just answered, for the next feed. A read begun before it (an older entry) no longer counts. */
function remember(user: User, tags: string[]): string[] {
  const webId = webIdOf(user)
  if (webId) keep(webId, { expiresAt: Date.now() + CACHE_TTL_MS, tags: new Set(tags), reading: null })
  return tags
}

function startRead(webId: string, user: User, entry: Entry): Promise<ReadonlySet<string>> {
  entry.reading ??= getFollowedHashtags(user)
    .then((tags): ReadonlySet<string> => {
      entry.tags = new Set(tags)
      entry.expiresAt = Date.now() + CACHE_TTL_MS
      return entry.tags
    }, (error) => {
      console.warn('[followedHashtags] Could not read the account\'s followed hashtags:', error instanceof Error ? error.message : error)
      entry.expiresAt = Date.now() + FAILURE_TTL_MS
      return entry.tags ?? NONE
    })
    // A change made meanwhile put a newer entry in place: its tags are the ones to use.
    .then(tags => cache.get(webId)?.tags ?? tags)
    .finally(() => { entry.reading = null })
  return entry.reading
}

/**
 * The tags the account follows (lower case, without the #). Tags read before are served at once while a fresh read
 * runs behind them; a first read is waited for briefly. Never throws: empty when nothing could be read yet, so a feed
 * then shows people's posts only.
 */
export async function followedHashtags(user: User): Promise<ReadonlySet<string>> {
  const webId = webIdOf(user)
  if (!webId) return NONE
  const entry = cache.get(webId) ?? keep(webId, { expiresAt: 0, tags: null, reading: null })
  // Fresh tags, or a failed read waiting out its pause: no new read now.
  if (entry.expiresAt > Date.now()) return entry.tags ?? NONE
  const reading = startRead(webId, user, entry)
  if (entry.tags) return entry.tags
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<ReadonlySet<string>>((resolve) => { timer = setTimeout(() => resolve(NONE), FIRST_READ_WAIT_MS) })
  return Promise.race([reading, waited]).finally(() => clearTimeout(timer))
}

/** The followed tags as the Pod has them now, in its order. Throws ProviderAccountError when it can't be read. */
export async function readFollowedHashtags(user: User): Promise<string[]> {
  const webId = webIdOf(user)
  const before = webId ? cache.get(webId) : undefined
  const tags = await getFollowedHashtags(user)
  // A change made while this was read is newer than it.
  return webId && cache.get(webId) !== before ? tags : remember(user, tags)
}

/** Follows or unfollows one tag on the Pod; the whole list after it. Throws ProviderAccountError. */
export async function setHashtagFollowed(user: User, tag: string, follow: boolean): Promise<string[]> {
  const tags = remember(user, await changeFollowedHashtag(user, tag, follow))
  if (follow) void takeIn([tag])
  return tags
}

/** Follows several tags at once (someone's interests). Tags already followed are left as they are. */
export async function followHashtags(user: User, tags: string[]): Promise<void> {
  if (!tags.length) return
  await importFollowedHashtags(user, tags)
  const webId = webIdOf(user)
  if (webId) cache.delete(webId)
  void takeIn(tags.slice(0, MAX_TAGS_TAKEN_IN))
}

/** Recent posts with these tags, from both networks, so that a feed of them has some at once. One tag at a time. */
export async function takeIn(tags: readonly string[]): Promise<void> {
  // takeInTagPosts never throws, and the sidecar skips a tag it read lately.
  for (const tag of tags) {
    const name = normalizeHashtag(tag)?.slice(1)
    if (name) await takeInTagPosts(name)
  }
}
