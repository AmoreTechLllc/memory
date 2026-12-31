/**
 * Stories people post: one picture or a short video that is up for 24 hours. The account's Pod keeps them, sends them
 * to both networks and takes them down; Memory adds names and pictures of people, and a way to show a file that only
 * the Pod has: a story just posted, or one of the account's own that is over.
 *
 * The Pod also has the stories of people elsewhere: Spark, Flashes, Pixelfed, other Pod providers. Someone it knows only
 * on ATProto has no address, so their DID stands for them.
 *
 * Posts from the people the account has the bell on for are in Stories too, but aren't these: services/PodAlerts.ts.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import { blockedAmong } from './blockMarks'
import { getJwtSecret } from './jwtSecret'
import { peopleFor, type ActivityPerson } from './PodNotifications'
import {
  podDeleteStory,
  podPastStories,
  podPostStory,
  podStories,
  podStoriesOf,
  podStoriesSeen,
  providerOrigin,
  type NewPodStory,
} from './ProviderAccount'
import { decryptPodTokenForUser } from './PodTokenService'
import { podRequest } from './podRequest'

export type StoryWarning = 'nudity' | 'sexual' | 'graphic-media'

export interface PostedStory {
  id: string
  type: 'image' | 'video'
  /** On the media server, or a path on this API. */
  url: string
  alt: string
  text: string
  warning: StoryWarning | null
  seconds: number
  width: number
  height: number
  createdAt: string
  expiresAt: string
}

export interface StoryAuthor {
  /** Their address, or for someone known only on ATProto their DID. */
  uri: string
  person: ActivityPerson
  unseen: boolean
  items: (PostedStory & { unseen: boolean })[]
}

/** An ATProto record key made from the time: what the Pod names stories by. */
export const STORY_ID = /^[2-7a-j][2-7a-z]{12}$/
const WARNINGS: readonly unknown[] = ['nudity', 'sexual', 'graphic-media']
const DAY_MS = 24 * 60 * 60 * 1000
const MEDIA_TIMEOUT_MS = 30_000

// ---------------------------------------------------------------------------
// Files that only the Pod has
// ---------------------------------------------------------------------------

const signatureOf = (payload: string) =>
  createHmac('sha256', getJwtSecret()).update(`story:${payload}`).digest('base64url').slice(0, 32)

/**
 * A link to the story's file for this account: a picture or player can't send a sign-in. It works until the end of
 * tomorrow (UTC), and stays the same through a day, so that a browser keeps what it loaded.
 */
export function storyMediaPath(userId: number, id: string, now = Date.now()): string {
  const payload = `${userId}.${id}.${Math.floor(now / DAY_MS) + 1}`
  return `/stories/media/${payload}.${signatureOf(payload)}`
}

export function storyMediaTarget(token: string, now = Date.now()): { userId: number, id: string } | null {
  const [, payload, userId, id, day, signature] = /^((\d{1,10})\.([2-7a-z]{13})\.(\d{1,6}))\.([A-Za-z0-9_-]{32})$/.exec(token) ?? []
  if (!payload || !signature || !timingSafeEqual(new TextEncoder().encode(signature), new TextEncoder().encode(signatureOf(payload)))) return null
  return Number(day) >= Math.floor(now / DAY_MS) ? { userId: Number(userId), id: id! } : null
}

/** The account with its Pod token, for a link that stands for it. */
export async function accountOf(userId: number): Promise<User | null> {
  const [row] = await db.select().from(users).where(eq(users.id, userId)).limit(1)
  const token = row ? await decryptPodTokenForUser(row) : null
  return row && token ? new User(row, token) : null
}

/** What of the Pod's answer goes on: nothing else it says is about the file. */
const PASSED_HEADERS = ['content-length', 'content-range', 'accept-ranges']

/** The story's file from the Pod, or the part a player asks for; null when the account can't have it (any more). */
export async function storyMedia(
  token: string,
  range: string | undefined,
  signal?: AbortSignal,
  findAccount: typeof accountOf = accountOf,
): Promise<Response | null> {
  const target = storyMediaTarget(token)
  const user = target ? await findAccount(target.userId) : null
  if (!target || !user) return null
  // The time limit is for the answer to begin: a video is read for as long as it plays.
  const begin = new AbortController()
  const timer = setTimeout(() => begin.abort(), MEDIA_TIMEOUT_MS)
  let response: Response
  try {
    response = await podRequest(`${providerOrigin(user.endpoint)}/api/stories/${target.id}/media`, {
      headers: { Authorization: `Bearer ${user.token}`, ...(range && /^bytes=[\d-]{1,40}$/.test(range) ? { Range: range } : {}) },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, begin.signal]) : begin.signal,
    })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  const isMedia = type === 'image/jpeg' || type.startsWith('video/')
  if (response.status !== 416 && (!response.ok || !isMedia)) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  const headers = new Headers({ 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' })
  if (isMedia) headers.set('Content-Type', type)
  for (const name of PASSED_HEADERS) {
    const value = response.headers.get(name)
    if (value) headers.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers })
}

// ---------------------------------------------------------------------------
// The Pod's stories, for the app
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown, otherwise: number): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : otherwise)
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') as Json[] : [])

export function storyFrom(user: User, row: Json): PostedStory | null {
  const id = str(row.id)
  if (!STORY_ID.test(id)) return null
  const publicUrl = str((row.media as Json | null | undefined)?.url)
  return {
    id,
    type: row.type === 'video' ? 'video' : 'image',
    url: /^https?:\/\//.test(publicUrl) ? publicUrl : storyMediaPath(user.userId, id),
    alt: str(row.alt),
    text: str(row.text),
    warning: WARNINGS.includes(row.warning) ? row.warning as StoryWarning : null,
    seconds: num(row.seconds, 5),
    width: num(row.width, 1080),
    height: num(row.height, 1920),
    createdAt: str(row.createdAt),
    expiresAt: str(row.expiresAt),
  }
}

const storiesFrom = (user: User, rows: unknown) => list(rows).flatMap(row => storyFrom(user, row) ?? [])
const itemsFrom = (user: User, rows: unknown) => list(rows).flatMap(row => {
  const story = storyFrom(user, row)
  return story ? [{ ...story, unseen: row.unseen === true }] : []
})

/** Whom the Pod's answer is about: `key` is what it calls them when their stories are marked seen. */
function authorOf(value: unknown): { key: string, uri: string, did: string } {
  const account = value as Json | null | undefined
  const [uri, did] = [str(account?.uri), str(account?.did)]
  return { key: uri || did, uri, did }
}

/** One person's live stories for their profile; `uri` is null, and there are none, for someone who has none here. */
export async function storiesOf(user: User, who: { uri?: string, did?: string }): Promise<Omit<StoryAuthor, 'person' | 'uri'> & { uri: string | null }> {
  const answer = await podStoriesOf(user, who)
  const { key, uri, did } = authorOf(answer?.account)
  const items = key ? itemsFrom(user, answer.items) : []
  if (items.length === 0 || (await blockedAmong(user, [uri, did])).size > 0) return { uri: null, unseen: false, items: [] }
  return { uri: key, unseen: items.some(item => item.unseen), items }
}

/** The account's own live stories, and those of the people it is close to or of all it follows, newest person first. */
export async function listPostedStories(user: User, whose: 'close' | 'following' = 'close', people_: typeof peopleFor = peopleFor): Promise<{ own: PostedStory[], people: StoryAuthor[] }> {
  const answer = await podStories(user, whose)
  const rows = list(answer?.people).flatMap(row => {
    const author = authorOf(row.account)
    const items = itemsFrom(user, row.items)
    return author.key && items.length > 0 ? [{ ...author, items }] : []
  })
  const [people, blocked] = await Promise.all([people_(rows.map(({ uri, did }) => ({ ...(uri ? { uri } : {}), ...(did ? { did } : {}) }))), blockedAmong(user, rows.flatMap(({ uri, did }) => [uri, did]))])
  return {
    own: storiesFrom(user, answer?.own),
    people: rows.filter(({ uri, did }) => !blocked.has(uri) && !blocked.has(did)).map(({ key, uri, items }) => ({
      uri: key,
      person: people.get(key) ?? { id: key, name: key, handle: null, avatarUrl: null, protocol: uri ? 'activitypub' : 'atproto' },
      unseen: items.some(item => item.unseen),
      items,
    })),
  }
}

export async function postStory(user: User, story: NewPodStory): Promise<{ uri: string, story: PostedStory }> {
  const answer = await podPostStory(user, story)
  const posted = storyFrom(user, answer)
  if (!posted) throw new Error('The Pod answered without the story')
  return { uri: str(answer.uri), story: posted }
}

export async function pastStories(user: User, before?: string): Promise<{ items: PostedStory[], next: string | null }> {
  const answer = await podPastStories(user, before)
  return { items: storiesFrom(user, answer?.items), next: str(answer?.next) || null }
}

export const deleteStory = (user: User, id: string) => podDeleteStory(user, id)
export const storiesSeen = (user: User, author: string, to: string) => podStoriesSeen(user, author, to)
