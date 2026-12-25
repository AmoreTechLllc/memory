export type Delivery = {
  state: 'pending' | 'announced' | 'undone' | 'unknown' | 'undo_failed' | 'local_only'
  announceId?: string
  attempt?: string
  started?: number
}

export function activityId(value: unknown, outbox: string, target: string): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 3072) return
  try {
    const url = new URL(value, outbox)
    if (url.origin !== new URL(outbox).origin || url.username || url.password) return
    if (url.href === new URL(target).href || url.href === outbox) return
    return url.href
  } catch {
    return
  }
}

export type EngagementKind = 'repost' | 'like'

// Marks at_records rows that hold a user's own repost or like, as opposed to ingested activity.
export const ENGAGEMENT_CONTRACT = { repost: 'MemoryRepost', like: 'MemoryLike' } as const satisfies Record<EngagementKind, string>

const ACTIVITY_TYPE: Record<EngagementKind, 'Announce' | 'Like'> = { repost: 'Announce', like: 'Like' }

// A Location header may be the only receipt. The nested object is the
// original post, never an identifier for the Announce or Like.
export async function activityReceipt(
  response: Response, outbox: string, target: string, actor: string, kind: EngagementKind = 'repost',
) {
  const expected = ACTIVITY_TYPE[kind]
  const location = response.headers.get('location')
  const body = await response.json().catch(() => null)
  if (body?.actor && (body.actor.id ?? body.actor) !== actor) return
  const type = body?.type ?? body?.['@type']
  if (type && ![expected, `as:${expected}`, `https://www.w3.org/ns/activitystreams#${expected}`].includes(type)) return
  const id = body?.id ?? body?.['@id']
  const headerId = location && activityId(location, outbox, target)
  const bodyId = typeof id === 'string' && /^https?:\/\//i.test(id) && activityId(id, outbox, target)
  if (location && id && headerId !== bodyId) return
  return headerId || bodyId || undefined
}

export function announceReceipt(response: Response, outbox: string, target: string, actor: string) {
  return activityReceipt(response, outbox, target, actor, 'repost')
}

export function planRepost(
  active: boolean, desired: boolean, previous: Delivery | undefined, now: number,
): 'busy' | 'unchanged' | 'announce' | 'undo' | 'local_only' {
  // Shared by reposts and likes. A crashed request may already have reached
  // the Pod: never replay an Announce or Like because the response was lost.
  if (previous?.state === 'pending' && now - (previous.started ?? 0) < 60_000) return 'busy'
  if (active === desired) return 'unchanged'
  if (desired) return 'announce'
  return previous?.announceId ? 'undo' : 'local_only'
}

// An Announce or Like of the target, or the Undo of an earlier one when its activity id is given.
export function engagementActivity(
  kind: EngagementKind, actor: string, followers: string, target: string, activityToUndo?: string, author?: string | null,
) {
  return {
    '@context': 'https://www.w3.org/ns/activitystreams',
    type: activityToUndo ? 'Undo' : ACTIVITY_TYPE[kind],
    actor,
    attributedTo: actor,
    object: activityToUndo ?? target,
    // The post's author is told too: their server only hears of it when it is addressed to them.
    to: [...(author && author !== actor ? [author] : []), followers, 'https://www.w3.org/ns/activitystreams#Public'],
  }
}

export function repostActivity(actor: string, followers: string, target: string, announceId?: string) {
  return engagementActivity('repost', actor, followers, target, announceId)
}
