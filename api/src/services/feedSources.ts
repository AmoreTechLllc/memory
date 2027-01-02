/**
 * Lists and starter packs as part of a feed someone makes: who is in them, and finding one to add.
 *
 * A feed keeps the address of a list, never its members, so it keeps up when people join or leave. Lists are public
 * ATProto records read from the AppView; one read serves everyone for a few minutes. Starter packs of both networks
 * are read through the account's own Pod (StarterPacks), which applies its blocks. The fediverse has no public lists.
 * Lists made in Paper hold people of both networks and are read from their maker's Pod (paperLists).
 *
 * A community is a fediverse group (Lemmy, PieFed, Mbin and others). It passes on what people post to it by announcing
 * it, so what is in it is what it announced, whoever wrote it. One made in Paper will be such a group too. Communities on
 * ATProto (covesCommunities, blackskyCommunities) are kept the same way: what is in them is what they took.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atIdentities, atPosts, atRecords } from '../db/atBridgeSchema'
import type User from '../decorater/User'
import { withoutHidden } from '../routes/withoutHidden'
import { AccountNotFound, publicProfile, requireOpenTo } from './AccountProfiles'
import { recordCommunityPosts } from './ApRemoteIngestionService'
import { atBridgeIngestionService } from './AtBridgeIngestionService'
import { DELETED_POST } from './postRecord'
import { blockedAmong } from './blockMarks'
import { BlueskyAppViewClient, type BlueskyListView } from './BlueskyAppViewClient'
import { blackskyCommunity, blackskyCommunityNamed, blackskyCommunityPosts, isBlackskyCommunity, readyBlackskyCommunities, searchBlackskyCommunities, type BlackskyCommunity } from './blackskyCommunities'
import { asWritten, atCommunity, atCommunityNamed, atCommunityPosts, COVES_POST, isAtCommunity, searchAtCommunities, type AtCommunity } from './covesCommunities'
import { discoveryRequest, httpsUrl, takeInAuthorPosts } from './Discovery'
import { searchPeople } from './Explore'
import { wantsAdultContent } from './labelPreferences'
import { isPrivateList, paperListAt, readPaperList } from './paperLists'
import { podFollowedActorIds } from './podFollowing'
import { getOwnLists } from './ProviderAccount'
import { dropPaperList, labelled, searchLists } from './publicLists'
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
export async function listMembers(user: User, uri: string, forOthers: boolean): Promise<string[]> {
  if (paperListAt(user, uri)) {
    // Each time anew: it is close by, and what one reader may see another may not.
    const list = await readPaperList(user, uri, forOthers)
    if (!list) throw new SourceNotFound()
    return list.members
  }
  if (!uri.startsWith('at://')) throw new SourceNotFound()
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

/** Whether only its maker can see this list or starter pack. */
export const isPrivateSource = (user: User, { type, value }: { type: string, value: string }): Promise<boolean> =>
  type === 'pack' ? isPrivatePack(user, value) : type === 'list' ? isPrivateList(user, value) : Promise.resolve(false)

/** What of a feed others may be told: not a list or starter pack that only its maker can open, or that can't be read now to know. */
export async function openToOthers<T extends { type: string, value: string }>(maker: User | null, include: readonly T[]): Promise<T[]> {
  const told = await Promise.all(include.map(async (entry) => (entry.type !== 'pack' && !(entry.type === 'list' && !entry.value.startsWith('at://'))) || (maker !== null && !await isPrivateSource(maker, entry).catch(() => true))))
  return include.filter((_, index) => told[index])
}

/** Who is in each of these lists and packs, by its address; null for one that can't be read now. `forOthers`: nor one that only `user` can open. */
export async function sourceMembers(user: User, sources: readonly SourceEntry[], forOthers = false): Promise<Map<string, string[] | null>> {
  return new Map(await Promise.all(sources.map(async ({ type, value }): Promise<[string, string[] | null]> => {
    try {
      if (type === 'pack' && forOthers && await isPrivatePack(user, value)) return [value, null]
      const members = type === 'list' ? await listMembers(user, value, forOthers) : (await openPack(user, value)).members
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
  if (type === 'list') {
    const [inPod, public_] = await Promise.allSettled([getOwnLists(user), elsewhere])
    if (inPod.status === 'rejected' && public_.status === 'rejected') throw inPod.reason
    const made = inPod.status === 'fulfilled' ? inPod.value.lists : []
    // The copy of a public one on ATProto is the same list.
    const copies = new Set(made.map(({ atprotoUri }) => atprotoUri))
    return [
      ...made.map(({ uri, name, memberCount }): FeedSource => ({ type, value: uri, name, by: null, avatar: null, members: memberCount })),
      ...(public_.status === 'fulfilled' ? public_.value : []).filter(({ value }) => !copies.has(value)),
    ]
  }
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
    if (paperListAt(user, value)) {
      const list = await readPaperList(user, value)
      if (!list || (await blockedAmong(user, [list.owner])).size) throw new SourceNotFound()
      const by = list.owner === user.webId ? null : byHandle((await publicProfile(list.owner).catch(() => null))?.handle)
      return { type, value, name: list.name, by, avatar: null, members: list.members.length }
    }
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

const fromAtCommunity = ({ uri, name, handle, avatar, members }: AtCommunity): FeedSource => ({ type: 'community', value: uri, name, by: handle, avatar, members })
/** The account a community is, for blocks. */
export const accountOf = (community: string) => isAtCommunity(community) || isBlackskyCommunity(community) ? community.split('/')[2]! : community
const fromBlacksky = ({ uri, name, handle, avatar }: BlackskyCommunity): FeedSource => ({ type: 'community', value: uri, name, by: byHandle(handle), avatar, members: null })

/** Communities to add: those followed, one by its address (!games@lemmy.example, @games@lemmy.example, !nba@coves.social or its page), or by name on both networks. */
async function findCommunities(user: User, text: string): Promise<FeedSource[]> {
  if (!text) {
    readyBlackskyCommunities()
    return followedCommunities(user)
  }
  const named = atCommunityNamed(text)
  if (named) {
    const found = await atCommunity(named)
    if (!found || (await blockedAmong(user, [found.did, accountOf(found.uri)])).size) throw new SourceNotFound()
    return [fromAtCommunity(found)]
  }
  const onBlacksky = await blackskyCommunityNamed(text, actor => publicProfile(actor).then(({ did }) => did ?? null))
  if (onBlacksky) {
    const found = await blackskyCommunity(onBlacksky, await wantsAdultContent(user))
    if (!found || (await blockedAmong(user, [accountOf(found.uri)])).size) throw new SourceNotFound()
    return [fromBlacksky(found)]
  }
  if (/^https:\/\//i.test(text) || /^[!@][^\s@]+@[^\s@]+$/.test(text)) {
    const id = text.replace(/^!/, '@')
    const profile = await publicProfile(id)
    if (!profile.group || !profile.uri) throw new SourceNotFound()
    await requireOpenTo(user, profile.uri)
    if ((await blockedAmong(user, [profile.uri])).size) throw new SourceNotFound()
    return [{ type: 'community', value: profile.uri, name: profile.name, by: byHandle(profile.handle), avatar: profile.avatarUrl, members: profile.counts.followers }]
  }
  const [people, elsewhere, blacksky] = await Promise.allSettled([
    searchPeople(text, { hidden: new Set(), followed: new Set() }), searchAtCommunities(text), wantsAdultContent(user).then(adult => searchBlackskyCommunities(text, adult)),
  ])
  if (people.status === 'rejected' && elsewhere.status === 'rejected' && blacksky.status === 'rejected') throw people.reason
  for (const { status, reason } of [people, elsewhere, blacksky] as { status: string, reason?: unknown }[]) if (status === 'rejected') console.warn('[feed-sources] communities of one network can\'t be searched:', reason instanceof Error ? reason.message : reason)
  const groups = (people.status === 'fulfilled' ? people.value.people : []).filter(({ group, actorUri }) => group && actorUri)
  const known = new Set(groups.map(({ actorUri }) => actorUri!))
  const others = (elsewhere.status === 'fulfilled' ? elsewhere.value : []).filter(({ uri }) => !known.has(uri) && known.add(uri))
  // One of each in turn, as each network puts its best first.
  const [here, there, alsoThere] = await Promise.all([
    withoutHidden(user, groups, ({ actorUri, did, handle }) => [actorUri, did, handle]).then(left => left.map(({ actorUri, name, handle, avatarUrl }): FeedSource =>
      ({ type: 'community', value: actorUri!, name: name ?? handle ?? actorUri!, by: byHandle(handle), avatar: avatarUrl, members: null }))),
    withoutHidden(user, others, ({ did, uri }) => [did, accountOf(uri)]).then(left => left.map(fromAtCommunity)),
    withoutHidden(user, blacksky.status === 'fulfilled' ? blacksky.value : [], ({ uri, handle }) => [accountOf(uri), handle]).then(left => left.map(fromBlacksky)),
  ])
  return Array.from({ length: Math.max(here.length, there.length, alsoThere.length) }, (_, index) => [here[index], there[index], alsoThere[index]]).flat().filter(source => source !== undefined)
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

/** The newest posts of a community on ATProto, taken in as if they had come over the network. */
async function takeInAtCommunity(community: string): Promise<boolean> {
  const read = await atCommunityPosts(community)
  if (!read) return false
  const { posts, all } = read
  const gone = await recordCommunityPosts(community, posts, all)
  // Taken out by the community or deleted by its author, which the list doesn't say: nothing of it is kept. One that comes back is read anew.
  if (gone.length) {
    await db.transaction(async tx => {
      await tx.update(atPosts).set(DELETED_POST).where(inArray(atPosts.atUri, gone))
      await tx.update(atRecords).set({ isActive: false, record: null }).where(and(inArray(atRecords.atUri, gone), eq(atRecords.collection, COVES_POST)))
    })
  }
  if (!posts.length) return true
  const uris = posts.map(({ uri }) => uri)
  const known = new Map((await db.select({ uri: atPosts.atUri, cid: atPosts.cid }).from(atPosts).where(and(inArray(atPosts.atUri, uris), eq(atPosts.isPublic, true)))).map(({ uri, cid }) => [uri, cid]))
  // The oldest first, so that the newest is the last to arrive.
  const fresh = [...posts].reverse().filter(({ uri, cid }) => known.get(uri) !== cid)
  const taken = asWritten(fresh, async ({ uri, did, rkey, cid, record, handle }) => {
    if (handle && !handle.endsWith('.invalid')) await db.insert(atIdentities).values({ did, handle }).onConflictDoNothing()
    await atBridgeIngestionService.processIngressEvent({ seq: -1, did, eventType: '#commit', verifiedAt: new Date().toISOString(), source: 'coves',
      commit: { rev: '', operation: known.has(uri) ? 'update' : 'create', collection: COVES_POST, rkey, cid, record, signatureValid: true } })
  })
  // The rest arrives while the feed is read already.
  await Promise.race([taken, Bun.sleep(ARRIVE_MS)])
  return true
}

/** The newest posts of a community on Blacksky, which are ordinary posts: one that leaves it is still its author's, and stays. */
async function takeInBlackskyCommunity(community: string): Promise<boolean> {
  const read = await blackskyCommunityPosts(community)
  if (!read) return false
  if (read === 'closed') {
    // What was in it while it was open isn't shown as from it any longer.
    await recordCommunityPosts(community, [], true)
    return false
  }
  await recordCommunityPosts(community, read.posts, read.all)
  return true
}

async function takeInCommunity(community: string): Promise<boolean> {
  const now = Date.now()
  try {
    if (isBlackskyCommunity(community)) return await takeInBlackskyCommunity(community)
    if (isAtCommunity(community)) return await takeInAtCommunity(community)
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

/** People of a feed whose newest posts are asked for when it is opened: those at the start of its lists. */
const PEOPLE_ASKED = 24
const askedPeople = new Map<string, number>()
/** Those not asked for lately, which they are now. */
function due(keys: readonly string[]): string[] {
  const now = Date.now()
  for (const [known, at] of askedPeople) if (now - at > KEPT_MS) askedPeople.delete(known)
  const fresh = keys.filter(key => !askedPeople.has(key))
  for (const key of fresh) askedPeople.set(key, now)
  return fresh
}

/**
 * Has the newest posts of what a feed's people wrote taken in, as nobody here may follow them. A public ATProto list is
 * read as a whole; of other lists, packs and single accounts, the first PEOPLE_ASKED people. Never throws; whether
 * anything was asked for.
 */
export async function takeInPeople(lists: readonly string[], people: readonly string[]): Promise<boolean> {
  const whole = due(lists.filter(uri => uri.startsWith('at://')))
  const single = due([...new Set(people)].slice(0, PEOPLE_ASKED))
  const asks = [
    ...whole.map(uri => () => discoveryRequest('feed-posts', { uri, limit: 30 }, 12_000)),
    ...single.map(id => () => takeInAuthorPosts(id.startsWith('did:') ? { did: id } : { actorUri: id })),
  ]
  let next = 0
  await Promise.all(Array.from({ length: Math.min(6, asks.length) }, async () => {
    while (next < asks.length) await asks[next++]!().catch(error => console.warn('[feed-sources] posts of a list were not taken in:', error instanceof Error ? error.message : error))
  }))
  return asks.length > 0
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

export interface FoundList extends FeedSource { creator: string, description: string | null, copy: string | null }

/** Public lists by their words. Left out: those of accounts that are gone, hidden by the network, or blocked, muted or hidden by the reader. */
export async function foundLists(user: User, text: string, limit = 25): Promise<FoundList[]> {
  // More than are shown, as some makers fall away.
  const found = await searchLists(text, limit * 2)
  if (!found.length) return []
  const dids = [...new Set(found.flatMap(({ creator }) => creator.startsWith('did:') ? creator : []))]
  const others = [...new Set(found.flatMap(({ creator }) => creator.startsWith('did:') ? [] : creator))]
  const [profiles, local] = await Promise.all([
    appView.getProfiles(dids),
    Promise.all(others.map(async (id): Promise<[string, string | null][]> => {
      try {
        return [[id, (await publicProfile(id)).handle ?? null]]
      } catch (error) {
        // One that can't be read now is still there, without its name.
        return error instanceof AccountNotFound ? [] : [[id, null]]
      }
    })),
  ])
  const handles = new Map<string, string | null>([...local.flat(), ...profiles.filter(profile => !labelled((profile as { labels?: unknown }).labels)).map(({ did, handle }) => [did, handle] as const)])
  const shown = (await withoutHidden(user, found.filter(({ creator }) => handles.has(creator)), ({ creator }) => [creator, handles.get(creator)])).slice(0, limit)
  // Memory may not have heard yet that a list made in Paper is private or gone: what its Pod shows to everyone decides.
  const open = await Promise.all(shown.map(async (found): Promise<typeof shown> => {
    const { uri, creator, copy } = found
    if (uri.startsWith('at://')) return [found]
    if (!paperListAt(user, uri)) {
      // Made with another provider, which this reader's Pod can't open: its copy on ATProto, while that is there.
      const page = copy ? await appView.getList(copy).catch(() => null) : null
      const there = page && fromList(page.list)
      return there ? [{ ...found, uri: there.value, members: there.members ?? found.members, copy: null }] : []
    }
    const list = await readPaperList(user, uri, true).catch(() => undefined)
    if (list === null) await dropPaperList(creator, uri).catch(() => undefined)
    return list ? [found] : []
  }))
  return open.flat()
    .map(({ uri, creator, name, description, avatar, members, copy }): FoundList =>
      ({ type: 'list', value: uri, name, by: byHandle(handles.get(creator)), avatar, members, creator, description, copy: copy ?? null }))
}

/**
 * Lists or packs to add to a feed. Nothing typed: the account's own. A link: that one, whichever kind it is. An
 * @account: what it made. Words: public ones about that, the account's own first. Packs for adults are among them only
 * once the account turned adult content on.
 */
export async function findSources(user: User, type: SourceType, typed: string): Promise<FeedSource[]> {
  const text = typed.trim()
  if (type === 'community') return findCommunities(user, text)
  if (!text) return ownSources(user, type)
  const link = type === 'list' && paperListAt(user, text) ? { type, value: text } : await sourceAt(text, async actor => (await publicProfile(actor)).did)
  if (link) return [await oneSource(user, link)]
  if (/^@[^\s@]+(@[^\s@]+)?$/.test(text)) {
    await requireOpenTo(user, text)
    const profile = await publicProfile(text)
    return madeBy(profile.id, type, byHandle(profile.handle))
  }
  const own = (await ownSources(user, type).catch((): FeedSource[] => [])).filter(({ name }) => name.toLowerCase().includes(text.toLowerCase()))
  if (type === 'list') {
    const mine = new Set(own.map(({ value }) => value))
    return [...own, ...(await foundLists(user, text)).filter(({ value, copy }) => !mine.has(value) && !(copy && mine.has(copy)))
      .map(({ copy: _copy, creator: _creator, description: _description, ...source }) => source)]
  }
  const packs = await appView.searchStarterPacks(text)
  const found = packs.some(({ adult }) => adult) && !await wantsAdultContent(user) ? packs.filter(({ adult }) => !adult) : packs
  const known = new Set(own.map(({ value }) => value))
  return [...own, ...(await withoutHidden(user, found.filter(({ uri }) => !known.has(uri)), ({ creator }) => [creator]))
    .map(({ uri, name, creatorHandle, members }): FeedSource => ({ type, value: uri, name, by: byHandle(creatorHandle), avatar: null, members }))]
}

export const isSourceMissing = (error: unknown) => error instanceof SourceNotFound || error instanceof AccountNotFound
  || (error as { status?: unknown } | null)?.status === 404

/** Has these lists read anew the next time. */
export const forgetLists = (uris: readonly string[]) => { for (const uri of uris) lists.delete(uri) }

export function forgetFeedSources() {
  lists.clear()
  failed.clear()
  asked.clear()
  askedPeople.clear()
}
