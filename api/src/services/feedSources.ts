/**
 * Lists and starter packs as part of a feed someone makes: who is in them, and finding one to add.
 *
 * A feed keeps the address of a list, never its members, so it keeps up when people join or leave. Lists are public
 * ATProto records read from the AppView; one read serves everyone for a few minutes. Starter packs of both networks
 * are read through the account's own Pod (StarterPacks), which applies its blocks. The fediverse has no public lists.
 *
 * A community is a fediverse group (Lemmy, PieFed, Mbin and others). It passes on what people post to it by announcing
 * it, so what is in it is what it announced, whoever wrote it.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atRecords } from '../db/atBridgeSchema'
import type User from '../decorater/User'
import { AccountNotFound, publicProfile, requireOpenTo } from './AccountProfiles'
import { recordCommunityPosts } from './ApRemoteIngestionService'
import { blockedAmong } from './blockMarks'
import { BlueskyAppViewClient, type BlueskyListView } from './BlueskyAppViewClient'
import { discoveryRequest, httpsUrl } from './Discovery'
import { searchPeople } from './Explore'
import { wantsAdultContent } from './labelPreferences'
import { podFollowedActorIds } from './podFollowing'
import { profileCollections } from './ProfileCollections'
import { listMine, openPack, viewPack } from './StarterPacks'

export type SourceType = 'list' | 'pack' | 'community'
export interface FeedSource {
  type: SourceType
  value: string
  name: string
  /** Whose it is: a handle where it is known; null for the account's own. */
  by: string | null
  avatar: string | null
  /** How many people are in it, where that is known. */
  members: number | null
}
/** What a feed's rules name. */
export interface SourceEntry { type: 'list' | 'pack', value: string }

export class SourceNotFound extends Error {}

/** People taken from one list or pack: the longest lists are cut here, so that a feed stays quick to read. */
export const MOST_FROM_ONE = 1_000
const KEPT_MS = 5 * 60_000
/** A list that can't be read now is used as it last was for this long. */
const STALE_MS = 24 * 60 * 60_000
/** One that is gone or can't be read is not asked for again within this time. */
const FAILED_MS = 60_000
/** The AppView gives 100 people a page; one that gives none of them must still come to an end. */
const MOST_PAGES = 15
/** Pages of an account's lists or packs, 50 each. */
const PAGES_OF_ONE_ACCOUNT = 4
const MOST_KEPT = 1_000

const appView = BlueskyAppViewClient.fromEnv(process.env, console)

const DID = 'did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253})'
const KEY = '[A-Za-z0-9._:~-]{1,512}'
const RECORD = new RegExp(`^at://${DID}/app\\.bsky\\.graph\\.(list|starterpack)/${KEY}$`)
/** The same with a handle, as some apps copy it. */
const NAMED_RECORD = new RegExp(`^at://([a-zA-Z0-9.-]{3,253})/app\\.bsky\\.graph\\.(list|starterpack)/(${KEY})$`)
const PAGE = new RegExp(`^/(?:profile/([^/]+)/lists|starter-pack/([^/]+)|start/([^/]+))/(${KEY})/?$`)

type ListRead = { at: number, members: string[] }
const lists = new Map<string, ListRead>()
const failed = new Map<string, { at: number, error: unknown }>()
const reading = new Map<string, Promise<string[]>>()

async function readList(uri: string): Promise<string[]> {
  const members: string[] = []
  let cursor: string | undefined
  let pages = 0
  do {
    const page = await appView.getList(uri, cursor)
    // A moderation list says whom to keep away from.
    if (!page || page.list.purpose === 'moderation') throw new SourceNotFound()
    members.push(...page.members)
    cursor = page.cursor ?? undefined
  } while (cursor && members.length < MOST_FROM_ONE && ++pages < MOST_PAGES)
  return members.slice(0, MOST_FROM_ONE)
}

/** Who is on a list. Throws when it can't be read and wasn't lately. */
async function listMembers(uri: string): Promise<string[]> {
  const kept = lists.get(uri)
  if (kept && Date.now() - kept.at < KEPT_MS) return kept.members
  const failure = failed.get(uri)
  if (failure && Date.now() - failure.at < FAILED_MS) {
    if (kept && !(failure.error instanceof SourceNotFound) && Date.now() - kept.at < STALE_MS) return kept.members
    throw failure.error
  }
  let read = reading.get(uri)
  if (!read) {
    read = readList(uri).then((members) => {
      failed.delete(uri)
      lists.delete(uri)
      lists.set(uri, { at: Date.now(), members })
      if (lists.size > MOST_KEPT) lists.delete(lists.keys().next().value as string)
      return members
    }).catch((error) => {
      failed.delete(uri)
      failed.set(uri, { at: Date.now(), error })
      if (failed.size > MOST_KEPT) failed.delete(failed.keys().next().value as string)
      throw error
    }).finally(() => reading.delete(uri))
    reading.set(uri, read)
  }
  try {
    return await read
  } catch (error) {
    // One that is gone, or became a moderation list, is not used any longer.
    if (error instanceof SourceNotFound) lists.delete(uri)
    else if (kept && Date.now() - kept.at < STALE_MS) return kept.members
    throw error
  }
}

/** Whether only the account itself can open this starter pack. */
export const isPrivatePack = async (user: User, uri: string) => (await openPack(user, uri)).isPrivate

/** What of a feed others may be told: not a starter pack that only its maker can open, or that can't be read now to know. */
export async function openToOthers<T extends { type: string, value: string }>(maker: User | null, include: readonly T[]): Promise<T[]> {
  const told = await Promise.all(include.map(async ({ type, value }) => type !== 'pack' || (maker !== null && !await isPrivatePack(maker, value).catch(() => true))))
  return include.filter((_, index) => told[index])
}

/** Who is in each of these lists and packs, by its address; null for one that can't be read now. `forOthers`: nor one that only `user` can open. */
export async function sourceMembers(user: User, sources: readonly SourceEntry[], forOthers = false): Promise<Map<string, string[] | null>> {
  return new Map(await Promise.all(sources.map(async ({ type, value }): Promise<[string, string[] | null]> => {
    try {
      if (type === 'pack' && forOthers && await isPrivatePack(user, value)) return [value, null]
      const members = type === 'list' ? await listMembers(value) : (await openPack(user, value)).members
      return [value, members.slice(0, MOST_FROM_ONE)]
    } catch (error) {
      console.warn(`[feed-sources] a ${type} can't be read:`, error instanceof Error ? error.message || error.name : error)
      return [value, null]
    }
  })))
}

const byHandle = (handle: string | null | undefined) => handle ? `@${handle.replace(/^@/, '')}` : null

const fromList = (list: BlueskyListView): FeedSource | null => list.purpose === 'moderation' ? null
  : { type: 'list', value: list.uri, name: list.name, by: byHandle(list.creatorHandle), avatar: list.avatar, members: list.members }

/** What an account made: its lists, or its starter packs on both networks. */
async function madeBy(id: string, type: SourceEntry['type'], by: string | null): Promise<FeedSource[]> {
  const items: Awaited<ReturnType<typeof profileCollections>>['items'] = []
  let cursor: string | undefined
  for (let pages = 0; pages < PAGES_OF_ONE_ACCOUNT; pages++) {
    const page = await profileCollections(id, type === 'list' ? 'lists' : 'starter-packs', cursor)
    items.push(...page.items)
    if (!page.cursor || page.cursor === cursor) break
    cursor = page.cursor
  }
  return items.flatMap(({ uri, name, avatarUrl, members, purpose }) =>
    type === 'list' && purpose !== 'curation' ? [] : { type, value: uri, name, by, avatar: avatarUrl, members })
}

/** The account's own. Packs come from its Pod, private ones too, and from its ATProto side, each name once. */
async function ownSources(user: User, type: SourceEntry['type']): Promise<FeedSource[]> {
  const elsewhere = user.atprotoDid ? madeBy(user.atprotoDid, type, null) : Promise.resolve([])
  if (type === 'list') return elsewhere
  const [inPod, public_] = await Promise.allSettled([listMine(user) as Promise<{ data?: unknown }>, elsewhere])
  if (inPod.status === 'rejected' && public_.status === 'rejected') throw inPod.reason
  const packs = inPod.status === 'fulfilled' && Array.isArray(inPod.value?.data) ? inPod.value.data as Record<string, unknown>[] : []
  const own = packs.flatMap(({ uri, name, avatar, memberCount }): FeedSource[] => typeof uri === 'string' && typeof name === 'string'
    ? [{ type, value: uri, name, by: null, avatar: typeof avatar === 'string' ? avatar : null, members: typeof memberCount === 'number' ? memberCount : null }]
    : [])
  const names = new Set(own.map(({ name }) => name.toLowerCase()))
  return [...own, ...(public_.status === 'fulfilled' ? public_.value : []).filter(({ name }) => !names.has(name.toLowerCase()))]
}

/** The address a link or at:// address stands for, with its kind; null when it is no link. */
export async function sourceAt(text: string, didOf: (actor: string) => Promise<string | null>): Promise<SourceEntry | null> {
  const record = RECORD.exec(text)
  if (record) return { type: record[1] === 'list' ? 'list' : 'pack', value: text }
  const byName = NAMED_RECORD.exec(text)
  if (byName) {
    const value = `at://${await didOf(byName[1]!)}/app.bsky.graph.${byName[2]}/${byName[3]}`
    if (!RECORD.test(value)) throw new SourceNotFound()
    return { type: byName[2] === 'list' ? 'list' : 'pack', value }
  }
  if (!/^https:\/\//i.test(text)) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.hostname !== 'bsky.app') return { type: 'pack', value: url.href }
  const page = PAGE.exec(url.pathname)
  if (!page) throw new SourceNotFound()
  const [, ofList, ofPack, ofStart, key] = page
  let actor: string
  try {
    actor = decodeURIComponent(ofList ?? ofPack ?? ofStart!)
  } catch {
    throw new SourceNotFound()
  }
  const did = actor.startsWith('did:') ? actor : await didOf(actor)
  const value = `at://${did}/app.bsky.graph.${ofList ? 'list' : 'starterpack'}/${key}`
  if (!RECORD.test(value)) throw new SourceNotFound()
  return { type: ofList ? 'list' : 'pack', value }
}

async function oneSource(user: User, { type, value }: SourceEntry): Promise<FeedSource> {
  if (type === 'list') {
    const page = await appView.getList(value)
    const source = page && fromList(page.list)
    if (!source || (await blockedAmong(user, [page.list.creator])).size) throw new SourceNotFound()
    return source
  }
  const pack = (await viewPack(user, value) as { data?: Record<string, unknown> } | null)?.data
  if (!pack || typeof pack.name !== 'string') throw new SourceNotFound()
  const curator = typeof pack.curator === 'string' ? pack.curator : null
  if (curator && (await blockedAmong(user, [curator])).size) throw new SourceNotFound()
  const maker = curator ? await publicProfile(curator).catch(() => null) : null
  return {
    type,
    value: typeof pack.uri === 'string' ? pack.uri : value,
    name: pack.name,
    by: byHandle(maker?.handle),
    avatar: typeof pack.avatar === 'string' ? pack.avatar : null,
    members: typeof pack.memberCount === 'number' ? pack.memberCount : null,
  }
}

/** Where Lemmy, PieFed, Mbin and others keep communities, so that following hundreds of people asks about none of them. */
const COMMUNITY_PATH = /^\/(?:c|m|groups?)\/[^/]+\/?$/i
/** As many accounts as the sidecar reads at once. */
const MOST_FOLLOWED = 50

/** The communities among the accounts someone follows. */
async function followedCommunities(user: User): Promise<FeedSource[]> {
  const likely = [...await podFollowedActorIds(user)].filter(id => httpsUrl(id) && COMMUNITY_PATH.test(new URL(id).pathname)).slice(0, MOST_FOLLOWED)
  if (!likely.length) return []
  const { profiles } = await discoveryRequest<{ profiles?: unknown }>('profiles', { accounts: likely }, 10_000)
  return (Array.isArray(profiles) ? profiles : []).flatMap((answer): FeedSource[] => {
    const profile = answer?.ok === true ? answer.profile as Record<string, unknown> : null
    if (profile?.group !== true || typeof profile.id !== 'string') return []
    const handle = typeof profile.handle === 'string' ? profile.handle : null
    const name = typeof profile.displayName === 'string' && profile.displayName ? profile.displayName : handle
    return name ? [{ type: 'community', value: profile.id, name, by: byHandle(handle), avatar: httpsUrl(profile.avatarUrl), members: null }] : []
  }).sort((a, b) => a.name.localeCompare(b.name))
}

/** Communities to add: those followed, one by its address (!games@lemmy.example, @games@lemmy.example or its page), or by name. */
async function findCommunities(user: User, text: string): Promise<FeedSource[]> {
  if (!text) return followedCommunities(user)
  if (/^https:\/\//i.test(text) || /^[!@][^\s@]+@[^\s@]+$/.test(text)) {
    const id = text.replace(/^!/, '@')
    const profile = await publicProfile(id)
    if (!profile.group || !profile.uri) throw new SourceNotFound()
    await requireOpenTo(user, profile.uri)
    if ((await blockedAmong(user, [profile.uri])).size) throw new SourceNotFound()
    return [{ type: 'community', value: profile.uri, name: profile.name, by: byHandle(profile.handle), avatar: profile.avatarUrl, members: profile.counts.followers }]
  }
  const { people } = await searchPeople(text, { hidden: new Set(), followed: new Set() })
  const groups = people.filter(({ group, actorUri }) => group && actorUri)
  const blocked = await blockedAmong(user, groups.map(({ actorUri }) => actorUri!))
  return groups.filter(({ actorUri }) => !blocked.has(actorUri!))
    .map(({ actorUri, name, handle, avatarUrl }): FeedSource => ({ type: 'community', value: actorUri!, name: name ?? handle ?? actorUri!, by: byHandle(handle), avatar: avatarUrl, members: null }))
}

/** The last read of each community, shared by everyone who looks meanwhile: whether it could be read. */
const asked = new Map<string, { at: number, failed: boolean, run: Promise<boolean> }>()
/** How long the first look at a community waits for its posts, and how many are enough. */
const ARRIVE_MS = 5_000
const ENOUGH = 5

/**
 * Has the newest posts of these communities taken in; nobody here may follow them, so nothing would come by itself.
 * Ends once some are there. Addresses of those that couldn't be read. Never throws.
 */
export async function takeInCommunities(communities: readonly string[]): Promise<string[]> {
  const now = Date.now()
  for (const [community, { at, failed }] of asked) if (now - at > (failed ? FAILED_MS : KEPT_MS)) asked.delete(community)
  const unread = await Promise.all(communities.map(async (community) => {
    let entry = asked.get(community)
    if (!entry) asked.set(community, entry = { at: now, failed: false, run: takeInCommunity(community) })
    entry.failed = !await entry.run
    return entry.failed ? [community] : []
  }))
  return unread.flat()
}

async function takeInCommunity(community: string): Promise<boolean> {
  const now = Date.now()
  try {
    const answer = await discoveryRequest<{ posts?: unknown, read?: unknown, empty?: unknown }>('community-posts', { actorUri: community }, 10_000)
    if (answer?.read !== true) throw new Error('not read')
    const posts = (Array.isArray(answer.posts) ? answer.posts : [])
      .filter((post): post is { uri: string, at: string } => httpsUrl(post?.uri) !== null && Number.isFinite(Date.parse(post?.at))).slice(0, 50)
    // `empty`: its own list has nothing at all, not only nothing that is a post.
    await recordCommunityPosts(community, posts, answer.empty === true)
    const uris = posts.map(({ uri }) => uri)
    const enough = Math.min(ENOUGH, uris.length)
    while (Date.now() - now < ARRIVE_MS) {
      const here = enough ? await db.select({ id: apRemotePosts.id }).from(apRemotePosts).where(inArray(apRemotePosts.objectUri, uris)).limit(enough) : []
      if (here.length >= enough) break
      await Bun.sleep(500)
    }
    return true
  } catch (error) {
    console.warn('[feed-sources] a community can\'t be read:', error instanceof Error ? error.message : error)
    return false
  }
}

const SHARED_URI = sql<string>`${atRecords.record} #>> '{object,canonicalObjectId}'`

/** In which of these communities each post is. */
export async function communitiesOf(uris: readonly string[], communities: readonly string[]): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>()
  if (!uris.length || !communities.length) return found
  const rows = await db.select({ uri: SHARED_URI, community: atRecords.authorDid }).from(atRecords)
    .where(and(eq(atRecords.collection, 'canonical.share'), eq(atRecords.isActive, true), inArray(SHARED_URI, [...uris]), inArray(atRecords.authorDid, [...communities])))
  for (const { uri, community } of rows) found.set(uri, (found.get(uri) ?? new Set()).add(community))
  return found
}

/**
 * Lists or packs to add to a feed. Nothing typed: the account's own. A link: that one, whichever kind it is. An
 * @account: what it made. Words: packs of that name on ATProto, and for lists, which no network can search, the
 * account's own by name. Packs for adults are among them only once the account turned adult content on.
 */
export async function findSources(user: User, type: SourceType, typed: string): Promise<FeedSource[]> {
  const text = typed.trim()
  if (type === 'community') return findCommunities(user, text)
  if (!text) return ownSources(user, type)
  const link = await sourceAt(text, async actor => (await publicProfile(actor)).did)
  if (link) return [await oneSource(user, link)]
  if (/^@[^\s@]+(@[^\s@]+)?$/.test(text)) {
    await requireOpenTo(user, text)
    const profile = await publicProfile(text)
    return madeBy(profile.id, type, byHandle(profile.handle))
  }
  const own = (await ownSources(user, type).catch((): FeedSource[] => [])).filter(({ name }) => name.toLowerCase().includes(text.toLowerCase()))
  if (type === 'list') return own
  const packs = await appView.searchStarterPacks(text)
  const found = packs.some(({ adult }) => adult) && !await wantsAdultContent(user) ? packs.filter(({ adult }) => !adult) : packs
  const blocked = await blockedAmong(user, found.map(({ creator }) => creator))
  const known = new Set(own.map(({ value }) => value))
  return [...own, ...found.filter(({ uri, creator }) => !blocked.has(creator) && !known.has(uri))
    .map(({ uri, name, creatorHandle, members }): FeedSource => ({ type, value: uri, name, by: byHandle(creatorHandle), avatar: null, members }))]
}

export const isSourceMissing = (error: unknown) => error instanceof SourceNotFound || error instanceof AccountNotFound
  || (error as { status?: unknown } | null)?.status === 404

export function forgetFeedSources() {
  lists.clear()
  failed.clear()
  asked.clear()
}
