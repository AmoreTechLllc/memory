/**
 * Account alerts (the bell) and Stories, through the account's Pod. The Pod keeps whom the account gets alerts
 * from, checks that it follows them and that they allow it, and records their new posts for both networks; Memory
 * adds each person's name and picture from the profiles it has read, and applies the account's keyword filters
 * in the notifications context to Stories (hide leaves a post out, warn marks it).
 */
import type User from '../decorater/User'
import { notificationFilterMatch, type ViewerModerationFilter } from '../routes/atBridgeViewerProjection'
import { normalizeViewerFilter, visibleReplyTargets } from '../routes/atBridge'
import { placesOf, type StatusPlace } from './replyTargets'
import { blockedAmong } from './blockMarks'
import { peopleFor, UNNAMED_BLUESKY, type ActivityPerson } from './PodNotifications'
import {
  keywordFilters,
  podAlertFor,
  podAlerts,
  podAlertSettings,
  podAlertStories,
  podMarkStorySeen,
  podSetAlert,
  podSetAlertSettings,
  ProviderAccountError,
} from './ProviderAccount'

/** The Pod keeps no alerts (an ActivityPods without them, or with them off). */
export class AlertsUnavailable extends Error {
  constructor() {
    super('POD_ALERTS_UNAVAILABLE')
    this.name = 'AlertsUnavailable'
  }
}

/** The account doesn't follow the person, or the person doesn't allow alerts. */
export class AlertsNotAllowed extends Error {
  constructor() {
    super('ALERTS_NOT_ALLOWED')
    this.name = 'AlertsNotAllowed'
  }
}

export type AlertDelivery = 'notifications' | 'stories'
export type AlertAllow = 'followers' | 'mutuals' | 'none'

export interface AlertEntry {
  person: ActivityPerson
  uri: string | null
  did: string | null
  posts: boolean
  replies: boolean
}

export interface StoryPerson {
  subject: string
  person: ActivityPerson
  unseen: boolean
  items: { id: string, statusUri: string | null, text: string | null, place?: StatusPlace, warning: string | null, createdAt: string, unseen: boolean }[]
}

const MAX_PAGES = 10
const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null)

async function onPod<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof ProviderAccountError) {
      if (error.status === 404 || error.status === 503) throw new AlertsUnavailable()
      if (error.status === 403 && error.type === 'ALERTS_NOT_ALLOWED') throw new AlertsNotAllowed()
    }
    throw error
  }
}

function personFor(people: Map<string, ActivityPerson>, uri: string | null, did: string | null): ActivityPerson {
  const id = uri ?? did ?? ''
  return people.get(id) ?? people.get(did ?? '') ?? {
    id,
    name: uri ?? UNNAMED_BLUESKY,
    handle: null,
    avatarUrl: null,
    protocol: uri ? 'activitypub' : 'atproto',
  }
}

/** Everyone the account gets alerts from, with names and pictures; at most 1,000 (the Pod's own limit). */
type People = typeof peopleFor

export async function listAlerts(user: User, people_: People = peopleFor): Promise<AlertEntry[]> {
  const rows: Record<string, unknown>[] = []
  let cursor: string | null = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await onPod(() => podAlerts(user, cursor))
    if (Array.isArray(answer?.items)) rows.push(...(answer.items as Record<string, unknown>[]))
    cursor = str(answer?.next)
    if (!cursor) break
  }
  const people = await people_(rows.map(row => ({ uri: row.uri, did: row.did })))
  return rows.map(row => {
    const uri = str(row.uri)
    const did = str(row.did)
    return { person: personFor(people, uri, did), uri, did, posts: row.posts === true, replies: row.replies === true }
  })
}

export async function alertFor(user: User, subject: { uri?: string | null, did?: string | null }) {
  const row = await onPod(() => podAlertFor(user, subject))
  return { posts: row?.posts === true, replies: row?.replies === true }
}

export async function setAlert(
  user: User,
  subject: { uri?: string | null, did?: string | null },
  alerts: { posts: boolean, replies: boolean },
) {
  const row = await onPod(() => podSetAlert(user, subject, alerts))
  return { uri: str(row?.uri), did: str(row?.did), posts: row?.posts === true, replies: row?.replies === true }
}

function settingsOf(answer: { delivery?: unknown, allow?: unknown } | null | undefined) {
  return {
    delivery: (answer?.delivery === 'stories' ? 'stories' : 'notifications') as AlertDelivery,
    allow: (answer?.allow === 'mutuals' || answer?.allow === 'none' ? answer.allow : 'followers') as AlertAllow,
  }
}

export async function alertSettings(user: User) {
  return settingsOf(await onPod(() => podAlertSettings(user)))
}

export async function setAlertSettings(user: User, change: { delivery?: AlertDelivery, allow?: AlertAllow }) {
  return settingsOf(await onPod(() => podSetAlertSettings(user, change)))
}

async function notificationFilters(user: User): Promise<ViewerModerationFilter[]> {
  try {
    return (await keywordFilters(user))
      .map(entry => normalizeViewerFilter(entry))
      .filter((filter): filter is ViewerModerationFilter => filter !== null)
  } catch {
    return []
  }
}

/** New posts from the people the account gets alerts from (the last day), for Paper's Stories row. */
export async function listStories(user: User, people_: People = peopleFor): Promise<StoryPerson[]> {
  const [answer, filters] = await Promise.all([onPod(() => podAlertStories(user)), notificationFilters(user)])
  const rows = (Array.isArray(answer?.people) ? answer.people : []) as Record<string, any>[]
  const people = await people_(rows.map(row => ({ uri: row.account?.uri, did: row.account?.did, handle: row.account?.handle })))
  const [blocked, places] = await Promise.all([
    blockedAmong(user, rows.flatMap(row => [str(row.account?.uri), str(row.account?.did)])),
    placesOf(rows.flatMap(row => (Array.isArray(row.items) ? row.items : []).flatMap((item: any) => str(item?.status?.uri) ?? [])), parents => visibleReplyTargets(user, parents)),
  ])
  const out: StoryPerson[] = []
  for (const row of rows) {
    const subject = str(row.subject)
    if (!subject) continue
    if ([str(row.account?.uri), str(row.account?.did)].some(id => id && blocked.has(id))) continue
    const items: StoryPerson['items'] = []
    for (const item of Array.isArray(row.items) ? row.items : []) {
      const id = str(item?.id)
      if (!id) continue
      const text = str(item?.status?.excerpt)
      const match = text ? notificationFilterMatch(text, filters) : null
      if (match?.action === 'hide') continue
      items.push({
        id,
        statusUri: str(item?.status?.uri),
        text,
        ...(places.has(item?.status?.uri) ? { place: places.get(item.status.uri) } : {}),
        warning: match?.action === 'warn' ? match.title : null,
        createdAt: str(item?.created_at) ?? new Date(0).toISOString(),
        unseen: item?.unseen === true,
      })
    }
    if (items.length === 0) continue
    out.push({
      subject,
      person: personFor(people, str(row.account?.uri), str(row.account?.did)),
      unseen: items.some(item => item.unseen),
      items,
    })
  }
  return out
}

export async function markStorySeen(user: User, subject: string, id: string) {
  await onPod(() => podMarkStorySeen(user, subject, id))
}
