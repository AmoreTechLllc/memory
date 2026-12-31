/**
 * Friends: people who follow each other, on either network. Someone followed on one network who follows back on the
 * other is a friend too, when both of their addresses are known here (an account that uses Memory).
 *
 * Your own friends are read from your Pod with your token and from your Bluesky repository; anyone else's from what
 * their servers show everyone, so follow lists that someone hides stay hidden. People who use Memory choose who sees
 * their friends, and up to 16 of them to show first.
 */
import { eq, inArray, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { friendChoices, users } from '../db/schema'
import type User from '../decorater/User'
import { ACTOR_ACCEPT, isSelf, publicProfile, SOURCES } from './AccountProfiles'
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { blockedAmong } from './blockMarks'
import { blueskyPageAccount, originalAccountId } from './bridgedCopies'
import { readOwnCollection } from './podCollections'
import { peopleFor, type ActivityPerson } from './PodNotifications'
import { readAsAccount } from './podRead'
import { allRepoFollows } from './repoFollowing'

export const MAX_TOP_FRIENDS = 16
export const FRIEND_VISIBILITIES = ['everyone', 'friends', 'me'] as const
export type FriendVisibility = (typeof FRIEND_VISIBILITIES)[number]

const PAGE = 60
const MAX_OWN = 5_000
const MAX_OWN_PAGES = 50
/** Other servers are asked for little: a profile opening must not read someone's whole follow list. */
const MAX_PUBLIC_PAGES = 10
/** A server decides how much it puts on a page; no more of it than this is kept. */
const MAX_LISTED = 5_000
/** The accounts followed on Bluesky that are checked for following back, newest first: 30 a request. */
const MAX_BLUESKY_CHECKS = 1_500
const CHECKS_AT_ONCE = 6
const OWN_TTL_MS = 60_000
const PUBLIC_TTL_MS = 10 * 60_000
const RETRY_MS = 15_000
/** An older list than this isn't shown while a new read runs. */
const STALE_MS = 30 * 60_000
const DEADLINE_MS = 12_000
const MAX_CACHED = 2_000

const appView = BlueskyAppViewClient.fromEnv()

/** An account, by the addresses known for it. */
export interface Account { uri: string | null, did: string | null }
/** `complete` is false when some follows were not read, so someone missing may still be a friend. */
export interface FriendList { friends: Account[], complete: boolean }
/** A list of accounts as a server gave it; `complete` is false when there was more or it could not be read. */
export interface Listed { ids: string[], complete: boolean }

export interface FriendSources {
  /** The follow lists on the account's own server; null when the account isn't on the fediverse. */
  fediverse(account: Account, user: User | null): Promise<{ following: Listed, followers: Listed } | null>
  blueskyFollows(did: string): Promise<Listed>
  /** Which of these follow the account on Bluesky. */
  blueskyFollowers(did: string, others: string[]): Promise<Set<string>>
  /** Both addresses of the people among these who use Memory. */
  known(ids: string[]): Promise<Account[]>
}

export class FriendsUnavailable extends Error {}

export const accountId = ({ uri, did }: Account): string => (uri ?? did)!
const isDid = (id: string) => id.startsWith('did:')

/** The account an address stands for: a Bluesky profile page and the bridge's copy both mean the DID. */
function plainId(id: string): string {
  const original = originalAccountId(id)
  const page = blueskyPageAccount(original)
  return page && isDid(page) ? page : original
}

const idOf = (value: unknown): string | null => {
  if (typeof value === 'string') return value
  const id = value && typeof value === 'object' ? (value as Record<string, unknown>).id ?? (value as Record<string, unknown>)['@id'] : null
  return typeof id === 'string' ? id : null
}
const itemsOf = (page: Record<string, unknown>): unknown[] => {
  const items = page.orderedItems ?? page.items ?? []
  return Array.isArray(items) ? items : [items]
}

async function ownLists(user: User): Promise<{ following: Listed, followers: Listed }> {
  const account = { token: String(user.token), webId: user.getWebId() }
  const actor = await (await readAsAccount(account, account.webId, { accept: 'application/ld+json', timeout: 10_000, retry: 1 })).json() as Record<string, unknown>
  const read = async (collection: unknown): Promise<Listed> => {
    const uri = idOf(collection)
    if (!uri) return { ids: [], complete: true }
    const { uris, complete } = await readOwnCollection({ webId: account.webId }, account.token, uri, MAX_OWN, MAX_OWN_PAGES, AbortSignal.timeout(DEADLINE_MS))
    return { ids: uris, complete }
  }
  const [following, followers] = await Promise.all([read(actor.following), read(actor.followers)])
  return { following, followers }
}

/** The accounts in a public collection, from its own server only. A hidden list (a total and no pages) gives none. */
export async function publicList(uri: string | null, origin: string, fetchJson: typeof SOURCES.fetchJson = SOURCES.fetchJson): Promise<Listed> {
  const ids: string[] = []
  const seen = new Set<string>()
  let next = uri
  for (let read = 0; next && read <= MAX_PUBLIC_PAGES; read++) {
    if (ids.length >= MAX_LISTED) return { ids: ids.slice(0, MAX_LISTED), complete: false }
    if (seen.has(next) || !URL.canParse(next) || new URL(next).origin !== origin) return { ids, complete: false }
    seen.add(next)
    const page = await fetchJson(next, ACTOR_ACCEPT)
    if (!page) return { ids, complete: false }
    const first = page.first && typeof page.first === 'object' ? page.first as Record<string, unknown> : null
    const items = [...itemsOf(page), ...(first ? itemsOf(first) : [])]
    for (const item of items) {
      const id = idOf(item)
      if (id && id.length <= 2048 && /^(https:\/\/|did:)/.test(id)) ids.push(id)
    }
    next = idOf(first && itemsOf(first).length ? first.next : page.first ?? page.next)
    if (!next && !items.length && !ids.length && Number(page.totalItems) > 0) return { ids, complete: false }
  }
  return { ids: ids.slice(0, MAX_LISTED), complete: !next && ids.length <= MAX_LISTED }
}

const FEDIVERSE: FriendSources['fediverse'] = async ({ uri }, user) => {
  if (!uri) return null
  if (user) return ownLists(user)
  const actor = await SOURCES.fetchJson(uri, ACTOR_ACCEPT)
  if (!actor || actor.id !== uri) throw new FriendsUnavailable()
  const { origin } = new URL(uri)
  const following = await publicList(idOf(actor.following), origin)
  // Nobody followed means no friends: the followers needn't be read.
  return { following, followers: following.ids.length ? await publicList(idOf(actor.followers), origin) : { ids: [], complete: true } }
}

const FRIEND_SOURCES: FriendSources = {
  fediverse: FEDIVERSE,
  blueskyFollows: async (did) => {
    const { follows, complete } = await allRepoFollows(did)
    return { ids: [...follows.keys()], complete }
  },
  blueskyFollowers: async (did, others) => {
    const found = new Set<string>()
    let start = 0
    const worker = async () => {
      while (start < others.length) {
        const batch = others.slice(start, start += 30)
        for (const follower of await appView.getFollowersAmong(did, batch)) found.add(follower)
      }
    }
    await Promise.all(Array.from({ length: CHECKS_AT_ONCE }, worker))
    return found
  },
  known: async ids => {
    const people: Account[] = []
    for (let start = 0; start < ids.length; start += 2_000) {
      const batch = ids.slice(start, start + 2_000)
      people.push(...await db.select({ uri: users.webId, did: users.atprotoDid }).from(users)
        .where(or(inArray(users.webId, batch), inArray(users.atprotoDid, batch))))
    }
    return people
  },
}

/** The friends of an account, newest follow first. `user` is the account itself when it is the one signed in. */
export async function readFriends(account: Account, user: User | null, sources: FriendSources = FRIEND_SOURCES): Promise<FriendList> {
  let failed = 0
  const fail = (network: string) => (error: unknown) => {
    failed += 1
    console.warn(`[friends] could not read ${network} follows:`, error instanceof Error ? error.message : error)
    return null
  }
  const [fediverse, bluesky] = await Promise.all([
    account.uri ? sources.fediverse(account, user).catch(fail('fediverse')) : null,
    account.did ? sources.blueskyFollows(account.did).catch(fail('Bluesky')) : null,
  ])
  if (failed && !fediverse && !bluesky) throw new FriendsUnavailable()

  const following = [...new Set([...(fediverse?.following.ids ?? []), ...(bluesky?.ids ?? [])].map(plainId))]
  const followers = new Set((fediverse?.followers.ids ?? []).map(plainId))
  const byId = new Map<string, Account>()
  const known = await sources.known([...new Set([...following, ...followers])])
  for (const person of known) for (const id of [person.uri, person.did]) if (id) byId.set(id, person)

  const own = new Set([account.uri, account.did])
  const people = new Map<string, Account>()
  for (const id of following) {
    const person = byId.get(id) ?? (isDid(id) ? { uri: null, did: id } : { uri: id, did: null })
    if (!own.has(person.uri ?? '') && !own.has(person.did ?? '')) people.set(accountId(person), person)
  }

  const back = (person: Account) => (!!person.uri && followers.has(person.uri)) || (!!person.did && followers.has(person.did))
  const unsure = account.did ? [...people.values()].filter(person => person.did && !back(person)).map(person => person.did!) : []
  const onBluesky = unsure.length
    ? await sources.blueskyFollowers(account.did!, unsure.slice(0, MAX_BLUESKY_CHECKS)).catch(fail('Bluesky'))
    : null
  if (failed && !fediverse && !onBluesky) throw new FriendsUnavailable()
  return {
    friends: [...people.values()].filter(person => back(person) || (!!person.did && !!onBluesky?.has(person.did))),
    complete: !failed && bluesky?.complete !== false && fediverse?.following.complete !== false && fediverse?.followers.complete !== false && unsure.length <= MAX_BLUESKY_CHECKS,
  }
}

type Entry = { list: FriendList | null, readAt: number, expiresAt: number, reading: Promise<FriendList> | null }
const cache = new Map<string, Entry>()

/** Friends as read lately. A list due for a new read is served while that read runs; a first read is waited for. */
function cachedFriends(account: Account, user: User | null): Promise<FriendList> {
  // Your own list can name people your Pod doesn't show others, so the two are never mixed.
  const key = `${user ? 'own' : 'public'}:${accountId(account)}`
  let entry = cache.get(key)
  if (!entry) {
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as string)
    entry = { list: null, readAt: 0, expiresAt: 0, reading: null }
    cache.set(key, entry)
  }
  const kept = entry
  if (kept.list && kept.expiresAt > Date.now()) return Promise.resolve(kept.list)
  if (!kept.reading && kept.expiresAt <= Date.now()) {
    kept.reading = readFriends(account, user)
      .then((list) => {
        kept.list = list
        kept.readAt = Date.now()
        kept.expiresAt = Date.now() + (user ? OWN_TTL_MS : PUBLIC_TTL_MS)
        return list
      })
      .catch((error) => {
        kept.expiresAt = Date.now() + RETRY_MS
        throw error
      })
      .finally(() => { kept.reading = null })
    kept.reading.catch(() => undefined)
  }
  if (kept.list && Date.now() - kept.readAt < STALE_MS) return Promise.resolve(kept.list)
  if (!kept.reading) return Promise.reject(new FriendsUnavailable())
  return within(kept.reading, DEADLINE_MS)
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    work,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new FriendsUnavailable()), ms) }),
  ]).finally(() => clearTimeout(timer))
}

function ownAccount(user: User): Account {
  return { uri: user.getWebId() || null, did: user.atprotoDid || null }
}

/** After a follow or unfollow made here, the next read asks again. */
export function forgetFriends(user: User) {
  cache.delete(`own:${accountId(ownAccount(user))}`)
}

/**
 * Someone unfollowed is no longer a friend. Others are shown the chosen friends even while the account's follow list
 * can't be read (its server may hide it), so the choice itself has to go. Never throws: the unfollow is already done.
 */
export async function dropTopFriend(user: User, id: string, profile: FriendLookups['profile'] = publicProfile): Promise<void> {
  try {
    const { uri, did } = await profile(id)
    await db.update(friendChoices)
      .set({ top: sql`array_remove(array_remove(${friendChoices.top}, ${uri}::text), ${did}::text)` })
      .where(eq(friendChoices.userId, user.userId))
  } catch (error) {
    console.warn('[friends] could not take someone unfollowed out of the top friends:', error instanceof Error ? error.message : error)
  }
}

export interface FriendChoices { top: string[], visibility: FriendVisibility }

async function choicesOf({ uri, did }: Account): Promise<FriendChoices | null> {
  const asked = [uri && eq(users.webId, uri), did && eq(users.atprotoDid, did)].filter(v => !!v)
  const [row] = await db.select({ top: friendChoices.top, visibility: friendChoices.visibility })
    .from(friendChoices).innerJoin(users, eq(users.id, friendChoices.userId)).where(or(...asked)).limit(1)
  return row ? { top: row.top, visibility: row.visibility as FriendVisibility } : null
}

const byAddress = (friends: Account[]) =>
  new Map(friends.flatMap(person => [person.uri, person.did].flatMap(id => (id ? [[id, person] as const] : []))))

/** The chosen friends in their order, leaving out anyone no longer a friend when that is certain. */
export function topOf(chosen: readonly string[], { friends, complete }: FriendList): Account[] {
  const byId = byAddress(friends)
  const top = new Map<string, Account>()
  for (const id of chosen) {
    const person = byId.get(id) ?? (complete ? null : isDid(id) ? { uri: null, did: id } : { uri: id, did: null })
    if (person) top.set(accountId(person), person)
  }
  return [...top.values()].slice(0, MAX_TOP_FRIENDS)
}

export type Friend = ActivityPerson & {
  /** They are your friend too. Always false on your own list. */
  yours: boolean
}
export interface FriendsPage {
  /** The friends the person put first, in their order; empty when they chose none. On the first page only. */
  top: Friend[]
  items: Friend[]
  cursor: string | null
  /** How many friends there are; with `more`, at least this many. */
  total: number
  more: boolean
  /** How many of them are your friends too. */
  shared: number
  /** Your own list only: who sees it. */
  visibility?: FriendVisibility
}

export interface FriendLookups {
  profile(id: string): Promise<Account>
  friends(account: Account, user: User | null): Promise<FriendList>
  blocked: typeof blockedAmong
  people: typeof peopleFor
}
const LOOKUPS: FriendLookups = { profile: publicProfile, friends: cachedFriends, blocked: blockedAmong, people: peopleFor }

const NOBODY: FriendsPage = { top: [], items: [], cursor: null, total: 0, more: false, shared: 0 }

export async function friendsPage(user: User, id: string | null, options: { cursor?: string, q?: string } = {}, lookups: FriendLookups = LOOKUPS): Promise<FriendsPage> {
  const mine = ownAccount(user)
  const profile = id ? await lookups.profile(id) : null
  const self = !profile || isSelf(user, profile)
  const account: Account = self ? mine : { uri: profile!.uri, did: profile!.did }
  const [choices, own] = await Promise.all([
    choicesOf(account),
    self ? null : lookups.friends(mine, user).catch(() => null),
  ])
  const visibility = choices?.visibility ?? 'everyone'
  const yours = new Set(own?.friends.flatMap(person => [person.uri, person.did]).filter(v => !!v))
  const isYours = (person: Account) => (!!person.uri && yours.has(person.uri)) || (!!person.did && yours.has(person.did))
  // Whoever may not see the list is told the same as when there is nobody on it.
  if (!self && (visibility === 'me' || (visibility === 'friends' && !isYours(account)))) return NOBODY

  const list = await lookups.friends(account, self ? user : null).catch((error): FriendList => {
    // The friends someone chose to show can still be shown while their server doesn't answer.
    if (self || !choices?.top.length) throw error
    return { friends: [], complete: false }
  })
  const isMe = (person: Account) => (!!person.uri && person.uri === mine.uri) || (!!person.did && person.did === mine.did)
  // The viewer's own lists say they are friends; where the account's list was read in full, it has to say so too.
  if (!self && visibility === 'friends' && list.complete && !list.friends.some(isMe)) return NOBODY

  let chosen = topOf(choices?.top ?? [], list)
  if (!self && chosen.length) {
    // Someone the account blocked after choosing them isn't put first any more.
    const barred = await lookups.blocked({ webId: account.uri, atprotoDid: account.did }, chosen.flatMap(person => [person.uri, person.did]))
    chosen = chosen.filter(person => !barred.has(person.uri ?? '') && !barred.has(person.did ?? ''))
  }
  const listed = new Set(list.friends.map(accountId))
  let friends = [...list.friends, ...chosen.filter(person => !listed.has(accountId(person)))]
  const blocked = await lookups.blocked(user, friends.flatMap(person => [person.uri, person.did]))
  friends = friends.filter(person => !blocked.has(person.uri ?? '') && !blocked.has(person.did ?? ''))
  const shown = new Set(friends.map(accountId))
  const top = chosen.filter(person => shown.has(accountId(person)))
  // People you both know come first.
  if (yours.size) friends = [...friends.filter(isYours), ...friends.filter(person => !isYours(person))]
  const shared = friends.filter(isYours).length

  const start = Math.max(0, Number.parseInt(options.cursor ?? '0', 10) || 0)
  const q = options.q?.trim().toLocaleLowerCase()
  const asked = q ? friends : friends.slice(start, start + PAGE)
  const people = await lookups.people([...(start || q ? [] : top), ...asked].map(({ uri, did }) => ({ uri, did })))
  const view = (person: Account): Friend[] => {
    const found = people.get(accountId(person))
    return found ? [{ ...found, yours: isYours(person) }] : []
  }
  const shownHere = asked.flatMap(view)
  const found = q ? shownHere.filter(({ name, handle }) => `${name} ${handle ?? ''}`.toLocaleLowerCase().includes(q)) : null
  return {
    top: start || q ? [] : top.flatMap(view),
    items: found ? found.slice(start, start + PAGE) : shownHere,
    cursor: start + PAGE < (found ?? friends).length ? String(start + PAGE) : null,
    total: friends.length,
    more: !list.complete,
    shared,
    ...(self ? { visibility } : {}),
  }
}

/** Keeps the account's top friends and who sees its friends. People who are not (or no longer) friends are left out. */
export async function saveFriendChoices(user: User, { top, visibility }: FriendChoices, read: typeof cachedFriends = cachedFriends): Promise<FriendChoices> {
  const account = ownAccount(user)
  const before = await choicesOf(account)
  const list = top.length
    ? await read(account, user).catch((error) => {
        // Who sees them can always be changed: with nobody new among the top friends, the follow lists aren't needed.
        if (top.every(id => before?.top.includes(id))) return null
        throw error
      })
    : null
  const byId = byAddress(list?.friends ?? [])
  const kept = top.flatMap((id) => {
    const person = byId.get(id)
    if (person) return [accountId(person)]
    // While part of the list can't be read, someone chosen earlier isn't dropped for it.
    return !list?.complete && before?.top.includes(id) ? [id] : []
  })
  const saved = { top: [...new Set(kept)].slice(0, MAX_TOP_FRIENDS), visibility }
  await db.insert(friendChoices).values({ userId: user.userId, ...saved })
    .onConflictDoUpdate({ target: friendChoices.userId, set: saved })
  return saved
}
