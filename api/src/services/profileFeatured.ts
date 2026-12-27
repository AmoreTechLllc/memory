/**
 * What an account shows on top of its profile: its pinned posts and its featured hashtags. The account's own come
 * straight from its Pod, so a change shows at once; anyone else's from the sidecar, which reads them where the
 * account lives (ActivityPub `featured` and `featuredTags`, Bluesky's pinned post) and has missing posts taken in.
 */
import { HTTPError } from 'ky'
import type User from '../decorater/User'
import { isSelf, publicProfile, SOURCES, type ProfileSources } from './AccountProfiles'
import ActivityPod from './ActivityPod'
import { discoveryRequest } from './Discovery'
import { ownPostUri } from './editPost'
import { readOwnCollectionItemUris } from './podCollections'
import { AccountReadError } from './podRead'
import { getFeaturedHashtags } from './ProviderAccount'
import { isAt, podSignInEnded, PublishError } from './publishPost'

const MAX_PINNED = 6
const MAX_TAGS = 10
const TAKE_IN_WAIT_MS = 3_000

export interface FeaturedTag {
  /** As the account spells it, without the #. */
  name: string
  /** How many of its posts have it; null when its server doesn't say. */
  posts: number | null
}

export interface Featured {
  /** Addresses of the pinned posts, in the order they are shown. */
  pinned: string[]
  tags: FeaturedTag[]
  /** Some of the pinned posts may still be on their way to Memory. */
  arriving: boolean
  /** Has posts Memory doesn't have taken in: a pin can be older than the account's time here. */
  takeIn?: () => Promise<unknown>
}

/** Nothing could be read, which is not the same as nothing pinned. */
export class FeaturedUnavailable extends Error {}

export interface FeaturedSources {
  ask(account: { actorUri: string } | { did: string }): Promise<unknown>
  ownPinned(user: User): Promise<string[]>
  ownTags(user: User): Promise<string[]>
  profiles: ProfileSources
}

/** The account's own pins, newest first. No collection yet (404) means nothing was ever pinned. */
async function readOwnPinned(user: User): Promise<string[]> {
  const webId = user.getWebId().replace(/\/$/, '')
  try {
    return await readOwnCollectionItemUris({ webId }, user.token, `${webId}/featured`, MAX_PINNED)
  } catch (error) {
    if (error instanceof AccountReadError && [404, 410].includes(error.status)) return []
    throw error
  }
}

const LIVE: FeaturedSources = {
  ask: account => discoveryRequest('featured', account, 9_000),
  ownPinned: readOwnPinned,
  ownTags: getFeaturedHashtags,
  profiles: SOURCES,
}

const TAG_NAME = /^[\p{L}\p{M}\p{N}\p{Pc}\u00B7\u30FB\u200C]{1,100}$/u

/** The sidecar's answer, or null when it read nothing. Exported for tests. */
export function toFeatured(raw: unknown): Featured | null {
  const answer = raw as { read?: unknown, pinned?: unknown, tags?: unknown } | null
  if (answer?.read !== true) return null
  const pinned = (Array.isArray(answer.pinned) ? answer.pinned : [])
    .filter((uri): uri is string => typeof uri === 'string' && uri.length <= 3072 && /^(https:\/\/|at:\/\/)/.test(uri))
  const tags = (Array.isArray(answer.tags) ? answer.tags : []).flatMap((entry): FeaturedTag[] => {
    const { name, posts } = (entry ?? {}) as { name?: unknown, posts?: unknown }
    if (typeof name !== 'string' || !TAG_NAME.test(name)) return []
    return [{ name, posts: Number.isSafeInteger(posts) && (posts as number) >= 0 ? posts as number : null }]
  })
  return { pinned: [...new Set(pinned)].slice(0, MAX_PINNED), tags: tags.slice(0, MAX_TAGS), arriving: true }
}

/** Throws AccountNotFound, or FeaturedUnavailable when neither pins nor hashtags could be read. */
export async function accountFeatured(user: User, id: string, sources: FeaturedSources = LIVE): Promise<Featured> {
  const { uri, did } = await publicProfile(id, sources.profiles)
  if (isSelf(user, { uri, did })) {
    const [pinned, tags] = await Promise.allSettled([sources.ownPinned(user), sources.ownTags(user)])
    // Without the permission for the hashtags the pins still show.
    if (pinned.status === 'rejected' && tags.status === 'rejected') throw new FeaturedUnavailable()
    return {
      pinned: pinned.status === 'fulfilled' ? pinned.value : [],
      tags: tags.status === 'fulfilled' ? tags.value.map(name => ({ name, posts: null })) : [],
      arriving: false,
      takeIn: () => sources.ask({ actorUri: user.getWebId().replace(/\/$/, '') }),
    }
  }
  const ask = async (account: { actorUri: string } | { did: string }) => toFeatured(await sources.ask(account).catch(() => null))
  // Someone on both networks is shown by their fediverse side, or the other when that can't be read.
  const featured = (uri ? await ask({ actorUri: uri }) : null) ?? (did ? await ask({ did }) : null)
  if (!featured) throw new FeaturedUnavailable()
  return featured
}

/**
 * The posts at these addresses, waiting a few seconds for those still being taken in. A post can also be missing
 * because the viewer hides it, which looks the same from here, so the wait is short and the rest is returned.
 */
async function waitForPosts<T>(uris: string[], read: (uris: string[]) => Promise<T[]>, waitMs: number): Promise<T[]> {
  if (!uris.length) return []
  const until = Date.now() + waitMs
  for (;;) {
    const found = await read(uris)
    if (found.length >= uris.length || Date.now() >= until) return found
    await Bun.sleep(500)
  }
}

/** The pinned posts, as `read` gives them, once those Memory didn't have yet had their chance to arrive. */
export async function pinnedPosts<T>({ pinned, arriving, takeIn }: Featured, read: (uris: string[]) => Promise<T[]>, waitMs = TAKE_IN_WAIT_MS): Promise<T[]> {
  const items = await waitForPosts(pinned, read, arriving ? waitMs : 0)
  if (!takeIn || items.length >= pinned.length) return items
  return await takeIn().then(() => true, () => false) ? waitForPosts(pinned, read, waitMs) : items
}

const REFUSALS: Record<string, string> = {
  PIN_LIMIT_REACHED: 'posts.pinLimit',
  PIN_DIRECT_MESSAGE: 'posts.pinPrivate',
}

/** Pins one of the account's own posts, or takes the pin off; the pins after it. Already so is done. */
export async function setPostPinned(user: User, uri: string, pinned: boolean): Promise<string[]> {
  const own = await ownPostUri(user, uri).catch((error) => {
    throw error instanceof PublishError && error.status === 403 ? new PublishError(403, 'posts.pinForbidden') : error
  })
  if (isAt(own)) throw new PublishError(422, 'posts.pinUnsupported')
  try {
    const before = await readOwnPinned(user)
    if (before.includes(own) === pinned) return before
    await ActivityPod.publishPin(user, own, pinned)
    // The Pod has answered, so the pin is made; what it lists now can still be a moment behind.
    return pinned ? [own, ...before] : before.filter(other => other !== own)
  } catch (error) {
    if (podSignInEnded(error) || (error instanceof AccountReadError && error.status === 401)) throw new PublishError(403, 'posts.podSignInEnded')
    if (error instanceof HTTPError) {
      if ([404, 410].includes(error.response.status)) throw new PublishError(404, 'posts.editNotFound')
      const { type } = await error.response.clone().json().catch(() => ({})) as { type?: string }
      const known = type ? REFUSALS[type] : undefined
      if (known) throw new PublishError(422, known)
    }
    console.error('[pins] not changed', { userId: user.userId, pinned, error: error instanceof Error ? error.message : String(error) })
    throw new PublishError(502, 'posts.pinFailed')
  }
}
