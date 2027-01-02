/**
 * Comments in ATProto communities (Coves), written and read.
 *
 * Paper keeps and edits one as the `app.bsky.feed.post` it would be, as it does the communities' posts; in the
 * account's repository it is a `social.coves.community.comment`, which Coves reads from the network. What others
 * answered is read from Coves when someone opens the post, and each comment from its author's own server.
 */
import { and, eq, inArray, notInArray } from 'drizzle-orm'
import { db } from '../db/client'
import { atIdentities, atPosts, atRecords } from '../db/atBridgeSchema'
import { atBridgeIngestionService } from './AtBridgeIngestionService'
import type { TextLimits } from './atPostRecord'
import { keepBlueskyCounts } from './countsRefresh'
import { asWritten, communityComments, COVES_COMMENT, isCommunityComment, isCommunityPost } from './covesCommunities'
import { DELETED_POST } from './postRecord'

type Json = Record<string, any>

/** As long as Coves takes one, within what the Pod takes at once. */
export const COMMENT_LIMITS: TextLimits = { graphemes: 10_000, bytes: 20_000 }
export const COMMENT_MAX_PICTURES = 8

const FACETS: Record<string, string> = {
  'app.bsky.richtext.facet#link': 'social.coves.richtext.facet#link',
  'app.bsky.richtext.facet#mention': 'social.coves.richtext.facet#mention',
}

/** A hashtag has no facet of its own there: it stays in the words. */
const facetsOf = (facets: unknown): Json[] => (Array.isArray(facets) ? facets : []).flatMap((facet: Json) => {
  const features = (Array.isArray(facet?.features) ? facet.features : []).flatMap((feature: Json) =>
    FACETS[feature?.$type] ? [{ ...feature, $type: FACETS[feature.$type] }] : [])
  return features.length ? [{ index: facet.index, features }] : []
})

function picturesOf(embed: Json | undefined): Json[] {
  const entries = embed?.$type === 'app.bsky.embed.images' ? embed.images : embed?.$type === 'app.bsky.embed.gallery' ? embed.items : []
  return (Array.isArray(entries) ? entries : []).slice(0, COMMENT_MAX_PICTURES)
    .map(({ image, alt, aspectRatio }: Json) => ({ image, ...(alt ? { alt } : {}), ...(aspectRatio ? { aspectRatio } : {}) }))
}

/** A reply as the comment it is in a community. */
export function commentRecord({ text, reply, facets, embed, labels, langs, createdAt, activitypodsContentWarning }: Json): Json {
  const places = facetsOf(facets)
  const images = picturesOf(embed)
  return {
    $type: COVES_COMMENT,
    reply,
    content: text,
    ...(places.length ? { facets: places } : {}),
    ...(images.length ? { embed: { $type: 'social.coves.embed.images', images } } : {}),
    ...(labels ? { labels } : {}),
    ...(langs ? { langs } : {}),
    ...(activitypodsContentWarning ? { activitypodsContentWarning } : {}),
    createdAt,
  }
}

/** The comment with what an edit changed, and everything else in it as it was; `edited` is as Paper keeps it. */
export function editedComment(before: Json, edited: Json): Json {
  const { content, facets, labels, langs, activitypodsContentWarning } = commentRecord(edited)
  const next: Json = { ...before, $type: COVES_COMMENT, content }
  const changed = { facets, labels, langs, activitypodsContentWarning }
  for (const [field, value] of Object.entries(changed)) {
    if (value === undefined) delete next[field]
    else next[field] = value
  }
  // Of its pictures only the descriptions can change.
  const pictures = picturesOf(edited.embed?.media ?? edited.embed)
  const described = (images: unknown) => (Array.isArray(images) ? images : []).map((image: Json) => {
    const same = pictures.find(picture => picture.image?.ref && JSON.stringify(picture.image.ref) === JSON.stringify(image?.image?.ref))
    if (!same || (same.alt ?? '') === (image.alt ?? '')) return image
    const { alt: _, ...rest } = image
    return same.alt ? { ...rest, alt: same.alt } : rest
  })
  if (before.embed?.$type === 'social.coves.embed.images') next.embed = { ...before.embed, images: described(before.embed.images) }
  if (before.embed?.$type === 'social.coves.embed.imagesWithAttachment' && before.embed.images) {
    next.embed = { ...before.embed, images: { ...before.embed.images, images: described(before.embed.images.images) } }
  }
  return next
}

/** From Coves, which takes 20 such questions a minute from a server. */
const SOURCE = 'coves'
const A_MINUTE = 60_000
const MOST_A_MINUTE = 15
const MOST_KNOWN = 5_000
/** Comments fetched from their authors' servers at one reading, the newest first; the rest come at the next ones. */
const MOST_COMMENTS = 300
/** One that wasn't found with its author is not looked for again until then. */
const NOT_FOUND_MS = 60 * A_MINUTE
const asked = new Map<string, number>()
/** By address and version, when it wasn't found. */
const notFound = new Map<string, number>()
let lately: number[] = []

/** Exported for tests. */
export function resetCommentReads(): void {
  asked.clear()
  notFound.clear()
  lately = []
}

/** Has the comments of a community's post read again, when it or one of them is opened. They show on the next read. */
export function requestComments(uri: string, now = Date.now(), read = takeInComments): boolean {
  if (!isCommunityPost(uri) && !isCommunityComment(uri)) return false
  lately = lately.filter(at => now - at < A_MINUTE)
  if (now - (asked.get(uri) ?? -Infinity) < A_MINUTE || lately.length >= MOST_A_MINUTE) return true
  lately.push(now)
  asked.delete(uri)
  if (asked.size >= MOST_KNOWN) asked.delete(asked.keys().next().value as string)
  asked.set(uri, now)
  void read(uri).catch(error => console.warn('[coves] comments can\'t be read:', error instanceof Error ? error.message : error))
  return true
}

/** Takes the comments in as if they had come over the network. */
export async function takeInComments(uri: string): Promise<void> {
  const post = isCommunityPost(uri) ? uri
    : (await db.select({ root: atPosts.replyRootUri }).from(atPosts).where(eq(atPosts.atUri, uri)).limit(1))[0]?.root
  const readAt = new Date()
  const found = post ? await communityComments(post) : null
  if (!post || !found) return
  const { comments, removed, all, counts } = found
  const uris = comments.map(comment => comment.uri)
  // No longer there. One of our own accounts' that Coves hasn't seen yet isn't from there, and stays.
  const gone = [...removed, ...(all ? (await db.select({ uri: atPosts.atUri }).from(atPosts).where(and(
    eq(atPosts.replyRootUri, post), eq(atPosts.sourceRelay, SOURCE), eq(atPosts.isPublic, true), ...(uris.length ? [notInArray(atPosts.atUri, uris)] : []),
  ))).map(row => row.uri).filter(isCommunityComment) : [])]
  if (gone.length) {
    await db.transaction(async (tx) => {
      await tx.update(atPosts).set(DELETED_POST).where(inArray(atPosts.atUri, gone))
      await tx.update(atRecords).set({ isActive: false, record: null }).where(and(inArray(atRecords.atUri, gone), eq(atRecords.collection, COVES_COMMENT)))
    })
  }
  if (uris.length) {
    const known = new Map((await db.select({ uri: atPosts.atUri, cid: atPosts.cid }).from(atPosts)
      .where(and(inArray(atPosts.atUri, uris), eq(atPosts.isPublic, true)))).map(row => [row.uri, row.cid]))
    const version = ({ uri, cid }: { uri: string, cid: string }) => `${uri} ${cid}`
    // The newest of them, and of those the oldest first, so that the newest is the last to arrive.
    const fresh = comments.filter(comment => known.get(comment.uri) !== comment.cid && !(readAt.getTime() - (notFound.get(version(comment)) ?? -Infinity) < NOT_FOUND_MS))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-MOST_COMMENTS)
    const missing = await asWritten(fresh, async ({ uri, did, rkey, cid, record, handle }) => {
      if (handle && !handle.endsWith('.invalid')) await db.insert(atIdentities).values({ did, handle }).onConflictDoNothing()
      await atBridgeIngestionService.processIngressEvent({ seq: -1, did, eventType: '#commit', verifiedAt: new Date().toISOString(), source: SOURCE,
        commit: { rev: '', operation: known.has(uri) ? 'update' : 'create', collection: COVES_COMMENT, rkey, cid, record, signatureValid: true } })
    })
    for (const comment of missing) {
      notFound.delete(version(comment))
      if (notFound.size >= MOST_KNOWN) notFound.delete(notFound.keys().next().value as string)
      notFound.set(version(comment), readAt.getTime())
    }
  }
  await keepBlueskyCounts(counts, readAt)
}
