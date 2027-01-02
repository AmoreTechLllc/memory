/**
 * Another account's profile for Paper, read from where the account lives: an ActivityPub actor from its own
 * server, a Bluesky account from the AppView, and for an account on both networks (the actor lists at://<did> in
 * alsoKnownAs and the DID document lists the actor back, both sides checked) one profile with both ids.
 *
 * Follow and unfollow go through the account's Pod by one path only, so a person on both networks is followed
 * once: ActivityPub when they have an actor (the sidecar projects the follow to Bluesky), a Bluesky follow record
 * otherwise. The bell is the Pod's alert list; it shows unless the person has turned off alerts about them.
 */
import type User from '../decorater/User'
import ActivityPod from './ActivityPod'
import { blockOwnerOf, blocksViewer } from './blockMarks'
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { createAtRecord, deleteAtRecord, newTid } from './atprotoRecords'
import { AppRightMissingError } from './appRights'
import { forgetPodFollowing } from './podFollowing'
import { noteFollow, noteUnfollow, repoFollows } from './repoFollowing'
import { alertFor } from './PodAlerts'
import { podSentFollowRequest } from './ProviderAccount'
import { hidesRepostsOf } from './hiddenReposts'
import { onBlockedServer } from './serverBlocks'
import { verifiedBy, type NamesOf, type Verifier } from './verification'
import { secureFetch } from '../utils/secureFetch'
import { signedFetch } from './signedFetch'
import { blueskyPageAccount, originalAccountId } from './bridgedCopies'
import { readJsonBodyCapped, readTextCapped } from '../utils/readJsonBodyCapped'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { actorImageAlt, actorImageUrl } from '../utils/actorImages'
import { plainText } from '../utils/plainText'
import { actorDetails, blueskyDetails, identityOf, mergeDetails, verifyLinks, type CheckedLink, type ProfileFact, type ProfileIdentity, type ProfileLink } from './profileLinks'

export type AccountProtocol = 'activitypub' | 'atproto' | 'both'
export type AlertAllow = 'followers' | 'mutuals' | 'none'

export interface AccountProfile {
  /** The id to pass back: the actor URI, or the DID for a Bluesky-only account. */
  id: string
  protocol: AccountProtocol
  uri: string | null
  did: string | null
  handle: string
  name: string
  avatarUrl: string | null
  bannerUrl: string | null
  /** How the person describes the photo and the banner. Bluesky profiles have no place for that. */
  avatarAlt: string | null
  bannerAlt: string | null
  bio: string
  /**
   * The bio as its fediverse server wrote it, when it holds links, so a linked word keeps its address. Remote HTML,
   * as untrusted as a post's: apps sanitize it before use.
   */
  bioHtml?: string
  /** The links on the profile, in the person's order. Whether they are theirs: verifiedLinks. */
  links: ProfileLink[]
  /** The profile's other fields, such as pronouns. */
  facts: ProfileFact[]
  joinedAt: string | null
  counts: { posts: number | null, followers: number | null, following: number | null }
  /** Who verified the account on Bluesky (see verifiedBy); null when it isn't verified. */
  verifiedBy: Verifier[] | null
  /** Follows must be approved (ActivityPub manuallyApprovesFollowers). */
  locked: boolean
  /** A group or community, which people post to together. */
  group?: true
  isSelf: boolean
  following: boolean
  /** A follow request to them is waiting for their approval. */
  requested: boolean
  /** Who the person lets turn on the bell; 'none' hides it. */
  alertsAllow: AlertAllow
  alerts: { posts: boolean, replies: boolean }
  /** What they repost is kept out of the account's feeds. */
  repostsHidden: boolean
}

export class AccountNotFound extends Error {}

export const ACTOR_ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"'
const MAX_DOC_BYTES = 256 * 1024
const FETCH_TIMEOUT_MS = 5_000
const CACHE_TTL_MS = 10 * 60_000
const MAX_CACHE = 2_000
const DID = /^did:(plc:[a-z2-7]{24}|web:[a-zA-Z0-9.-]{1,253})$/
const HANDLE = /^(?=.{3,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/
export const FEDI_HANDLE = /^@?([a-zA-Z0-9_.~-]{1,64})@([a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,63})$/

type Json = Record<string, unknown>

export interface ProfileSources {
  fetchJson(url: string, accept: string): Promise<Json | null>
  blueskyProfile(actor: string): Promise<Json | null>
  /** The DID Bridgy Fed keeps for an actor; null when none, or when it cannot be asked. */
  bridgedDid?(actorUri: string): Promise<string | null>
  /** The names of those who verify accounts on Bluesky. */
  verifierNames?: NamesOf
}

const appView = BlueskyAppViewClient.fromEnv()

async function fetchJsonCapped(url: string, accept: string): Promise<Json | null> {
  try {
    // Redirects are allowed (a WebFinger on example.com often answers from social.example.com): each caller checks
    // the document is the one it asked for, by its id (an actor, a DID document) or by reading it again (WebFinger).
    // ActivityPub documents are read signed; WebFinger and DID documents are open to everyone.
    const activityPub = accept.includes('activity+json')
    const { response, finalUrl } = await (activityPub ? signedFetch : secureFetch)(url, {
      headers: { Accept: accept }, timeoutMs: FETCH_TIMEOUT_MS,
      // The time limit above ends with the headers; this one covers the body too.
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS * 2),
    })
    // A server speaks for its own addresses only. One that redirects anywhere it is told to would otherwise let
    // another site answer for its accounts. The sidecar has the same rule; this is for reads without it.
    if (!response.ok || (activityPub && new URL(finalUrl).origin !== new URL(url).origin)) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    return await readJsonBodyCapped(response, MAX_DOC_BYTES)
  } catch {
    return null
  }
}

export const SOURCES: ProfileSources = {
  fetchJson: fetchJsonCapped,
  blueskyProfile: async actor => {
    try {
      return await appView.getProfile(actor) as unknown as Json | null
    } catch {
      return null
    }
  },
  bridgedDid: askBridge,
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
/** A date as the account's server gives it; some give none, or the start of 1970 for one they don't know. */
function isoDate(v: unknown): string | null {
  const at = Date.parse(str(v) ?? '')
  return at > 0 && at <= Date.now() ? new Date(at).toISOString() : null
}
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null)
const list = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).filter((x): x is string => typeof x === 'string')
const idOf = (v: unknown): string | null => typeof v === 'string' ? v : v && typeof v === 'object' ? str((v as Json).id) ?? str((v as Json)['@id']) : null
export { plainText }

/** A bio's own HTML when it has links to keep; a very long one stays plain text. */
function linkedBio(html: string | null): { bioHtml?: string } {
  return html && html.length <= 20_000 && /<a\s/i.test(html) ? { bioHtml: html } : {}
}

export function isDid(value: string): boolean {
  return DID.test(value)
}

function didDocumentUrl(did: string): string {
  if (did.startsWith('did:plc:')) return `${(process.env.PLC_DIRECTORY_URL || 'https://plc.directory').replace(/\/$/, '')}/${did}`
  return `https://${did.slice('did:web:'.length)}/.well-known/did.json`
}

/** The account's AT DID, when its actor and DID document both point at each other. */
export async function linkedDid(actor: Json, actorUri: string, sources: ProfileSources): Promise<string | null> {
  const dids = list(actor.alsoKnownAs).filter(v => v.startsWith('at://')).map(v => v.slice('at://'.length)).filter(isDid)
  for (const did of dids.slice(0, 2)) {
    const doc = await sources.fetchJson(didDocumentUrl(did), 'application/json, application/did+ld+json')
    if (doc && str(doc.id) === did && list(doc.alsoKnownAs).includes(actorUri)) return did
  }
  return null
}

/** The account's actor URI, when its DID document and actor both point at each other. */
export async function linkedActor(did: string, sources: ProfileSources): Promise<{ uri: string, actor: Json } | null> {
  const doc = await sources.fetchJson(didDocumentUrl(did), 'application/json, application/did+ld+json')
  if (!doc || str(doc.id) !== did) return null
  for (const uri of list(doc.alsoKnownAs).filter(v => v.startsWith('https://')).slice(0, 2)) {
    const actor = await sources.fetchJson(uri, ACTOR_ACCEPT)
    if (actor && str(actor.id) === uri && list(actor.alsoKnownAs).includes(`at://${did}`)) return { uri, actor }
  }
  return null
}

const BRIDGY_AP_SUFFIX = '.ap.brid.gy'
const BRIDGY_LABEL = 'bridged-from-bridgy-fed-activitypub'

/** Whether the bridge keeps this Bluesky account for someone on the fediverse: its handle or its own label says so. */
function isBridgyCopy(did: string, view: Json): boolean {
  if ((str(view.handle) ?? '').toLowerCase().endsWith(BRIDGY_AP_SUFFIX)) return true
  return Array.isArray(view.labels) && (view.labels as Array<Json | null>).some(l => l?.val === BRIDGY_LABEL && l.src === did && l.neg !== true)
}

/** The DID Bridgy Fed keeps for an actor, from the lookup it has servers use (https://fed.brid.gy/docs). */
async function askBridge(actorUri: string): Promise<string | null> {
  try {
    const { response } = await secureFetch(
      `https://fed.brid.gy/.well-known/atproto-did?${new URLSearchParams({ protocol: 'ap', id: actorUri })}`,
      { headers: { Accept: 'text/plain' }, timeoutMs: 4_000, skipSafeBrowsing: true },
    )
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    const did = (await readTextCapped(response, 2_048))?.trim()
    return did && isDid(did) ? did : null
  } catch {
    return null
  }
}

/**
 * The Bluesky account the bridge keeps for someone who is only on the fediverse, where what they repost shows up too;
 * null when there is none or the bridge doesn't answer. `asked`: what `person` was found by, which can be that account.
 */
export async function bridgedCopyOf({ uri, did }: Pick<PublicProfile, 'uri' | 'did'>, asked: string, ask: typeof askBridge = askBridge): Promise<string | null> {
  if (!uri || did) return null
  const id = blueskyPageAccount(asked.trim()) ?? asked.trim()
  // publicProfile only takes a DID to someone without one when it has made sure that it is their copy.
  return isDid(id) ? id : ask(uri)
}

/**
 * The fediverse account a Bridgy Fed copy on Bluesky stands for. Its DID document names a PDS on the bridge's own
 * hosts, and links (alsoKnownAs) the original actor, or its website does: older copies' documents name no actor. The
 * actor is read from its own server, and must be on the host the copy's handle names, or be the one the bridge itself
 * says it keeps this copy for (a handle can be the person's own). Anything less finds nothing, so a copy is never
 * mistaken for someone else.
 */
async function bridgedOriginal(did: string, view: Json, sources: ProfileSources): Promise<{ uri: string, actor: Json } | null> {
  if (!isBridgyCopy(did, view)) return null
  const handle = (str(view.handle) ?? '').toLowerCase()
  const host = handle.endsWith(BRIDGY_AP_SUFFIX) ? handle.slice(handle.indexOf('.') + 1, -BRIDGY_AP_SUFFIX.length) : null
  const doc = await sources.fetchJson(didDocumentUrl(did), 'application/json, application/did+ld+json')
  if (!doc || str(doc.id) !== did) return null
  const services = Array.isArray(doc.service) ? doc.service as Json[] : []
  const onBridge = services.some((service) => {
    const endpoint = str(service?.serviceEndpoint)
    if (str(service?.id)?.endsWith('#atproto_pds') !== true || !endpoint) return false
    try {
      const pds = new URL(endpoint)
      return pds.protocol === 'https:' && (pds.hostname === 'brid.gy' || pds.hostname.endsWith('.brid.gy'))
    } catch {
      return false
    }
  })
  if (!onBridge) return null
  const named = list(doc.alsoKnownAs).filter(v => v.startsWith('https://'))
  const website = str(view.website)
  const links = [...new Set([...named, ...website?.startsWith('https://') ? [website] : []])]
  for (const link of links.slice(0, 4)) {
    if (!isPublicHttpUrl(link)) continue
    const actor = await sources.fetchJson(link, ACTOR_ACCEPT)
    // The website may be the page people open; the actor there says its own address.
    const uri = str(actor?.id)
    if (!actor || !uri || !isPublicHttpUrl(uri) || new URL(uri).origin !== new URL(link).origin) continue
    if (named.includes(uri) && uri === link && new URL(uri).hostname.toLowerCase() === host) return { uri, actor }
    if (await sources.bridgedDid?.(uri) === did) return { uri, actor }
  }
  return null
}

export async function webfinger(user: string, host: string, sources: ProfileSources): Promise<string | null> {
  const doc = await sources.fetchJson(
    `https://${host}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${user}@${host}`)}`,
    'application/jrd+json, application/json',
  )
  const links = Array.isArray(doc?.links) ? doc!.links as Json[] : []
  const self = links.find(l => l.rel === 'self' && /activity\+json|ld\+json/.test(String(l.type ?? '')))
  const href = str(self?.href)
  return href && href.startsWith('https://') ? href : null
}

async function collectionCount(value: unknown, actorHost: string, sources: ProfileSources): Promise<number | null> {
  if (value && typeof value === 'object') {
    const inline = count((value as Json).totalItems)
    if (inline !== null) return inline
  }
  const uri = idOf(value)
  if (!uri || !uri.startsWith('https://') || new URL(uri).host !== actorHost) return null
  const doc = await sources.fetchJson(uri, ACTOR_ACCEPT)
  return count(doc?.totalItems)
}

export function fediHandle(actor: Json, uri: string): string {
  const user = str(actor.preferredUsername)
  return user ? `@${user}@${new URL(uri).hostname}` : uri
}

async function fromActor(uri: string, actor: Json, did: string | null, sources: ProfileSources) {
  const host = new URL(uri).host
  const [posts, followers, following] = await Promise.all([
    collectionCount(actor.outbox, host, sources),
    collectionCount(actor.followers, host, sources),
    collectionCount(actor.following, host, sources),
  ])
  return {
    id: uri,
    protocol: (did ? 'both' : 'activitypub') as AccountProtocol,
    uri,
    did,
    handle: fediHandle(actor, uri),
    name: (str(actor.name) ?? str(actor.preferredUsername) ?? new URL(uri).hostname).slice(0, 200),
    avatarUrl: actorImageUrl(actor.icon),
    bannerUrl: actorImageUrl(actor.image),
    avatarAlt: actorImageAlt(actor.icon),
    bannerAlt: actorImageAlt(actor.image),
    bio: plainText(str(actor.summary)),
    ...linkedBio(str(actor.summary)),
    ...actorDetails(actor),
    joinedAt: isoDate(actor.published),
    identity: identityOf({ uri, actor }, null),
    counts: { posts, followers, following },
    locked: actor.manuallyApprovesFollowers === true,
    ...(list(actor.type).includes('Group') ? { group: true as const } : {}),
  }
}

/** Someone on both networks who set a picture on only one of them is shown with it, and has the links of both. */
function withBlueskySide<T extends { uri: string, avatarUrl: string | null, bannerUrl: string | null, links: ProfileLink[], facts: ProfileFact[], identity: ProfileIdentity }>(profile: T, view: Json | null): T {
  const theirs = identityOf(null, view)
  return {
    ...profile,
    ...mergeDetails(profile, blueskyDetails(view ?? {})),
    identity: { pages: [...profile.identity.pages, ...theirs.pages], domain: theirs.domain },
    avatarUrl: profile.avatarUrl ?? actorImageUrl(view?.avatar),
    bannerUrl: profile.bannerUrl ?? actorImageUrl(view?.banner),
  }
}

function allowOf(view: Json | null): AlertAllow {
  const associated = view?.associated as Json | undefined
  const allow = (associated?.activitySubscription as Json | undefined)?.allowSubscriptions
  return allow === 'mutuals' || allow === 'none' ? allow : 'followers'
}

type PublicProfile = Omit<AccountProfile, 'isSelf' | 'following' | 'requested' | 'alerts' | 'repostsHidden'> & { identity: ProfileIdentity }
const cache = new Map<string, { at: number, profile: PublicProfile }>()

function remember(key: string, profile: PublicProfile) {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string)
  cache.set(key, { at: Date.now(), profile })
}

/** The public part of a profile, for any of: an actor URI, @user@host, a DID, a Bluesky handle or profile page. None for accounts on blocked servers, under their own address or a bridge's. */
export async function publicProfile(rawId: string, sources: ProfileSources = SOURCES): Promise<PublicProfile> {
  if (onBlockedServer(rawId)) throw new AccountNotFound()
  const profile = await profileOf(rawId, sources)
  if ([profile.id, profile.uri, profile.handle].some(onBlockedServer)) throw new AccountNotFound()
  return profile
}

async function profileOf(rawId: string, sources: ProfileSources): Promise<PublicProfile> {
  const given = rawId.trim()
  const id = blueskyPageAccount(given) ?? given
  const hit = cache.get(id)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.profile

  let profile: PublicProfile | null = null
  const fedi = FEDI_HANDLE.exec(id)
  const actorUri = id.startsWith('https://') ? id : fedi ? await webfinger(fedi[1], fedi[2], sources) : null
  if (actorUri) {
    if (!isPublicHttpUrl(actorUri)) throw new AccountNotFound()
    const actor = await sources.fetchJson(actorUri, ACTOR_ACCEPT)
    const uri = str(actor?.id)
    if (!actor || !uri || uri !== actorUri) throw new AccountNotFound()
    const did = await linkedDid(actor, uri, sources)
    const view = did ? await sources.blueskyProfile(did) : null
    profile = { ...withBlueskySide(await fromActor(uri, actor, did, sources), view), alertsAllow: allowOf(view), verifiedBy: await verifiedBy(view, sources.verifierNames) }
  } else if (isDid(id) || HANDLE.test(id.replace(/^@/, ''))) {
    const view = await sources.blueskyProfile(id.replace(/^@/, ''))
    const did = str(view?.did)
    if (!view || !did || !isDid(did)) throw new AccountNotFound()
    const linked = await linkedActor(did, sources)
    const handle = `@${str(view.handle) ?? did}`
    // A Bridgy Fed copy of a fediverse account: the profile is the original's, read from its own server, as one
    // fediverse account (the copy isn't the person's own Bluesky identity), so following and Chat go to the original.
    const original = linked ? null : await bridgedOriginal(did, view, sources)
    profile = linked
      ? { ...withBlueskySide(await fromActor(linked.uri, linked.actor, did, sources), view), alertsAllow: allowOf(view), verifiedBy: await verifiedBy(view, sources.verifierNames) }
      : original
      ? { ...await fromActor(original.uri, original.actor, null, sources), alertsAllow: 'followers', verifiedBy: null }
      : {
          id: did,
          protocol: 'atproto',
          uri: null,
          did,
          handle,
          name: (str(view.displayName) ?? str(view.handle) ?? did).slice(0, 200),
          avatarUrl: isPublicHttpUrl(view.avatar) ? view.avatar : null,
          bannerUrl: isPublicHttpUrl(view.banner) ? view.banner : null,
          avatarAlt: null,
          bannerAlt: null,
          bio: (str(view.description) ?? '').slice(0, 2_000),
          ...blueskyDetails(view),
          joinedAt: isoDate(view.createdAt),
          identity: identityOf(null, view),
          counts: { posts: count(view.postsCount), followers: count(view.followersCount), following: count(view.followsCount) },
          locked: false,
          alertsAllow: allowOf(view),
          verifiedBy: await verifiedBy(view, sources.verifierNames),
        }
  }
  if (!profile) throw new AccountNotFound()
  remember(id, profile)
  if (profile.id !== id) remember(profile.id, profile)
  return profile
}

export interface Relationships {
  followed(user: User): Promise<Set<string>>
  /** Whether a follow request to the actor is waiting; false when it can't be read. */
  requested?(user: User, actorUri: string): Promise<boolean>
}

export async function sentFollowRequest(user: User, actorUri: string): Promise<boolean> {
  try {
    return (await podSentFollowRequest(user, actorUri))?.pending === true
  } catch {
    return false
  }
}

/** This account's AT follow records of `did`, by record key, as its own repository has them now. */
async function atFollowKeys(user: User, did: string): Promise<string[]> {
  return user.atprotoDid ? (await repoFollows(user.atprotoDid, { fresh: true })).get(did) ?? [] : []
}

export function isSelf(user: User, profile: Pick<PublicProfile, 'uri' | 'did'>): boolean {
  const webId = typeof user.getWebId === 'function' ? user.getWebId() : null
  return (!!profile.uri && !!webId && profile.uri.replace(/\/$/, '') === webId.replace(/\/$/, ''))
    || (!!profile.did && profile.did === user.atprotoDid)
}

export async function accountProfile(
  user: User,
  id: string,
  relationships: Relationships,
  sources: ProfileSources = SOURCES,
): Promise<AccountProfile> {
  const { identity: _identity, ...profile } = await publicProfile(id, sources)
  const self = isSelf(user, profile)
  const [followed, alerts, repostsHidden] = await Promise.all([
    self ? Promise.resolve(new Set<string>()) : relationships.followed(user),
    self ? Promise.resolve({ posts: false, replies: false }) : alertFor(user, { uri: profile.uri, did: profile.did }).catch(() => ({ posts: false, replies: false })),
    self ? false : hidesRepostsOf(user, profile),
  ])
  const following = !self && ((!!profile.uri && followed.has(profile.uri)) || (!!profile.did && followed.has(profile.did)))
  // Only an ActivityPub follow can wait for approval; Bluesky follows take effect at once.
  const requested = !self && !following && !!profile.uri && profile.locked
    ? await (relationships.requested ?? sentFollowRequest)(user, profile.uri)
    : false
  return { ...profile, isSelf: self, following, requested, alerts, repostsHidden }
}

/**
 * Refuses, as if there were no such account, to open the profile of someone who blocks the user: nothing says that it is
 * a block. Someone the user blocks still opens, so that the block can be lifted there.
 */
export async function requireOpenTo(
  user: User,
  id: string,
  blocks: (ids: Array<string | null>) => Promise<boolean> = ids => blocksViewer(blockOwnerOf(user), ids),
  sources: ProfileSources = SOURCES,
): Promise<void> {
  const profile = await publicProfile(id, sources)
  if (!isSelf(user, profile) && await blocks([profile.uri, profile.did])) throw new AccountNotFound()
}

/** Which of the profile's links are the person's own, checked on the pages themselves. */
export async function verifiedLinks(id: string, sources: ProfileSources = SOURCES, verify = verifyLinks): Promise<CheckedLink[]> {
  const { links, identity } = await publicProfile(id, sources)
  return verify(links, identity)
}

export interface AccountRelationship { id: string, following: boolean, requested: boolean, isSelf: boolean }

/** How long a list waits for people's servers to tell their other address. What comes later is kept for the next time. */
const LINK_WAIT_MS = 3_000

/**
 * Whether the account follows each of these, or has asked to. Someone on both networks can be followed by either
 * address, so a person not followed by the one asked about is looked up; when that takes long or fails, the address
 * asked about decides alone.
 */
export async function accountRelationships(
  user: User, ids: readonly string[], relationships: Relationships, sources: ProfileSources = SOURCES, waitMs = LINK_WAIT_MS,
): Promise<AccountRelationship[]> {
  const followed = await relationships.followed(user)
  const follows = (id: string | null) => !!id && (followed.has(id) || followed.has(originalAccountId(id)))
  const self = [user.getWebId().replace(/\/$/, ''), user.atprotoDid]
  const answers = [...new Set(ids)].map((id): AccountRelationship => ({
    id, isSelf: self.includes(id.replace(/\/$/, '')), following: follows(id), requested: false,
  }))
  const open = answers.filter(({ following, isSelf }) => !following && !isSelf)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => { timer = setTimeout(resolve, waitMs, null) })
  for (let at = 0; at < open.length; at += 5) {
    await Promise.all(open.slice(at, at + 5).map(async (answer) => {
      const profile = await Promise.race([publicProfile(answer.id, sources).catch(() => null), late])
      if (profile && isSelf(user, profile)) answer.isSelf = true
      else if (follows(profile?.uri ?? null) || follows(profile?.did ?? null)) answer.following = true
      else {
        // Only an ActivityPub follow can wait for approval, and only when the account approves its followers.
        const actorUri = profile ? profile.locked && profile.uri : !answer.id.startsWith('did:') && answer.id
        if (actorUri) answer.requested = await (relationships.requested ?? sentFollowRequest)(user, actorUri)
      }
    }))
  }
  clearTimeout(timer)
  return answers
}

export class FollowSelf extends Error {}
/** There is a block between the two accounts, whoever made it. */
export class FollowBlocked extends Error {}
/** The account to follow is only on Bluesky's network, and this one has no identity there. */
export class NoAtprotoIdentity extends Error {}

/** Follows by one path: ActivityPub when the person has an actor, otherwise a Bluesky follow record. */
export async function follow(
  user: User,
  id: string,
  blockedAmongIds: (ids: string[]) => Promise<Set<string>>,
  sources: ProfileSources = SOURCES,
  followKeys: (user: User, did: string) => Promise<string[]> = atFollowKeys,
): Promise<{ following: boolean, requested: boolean }> {
  const profile = await publicProfile(id, sources)
  if (isSelf(user, profile)) throw new FollowSelf()
  if ((await blockedAmongIds([profile.uri, profile.did].filter((id): id is string => !!id))).size) throw new FollowBlocked()
  if (profile.uri) {
    await ActivityPod.followObject(user, profile.uri)
    // Someone who approves followers by hand is followed only once they accept.
    forgetPodFollowing(user.getWebId(), profile.locked ? undefined : { uri: profile.uri, following: true })
    return { following: !profile.locked, requested: profile.locked }
  }
  if (!user.atprotoDid) throw new NoAtprotoIdentity()
  // Someone followed already, here or from a Bluesky app, gets no second record.
  if ((await followKeys(user, profile.did!)).length) return { following: true, requested: false }
  const rkey = newTid()
  await createAtRecord(
    user,
    { did: user.atprotoDid, collection: 'app.bsky.graph.follow', rkey },
    { subject: profile.did, createdAt: new Date().toISOString() },
  )
  noteFollow(user.atprotoDid, profile.did!, rkey)
  return { following: true, requested: false }
}

/**
 * Whom to unfollow. Someone on a blocked server has no profile here any more, as it isn't read from, and can still be
 * unfollowed: by their address, or by @user@host, which is only looked up (its host may not be that of the address).
 */
async function toUnfollow(rawId: string, sources: ProfileSources): Promise<Pick<PublicProfile, 'uri' | 'did'>> {
  const id = rawId.trim()
  const fedi = FEDI_HANDLE.exec(id)
  const gone = (uri: string) => ({ uri, did: (cache.get(id) ?? cache.get(uri))?.profile.did ?? null })
  if (id.startsWith('https://') && onBlockedServer(id)) return gone(id)
  const known = cache.get(id)?.profile.uri
  if (known && onBlockedServer(known)) return gone(known)
  try {
    return await profileOf(id, sources)
  } catch (error) {
    const uri = fedi && await webfinger(fedi[1]!, fedi[2]!, sources)
    if (uri && onBlockedServer(uri)) return gone(uri)
    throw error
  }
}

/** Unfollows on both networks: an Undo of the ActivityPub follow, and any Bluesky follow records of the DID. */
export async function unfollow(
  user: User,
  id: string,
  sources: ProfileSources = SOURCES,
  followKeys: (user: User, did: string) => Promise<string[]> = atFollowKeys,
): Promise<{ following: false }> {
  const profile = await toUnfollow(id, sources)
  if (isSelf(user, profile)) throw new FollowSelf()
  // Each side is tried even when the other fails (someone followed only from a Bluesky app has no ActivityPub follow
  // to undo); the unfollow fails only when a side that had a follow could not end it.
  let failure: unknown = null
  if (profile.uri) {
    try {
      await ActivityPod.undoFollow(user, profile.uri)
    } catch (error) {
      // The follow is still there, and only the person can let Memory end it.
      if (error instanceof AppRightMissingError) throw error
      failure = error
    }
    forgetPodFollowing(user.getWebId(), failure ? undefined : { uri: profile.uri, following: false })
  }
  let atFollows = 0
  if (profile.did && user.atprotoDid) {
    const keys = await followKeys(user, profile.did)
    atFollows = keys.length
    for (const rkey of keys) {
      await deleteAtRecord(user, { did: user.atprotoDid, collection: 'app.bsky.graph.follow', rkey })
    }
    noteUnfollow(user.atprotoDid, profile.did)
  }
  if (failure && atFollows === 0) throw failure
  return { following: false }
}

/** After the account changed its own profile, so its next read has the change. */
export function forgetProfile(uri: string) {
  for (const [key, { profile }] of cache) if (profile.uri === uri) cache.delete(key)
}

export function forgetProfiles() {
  cache.clear()
}
