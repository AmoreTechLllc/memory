/**
 * Feeds that people made here and published: everyone can find and follow them, in Paper and in other ATProto apps.
 *
 * A published feed is an app.bsky.feed.generator record in its maker's ATProto repo, like any other feed. The record
 * names the server that answers for it: Memory, as did:web of its own address (routes/feedGenerator.ts). The record's
 * key is the feed's id on the Pod, so publishing again after something failed half-way finds what is there already.
 *
 * What is in the feed can be read by others (GET /feeds/published); what stays out can't, as it can name people.
 */
import { and, eq } from 'drizzle-orm'
import { HTTPError } from 'ky'
import { db } from '../db/client'
import { publishedFeeds } from '../db/schema'
import type User from '../decorater/User'
import { namingMissingRight } from './appRights'
import { type AtRecordUri, createAtRecord, deleteAtRecord, updateAtRecord } from './atprotoRecords'
import type { FeedRules } from './ownFeeds'
import { podKy } from './podRequest'
import { getOwnFeeds, type OwnFeed, ProviderAccountError, updateOwnFeed } from './ProviderAccount'

export const FEED_COLLECTION = 'app.bsky.feed.generator'
const MEDIA_TIMEOUT_MS = 60_000

/** The account has no ATProto identity to publish a feed with. */
export class NoAtIdentity extends Error {}

export const feedServerUrl = () => (process.env.API_URL || `http://localhost:${process.env.API_PORT || 8796}`).replace(/\/$/, '')
/** Who answers for the feeds published here: Memory itself. */
export const feedServerDid = () => `did:web:${encodeURIComponent(new URL(feedServerUrl()).host)}`

const addressOf = ({ did, collection, rkey }: AtRecordUri) => `at://${did}/${collection}/${rkey}`

export async function publishedFeed(atUri: string) {
  const [row] = await db.select().from(publishedFeeds).where(eq(publishedFeeds.atUri, atUri)).limit(1)
  return row ?? null
}

export const publishedFeedUris = async (): Promise<string[]> =>
  (await db.select({ atUri: publishedFeeds.atUri }).from(publishedFeeds).orderBy(publishedFeeds.atUri).limit(1000)).map(row => row.atUri)

/** The feed's avatar as a blob for its record. One that ATProto can't take is left out: the feed still works there. */
async function avatarBlob(user: User, url: string): Promise<object | null> {
  try {
    const { blob } = await namingMissingRight(() => podKy.post(`${user.endpoint.replace(/\/$/, '')}/api/atproto/records/media`, {
      headers: { Authorization: `Bearer ${user.token}` }, json: { url, avatar: true }, timeout: MEDIA_TIMEOUT_MS, retry: 0, redirect: 'error',
    }).json<{ blob?: { mimeType?: unknown } }>())
    if (blob?.mimeType === 'image/png' || blob?.mimeType === 'image/jpeg') return blob
  } catch (error) {
    if (!(error instanceof HTTPError) || ![404, 415, 422].includes(error.response.status)) throw error
  }
  console.warn('[published-feeds] a feed goes out without its avatar')
  return null
}

const isMissing = (error: unknown) => error instanceof HTTPError && error.response.status === 404

async function writeRecord(user: User, target: AtRecordUri, feed: OwnFeed): Promise<void> {
  const avatar = feed.avatar ? await avatarBlob(user, feed.avatar) : null
  const record = {
    did: feedServerDid(),
    displayName: feed.name,
    ...(feed.description ? { description: feed.description } : {}),
    ...(avatar ? { avatar } : {}),
    createdAt: new Date(feed.createdAt || Date.now()).toISOString(),
  }
  try {
    await updateAtRecord(user, target, record)
  } catch (error) {
    if (!isMissing(error)) throw error
    await createAtRecord(user, target, record).catch((failed) => { throw isMissing(failed) ? new NoAtIdentity() : failed })
  }
}

async function keep(user: User, atUri: string, { id, banner, include, exclude, together, order }: OwnFeed): Promise<void> {
  const rules: FeedRules = { include, exclude, together, order }
  const row = { atUri, userId: user.userId, feedId: id, rules, banner, updatedAt: new Date() }
  await db.insert(publishedFeeds).values(row).onConflictDoUpdate({ target: [publishedFeeds.userId, publishedFeeds.feedId], set: row })
}

const forget = (user: User, id: string) =>
  db.delete(publishedFeeds).where(and(eq(publishedFeeds.userId, user.userId), eq(publishedFeeds.feedId, id)))

const ownFeed = async (user: User, id: string): Promise<OwnFeed> => {
  const feed = (await getOwnFeeds(user)).feeds.find(known => known.id === id)
  if (!feed) throw new ProviderAccountError(404, 'NOT_FOUND')
  return feed
}

/** Lets everyone see a feed. Memory can answer for it before its record is there, and the Pod notes it last. */
export async function publishFeed(user: User, id: string): Promise<OwnFeed> {
  const feed = await ownFeed(user, id)
  if (!user.atprotoDid) throw new NoAtIdentity()
  const target = { did: user.atprotoDid, collection: FEED_COLLECTION, rkey: id }
  const atUri = addressOf(target)
  await keep(user, atUri, feed)
  try {
    await writeRecord(user, target, feed)
    return await updateOwnFeed(user, id, { publishedAs: atUri })
  } catch (error) {
    // Never published without its maker knowing: what was public before stays, anything else is taken back.
    if (!feed.publishedAs) {
      await deleteAtRecord(user, target).catch(failed => console.warn('[published-feeds] a record may be left:', failed instanceof Error ? failed.message : failed))
      await forget(user, id)
    }
    throw error
  }
}

/** Only its maker sees the feed again. The Pod is told last, so that a failure before it can be tried again. */
export async function unpublishFeed(user: User, id: string): Promise<OwnFeed> {
  const feed = await ownFeed(user, id)
  await withdraw(user, feed)
  return feed.publishedAs ? updateOwnFeed(user, id, { publishedAs: null }) : feed
}

async function withdraw(user: User, feed: OwnFeed): Promise<void> {
  const [, did] = /^at:\/\/([^/]+)\//.exec(feed.publishedAs ?? '') ?? []
  await forget(user, feed.id)
  if (did) await deleteAtRecord(user, { did, collection: FEED_COLLECTION, rkey: feed.id })
}

/** Before a feed is deleted: nothing of it stays public. */
export async function withdrawFeed(user: User, id: string): Promise<void> {
  const feed = (await getOwnFeeds(user)).feeds.find(known => known.id === id)
  if (feed) await withdraw(user, feed)
}

/** After a published feed was changed: its public side too. `described`: something its record says is among the changes. */
export async function republish(user: User, feed: OwnFeed, described: boolean): Promise<void> {
  const [, did] = /^at:\/\/([^/]+)\//.exec(feed.publishedAs ?? '') ?? []
  if (!did) return
  await keep(user, feed.publishedAs!, feed)
  if (described) await writeRecord(user, { did, collection: FEED_COLLECTION, rkey: feed.id }, feed)
}
