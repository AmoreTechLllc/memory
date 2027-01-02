/**
 * Public communities on Blacksky (https://docs.blacksky.community). One is a `community.blacksky.feed.config` record in
 * the community's own repository, next to an ordinary ATProto feed with the same key that gives what is posted to it.
 * Those posts are ordinary posts too, in their authors' repositories.
 *
 * Only public ones are here. What is in a members-only one is never given to other apps, and its name stays out as well.
 *
 * Nothing lists or searches them, but the relay can name every repository that has one: there are few (84 in January
 * 2027, 38 of them public), so all are read now and then. BLACKSKY_COMMUNITIES=false turns this off.
 */
import { AtprotoRepoError, ownRecord, publicJson, resolvePds } from './AtprotoRepoReader'
import { discoveryConfigured, httpsUrl } from './Discovery'
import { feedInfo, feedPosts, isFeedUri, waitForPosts, type Feed } from './Feeds'
import { plain, readReposWith, startsWord } from './labelerDirectory'

const CONFIG = 'community.blacksky.feed.config'
const FEED = 'app.bsky.feed.generator'
const DID = 'did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253})'
const KEY = '[A-Za-z0-9._:~-]{1,512}'
const COMMUNITY = new RegExp(`^at://(${DID})/${CONFIG.replaceAll('.', '\\.')}/(${KEY})$`)
const ADDRESS = new RegExp(`^at://(${DID})/(?:${`${CONFIG}|${FEED}`.replaceAll('.', '\\.')})/(${KEY})$`)
const PAGE = /^\/profile\/([^/]{1,300})\/feed\/([^/]{1,512})\/?$/
const SITES = new Set(['blacksky.community', 'bsky.app'])

const FRESH_MS = 6 * 60 * 60_000
const RETRY_MS = 10 * 60_000
/** Reading them all takes some five seconds: a search that comes before that goes on without them. */
const WAIT_MS = 1_500
const MOST_REPOS = 2_000
const AT_ONCE = 10
const MOST_FOUND = 25

/** Its server says that the record or repository is gone. A failed lookup, or a bare 400 or 404, can come from anything on the way. */
const isGone = (error: unknown) => error instanceof AtprotoRepoError && (error.code === 'RECORD_NOT_FOUND' || error.code === 'REPO_GONE')
const off = () => process.env.BLACKSKY_COMMUNITIES === 'false'
const isPublic = (config: unknown) => {
  const { visibility, contentType } = (config ?? {}) as Record<string, unknown>
  return visibility === 'public' && contentType === 'publicRecord'
}

export const isBlackskyCommunity = (uri: string) => COMMUNITY.test(uri)
const addressOf = (did: string, key: string) => `at://${did}/${CONFIG}/${key}`
/** The feed that gives what is posted to it. */
const feedOf = (uri: string) => uri.replace(`/${CONFIG}/`, `/${FEED}/`)
const communityOf = (feed: string) => feed.replace(`/${FEED}/`, `/${CONFIG}/`)

export interface BlackskyCommunity { uri: string, name: string, handle: string | null, avatar: string | null }
const fromFeed = ({ uri, name, creator, avatarUrl }: Feed): BlackskyCommunity => ({ uri: communityOf(uri), name, handle: creator.handle, avatar: httpsUrl(avatarUrl) ?? httpsUrl(creator.avatarUrl) })

type Known = { uri: string, text: string }

/** The public ones of one repository, with the words they are found by. Exported for tests. */
export async function publicOnesOf(did: string, json = publicJson): Promise<Known[]> {
  const pds = await resolvePds(did, json)
  const records = async (collection: string) => {
    const { records } = await json(`${pds}/xrpc/com.atproto.repo.listRecords?${new URLSearchParams({ repo: did, collection, limit: '100' })}`) as { records?: unknown }
    return new Map((Array.isArray(records) ? records : []).flatMap((record): [string, Record<string, unknown>][] => {
      const key = typeof record?.uri === 'string' && record.uri.startsWith(`at://${did}/${collection}/`) ? record.uri.split('/')[4] : null
      return key && record.value && typeof record.value === 'object' ? [[key, record.value]] : []
    }))
  }
  const configs = [...await records(CONFIG)].filter(([key, config]) => isPublic(config) && COMMUNITY.test(addressOf(did, key)))
  if (!configs.length) return []
  const feeds = await records(FEED)
  return configs.flatMap(([key]) => {
    const { displayName, description } = feeds.get(key) ?? {}
    if (typeof displayName !== 'string' || !displayName.trim()) return []
    return [{ uri: addressOf(did, key), text: plain(`${displayName}\n${typeof description === 'string' ? description : ''}`) }]
  })
}

/** Exported for tests. */
export function createDirectory(readRepos: () => Promise<string[]>, read: (did: string) => Promise<Known[]>, now: () => number = Date.now) {
  let kept: Map<string, Known[]> | null = null
  let until = 0
  let reading: Promise<void> | null = null

  const readAll = async () => {
    const dids = await readRepos()
    const found = new Map<string, Known[]>()
    let failed = 0
    let next = 0
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, dids.length) }, async () => {
      while (next < dids.length) {
        const did = dids[next++]!
        try {
          found.set(did, await read(did))
        } catch (error) {
          // The repository is gone: asking again soon wouldn't help.
          if (isGone(error)) { found.set(did, []); continue }
          // What was known of it stays.
          failed++
          const before = kept?.get(did)
          if (before) found.set(did, before)
        }
      }
    }))
    if (dids.length && failed === dids.length) throw new Error('none could be read')
    kept = found
    // A few old repositories never answer: only when many fail is something down.
    until = now() + (failed * 4 > dids.length ? RETRY_MS : FRESH_MS)
  }

  /** All that are known. The first reader waits for them a little; after that the old ones are given while they are read anew. */
  return async (waitMs = WAIT_MS): Promise<Known[]> => {
    if (!reading && until <= now()) {
      reading = readAll().catch((error) => {
        until = now() + RETRY_MS
        console.warn('[blacksky] communities can\'t be read:', error instanceof Error ? error.message : error)
      }).finally(() => { reading = null })
    }
    if (!kept && reading) await Promise.race([reading, Bun.sleep(waitMs)])
    return [...(kept ?? new Map<string, Known[]>()).values()].flat()
  }
}

const directory = createDirectory(() => readReposWith(CONFIG, MOST_REPOS), did => publicOnesOf(did))

/** Has them read by the time someone who opens the search has typed a name. Never throws. */
export function readyBlackskyCommunities(all = directory): void {
  // Without the sidecar none could be shown.
  if (!off() && discoveryConfigured()) void all()
}

/** Communities by their words, the most liked first. */
export async function searchBlackskyCommunities(words: string, adult: boolean, all = directory): Promise<BlackskyCommunity[]> {
  const parts = plain(words).split(/\s+/).filter(Boolean)
  if (off() || !parts.length) return []
  const found = (await all()).filter(({ text }) => parts.every(part => startsWord(text, part))).slice(0, MOST_FOUND)
  if (!found.length) return []
  // Says who made them too, and leaves out what the network hides.
  return (await feedInfo(found.map(({ uri }) => feedOf(uri)), adult)).sort((a, b) => b.likes - a.likes).map(fromFeed)
}

/** The community at an at:// address or on a page of Blacksky or Bluesky; null when `typed` is no such address. */
export async function blackskyCommunityNamed(typed: string, didOf: (actor: string) => Promise<string | null>): Promise<string | null> {
  const [, did, key] = ADDRESS.exec(typed) ?? []
  if (did && key) return addressOf(did, key)
  if (!/^https:\/\//i.test(typed)) return null
  try {
    const { hostname, pathname } = new URL(typed)
    const [, actor, name] = SITES.has(hostname) ? PAGE.exec(decodeURIComponent(pathname)) ?? [] : []
    if (!actor || !name) return null
    const uri = addressOf(actor.startsWith('did:') ? actor : await didOf(actor) ?? '', name)
    return COMMUNITY.test(uri) ? uri : null
  } catch {
    return null
  }
}

/** Whether the community is there and anyone may read it, as its own record says now. Throws when that can't be read. */
async function isOpen(did: string, key: string, record = ownRecord): Promise<boolean> {
  return isPublic(await record(did, CONFIG, key).catch((error) => {
    if (isGone(error)) return null
    throw error
  }))
}

/** One that anyone can read; null when it isn't there, or is for its members only. */
export async function blackskyCommunity(uri: string, adult: boolean, record = ownRecord): Promise<BlackskyCommunity | null> {
  const [, did, key] = COMMUNITY.exec(uri) ?? []
  if (off() || !did || !key) return null
  const [feed] = await isOpen(did, key, record) ? await feedInfo([feedOf(uri)], adult) : []
  return feed ? fromFeed(feed) : null
}

const TID = /^[2-7a-j][2-7a-z]{12}$/
const LETTERS = '234567abcdefghijklmnopqrstuvwxyz'
/** When a post was made, which its key says; null for a key of another kind. */
export function timeOfKey(uri: string): number | null {
  const key = uri.slice(uri.lastIndexOf('/') + 1)
  if (!TID.test(key)) return null
  let value = 0n
  for (const letter of key) value = value * 32n + BigInt(LETTERS.indexOf(letter))
  return Number(value >> 10n) / 1000
}

/** As many as the feed is asked for at once. */
const NEWEST = 30

/**
 * The newest posts in it, the newest first, and whether those are all; null when it can't be read, and
 * 'closed' when it is gone or for its members only now: its feed isn't asked for then. The posts are on their way to
 * Memory, and some are waited for.
 */
export async function blackskyCommunityPosts(uri: string): Promise<{ posts: { uri: string, at: string }[], all: boolean } | 'closed' | null> {
  const [, did, key] = COMMUNITY.exec(uri) ?? []
  const feed = feedOf(uri)
  if (off() || !did || !key || !isFeedUri(feed)) return null
  if (!await isOpen(did, key)) return 'closed'
  const page = await feedPosts(feed, { limit: NEWEST })
  if (page.status !== 'ok') return null
  const now = Date.now()
  const posts = page.uris.flatMap((post) => {
    const at = timeOfKey(post)
    return at === null ? [] : [{ uri: post, at: new Date(Math.min(at, now)).toISOString() }]
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  if (posts.length) await waitForPosts(posts.map(post => post.uri))
  return { posts, all: !page.cursor }
}
