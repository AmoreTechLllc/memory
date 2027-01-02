/**
 * Communities on ATProto. Coves (https://coves.social, open source) is the service that has them today: a community is
 * an account, a post in it is a `social.coves.community.postv2` record in its author's own repository, and the
 * community says which posts it takes. Read through Coves' public API, as its guide for apps asks (/llms.txt).
 *
 * Most communities there are copies of fediverse ones, made by a bridge. Those stand for the community they copy, at its
 * own address, so that each is there once and answers go where its people are.
 *
 * Coves is believed about what is in a community, not about who wrote what: each post is read from its author's own server
 * before it is kept (asWritten).
 *
 * A comment there is a `social.coves.community.comment` record in its author's own repository, and a like is a
 * `social.coves.feed.vote` record. Coves takes both from any account, so ours write them in their own (covesComments.ts).
 *
 * Bluesky has announced communities of its own; they are not out and their records are not published (December 2026).
 */
import { didDocumentUrl, pdsFromDidDocument, publicJson } from './AtprotoRepoReader'
import { httpsUrl } from './Discovery'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'

const SERVICE = 'https://coves.social'
const TIMEOUT_MS = 8_000
const MOST_BYTES = 4_000_000
const PLC_OR_WEB = 'did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253})'
export const COVES_POST = 'social.coves.community.postv2'
export const COVES_COMMENT = 'social.coves.community.comment'
export const COVES_VOTE = 'social.coves.feed.vote'
const COMMUNITY = new RegExp(`^at://(${PLC_OR_WEB})/social\\.coves\\.community\\.profile/self$`)
const POST = new RegExp(`^at://(${PLC_OR_WEB})/social\\.coves\\.community\\.postv2/([A-Za-z0-9._:~-]{1,512})$`)
const COMMENT = new RegExp(`^at://(${PLC_OR_WEB})/social\\.coves\\.community\\.comment/([A-Za-z0-9._:~-]{1,512})$`)
const ONE_DID = new RegExp(`^${PLC_OR_WEB}$`)

type Json = Record<string, any>
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null

export interface AtCommunity {
  /** Where the community is: its fediverse address when it is a copy of one there, else its at:// address. */
  uri: string
  /** On Coves, also of a copy. */
  did: string
  name: string
  /** As people write it: !nba@coves.social. */
  handle: string | null
  avatar: string | null
  members: number | null
}

export const isAtCommunity = (uri: string) => COMMUNITY.test(uri)
export const isCommunityPost = (uri: string) => POST.test(uri)
export const isCommunityComment = (uri: string) => COMMENT.test(uri)
/** Whether it is liked with a vote and answered with a comment, as Coves reads them. */
export const isInAtCommunity = (uri: string) => isCommunityPost(uri) || isCommunityComment(uri)

/** Off with COVES_COMMUNITIES=false. */
const off = () => process.env.COVES_COMMUNITIES === 'false'
/** Nothing is sent there while it is off; what was sent before can still be taken back. */
export const communitiesAreOff = off

async function ask(method: string, params: Record<string, string> | string[][]): Promise<Json | null> {
  const response = await fetch(`${SERVICE}/xrpc/${method}?${new URLSearchParams(params)}`,
    { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (response.status === 400 || response.status === 404) return null
  if (!response.ok) throw new Error(`Coves answered ${response.status}`)
  return await readJsonBodyCapped(response, MOST_BYTES) as Json
}

function community(value: Json | null): AtCommunity | null {
  const did = text(value?.did)
  const name = text(value?.displayName) ?? text(value?.name)
  if (!value || !did || !ONE_DID.test(did) || !name || (value.visibility && value.visibility !== 'public')) return null
  const origin = httpsUrl(value.originUrl)
  // A copy that doesn't say of what can't be told apart from its original.
  if (!origin && text(value.origin) && value.origin !== new URL(SERVICE).hostname) return null
  return {
    uri: origin ?? `at://${did}/social.coves.community.profile/self`,
    did,
    name: name.slice(0, 200),
    handle: text(value.displayHandle),
    avatar: httpsUrl(value.avatar),
    members: !origin && Number.isInteger(value.subscriberCount) ? value.subscriberCount : null,
  }
}

/** Communities by their words. */
export async function searchAtCommunities(words: string, limit = 25): Promise<AtCommunity[]> {
  if (off()) return []
  const answer = await ask('social.coves.community.search', { q: words.slice(0, 100), limit: String(limit) })
  // Its search is a loose one: "nba" also finds a community about trains.
  const parts = words.toLowerCase().split(/\s+/).filter(Boolean)
  const about = ({ name, displayName, displayHandle, description }: Json) => {
    const all = [name, displayName, displayHandle, description].join(' ').toLowerCase()
    return parts.every(part => all.includes(part))
  }
  return (Array.isArray(answer?.communities) ? answer.communities : []).filter(about).flatMap((one: Json) => community(one) ?? [])
}

/** One by its at:// address, its page on Coves, or its name there (!nba@coves.social); null when `typed` is none of these. */
export function atCommunityNamed(typed: string): string | null {
  const byAddress = COMMUNITY.exec(typed)
  if (byAddress) return byAddress[1]!
  const byName = /^[!@]([a-z0-9-]{1,63})@coves\.social$/i.exec(typed)
  if (byName) return `${byName[1]!.toLowerCase()}.coves.social`
  if (!/^https:\/\/coves\.social\//i.test(typed)) return null
  try {
    return /^\/c\/([^/]{1,300})\/?$/.exec(decodeURIComponent(new URL(typed).pathname))?.[1] ?? null
  } catch {
    return null
  }
}

export async function atCommunity(id: string): Promise<AtCommunity | null> {
  return off() ? null : community(await ask('social.coves.community.get', { community: id }))
}

/** A record as Coves names it: a post, or a comment. */
export interface AtCommunityPost {
  uri: string
  did: string
  rkey: string
  cid: string
  at: string
  record: Json
  handle: string | null
}

export interface CommunityCounts { like: number | null, repost: null, reply: number | null, quote: null }
const countsOf = (stats: Json | undefined, replies: unknown): CommunityCounts => {
  const count = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) < 1_000_000_000 ? value as number : null
  return { like: count(stats?.upvotes), repost: null, reply: count(replies), quote: null }
}

/** What Coves counts for these posts, at most 25; those it doesn't show are missing. */
export async function communityPostCounts(uris: readonly string[]): Promise<Map<string, CommunityCounts>> {
  if (off() || !uris.length) return new Map()
  const answer = await ask('social.coves.community.post.get', uris.map(uri => ['uris', uri]))
  return new Map((Array.isArray(answer?.posts) ? answer.posts : []).flatMap((post: Json) =>
    uris.includes(post?.uri) && post.stats ? [[post.uri, countsOf(post.stats, post.stats.commentCount)] as const] : []))
}

export interface CommunityComments {
  comments: AtCommunityPost[]
  /** Deleted by their authors, or taken out by the community. */
  removed: string[]
  /** Whether those are all there are. */
  all: boolean
  /** By address, the post's own included. */
  counts: Map<string, CommunityCounts>
}

/** The newest comments under a post and what they answer; null when it can't be read. */
export async function communityComments(post: string): Promise<CommunityComments | null> {
  if (off() || !isCommunityPost(post)) return null
  const answer = await ask('social.coves.community.comment.getComments', { post, sort: 'new', depth: '100', limit: '100' })
  if (!Array.isArray(answer?.comments)) return null
  const found: CommunityComments = { comments: [], removed: [], all: !text(answer.cursor), counts: new Map() }
  if (answer.post?.uri === post && answer.post.stats) found.counts.set(post, countsOf(answer.post.stats, answer.post.stats.commentCount))
  const waiting: Json[] = [...answer.comments]
  for (let entry = waiting.shift(); entry; entry = waiting.shift()) {
    if (Array.isArray(entry.replies)) waiting.push(...entry.replies)
    if (entry.hasMore) found.all = false
    const { uri, cid, author, record, stats, isDeleted } = (entry.comment ?? {}) as Json
    const [, did, rkey] = COMMENT.exec(text(uri) ?? '') ?? []
    if (!did || !rkey) {
      // One that is hidden from us is still there.
      if (entry.blocked) found.all = false
      continue
    }
    if (isDeleted) { found.removed.push(uri); continue }
    if (author?.did !== did || !text(cid) || record?.reply?.root?.uri !== post || !Number.isFinite(Date.parse(record.createdAt))) continue
    found.comments.push({ uri, did, rkey, cid, at: record.createdAt, record, handle: text(author.handle) })
    if (stats) found.counts.set(uri, countsOf(stats, stats.replyCount))
  }
  return found
}

/** As many posts as are asked for. */
const NEWEST = 50

/** The newest posts a community took, and whether those are all it has; null when it can't be read. */
export async function atCommunityPosts(uri: string): Promise<{ posts: AtCommunityPost[], all: boolean } | null> {
  const did = COMMUNITY.exec(uri)?.[1]
  if (!did || off()) return null
  const answer = await ask('social.coves.communityFeed.getCommunity', { community: did, sort: 'new', limit: String(NEWEST) })
  if (!Array.isArray(answer?.feed)) return null
  const posts = answer.feed.flatMap(({ post }: Json): AtCommunityPost[] => {
    const [, author, rkey] = POST.exec(text(post?.uri) ?? '') ?? []
    const { record } = post ?? {}
    // In its author's own repository, and in this community.
    if (!author || !rkey || post.author?.did !== author || record?.community !== did || !text(post.cid)) return []
    if (!Number.isFinite(Date.parse(record.createdAt)) || (post.status && post.status !== 'accepted')) return []
    return [{ uri: post.uri, did: author, rkey, cid: post.cid, at: record.createdAt, record, handle: text(post.author.handle) }]
  })
  return { posts, all: answer.feed.length < NEWEST && !text(answer.cursor) }
}

/** Where an author's records are, and the name they give themselves; null when their identity can't be read. */
async function authorAt(did: string): Promise<{ pds: string, names: string[] } | null> {
  const url = didDocumentUrl(did)
  const doc = url ? await publicJson(url) as Json : null
  const pds = pdsFromDidDocument(doc, did)
  const names = (Array.isArray(doc?.alsoKnownAs) ? doc.alsoKnownAs : []).flatMap((name: unknown) => typeof name === 'string' && name.startsWith('at://') ? [name.slice(5).toLowerCase()] : [])
  return pds ? { pds, names } : null
}

const AT_ONCE = 8

/**
 * Hands on each post as its author's own server has it. Left out: one that isn't there or reads differently, and one
 * whose author can't be asked now, which is tried again the next time its community is read. `handle` is kept only where
 * the author's identity names it too. Gives back those left out.
 */
export async function asWritten(posts: readonly AtCommunityPost[], take: (post: AtCommunityPost) => Promise<unknown>): Promise<AtCommunityPost[]> {
  const authors = new Map<string, ReturnType<typeof authorAt>>()
  let next = 0
  const missing: AtCommunityPost[] = []
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, posts.length) }, async () => {
    while (next < posts.length) {
      const post = posts[next++]!
      try {
        let author = authors.get(post.did)
        if (!author) authors.set(post.did, author = authorAt(post.did))
        const its = await author
        const kept = its && await publicJson(`${its.pds}/xrpc/com.atproto.repo.getRecord?${new URLSearchParams({ repo: post.did, collection: isCommunityComment(post.uri) ? COVES_COMMENT : COVES_POST, rkey: post.rkey })}`) as Json | null
        // The same version, and so in the same place.
        if (!its || kept?.cid !== post.cid || kept.value?.community !== post.record.community || kept.value?.reply?.root?.uri !== post.record.reply?.root?.uri) { missing.push(post); continue }
        await take({ ...post, record: kept.value, handle: post.handle && its.names.includes(post.handle.toLowerCase()) ? post.handle : null })
      } catch {
        missing.push(post)
      }
    }
  }))
  if (missing.length) console.warn(`[coves] ${missing.length} of ${posts.length} posts were not found with their author`)
  return missing
}

const FACETS: Record<string, string> = {
  'social.coves.richtext.facet#link': 'app.bsky.richtext.facet#link',
  'social.coves.richtext.facet#mention': 'app.bsky.richtext.facet#mention',
}

function embedOf(embed: Json | undefined): Json | undefined {
  switch (embed?.$type) {
    case 'social.coves.embed.images': {
      const images = (Array.isArray(embed.images) ? embed.images : []).filter((image: Json) => image?.image).map((image: Json) => ({ ...image, alt: image.alt ?? '' }))
      return images.length ? { $type: 'app.bsky.embed.images', images } : undefined
    }
    case 'social.coves.embed.external': {
      const { uri, title, description, thumb } = embed.external ?? {}
      return httpsUrl(uri) || /^http:\/\//i.test(uri ?? '')
        ? { $type: 'app.bsky.embed.external', external: { uri, title: title ?? '', description: description ?? '', ...(thumb ? { thumb } : {}) } }
        : undefined
    }
    case 'social.coves.embed.post':
      return text(embed.post?.uri) && text(embed.post?.cid) ? { $type: 'app.bsky.embed.record', record: { uri: embed.post.uri, cid: embed.post.cid } } : undefined
    case 'social.coves.embed.imagesWithAttachment': {
      const media = embedOf({ $type: 'social.coves.embed.images', ...embed.images })
      const attached = embedOf(embed.attachment)
      if (media && attached?.$type === 'app.bsky.embed.record') return { $type: 'app.bsky.embed.recordWithMedia', media, record: attached }
      return media ?? attached
    }
  }
  return undefined
}

/** A community's post, or a comment there, as Paper keeps posts of ATProto: a title is the first line of the text. */
export function asPostRecord(did: string, rkey: string, record: Json): Json {
  const title = text(record.title)
  const content = typeof record.content === 'string' ? record.content : ''
  const before = title ? (content.trim() ? `${title}\n\n` : title) : ''
  const moved = Buffer.byteLength(before)
  const facets = (Array.isArray(record.facets) ? record.facets : []).flatMap((facet: Json) => {
    const features = (Array.isArray(facet?.features) ? facet.features : []).flatMap((feature: Json) =>
      FACETS[feature?.$type] ? [{ ...feature, $type: FACETS[feature.$type] }] : [])
    const { byteStart, byteEnd } = facet?.index ?? {}
    return features.length && Number.isInteger(byteStart) && Number.isInteger(byteEnd) ? [{ features, index: { byteStart: byteStart + moved, byteEnd: byteEnd + moved } }] : []
  })
  return {
    text: before + content,
    createdAt: record.createdAt,
    ...(facets.length ? { facets } : {}),
    ...(Array.isArray(record.tags) ? { tags: record.tags } : {}),
    ...(Array.isArray(record.langs) ? { langs: record.langs } : {}),
    ...(record.labels ? { labels: record.labels } : {}),
    ...(record.reply ? { reply: record.reply } : {}),
    // A comment written here can have a warning.
    ...(typeof record.activitypodsContentWarning === 'string' ? { activitypodsContentWarning: record.activitypodsContentWarning } : {}),
    embed: embedOf(record.embed),
    // Where it can be read and answered.
    ...(ONE_DID.test(record.community) ? { url: `${SERVICE}/c/${encodeURIComponent(record.community)}/post/${encodeURIComponent(did)}/${encodeURIComponent(rkey)}` } : {}),
  }
}
