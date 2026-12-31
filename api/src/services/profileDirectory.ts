import { inArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { apActorCache, atIdentities } from '../db/atBridgeSchema'
import { atHandleOf } from '../utils/atHandles'
import { cacheApActorIfStale } from './ApRemoteIngestionService'
import { BlueskyAppViewClient, type BlueskyProfileView } from './BlueskyAppViewClient'

/**
 * Names, handles and pictures for accounts on both networks, by DID or actor URI. Memory's own copies come first;
 * what they lack is read from where the account lives (Bluesky's AppView, the actor's server) and kept. A caller
 * waits only a moment for that: a slow server never holds up a page, and what it answers is there the next time.
 */
export interface KnownProfile {
  /** The name the person chose; null when they set none or it isn't known. */
  name: string | null
  /** With its @ (@ada.bsky.social, @ada@example.social); never a DID or a web address. */
  handle: string | null
  avatar: string | null
}

export interface ProfileDirectorySources {
  stored(dids: string[], actorUris: string[]): Promise<Map<string, KnownProfile>>
  /** Reads these Bluesky accounts and keeps them. */
  readBluesky(dids: string[]): Promise<Map<string, KnownProfile>>
  /** Reads one fediverse actor and keeps it, unless the copy Memory has is recent. */
  readActor(uri: string): Promise<void>
}

const WAIT_MS = 1_000
/** The wait when only pictures are missing. Many people have none, so a page that waited longer would do so for nothing. */
const PICTURE_WAIT_MS = 250
/** Pictures and names change: an account shown again after this is read again, without holding up the page. */
const FRESH_MS = 6 * 60 * 60_000
/** An account that couldn't be read isn't asked for again before this. */
const RETRY_MS = 10 * 60_000
const MAX_CHECKED = 20_000
const MAX_READS = 100
const ACTOR_READS_AT_ONCE = 8

const isDid = (id: string) => id.startsWith('did:')
const isActorUri = (id: string) => id.startsWith('https://')
const complete = (profile: KnownProfile | undefined) => !!profile?.handle && !!profile.avatar

const appView = BlueskyAppViewClient.fromEnv(process.env, console)

function actorHandle(username: string | null, uri: string): string | null {
  const user = username?.trim().replace(/^@/, '')
  if (!user || user.startsWith('did:')) return null
  try {
    return `@${user}@${new URL(uri).host}`
  } catch {
    return null
  }
}

async function stored(dids: string[], actorUris: string[]) {
  const [identities, actors] = await Promise.all([
    dids.length
      ? db.select({ id: atIdentities.did, name: atIdentities.displayName, handle: atIdentities.handle, avatar: atIdentities.avatarUrl })
          .from(atIdentities).where(inArray(atIdentities.did, dids))
      : [],
    actorUris.length
      ? db.select({ id: apActorCache.actorUri, name: apActorCache.displayName, handle: apActorCache.preferredUsername, avatar: apActorCache.avatarUrl })
          .from(apActorCache).where(inArray(apActorCache.actorUri, actorUris))
      : [],
  ])
  const found = new Map<string, KnownProfile>()
  for (const row of identities) {
    const handle = atHandleOf(row.handle)
    found.set(row.id, { name: row.name || null, handle: handle && `@${handle}`, avatar: row.avatar })
  }
  for (const row of actors) found.set(row.id, { name: row.name || null, handle: actorHandle(row.handle, row.id), avatar: row.avatar })
  return found
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

async function keepBluesky(profiles: BlueskyProfileView[]) {
  if (!profiles.length) return
  const now = new Date()
  await db.insert(atIdentities)
    .values(profiles.map(profile => ({
      did: profile.did,
      handle: atHandleOf(profile.handle),
      displayName: profile.displayName || null,
      avatarUrl: profile.avatar ?? null,
      bannerUrl: profile.banner ?? null,
      followersCount: count(profile.followersCount),
      followsCount: count(profile.followsCount),
      postsCount: count(profile.postsCount),
      isActive: true,
      resolvedAt: now,
      updatedAt: now,
    })))
    .onConflictDoUpdate({
      target: atIdentities.did,
      set: {
        handle: sql`EXCLUDED.handle`,
        displayName: sql`EXCLUDED.display_name`,
        avatarUrl: sql`EXCLUDED.avatar_url`,
        bannerUrl: sql`EXCLUDED.banner_url`,
        followersCount: sql`EXCLUDED.followers_count`,
        followsCount: sql`EXCLUDED.follows_count`,
        postsCount: sql`EXCLUDED.posts_count`,
        resolvedAt: now,
        updatedAt: now,
      },
    })
}

async function readBluesky(dids: string[]) {
  const profiles = [...new Map((await appView.getProfiles(dids)).map(profile => [profile.did, profile])).values()]
  await keepBluesky(profiles).catch(error => console.warn('[profiles] could not keep Bluesky profiles:', error instanceof Error ? error.message : error))
  return new Map(profiles.map((profile): [string, KnownProfile] => {
    const handle = atHandleOf(profile.handle)
    return [profile.did, { name: profile.displayName || null, handle: handle && `@${handle}`, avatar: profile.avatar ?? null }]
  }))
}

const SOURCES: ProfileDirectorySources = { stored, readBluesky, readActor: cacheApActorIfStale }

/** Resolves when the work is done or the time is up, whichever is first. */
async function within(ms: number, work: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, ms) })])
  clearTimeout(timer)
}

export function createProfileDirectory(sources: ProfileDirectorySources = SOURCES, waitMs = WAIT_MS, pictureWaitMs = Math.min(waitMs, PICTURE_WAIT_MS)) {
  /** When an account may be read again. */
  const checked = new Map<string, number>()
  const reading = new Map<string, Promise<void>>()

  const settle = (id: string, ms: number) => {
    checked.delete(id)
    if (checked.size >= MAX_CHECKED) checked.delete(checked.keys().next().value as string)
    checked.set(id, Date.now() + ms)
  }

  const waitFor = (ids: string[]): Promise<unknown> => Promise.all(ids.map(id => reading.get(id)))

  function read(ids: string[], known: Map<string, KnownProfile>): Promise<unknown> {
    const due = ids.filter(id => !reading.has(id) && (checked.get(id) ?? 0) <= Date.now()).slice(0, MAX_READS)
    const track = (group: string[], work: Promise<void>) => {
      const done = work
        .catch(error => {
          for (const id of group) settle(id, RETRY_MS)
          console.warn('[profiles] could not read profiles:', error instanceof Error ? error.message : error)
        })
        .finally(() => { for (const id of group) reading.delete(id) })
      for (const id of group) reading.set(id, done)
    }

    const dids = due.filter(isDid)
    if (dids.length) {
      track(dids, sources.readBluesky(dids).then(found => {
        for (const id of dids) {
          const profile = found.get(id)
          if (profile) known.set(id, profile)
          settle(id, profile ? FRESH_MS : RETRY_MS)
        }
      }))
    }

    const actors = due.filter(isActorUri)
    let next = 0
    const worker = async () => {
      for (let uri = actors[next++]; uri; uri = actors[next++]) await sources.readActor(uri).catch(() => undefined)
    }
    if (actors.length) {
      track(actors, Promise.all(Array.from({ length: Math.min(ACTOR_READS_AT_ONCE, actors.length) }, worker)).then(async () => {
        const found = await sources.stored([], actors)
        for (const uri of actors) {
          const profile = found.get(uri)
          if (profile) known.set(uri, profile)
          settle(uri, profile ? FRESH_MS : RETRY_MS)
        }
      }))
    }
    return waitFor(ids)
  }

  /** What is known of these accounts. Accounts nothing is known of are left out. Throws when the database fails. */
  return async function profilesOf(ids: Iterable<string>): Promise<Map<string, KnownProfile>> {
    const wanted = [...new Set(ids)].filter(id => isDid(id) || isActorUri(id))
    if (!wanted.length) return new Map()
    const known = await sources.stored(wanted.filter(isDid), wanted.filter(isActorUri))
    const lacking = wanted.filter(id => !complete(known.get(id)))
    if (lacking.length) {
      const nameless = lacking.filter(id => !known.get(id)?.handle)
      // Names first: when there are more accounts than are read at once, a missing picture never takes a name's place.
      const work = read([...nameless, ...lacking.filter(id => known.get(id)?.handle)], known)
      await Promise.all([within(pictureWaitMs, work), nameless.length ? within(waitMs, waitFor(nameless)) : null])
    }
    // Complete ones are read again now and then, after the page has what it needs. They land in the next page.
    void read(wanted.filter(id => complete(known.get(id))), new Map())
    return new Map(known)
  }
}

export const profilesOf = createProfileDirectory()

/** The same from Memory's own copies alone, for lists too long to read from other servers. */
export async function storedProfilesOf(ids: Iterable<string>): Promise<Map<string, KnownProfile>> {
  const wanted = [...new Set(ids)]
  return stored(wanted.filter(isDid), wanted.filter(isActorUri))
}

type Shown = { authorWebId: string, authorAvatar: string | null, authorName: string, source: string, repostGroup?: { actors: Array<{ actorId: string, displayName: string, avatar?: string | null }> } | null }

/** Posts about to be shown, with the pictures, handles and names their authors and reposters lack. Never fails a page. */
export async function withAuthorProfiles<T extends object>(items: T[], profiles: typeof profilesOf = profilesOf): Promise<T[]> {
  const shown = items as Array<T & Shown>
  const reposters = shown.flatMap(item => item.repostGroup?.actors ?? [])
  const ids = [...shown.map(item => item.authorWebId), ...reposters.map(actor => actor.actorId)]
  let known: Map<string, KnownProfile>
  try {
    known = await profiles(ids)
  } catch (error) {
    console.warn('[profiles] posts shown without filled-in authors:', error instanceof Error ? error.message : error)
    return items
  }
  return shown.map(item => {
    const author = known.get(item.authorWebId)
    const nameless = !item.authorName || item.authorName === item.authorWebId || item.authorName.startsWith('did:')
    // A Bluesky post's author goes by the handle here; a fediverse one by the name.
    const name = item.source === 'atproto' ? author?.handle?.slice(1) : author?.name ?? author?.handle
    return {
      ...item,
      authorAvatar: item.authorAvatar ?? author?.avatar ?? null,
      authorName: nameless && name ? name : item.authorName,
      // An actor's address doesn't always end in its username (Bridgy Fed's ends in a DID), so the handle is sent too.
      authorHandle: author?.handle ?? null,
      // authorName can be a handle or a username; this is only ever the name the person chose.
      authorDisplayName: author?.name?.trim() || null,
      ...(item.repostGroup ? {
        repostGroup: {
          ...item.repostGroup,
          actors: item.repostGroup.actors.map(actor => {
            const found = known.get(actor.actorId)
            const address = !actor.displayName || actor.displayName === actor.actorId || /^(did:|https?:\/\/)/i.test(actor.displayName)
            return { ...actor, displayName: (address && (found?.name ?? found?.handle)) || actor.displayName, handle: found?.handle ?? null, avatar: actor.avatar ?? found?.avatar ?? null }
          }),
        },
      } : {}),
    }
  })
}
