/**
 * A post of someone here can also be in Memory as it came back: over ActivityPub, and as the same post on the other
 * network. Once its author deletes it, those must go too, or the deleted post stays in feeds as anyone else's would.
 */
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { apRemotePosts, atPosts, atRecords, postPairs } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { mediaAttachments, posts, users } from '../db/schema'
import { withdrawObject } from './ApRemoteIngestionService'
import { DELETED_POST } from './postRecord'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Author = { webId: string, atprotoDid?: string | null }

/** Takes out what came back of a deleted post. The caller has checked that `uri` is the author's own. */
export async function withdrawCopies(tx: Transaction, author: Author, uri: string): Promise<void> {
  const pairs = await tx.select().from(postPairs).where(or(eq(postPairs.firstUri, uri), eq(postPairs.secondUri, uri)))
  const others = pairs.flatMap(pair => [pair.firstUri, pair.secondUri]).filter(other => other !== uri)
  // A pair says two posts are one; only what is the author's own by its address follows the deleted one.
  const objects = [uri, ...others.filter(other => other.startsWith(`${author.webId}/`))].filter(item => item.startsWith('https://') || item.startsWith('http://'))
  // This leaves a mark that also keeps out a copy arriving after the delete.
  for (const object of new Set(objects)) await withdrawObject(object, author.webId, null, undefined, tx)
  const records = [uri, ...others].filter(item => author.atprotoDid && item.startsWith(`at://${author.atprotoDid}/`))
  if (records.length) {
    await tx.update(atPosts).set(DELETED_POST).where(and(inArray(atPosts.atUri, records), eq(atPosts.authorDid, author.atprotoDid!)))
  }
}

/** Takes out Memory's own row of a deleted post, when it was written here, and what came back of it. */
export async function removeDeletedPost(author: Author, uri: string, rowId?: number): Promise<void> {
  await db.transaction(async (tx) => {
    if (rowId !== undefined) {
      await tx.update(mediaAttachments).set({ postId: null, state: 'deleted', updatedAt: new Date() }).where(eq(mediaAttachments.postId, rowId))
      await tx.delete(posts).where(eq(posts.id, rowId))
    }
    await withdrawCopies(tx, author, uri)
  })
}

/** An account of ours deleted this fediverse post in another app: Memory's own row and the post on ATProto go too. */
export async function removePostDeletedElsewhere(webId: string, uri: string): Promise<void> {
  const [author] = await db.select().from(users).where(eq(users.webId, webId)).limit(1)
  if (!author || !uri.startsWith(`${webId}/`)) return
  const [row] = await db.select({ id: posts.id }).from(posts).where(and(eq(posts.objectUri, uri), eq(posts.authorId, author.id))).limit(1)
  await removeDeletedPost(author, uri, row?.id)
}

/** The post written here that this Bluesky post is the same as, when its own account changed it in a Bluesky app. */
export async function ownPostOf(did: string, atUri: string) {
  const [own] = await db
    .select({ id: posts.id, user: users })
    .from(postPairs)
    .innerJoin(posts, eq(posts.objectUri, postPairs.firstUri))
    .innerJoin(users, eq(users.id, posts.authorId))
    .where(and(eq(postPairs.secondUri, atUri), eq(users.atprotoDid, did)))
    .limit(1)
  return own ?? null
}

/** Once an account's Bluesky post is deleted, the same post on the fediverse goes too. */
export async function removeOwnPostOf(did: string, atUri: string): Promise<void> {
  const own = await ownPostOf(did, atUri)
  // Written in another app, it has no row of its own here, but it may have come back over ActivityPub.
  const author = own?.user ?? (await db.select({ user: users }).from(postPairs)
    .innerJoin(users, eq(users.atprotoDid, did))
    .where(or(eq(postPairs.firstUri, atUri), eq(postPairs.secondUri, atUri))).limit(1))[0]?.user
  if (author) await removeDeletedPost(author, atUri, own?.id)
}

/** The account's own repository says this post is gone, and Memory missed that. */
export async function removeMissedAtPost(did: string, atUri: string): Promise<void> {
  await db.update(atRecords).set({ isActive: false, operation: 'delete', record: null }).where(and(eq(atRecords.atUri, atUri), eq(atRecords.authorDid, did)))
  await db.update(atPosts).set(DELETED_POST).where(and(eq(atPosts.atUri, atUri), eq(atPosts.authorDid, did)))
  await removeOwnPostOf(did, atUri)
}

/**
 * A delete can reach Memory before it knows that the post has another version, or before that version arrives. For
 * the pairs that hold one of these addresses, or all pairs, this takes out what is left of a post that is deleted on
 * the other network. Only an account's own two versions count, as everywhere: a pair alone proves nothing.
 */
export async function removeDeletedPairs(uris?: readonly string[]): Promise<number> {
  if (uris && !uris.length) return 0
  const list = uris && sql`ARRAY[${sql.join(uris.map(uri => sql`${uri}`), sql`, `)}]::text[]`
  const { rows } = await db.execute(sql`
    WITH pairs AS (
      SELECT CASE WHEN first_uri LIKE 'at://%' THEN first_uri ELSE second_uri END AS at_uri,
             CASE WHEN first_uri LIKE 'at://%' THEN second_uri ELSE first_uri END AS ap_uri
      FROM post_pairs
      ${list ? sql`WHERE first_uri = ANY(${list}) OR second_uri = ANY(${list})` : sql``}
    )
    SELECT p.at_uri, p.ap_uri, u.web_id, u.atproto_did AS did, r.is_active = false AS gone_on_atproto
    FROM pairs p
    JOIN users u ON u.atproto_did = split_part(p.at_uri, '/', 3) AND starts_with(p.ap_uri, u.web_id || '/')
    LEFT JOIN at_records r ON r.at_uri = p.at_uri
    LEFT JOIN ap_remote_posts a ON a.object_uri = p.ap_uri
    LEFT JOIN at_posts t ON t.at_uri = p.at_uri
    WHERE (r.is_active = false AND a.deleted_at IS NULL)
      OR (a.deleted_at IS NOT NULL AND a.author_web_id = u.web_id AND t.is_public = true)`)
  for (const row of rows as Array<{ at_uri: string, ap_uri: string, web_id: string, did: string, gone_on_atproto: boolean | null }>) {
    if (row.gone_on_atproto) await removeOwnPostOf(row.did, row.at_uri)
    else await removePostDeletedElsewhere(row.web_id, row.ap_uri)
  }
  return rows.length
}

/** Memory's own rows of posts that their author deleted in another fediverse app, before that was looked for. */
export async function removeRowsDeletedElsewhere(): Promise<number> {
  const rows = await db.select({ webId: users.webId, uri: apRemotePosts.objectUri }).from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .innerJoin(apRemotePosts, and(eq(apRemotePosts.objectUri, posts.objectUri), eq(apRemotePosts.authorWebId, users.webId)))
    .where(isNotNull(apRemotePosts.deletedAt))
  for (const { webId, uri } of rows) await removePostDeletedElsewhere(webId, uri)
  return rows.length
}

/** Once per start: what deletes left behind before Memory looked for it. */
export function sweepDeletedPosts(): void {
  Promise.all([removeDeletedPairs(), removeRowsDeletedElsewhere()])
    .then(([pairs, rows]) => pairs + rows)
    .then(removed => { if (removed) console.info('[own posts] deleted posts taken out of feeds', { removed }) })
    .catch((error: unknown) => console.error('[own posts] deleted posts not looked for', error))
}
