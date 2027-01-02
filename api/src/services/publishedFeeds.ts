/**
 * Feeds that people made here and published: everyone can find and follow them, in Paper and in other ATProto apps.
 *
 * A published feed is an app.bsky.feed.generator record in its maker's ATProto repo, like any other feed. The record
 * names the server that answers for it: Memory, as did:web of its own address (routes/feedGenerator.ts). The record's
 * key is the feed's id on the Pod, so publishing again after something failed half-way finds what is there already.
 *
 * What is in the feed can be read by others (GET /feeds/published); what stays out can't, as it can name people.
 */
import { and, eq, lt, not } from 'drizzle-orm'
import { HTTPError } from 'ky'
import { db } from '../db/client'
import { publishedFeeds } from '../db/schema'
import type User from '../decorater/User'
import { namingMissingRight } from './appRights'
import { type AtRecordUri, createAtRecord, deleteAtRecord, updateAtRecord } from './atprotoRecords'
import { isPrivateSource, openToOthers } from './feedSources'
import type { FeedEntry, FeedRules } from './ownFeeds'
import { podKy } from './podRequest'
import { getOwnFeeds, type OwnFeed, ProviderAccountError, type PublishedOnPod, updateOwnFeed } from './ProviderAccount'

export const FEED_COLLECTION = 'app.bsky.feed.generator'
const MEDIA_TIMEOUT_MS = 60_000

/** The account has no ATProto identity to publish a feed with. */
export class NoAtIdentity extends Error {}
/** A starter pack in the feed is one that only its maker can open; the message is its name. */
export class PrivatePack extends Error {}

export const feedServerUrl = () => (process.env.API_URL || `http://localhost:${process.env.API_PORT || 8796}`).replace(/\/$/, '')
/** Who answers for the feeds published here: Memory itself. */
export const feedServerDid = () => `did:web:${encodeURIComponent(new URL(feedServerUrl()).host)}`

const addressOf = ({ did, collection, rkey }: AtRecordUri) => `at://${did}/${collection}/${rkey}`

export async function publishedFeed(atUri: string) {
  const [row] = await db.select().from(publishedFeeds).where(and(eq(publishedFeeds.atUri, atUri), not(publishedFeeds.pending))).limit(1)
  return row ?? null
}

export const publishedFeedUris = async (): Promise<string[]> =>
  (await db.select({ atUri: publishedFeeds.atUri }).from(publishedFeeds).where(not(publishedFeeds.pending)).orderBy(publishedFeeds.atUri).limit(1000)).map(row => row.atUri)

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

/** Where this feed's record is, or would be. The Pod's own note of it is only believed when it says the same. */
const recordOf = (user: User, id: string): AtRecordUri | null =>
  user.atprotoDid ? { did: user.atprotoDid, collection: FEED_COLLECTION, rkey: id } : null
const isPublished = (user: User, { id, publishedAs }: OwnFeed) => {
  const target = recordOf(user, id)
  return target !== null && publishedAs === addressOf(target)
}

const rowOf = (user: User, id: string) => and(eq(publishedFeeds.userId, user.userId), eq(publishedFeeds.feedId, id))

async function keep(user: User, atUri: string, { id, banner, include, exclude, together, order }: OwnFeed, pending = false): Promise<void> {
  const rules: FeedRules = { include, exclude, together, order }
  const row = { atUri, userId: user.userId, feedId: id, rules, banner, pending, updatedAt: new Date() }
  await db.insert(publishedFeeds).values(row).onConflictDoUpdate({ target: [publishedFeeds.userId, publishedFeeds.feedId], set: row })
}

const forget = (user: User, id: string) => db.delete(publishedFeeds).where(rowOf(user, id))

const ownFeed = async (user: User, id: string): Promise<OwnFeed> => {
  const feed = (await getOwnFeeds(user)).feeds.find(known => known.id === id)
  if (!feed) throw new ProviderAccountError(404, 'NOT_FOUND')
  return feed
}

/** A list or pack that only its maker can open would show its people to everyone. One that can't be read now is no reason to refuse: others don't see it either (feedSources). */
async function refusePrivatePacks(user: User, include: readonly FeedEntry[]): Promise<void> {
  const packs = include.flatMap(entry => entry.type === 'pack' || entry.type === 'list' ? [entry] : [])
  const closed = await Promise.all(packs.map(entry => isPrivateSource(user, entry).catch(() => false)))
  const at = closed.indexOf(true)
  if (at >= 0) throw new PrivatePack(packs[at]!.name ?? '')
}

/** Lets everyone see a feed. Until its record is there and the Pod has noted it, only Memory knows that it is on its way. */
export async function publishFeed(user: User, id: string): Promise<OwnFeed> {
  const feed = await ownFeed(user, id)
  const target = recordOf(user, id)
  if (!target) throw new NoAtIdentity()
  await refusePrivatePacks(user, feed.include)
  const atUri = addressOf(target)
  const before = isPublished(user, feed)
  await keep(user, atUri, feed, !before)
  try {
    await writeRecord(user, target, feed)
    const published = await updateOwnFeed(user, id, { publishedAs: atUri })
    await keep(user, atUri, published)
    return published
  } catch (error) {
    // Never public without its maker knowing: what was before stays, anything else is taken back.
    if (!before) await (error instanceof NoAtIdentity ? forget(user, id) : takeBack(user, id))
    throw error
  }
}

/** Removes what is left of publishing that didn't work. While the record can't be deleted, the row stays as a note to do so. */
async function takeBack(user: User, id: string): Promise<void> {
  try {
    await deleteAtRecord(user, recordOf(user, id)!)
    await forget(user, id)
  } catch (error) {
    console.warn('[published-feeds] a record may be left for now:', error instanceof Error ? error.message : error)
  }
}

/** Publishing takes seconds: after this long, what the Pod says is final. */
const SETTLED_MS = 2 * 60_000

/**
 * Makes each feed as public as its maker is told: finishes or takes back what was cut off, such as by a restart, and
 * takes back a feed that the Pod no longer has or no longer says is published, as after a change by another app. That
 * deletes its record, so an answer that isn't clear about the feed changes nothing.
 * Runs when the account's feeds are read, which Paper does whenever it opens: until then such a feed stays up.
 */
export async function settlePublishing(user: User, { feeds, publishedAs }: { feeds: readonly OwnFeed[], publishedAs: PublishedOnPod }): Promise<void> {
  if (!user.atprotoDid) return
  const rows = await db.select({ feedId: publishedFeeds.feedId, atUri: publishedFeeds.atUri, pending: publishedFeeds.pending }).from(publishedFeeds)
    .where(and(eq(publishedFeeds.userId, user.userId), lt(publishedFeeds.updatedAt, new Date(Date.now() - SETTLED_MS))))
  for (const { feedId, atUri, pending } of rows) {
    const said = publishedAs(feedId)
    if (said === undefined) continue
    const feed = feeds.find(({ id }) => id === feedId)
    if (said !== atUri) await takeBack(user, feedId)
    else if (pending && feed) await keep(user, atUri, feed)
  }
}

/** The feed as its maker sees it: published only as its own record. */
export const asPublished = (user: User, feed: OwnFeed): OwnFeed => isPublished(user, feed) ? feed : { ...feed, publishedAs: null }

/** Only its maker sees the feed again. The Pod is told last, so that a failure before it can be tried again. */
export async function unpublishFeed(user: User, id: string): Promise<OwnFeed> {
  const feed = await ownFeed(user, id)
  await withdraw(user, feed)
  return feed.publishedAs ? updateOwnFeed(user, id, { publishedAs: null }) : feed
}

/** Takes the public side away, one that was cut off half-way too. When the record can't be deleted, the feed stays public and this fails. */
async function withdraw(user: User, feed: OwnFeed): Promise<void> {
  const [row] = await db.select({ id: publishedFeeds.feedId }).from(publishedFeeds).where(rowOf(user, feed.id)).limit(1)
  const target = recordOf(user, feed.id)
  if (target && (row || isPublished(user, feed))) await deleteAtRecord(user, target)
  if (row) await forget(user, feed.id)
}

/** Before a feed is deleted: nothing of it stays public. */
export async function withdrawFeed(user: User, id: string): Promise<void> {
  const feed = (await getOwnFeeds(user)).feeds.find(known => known.id === id)
  if (feed) await withdraw(user, feed)
}

/** Before a change to what goes in: a published feed takes no private list or starter pack. */
export async function checkChange(user: User, id: string, include: readonly FeedEntry[] | undefined): Promise<void> {
  if (!include?.some(({ type }) => type === 'pack' || type === 'list')) return
  if (isPublished(user, await ownFeed(user, id))) await refusePrivatePacks(user, include)
}

/** After a published feed was changed: its public side too. `described`: something its record says is among the changes. */
export async function republish(user: User, feed: OwnFeed, described: boolean): Promise<void> {
  if (!isPublished(user, feed)) return
  await keep(user, feed.publishedAs!, feed)
  if (described) await writeRecord(user, recordOf(user, feed.id)!, feed)
}
