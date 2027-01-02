/**
 * Keeps the counts of posts that are shown up to date, each from where the post lives.
 *
 * Memory sees only the reactions that reach it, so an older post's own numbers would be too low. When a page shows a
 * post whose last reading is old, it is read again: a Bluesky post from the network's AppView, which counts the records in
 * everyone's repositories; one in an ATProto community from Coves; a post on a Pod or on a fediverse server from there, by the sidecar, which sends the counts to
 * the AP webhook. New posts change quickly and are read more often than old ones. Nothing says who is reading.
 *
 * A page waits only for Bluesky posts that were never read, and only a moment; everything else shows the next time.
 */
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { BlueskyAppViewClient, type BlueskyPostCounts } from './BlueskyAppViewClient'
import { communityPostCounts, isCommunityPost } from './covesCommunities'

export interface ShownPost {
  uri: string
  createdAt: Date | string | null
  /** When its counts were last read; null when never. */
  readAt: Date | null
}

export interface CountsSources {
  /** The counts of these Bluesky posts, kept as well; those the network doesn't have are missing. */
  readBluesky(uris: string[]): Promise<Map<string, BlueskyPostCounts>>
  /** The same of posts in ATProto communities. */
  readCommunities(uris: string[]): Promise<Map<string, BlueskyPostCounts>>
  /** Has the sidecar read these posts from their own servers. */
  askSidecar(uris: string[]): Promise<void>
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WAIT_MS = 300
const MAX_ASKED = 20_000
/** What the AppView and the sidecar take at once. */
const BLUESKY_BATCH = 25
const SIDECAR_BATCH = 50
const MAX_BLUESKY_BATCHES = 4

const BLUESKY_POST = /^at:\/\/did:[a-zA-Z0-9._:%-]{1,256}\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]{1,512}$/
const isServerPost = (uri: string) => uri.startsWith('https://') && uri.length <= 3072

/** How old a reading may be, by the age of the post. Exported for tests. */
export function freshFor(createdAt: Date | string | null, now: number): number {
  const age = createdAt ? now - new Date(createdAt).getTime() : Infinity
  if (age < HOUR) return 2 * MINUTE
  if (age < DAY) return 10 * MINUTE
  return age < 7 * DAY ? HOUR : 6 * HOUR
}

export function createCountsRefresh(sources: CountsSources, waitMs = WAIT_MS) {
  /** When a post may be asked for again: one that can't be read isn't tried on every page. */
  const askedUntil = new Map<string, number>()
  let blueskyBatches = 0

  function due(post: ShownPost, now: number): boolean {
    const fresh = freshFor(post.createdAt, now)
    if (post.readAt && now - post.readAt.getTime() < fresh) return false
    return (askedUntil.get(post.uri) ?? 0) <= now
  }

  function asked(post: ShownPost, now: number): void {
    askedUntil.delete(post.uri)
    if (askedUntil.size >= MAX_ASKED) askedUntil.delete(askedUntil.keys().next().value as string)
    askedUntil.set(post.uri, now + Math.min(freshFor(post.createdAt, now), 10 * MINUTE))
  }

  /** Starts reading what is old. Gives the counts of Bluesky posts that were read in time; never throws. */
  return async function refreshCounts(shown: readonly ShownPost[], now = Date.now()): Promise<Map<string, BlueskyPostCounts>> {
    const old = [...new Map(shown.map(post => [post.uri, post])).values()].filter(post => due(post, now))
    const found = new Map<string, BlueskyPostCounts>()
    const failed = (error: unknown) => console.warn('[counts] could not be read again:', error instanceof Error ? error.message : error)

    const served = old.filter(post => isServerPost(post.uri))
    for (let i = 0; i < served.length; i += SIDECAR_BATCH) {
      const batch = served.slice(i, i + SIDECAR_BATCH)
      for (const post of batch) asked(post, now)
      sources.askSidecar(batch.map(post => post.uri)).catch(failed)
    }

    const unreadFirst = (isOne: (uri: string) => boolean) => old.filter(post => isOne(post.uri))
      // Those without any reading first: the page waits for them.
      .sort((a, b) => Number(a.readAt !== null) - Number(b.readAt !== null))
    const awaited: Promise<void>[] = []
    for (const [posts, read] of [[unreadFirst(uri => BLUESKY_POST.test(uri)), sources.readBluesky], [unreadFirst(isCommunityPost), sources.readCommunities]] as const) {
      for (let i = 0; i < posts.length && blueskyBatches < MAX_BLUESKY_BATCHES; i += BLUESKY_BATCH) {
        const batch = posts.slice(i, i + BLUESKY_BATCH)
        for (const post of batch) asked(post, now)
        blueskyBatches += 1
        const reading = read(batch.map(post => post.uri))
          .then((counts) => { for (const [uri, counted] of counts) found.set(uri, counted) })
          .catch(failed)
          .finally(() => { blueskyBatches -= 1 })
        if (batch.some(post => post.readAt === null)) awaited.push(reading)
      }
    }
    if (awaited.length) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([Promise.all(awaited), new Promise(resolve => { timer = setTimeout(resolve, waitMs) })])
      clearTimeout(timer)
    }
    return new Map(found)
  }
}

const appView = BlueskyAppViewClient.fromEnv(process.env, console)
const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''

/** Keeps what the AppView said with the posts Memory has. Exported for tests. */
export async function keepBlueskyCounts(counts: ReadonlyMap<string, BlueskyPostCounts>, readAt: Date): Promise<void> {
  if (!counts.size) return
  // In one order, so that two pages that show the same posts can't block each other.
  const rows = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([uri, { like, repost, reply, quote }]) =>
    sql`(${uri}::text, ${like}::int, ${repost}::int, ${reply}::int, ${quote}::int)`)
  await db.execute(sql`
    WITH reading (uri, likes, reposts, replies, quotes) AS (VALUES ${sql.join(rows, sql`, `)}),
    kept AS (
      SELECT p.id, reading.* FROM at_posts p JOIN reading ON p.at_uri = reading.uri
      WHERE p.origin_counts_at IS NULL OR p.origin_counts_at < ${readAt.toISOString()}::timestamptz
      ORDER BY p.id FOR UPDATE OF p
    )
    UPDATE at_posts p SET origin_like_count = kept.likes, origin_repost_count = kept.reposts, origin_reply_count = kept.replies,
      origin_quote_count = kept.quotes, origin_counts_at = ${readAt.toISOString()}::timestamptz
    FROM kept WHERE p.id = kept.id`)
}

/** Reads counts, and keeps them with the posts. */
const readAndKeep = (read: (uris: string[]) => Promise<Map<string, BlueskyPostCounts>>) => async (uris: string[]) => {
  const readAt = new Date()
  const counts = await read(uris)
  await keepBlueskyCounts(counts, readAt).catch(error => console.warn('[counts] could not be kept:', error instanceof Error ? error.message : error))
  return counts
}

export const refreshCounts = createCountsRefresh({
  readBluesky: readAndKeep(uris => appView.getPostCounts(uris)),
  readCommunities: readAndKeep(communityPostCounts),
  async askSidecar(uris) {
    if (!sidecarBaseUrl() || !sidecarToken()) return
    const response = await fetch(`${sidecarBaseUrl()}/internal/ap/counts/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${sidecarToken()}` },
      body: JSON.stringify({ uris }),
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    })
    await response.body?.cancel().catch(() => undefined)
    if (response.status !== 202) throw new Error(`the sidecar answered ${response.status}`)
  },
})
