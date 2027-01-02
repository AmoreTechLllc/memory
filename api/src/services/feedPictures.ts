/**
 * The picture and banner of a feed the account made. They are private files on its Pod, and an <img> can't send a
 * sign-in: each gets a link that only Memory can make and that stands for the account, as a story's file does.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type User from '../decorater/User'
import { getJwtSecret } from './jwtSecret'
import { accountOf } from './PodStories'
import { type OwnFeed, podFeedPicture } from './ProviderAccount'

export type FeedPictureKind = 'avatar' | 'banner'
type Target = { userId: number, id: string, kind: FeedPictureKind }

const DAY_MS = 24 * 60 * 60 * 1000
const TYPES = /^image\/(png|jpeg|webp)$/
const FEED = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

const signatureOf = (payload: string) =>
  createHmac('sha256', getJwtSecret()).update(`feed-picture:${payload}`).digest('base64url').slice(0, 32)

/** Works until the end of tomorrow (UTC). The same all day, so a browser keeps the picture, and another once the file is another. */
function pathTo({ userId, id, kind }: Target, file: string, now: number): string {
  const which = createHash('sha256').update(file).digest('hex').slice(0, 12)
  const payload = `${userId}.${id}.${kind}.${which}.${Math.floor(now / DAY_MS) + 1}`
  return `/feeds/pictures/${payload}.${signatureOf(payload)}`
}

/** A feed as the app gets it: with links to its pictures in place of their addresses on the Pod. */
export function withPictures(user: { userId: number }, feed: OwnFeed, now = Date.now()): OwnFeed {
  const link = (kind: FeedPictureKind) => feed[kind] && FEED.test(feed.id) ? pathTo({ userId: user.userId, id: feed.id, kind }, feed[kind], now) : null
  return { ...feed, avatar: link('avatar'), banner: link('banner') }
}

export function feedPictureTarget(token: string, now = Date.now()): Target | null {
  const [, payload, userId, id, kind, day, signature] = /^((\d{1,10})\.([0-9a-f-]{36})\.(avatar|banner)\.[0-9a-f]{12}\.(\d{1,6}))\.([A-Za-z0-9_-]{32})$/.exec(token) ?? []
  if (!payload || !signature || !timingSafeEqual(new TextEncoder().encode(signature), new TextEncoder().encode(signatureOf(payload)))) return null
  return Number(day) >= Math.floor(now / DAY_MS) ? { userId: Number(userId), id: id!, kind: kind as FeedPictureKind } : null
}

/** The picture a link is for, or null when there is none (any more). */
export async function feedPicture(token: string, signal?: AbortSignal, findAccount: (userId: number) => Promise<User | null> = accountOf): Promise<Response | null> {
  const target = feedPictureTarget(token)
  const user = target ? await findAccount(target.userId) : null
  if (!target || !user) return null
  const response = await podFeedPicture(user, target.id, target.kind, signal).catch(() => null)
  const type = response?.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!response?.ok || !TYPES.test(type)) {
    await response?.body?.cancel().catch(() => undefined)
    return null
  }
  const headers = new Headers({ 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' })
  const size = response.headers.get('content-length')
  if (size) headers.set('Content-Length', size)
  return new Response(response.body, { headers })
}
