import { inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { atPosts } from '../db/atBridgeSchema'
import { blockedAmong } from './blockMarks'
import { blueskyPageAccount } from './bridgedCopies'
import { profilesOf } from './profileDirectory'
import { placesOf, type StatusPlace } from './replyTargets'
import { atHandleOf } from '../utils/atHandles'
import type User from '../decorater/User'
import { notificationFilterMatch, type ViewerModerationFilter } from '../routes/atBridgeViewerProjection'
import { normalizeViewerFilter, visibleReplyTargets } from '../routes/atBridge'
import {
  keywordFilters,
  podNotificationGroups,
  podNotificationMarker,
  podUnreadNotificationCount,
  podUnreadNotifications,
  ProviderAccountError,
  setPodNotificationMarker,
} from './ProviderAccount'

/**
 * The account's notifications for Memory's apps, from the one list the Pod keeps for both protocols (its mutes and
 * blocks already applied there), with what an app shows added here: each person's name, handle and
 * picture (profileDirectory), the text of the account's own post a like or a repost is about, and the account's
 * keyword filters in the notifications context (hide leaves a reply, mention or quote out; warn marks it).
 * Direct messages are left to Messages.
 */

export type ActivityKind = 'react' | 'reply' | 'follow' | 'accepted' | 'quote' | 'repost' | 'mention' | 'post'

export interface ActivityPerson {
  /** The actor URI, or the DID for an ATProto account. */
  id: string
  name: string
  handle: string | null
  avatarUrl: string | null
  protocol: 'activitypub' | 'atproto'
}

export interface ActivityItem {
  /** The group's key: the same group on the next page merges with this one. */
  id: string
  kind: ActivityKind
  /** How many notifications the group holds (people may repeat), and how many of them are unread. */
  count: number
  unreadCount: number
  latestAt: string
  /** The newest notification in the group: marking it read marks everything before it read. */
  latestId: string
  people: ActivityPerson[]
  emoji: { name: string, url: string | null } | null
  /** Their words: the reply, the mention or the quote. */
  text: string | null
  /** The account's own post the notification is about (liked, reposted, replied to, quoted). */
  post: { uri: string, text: string | null } | null
  /** Their post, to open (a reply, a mention, a quote). */
  statusUri: string | null
  /** Their post's mentions and whom it answers, so that an app can leave out the names a conversation carries along. */
  place?: StatusPlace
  /** A warn keyword filter matched their words: the filter's title. */
  warning: string | null
}

const KIND: Record<string, ActivityKind> = {
  favourite: 'react',
  reaction: 'react',
  reblog: 'repost',
  follow: 'follow',
  follow_accepted: 'accepted',
  reply: 'reply',
  quote: 'quote',
  mention: 'mention',
  // A new post from someone the account gets alerts from (the bell).
  status: 'post',
}
// Kinds that carry the sender's own words, which keyword filters read.
const WORDED = new Set<ActivityKind>(['reply', 'quote', 'mention', 'post'])
const PAGE = 30
const UNREAD_SCAN = 80

export interface PodAccount { uri?: unknown, did?: unknown, handle?: unknown }
interface PodGroup {
  group_key?: unknown
  type?: unknown
  notifications_count?: unknown
  unread_count?: unknown
  most_recent_notification_id?: unknown
  latest_page_notification_at?: unknown
  sample_accounts?: unknown
  subject?: { uri?: unknown, at_uri?: unknown } | null
  status?: { uri?: unknown, excerpt?: unknown } | null
  emoji?: { name?: unknown, url?: unknown } | null
}
interface PodNotification { id?: unknown, type?: unknown, status?: { excerpt?: unknown } | null }

const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null)
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0)

/** Thrown when the account's Pod keeps no notification list (an ActivityPods without it): 404 from the Pod. */
export class PodNotificationsUnavailable extends Error {
  constructor() {
    super('POD_NOTIFICATIONS_UNAVAILABLE')
    this.name = 'PodNotificationsUnavailable'
  }
}

async function podRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof ProviderAccountError && error.status === 404) throw new PodNotificationsUnavailable()
    throw error
  }
}

/** The account's keyword filters that apply to notifications; none when the Pod can't say (they then fail open). */
async function notificationFilters(user: User): Promise<ViewerModerationFilter[]> {
  try {
    return (await keywordFilters(user))
      .map(entry => normalizeViewerFilter(entry))
      .filter((filter): filter is ViewerModerationFilter => filter !== null)
  } catch {
    return []
  }
}

/** What an account nobody could name yet is called, in place of its DID. */
export const UNNAMED_BLUESKY = 'Bluesky account'

/** The handle the Pod keeps for an account, when it is one and not the account's address. */
function handleShown(value: unknown): string | null {
  const handle = str(value)
  return handle && !/^@?(did:|https?:)/i.test(handle) ? handle : null
}

function fallbackName(id: string, handle: string | null): string {
  if (handle) return handle.replace(/^@/, '').split('@')[0] || handle
  try {
    const url = new URL(id)
    return decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? url.hostname)
  } catch {
    return id
  }
}

/**
 * Names, handles and pictures for these accounts. An account none of them is known for is never shown by its DID or
 * web address: it gets the name in its address, or the network it is on.
 */
export async function peopleFor(accounts: PodAccount[], profiles: typeof profilesOf = profilesOf): Promise<Map<string, ActivityPerson>> {
  const idsOf = (account: PodAccount) => {
    const uri = str(account.uri)
    const page = uri ? blueskyPageAccount(uri) : null
    const did = str(account.did) ?? (page?.startsWith('did:') ? page : null)
    // Someone only on Bluesky, named by their profile page there: the account is the DID, not the page.
    return { key: uri ?? did, uri: page && did ? null : uri, did }
  }
  const ids = accounts.map(idsOf)
  const uris = [...new Set(ids.map(a => a.uri).filter((v): v is string => !!v))]
  const dids = [...new Set(ids.map(a => a.did).filter((v): v is string => !!v))]
  const [known, locals] = await Promise.all([
    profiles([...uris, ...dids]),
    uris.length
      ? db.select({ webId: users.webId, name: users.name }).from(users).where(inArray(users.webId, uris))
      : Promise.resolve([]),
  ])
  const localBy = new Map(locals.map(l => [l.webId, l]))

  const people = new Map<string, ActivityPerson>()
  for (const account of accounts) {
    // The caller looks people up by the address the Pod gave.
    const { key, uri, did } = idsOf(account)
    const id = uri ?? did
    if (!key || !id || people.has(key)) continue
    const profile = known.get(id)
    // Someone on both networks: the Bluesky side fills in what the fediverse one lacks.
    const other = uri && did ? known.get(did) : undefined
    if (uri) {
      const handle = handleShown(account.handle) ?? profile?.handle ?? other?.handle ?? null
      people.set(key, {
        id,
        name: profile?.name || localBy.get(uri)?.name || other?.name || fallbackName(uri, handle),
        handle,
        avatarUrl: profile?.avatar ?? other?.avatar ?? null,
        protocol: 'activitypub',
      })
    } else {
      const atHandle = atHandleOf(account.handle)
      const handle = atHandle ? `@${atHandle}` : profile?.handle ?? null
      people.set(key, {
        id,
        name: profile?.name || handle?.slice(1) || UNNAMED_BLUESKY,
        handle,
        avatarUrl: profile?.avatar ?? null,
        protocol: 'atproto',
      })
    }
  }
  return people
}

/** The text of the account's own posts these notifications are about, by their ActivityPub id or AT URI. */
async function ownPostTexts(uris: string[]): Promise<Map<string, string>> {
  const ap = uris.filter(uri => !uri.startsWith('at://'))
  const at = uris.filter(uri => uri.startsWith('at://'))
  const [local, bluesky] = await Promise.all([
    ap.length ? db.select({ uri: posts.objectUri, text: posts.content }).from(posts).where(inArray(posts.objectUri, ap)) : Promise.resolve([]),
    at.length ? db.select({ uri: atPosts.atUri, text: atPosts.content }).from(atPosts).where(inArray(atPosts.atUri, at)) : Promise.resolve([]),
  ])
  const texts = new Map<string, string>()
  // Memory's own posts are kept as HTML; ATProto text is plain text, kept as written.
  for (const row of local) if (row.uri && row.text) texts.set(row.uri, plainText(row.text).slice(0, 280))
  for (const row of bluesky) if (row.uri && row.text) texts.set(row.uri, row.text.replace(/\s+/g, ' ').trim().slice(0, 280))
  return texts
}

function plainText(html: string): string {
  return html.replace(/<br\s*\/?>/gi, ' ').replace(/<\/p>\s*<p>/gi, ' ').replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim()
}

/** What listActivity reads from Memory's own tables (replaced in tests). */
export interface ActivityLookups {
  people: (accounts: PodAccount[]) => Promise<Map<string, ActivityPerson>>
  postTexts: (uris: string[]) => Promise<Map<string, string>>
  /** Those with a block between them and the account: the Pod only knows the account's own side. */
  blocked?: (ids: Array<string | null>) => Promise<Set<string>>
  places?: (uris: string[]) => Promise<Map<string, StatusPlace>>
}
const LOOKUPS: ActivityLookups = { people: peopleFor, postTexts: ownPostTexts }

/** One page of the account's activity, newest first; pass nextMaxId back for the page after. */
export async function listActivity(
  user: User,
  maxId: string | null,
  lookups: ActivityLookups = LOOKUPS,
): Promise<{ items: ActivityItem[], nextMaxId: string | null }> {
  const [answer, filters] = await Promise.all([
    podRead(() => podNotificationGroups(user, { limit: PAGE, maxId })),
    notificationFilters(user),
  ])
  const groups = (Array.isArray(answer?.notification_groups) ? answer.notification_groups : []) as PodGroup[]
  const nextMaxId = str(answer?.next_max_id)

  const accounts = groups.flatMap(group => (Array.isArray(group.sample_accounts) ? group.sample_accounts as PodAccount[] : []))
  const subjects = groups.map(group => str(group.subject?.uri) ?? str(group.subject?.at_uri)).filter((v): v is string => !!v)
  // Only words that start with a name have one to leave out.
  const naming = groups.flatMap(({ type, status }) => (WORDED.has(KIND[String(type)]) && str(status?.excerpt)?.trimStart().startsWith('@') && str(status?.uri)) || [])
  const [people, postTexts, blocked, places] = await Promise.all([
    lookups.people(accounts),
    lookups.postTexts([...new Set(subjects)]),
    (lookups.blocked ?? (ids => blockedAmong(user, ids)))(accounts.flatMap(a => [str(a.uri), str(a.did)])),
    (lookups.places ?? (uris => placesOf(uris, parents => visibleReplyTargets(user, parents))))(naming),
  ])
  const isBlocked = (a: PodAccount) => [str(a.uri), str(a.did)].some(id => id !== null && blocked.has(id))

  const items: ActivityItem[] = []
  for (const group of groups) {
    const kind = KIND[String(group.type)]
    const id = str(group.group_key)
    const latestId = str(group.most_recent_notification_id)
    if (!kind || !id || !latestId) continue
    const text = str(group.status?.excerpt)
    const match = WORDED.has(kind) && text ? notificationFilterMatch(text, filters) : null
    if (match?.action === 'hide') continue
    const subject = str(group.subject?.uri) ?? str(group.subject?.at_uri)
    const everyone = Array.isArray(group.sample_accounts) ? group.sample_accounts as PodAccount[] : []
    const sample = everyone.filter(a => !isBlocked(a))
    if (everyone.length && !sample.length) continue
    const place = places.get(str(group.status?.uri) ?? '')
    items.push({
      id,
      kind,
      count: num(group.notifications_count),
      unreadCount: num(group.unread_count),
      latestAt: str(group.latest_page_notification_at) ?? new Date(0).toISOString(),
      latestId,
      people: sample.map(a => people.get(str(a.uri) ?? str(a.did) ?? '')).filter((p): p is ActivityPerson => !!p),
      emoji: group.type === 'reaction' && str(group.emoji?.name) ? { name: str(group.emoji?.name)!, url: str(group.emoji?.url) } : null,
      text: WORDED.has(kind) ? text : null,
      post: subject ? { uri: subject, text: postTexts.get(subject) ?? null } : null,
      statusUri: WORDED.has(kind) ? str(group.status?.uri) : null,
      ...(place ? { place } : {}),
      warning: match?.action === 'warn' ? match.title : null,
    })
  }
  return { items, nextMaxId }
}

/**
 * Unread notifications, as the badge shows them: the ones after the read marker, without direct messages and
 * the replies, mentions and quotes a hide keyword filter leaves out. Exact up to 80; past that, the Pod's count.
 */
export async function unreadActivity(user: User): Promise<{ count: number, more: boolean }> {
  const [marker, filters] = await Promise.all([podRead(() => podNotificationMarker(user)), notificationFilters(user)])
  const since = str(marker?.last_read_id) ?? '0'
  const page = await podRead(() => podUnreadNotifications(user, since, UNREAD_SCAN))
  const rows = (Array.isArray(page) ? page : []) as PodNotification[]
  let count = 0
  for (const row of rows) {
    const kind = KIND[String(row.type)]
    if (!kind) continue
    const text = str(row.status?.excerpt)
    if (WORDED.has(kind) && text && notificationFilterMatch(text, filters)?.action === 'hide') continue
    count += 1
  }
  if (rows.length < UNREAD_SCAN) return { count, more: false }
  const total = num((await podRead(() => podUnreadNotificationCount(user)))?.count)
  return { count: Math.max(count, total - (rows.length - count)), more: true }
}

/** Marks read everything up to this notification, or up to the newest one. The marker never moves back. */
export async function markActivityRead(user: User, lastReadId: string | null): Promise<void> {
  let id = lastReadId
  if (!id) {
    const newest = await podRead(() => podUnreadNotifications(user, '0', 1))
    id = str((Array.isArray(newest) ? newest[0] as PodNotification : null)?.id)
    if (!id) return
  }
  await podRead(() => setPodNotificationMarker(user, id!))
}
