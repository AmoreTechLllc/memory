/**
 * Web Push for Memory's apps, through the account's Pod. The Pod keeps the subscriptions and sends the pushes
 * (one sender for both protocols, mutes, blocks and keyword filters applied there); Memory turns the account's
 * notification choices (the onboarding step, Settings) into the kinds each device asks for.
 */
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences } from '../db/schema'
import type User from '../decorater/User'
import { DEFAULT_NOTIFICATIONS, DEFAULT_REACH, type NotificationChoices } from '../onboarding'
import {
  podPushKey,
  podPushSubscribe,
  podPushSubscription,
  podPushUnsubscribe,
  ProviderAccountError,
} from './ProviderAccount'

/** The Pod's kinds behind each choice. Follow requests have no kind on the list yet, so they push nothing. */
const KINDS_OF: Record<keyof NotificationChoices, string[]> = {
  replies: ['reply', 'mention', 'quote', 'direct'],
  followers: ['follow', 'follow_accepted'],
  requests: [],
  likes: ['favourite', 'reaction', 'reblog'],
}
// New posts from people the account turned the bell on for: the bell is the ask, so every device gets them
// (the Pod keeps them out of push when the account wants them in Stories only).
const ALWAYS = ['status']
const ALL_KINDS = [...Object.values(KINDS_OF).flat(), ...ALWAYS]

export class PushUnavailable extends Error {}
export class InvalidPushSubscription extends Error {}

export interface PushSubscriptionInput { endpoint: string, keys: { p256dh: string, auth: string } }

export function alertsFor(choices: NotificationChoices): Record<string, boolean> {
  const alerts: Record<string, boolean> = Object.fromEntries(ALL_KINDS.map(kind => [kind, ALWAYS.includes(kind)]))
  for (const [choice, kinds] of Object.entries(KINDS_OF) as [keyof NotificationChoices, string[]][]) {
    if (choices[choice]) for (const kind of kinds) alerts[kind] = true
  }
  return alerts
}

/** The account's notification choices, with onboarding's defaults for any never made. */
export async function choicesOf(userId: number): Promise<NotificationChoices> {
  const [row] = await db.select({ notifications: onboardingPreferences.notifications })
    .from(onboardingPreferences).where(eq(onboardingPreferences.userId, userId)).limit(1)
  const saved = (row?.notifications ?? {}) as Partial<NotificationChoices>
  return {
    replies: typeof saved.replies === 'boolean' ? saved.replies : DEFAULT_NOTIFICATIONS.replies,
    followers: typeof saved.followers === 'boolean' ? saved.followers : DEFAULT_NOTIFICATIONS.followers,
    requests: typeof saved.requests === 'boolean' ? saved.requests : DEFAULT_NOTIFICATIONS.requests,
    likes: typeof saved.likes === 'boolean' ? saved.likes : DEFAULT_NOTIFICATIONS.likes,
  }
}

async function onPod<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof ProviderAccountError) {
      // 404: a Pod without push; 503: push is off or its database is down there.
      if (error.status === 404 || error.status === 503) throw new PushUnavailable()
      if (error.status === 400) throw new InvalidPushSubscription()
    }
    throw error
  }
}

/** The key to subscribe with. */
export async function pushKey(user: User): Promise<string> {
  const answer = await onPod(() => podPushKey(user))
  if (typeof answer?.public_key !== 'string' || !answer.public_key) throw new PushUnavailable()
  return answer.public_key
}

/** Whether this device gets pushes, and for which of the account's choices. */
export async function pushStatus(user: User, endpoint: string): Promise<{ subscribed: boolean }> {
  try {
    await podPushSubscription(user, endpoint)
    return { subscribed: true }
  } catch (error) {
    if (error instanceof ProviderAccountError && error.status === 404) {
      // A 404 is also a Pod without push: tell which by asking for its key.
      await pushKey(user)
      return { subscribed: false }
    }
    return onPod(() => Promise.reject(error))
  }
}

/** Subscribes this device for the account's current choices; called again after the choices change. */
export async function subscribePush(
  user: User,
  subscription: PushSubscriptionInput,
  readChoices: (userId: number) => Promise<NotificationChoices> = choicesOf,
): Promise<{ subscribed: true, choices: NotificationChoices }> {
  const choices = await readChoices(user.userId)
  await onPod(() => podPushSubscribe(user, subscription, alertsFor(choices)))
  return { subscribed: true, choices }
}

export async function unsubscribePush(user: User, endpoint: string): Promise<void> {
  await onPod(() => podPushUnsubscribe(user, endpoint))
}

/**
 * Saves only the notification choices (Settings), leaving the other onboarding answers as they are; an account
 * that never finished onboarding gets its defaults for the rest.
 */
export async function saveChoices(userId: number, choices: NotificationChoices): Promise<NotificationChoices> {
  const notifications = {
    replies: choices.replies === true,
    followers: choices.followers === true,
    requests: choices.requests === true,
    likes: choices.likes === true,
  }
  await db.insert(onboardingPreferences)
    .values({ userId, notifications, reach: DEFAULT_REACH, updatedAt: new Date() })
    .onConflictDoUpdate({ target: onboardingPreferences.userId, set: { notifications, updatedAt: new Date() } })
  return notifications
}
