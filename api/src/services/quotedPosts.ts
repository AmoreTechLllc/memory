/**
 * The posts other posts quote: which post each one quotes, on both networks, and asking for the quoted ones Memory
 * doesn't have. How they are shown to a viewer is worked out with the feed (attachQuotedPosts in routes/atBridge.ts).
 */
import { inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atPosts } from '../db/atBridgeSchema'
import { posts } from '../db/schema'
import { discoveryConfigured, discoveryRequest } from './Discovery'
import { isFeedUri } from './Feeds'

type Item = { source: 'activitypods' | 'atproto', atUri: string | null, objectUri: string | null }

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

const AT_POST = /^at:\/\/did:[a-z]+:[a-zA-Z0-9._:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._:~-]+$/

/** The record a Bluesky post embeds, alone or beside media: a post, a feed, a list or a starter pack. */
function embeddedUri(embeds: unknown): string | null {
  const embed = isObject(embeds) ? embeds : null
  const record = isObject(embed?.record) ? embed.record : null
  const uri = embed?.$type === 'app.bsky.embed.record' ? record?.uri
    : embed?.$type === 'app.bsky.embed.recordWithMedia' && isObject(record?.record) ? record.record.uri : null
  return typeof uri === 'string' && uri.length <= 3072 ? uri : null
}

/** The post a Bluesky post quotes. */
export function quotedAtUri(embeds: unknown): string | null {
  const uri = embeddedUri(embeds)
  return uri && AT_POST.test(uri) ? uri : null
}

/** The custom feed a Bluesky post shares. */
export function sharedFeedUri(embeds: unknown): string | null {
  const uri = embeddedUri(embeds)
  return isFeedUri(uri) ? uri : null
}

export const addressOf = (item: Item): string | null => item.source === 'atproto' ? item.atUri : item.objectUri

/** What each of these posts quotes, and the feed it shares, by the post's own address. */
export async function quotesOf(items: readonly Item[]): Promise<{ quotes: Map<string, string>, feeds: Map<string, string> }> {
  const at = [...new Set(items.flatMap(item => item.source === 'atproto' && item.atUri ? [item.atUri] : []))]
  const ap = [...new Set(items.flatMap(item => item.source === 'activitypods' && item.objectUri ? [item.objectUri] : []))]
  const [bluesky, fediverse, own] = await Promise.all([
    at.length ? db.select({ uri: atPosts.atUri, embeds: atPosts.embeds }).from(atPosts).where(inArray(atPosts.atUri, at)) : [],
    ap.length ? db.select({ uri: apRemotePosts.objectUri, quoted: apRemotePosts.quotedPostUri }).from(apRemotePosts).where(inArray(apRemotePosts.objectUri, ap)) : [],
    ap.length ? db.select({ uri: posts.objectUri, quoted: posts.quotedPostUri }).from(posts).where(inArray(posts.objectUri, ap)) : [],
  ])
  const quotes = new Map<string, string>()
  const add = (uri: string | null, quoted: string | null) => { if (uri && quoted && quoted !== uri) quotes.set(uri, quoted) }
  const feeds = new Map<string, string>()
  for (const row of bluesky) {
    add(row.uri, quotedAtUri(row.embeds))
    const feed = sharedFeedUri(row.embeds)
    if (feed) feeds.set(row.uri, feed)
  }
  for (const row of [...fediverse, ...own]) add(row.uri, row.quoted)
  return { quotes, feeds }
}

/** Other servers put the quoted post's address in the text too, for apps that can't show quotes, and mark it so. */
export const withoutQuoteLine = (html: string): string =>
  html.replace(/<(p|span|div)\b[^>]*\bclass=(?:"[^"]*\bquote-inline\b[^"]*"|'[^']*\bquote-inline\b[^']*')[^>]*>[\s\S]*?<\/\1>/gi, '')

const ASK_AGAIN_MS = 10 * 60_000
const MAX_ASKED = 30
const MAX_TRACKED = 5_000
const asked = new Map<string, number>()

/** Has the sidecar read quoted posts Memory has never had, from their authors' servers. They show on the next read. */
export async function takeInQuotedPosts(uris: readonly string[], now = Date.now()): Promise<number> {
  if (!discoveryConfigured()) return 0
  const due = [...new Set(uris)].filter(uri => (asked.get(uri) ?? 0) <= now - ASK_AGAIN_MS)
  if (due.length === 0) return 0
  const known = await Promise.all([
    db.select({ uri: atPosts.atUri }).from(atPosts).where(inArray(atPosts.atUri, due)),
    // A deleted post leaves its row, so it is never asked for again.
    db.select({ uri: apRemotePosts.objectUri }).from(apRemotePosts).where(inArray(apRemotePosts.objectUri, due)),
    db.select({ uri: posts.objectUri }).from(posts).where(inArray(posts.objectUri, due)),
  ])
  const here = new Set(known.flat().map(row => row.uri))
  const missing = due.filter(uri => !here.has(uri)).slice(0, MAX_ASKED)
  if (missing.length === 0) return 0
  for (const uri of missing) {
    if (asked.size >= MAX_TRACKED) asked.delete(asked.keys().next().value as string)
    asked.delete(uri)
    asked.set(uri, now)
  }
  await discoveryRequest('posts', { uris: missing })
  return missing.length
}

/** Exported for tests. */
export const forgetAskedQuotes = (): void => asked.clear()
