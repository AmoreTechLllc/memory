/**
 * Catches Memory up with the user's Pod inbox.
 *
 * Memory learns about new inbox items from the Pod's webhook. While that subscription is missing (the Pod
 * dropped it, or it was never made) nothing arrives, so items that came in meanwhile would never reach the
 * feed, chat or notifications. This reads the newest items of the inbox and handles each one exactly as a
 * webhook notification, skipping any item Memory already recorded. It runs after the subscription is
 * (re)created and, at most once every few minutes per user, when the app checks the subscription.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { notifications } from '../db/schema'
import type { SelectUsers } from '../types'
import { decryptPodTokenForUser } from './PodTokenService'
import { readOwnCollectionItemUris } from './podCollections'
import {
  getInboxTopicUri,
  getMemoryAppStatus,
  ensureMemoryInboxWebhook,
  getUserById,
  processInboxNotification,
  recordNotificationDelivery,
} from './ActivityPodsNotifications'

const MAX_ITEMS = 40
const MIN_INTERVAL_MS = 5 * 60_000
const lastRunByUser = new Map<number, number>()
const running = new Set<number>()

export interface CatchUpResult {
  seen: number
  processed: number
}

/** Reads the newest inbox items and handles the ones Memory has not seen. Never throws. */
export async function catchUpInbox(userId: number, options: { force?: boolean } = {}): Promise<CatchUpResult | null> {
  const now = Date.now()
  if (running.has(userId)) return null
  if (!options.force && now - (lastRunByUser.get(userId) ?? 0) < MIN_INTERVAL_MS) return null
  lastRunByUser.set(userId, now)
  running.add(userId)
  try {
    const user = await getUserById(userId)
    if (!user?.webId) return null
    const token = await decryptPodTokenForUser(user)
    if (!token) return null
    const inboxUri = getInboxTopicUri(user.webId)
    const itemUris = await readInboxItemUris(user, token, inboxUri)
    let processed = 0
    for (const uri of itemUris) {
      if (await alreadyRecorded(userId, uri)) continue
      const payload = { type: 'Add', object: uri, target: inboxUri }
      const result = await recordNotificationDelivery(userId, payload)
      if (result.duplicate) continue
      await processInboxNotification(userId, payload)
      processed += 1
    }
    if (processed > 0) console.info(`[InboxCatchUp] handled ${processed} inbox item(s) Memory had missed`, { userId })
    return { seen: itemUris.length, processed }
  } catch (error) {
    console.warn('[InboxCatchUp] could not catch up with the inbox', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  } finally {
    running.delete(userId)
  }
}

/**
 * Keeps the user's inbox subscription in place and catches up: when the Pod has no Memory webhook for the
 * inbox, it is created again; then missed items are read in. Rate-limited per user; never throws.
 */
export async function maintainInboxSubscription(userId: number, token: string): Promise<void> {
  const now = Date.now()
  if (running.has(userId) || now - (lastRunByUser.get(userId) ?? 0) < MIN_INTERVAL_MS) return
  lastRunByUser.set(userId, now)
  try {
    const user = await getUserById(userId)
    if (!user?.webId || !token) return
    let status = await getMemoryAppStatus(user, token)
    if (status.installed && !status.hasInboxWebhook && !status.upgradeNeeded) {
      status = (await ensureMemoryInboxWebhook(user, token)).status
    }
    if (status.installed && status.hasInboxWebhook) await catchUpInbox(userId, { force: true })
  } catch (error) {
    console.warn('[InboxCatchUp] could not check the inbox subscription', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function alreadyRecorded(userId: number, objectUri: string): Promise<boolean> {
  const [row] = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.objectUri, objectUri)))
    .limit(1)
  return Boolean(row)
}

/** The URIs of the newest inbox items, read from the user's own Pod with their token. */
export function readInboxItemUris(user: SelectUsers, token: string, inboxUri: string): Promise<string[]> {
  return readOwnCollectionItemUris(user, token, inboxUri, MAX_ITEMS)
}

/** For tests: forget when each user was last caught up. */
export function resetCatchUpState(): void {
  lastRunByUser.clear()
  running.clear()
}
