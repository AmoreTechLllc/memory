/**
 * The Feeds, Starter Packs and Lists tabs of another account's profile, read from where the account lives:
 *  - Bluesky (the account's DID): its feed generators, starter packs, and curation and moderation lists, from the
 *    public AppView (getActorFeeds, getActorStarterPacks, getLists). Starter-pack backing lists (reference lists)
 *    are left out, as Bluesky leaves them out.
 *  - ActivityPub: its starter packs, the FEP-7aa9 featuredCollections collection on its actor (Mastodon 4.6
 *    Collections, and our Pods). ActivityPub has no public feeds or lists, so those tabs read Bluesky only.
 *  - An account on both networks is one account: our Pods publish each public pack in both forms, so a pack whose
 *    name is already on the Bluesky side is not listed twice.
 * Everything is read with the network guards (secureFetch, same host as the actor, size caps), and only public
 * https pictures and at:// or https ids leave here. Opening a pack goes through /starter-packs/view, which applies
 * the account's blocks.
 */
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { plainText, publicProfile, SOURCES, type ProfileSources } from './AccountProfiles'
import { isPublicHttpUrl } from '../utils/urlGuards'

export type CollectionKind = 'feeds' | 'starter-packs' | 'lists'
export const COLLECTION_KINDS: readonly CollectionKind[] = ['feeds', 'starter-packs', 'lists']

export interface ProfileCollectionItem {
  /** at:// for a Bluesky record, https:// for an ActivityPub collection. */
  uri: string
  name: string
  description: string
  avatarUrl: string | null
  /** Feeds: likes. */
  likes: number | null
  /** Starter packs: people in the pack. Lists: members. */
  members: number | null
  /** Starter packs: feeds in the pack. */
  feeds: number | null
  /** Lists only. */
  purpose: 'curation' | 'moderation' | null
}

export interface ProfileCollectionPage {
  items: ProfileCollectionItem[]
  /** Pass back for the next page (Bluesky side only); null when there is no more. */
  cursor: string | null
}

export class CollectionsUnavailable extends Error {}

type Json = Record<string, unknown>

export interface CollectionSources extends ProfileSources {
  bluesky(kind: CollectionKind, did: string, cursor?: string): Promise<{ items: Json[], cursor: string | null }>
}

const appView = BlueskyAppViewClient.fromEnv()
export const COLLECTION_SOURCES: CollectionSources = {
  ...SOURCES,
  bluesky: (kind, did, cursor) => appView.getActorCollection(kind, did, { limit: PAGE, cursor }),
}

const PAGE = 50
const MAX_AP_PACKS = 20
const CACHE_TTL_MS = 5 * 60_000
const MAX_CACHE = 1_000
const ACTOR_ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"'
const AT_URI = /^at:\/\/did:(plc:[a-z2-7]{24}|web:[a-zA-Z0-9.-]{1,253})\/[a-z][a-zA-Z0-9.-]{1,316}\/[a-zA-Z0-9._:~-]{1,512}$/

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null)
const pic = (v: unknown): string | null => (typeof v === 'string' && isPublicHttpUrl(v) ? v : null)
const idOf = (v: unknown): string | null => typeof v === 'string' ? v
  : v && typeof v === 'object' && !Array.isArray(v) ? (typeof (v as Json).id === 'string' ? (v as Json).id as string : null) : null

/** An https URL on the given host; false for anything else, a malformed one included. */
function onHost(uri: string | null, host: string): uri is string {
  if (!uri || !uri.startsWith('https://')) return false
  try {
    return new URL(uri).host === host
  } catch {
    return false
  }
}

function item(fields: Partial<ProfileCollectionItem> & { uri: string, name: string }): ProfileCollectionItem {
  return { description: '', avatarUrl: null, likes: null, members: null, feeds: null, purpose: null, ...fields }
}

/** A Bluesky view the account itself made, as a tab row; null for anything malformed or someone else's. */
export function fromBluesky(kind: CollectionKind, raw: Json, did: string): ProfileCollectionItem | null {
  const uri = typeof raw.uri === 'string' ? raw.uri : ''
  if (!AT_URI.test(uri) || !uri.startsWith(`at://${did}/`)) return null
  if (kind === 'feeds') {
    const name = str(raw.displayName, 200)
    return name ? item({ uri, name, description: str(raw.description, 600), avatarUrl: pic(raw.avatar), likes: num(raw.likeCount) }) : null
  }
  if (kind === 'starter-packs') {
    const record = (raw.record && typeof raw.record === 'object' ? raw.record : {}) as Json
    const name = str(record.name, 200)
    if (!name) return null
    const feeds = Array.isArray(record.feeds) ? record.feeds.length : null
    return item({ uri, name, description: str(record.description, 600), members: num(raw.listItemCount), feeds })
  }
  const purpose = raw.purpose === 'app.bsky.graph.defs#curatelist' ? 'curation'
    : raw.purpose === 'app.bsky.graph.defs#modlist' ? 'moderation' : null
  const name = str(raw.name, 200)
  if (!purpose || !name) return null
  return item({ uri, name, description: str(raw.description, 600), avatarUrl: pic(raw.avatar), members: num(raw.listItemCount), purpose })
}

/** One FEP-7aa9 FeaturedCollection as a tab row; only one on the actor's own host counts. */
export function fromFeaturedCollection(raw: Json, actorHost: string): ProfileCollectionItem | null {
  const uri = idOf(raw)
  if (!onHost(uri, actorHost) || !isPublicHttpUrl(uri)) return null
  const types = Array.isArray(raw.type) ? raw.type : [raw.type]
  if (!types.includes('FeaturedCollection')) return null
  const name = str(raw.name, 200)
  if (!name) return null
  const icon = raw.icon && typeof raw.icon === 'object' ? (raw.icon as Json).url : raw.icon
  const description = str(typeof raw.summary === 'string' ? plainText(raw.summary, 600) : '', 600)
  return item({ uri, name, description, avatarUrl: pic(icon), members: num(raw.totalItems) })
}

async function activityPubPacks(actorUri: string, sources: CollectionSources): Promise<ProfileCollectionItem[]> {
  const actor = await sources.fetchJson(actorUri, ACTOR_ACCEPT)
  if (!actor || actor.id !== actorUri) return []
  const host = new URL(actorUri).host
  const collectionUri = idOf(actor.featuredCollections)
  if (!onHost(collectionUri, host)) return []
  let page: Json | null = actor.featuredCollections && typeof actor.featuredCollections === 'object'
    && (actor.featuredCollections as Json).orderedItems ? actor.featuredCollections as Json : await sources.fetchJson(collectionUri, ACTOR_ACCEPT)
  if (page && !page.orderedItems && !page.items && page.first) {
    const first = page.first
    const firstUri = idOf(first)
    page = first && typeof first === 'object' && ((first as Json).orderedItems || (first as Json).items) ? first as Json
      : onHost(firstUri, host) ? await sources.fetchJson(firstUri, ACTOR_ACCEPT) : null
  }
  const entries = page ? (Array.isArray(page.orderedItems) ? page.orderedItems : Array.isArray(page.items) ? page.items : []) : []
  const rows = await Promise.all(entries.slice(0, MAX_AP_PACKS).map(async (entry: unknown) => {
    const embedded = entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as Json).name ? entry as Json : null
    const uri = idOf(entry)
    if (embedded) return fromFeaturedCollection(embedded, host)
    if (!onHost(uri, host)) return null
    const doc = await sources.fetchJson(uri, ACTOR_ACCEPT)
    return doc && doc.id === uri ? fromFeaturedCollection(doc, host) : null
  }))
  return rows.filter((row): row is ProfileCollectionItem => !!row)
}

const cache = new Map<string, { at: number, page: ProfileCollectionPage }>()

export async function profileCollections(
  id: string,
  kind: CollectionKind,
  cursor: string | undefined,
  sources: CollectionSources = COLLECTION_SOURCES,
): Promise<ProfileCollectionPage> {
  const profile = await publicProfile(id, sources)
  const key = `${profile.id}\u0000${kind}\u0000${cursor ?? ''}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.page

  let items: ProfileCollectionItem[] = []
  let next: string | null = null
  let blueskyFailed = false
  if (profile.did) {
    try {
      const got = await sources.bluesky(kind, profile.did, cursor)
      items = got.items.map(raw => fromBluesky(kind, raw, profile.did as string)).filter((row): row is ProfileCollectionItem => !!row)
      next = got.cursor
    } catch {
      blueskyFailed = true
    }
  }
  // The ActivityPub side has one page; it is read with the first page only.
  if (kind === 'starter-packs' && profile.uri && !cursor) {
    const seen = new Set(items.map(row => row.name.toLowerCase()))
    for (const row of await activityPubPacks(profile.uri, sources).catch(() => [])) {
      if (!seen.has(row.name.toLowerCase())) {
        seen.add(row.name.toLowerCase())
        items.push(row)
      }
    }
  }
  if (blueskyFailed && items.length === 0) throw new CollectionsUnavailable()

  const page = { items, cursor: next }
  if (!blueskyFailed) {
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string)
    cache.set(key, { at: Date.now(), page })
  }
  return page
}

export function forgetCollections() {
  cache.clear()
}
