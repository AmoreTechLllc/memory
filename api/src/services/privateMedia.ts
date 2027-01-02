// The files of posts that aren't public. Only their Pod has them, for the readers it knows, and a picture or a player
// can't send a sign-in: so whoever is shown such a post gets a link to each file at Memory, which reads it from the
// author's Pod.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, isNotNull } from 'drizzle-orm'
import { db } from '../db/client'
import { mediaAttachments, users } from '../db/schema'
import User from '../decorater/User'
import { getJwtSecret } from './jwtSecret'
import { podFile } from './podFile'
import { decryptPodTokenForUser } from './PodTokenService'

const DAY_MS = 24 * 60 * 60 * 1000

const signatureOf = (payload: string) =>
  createHmac('sha256', getJwtSecret()).update(`private-media:${payload}`).digest('base64url').slice(0, 32)

/** A path that works until the end of tomorrow (UTC), and stays the same through a day, so that a browser keeps what it loaded. */
export function privateMediaPath(id: string, now = Date.now()): string {
  const payload = `${id}.${Math.floor(now / DAY_MS) + 1}`
  return `/media/private/${payload}.${signatureOf(payload)}`
}

export function privateMediaTarget(token: string, now = Date.now()): string | null {
  const [, payload, id, day, signature] = /^(([0-9a-f-]{36})\.(\d{1,6}))\.([A-Za-z0-9_-]{32})$/.exec(token) ?? []
  if (!payload || !id || !signature || !timingSafeEqual(new TextEncoder().encode(signature), new TextEncoder().encode(signatureOf(payload)))) return null
  return Number(day) >= Math.floor(now / DAY_MS) ? id : null
}

/** A file in the author's own data on their Pod: their sign-in goes nowhere else. */
export function isOwnPodFile(user: Pick<User, 'endpoint' | 'userName'>, url: string): boolean {
  return URL.canParse(url) && new URL(url).href === url
    && url.startsWith(`${user.endpoint.replace(/\/$/, '')}/${encodeURIComponent(user.userName)}/data/`)
}

/** What a post can carry. Not SVG, which can run scripts. */
const isMedia = (type: string) => /^(image|video|audio)\//.test(type) && type !== 'image/svg+xml'

/** The file, or the part a player asks for; null when its post is gone or the Pod doesn't give it. */
export async function privateMedia(token: string, range: string | undefined, signal?: AbortSignal): Promise<Response | null> {
  const id = privateMediaTarget(token)
  if (!id) return null
  const [row] = await db.select({ url: mediaAttachments.sourceUrl, account: users })
    .from(mediaAttachments)
    .innerJoin(users, eq(users.id, mediaAttachments.userId))
    .where(and(eq(mediaAttachments.id, id), isNotNull(mediaAttachments.postId)))
    .limit(1)
  const podToken = row?.url ? await decryptPodTokenForUser(row.account) : null
  if (!row?.url || !podToken) return null
  const user = new User(row.account, podToken)
  return isOwnPodFile(user, row.url) ? podFile(user, row.url, isMedia, range, signal) : null
}
