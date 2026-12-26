/**
 * A post of someone here can also be in Memory as it came back: over ActivityPub, and as the same post on the other
 * network. Once its author deletes it, those must go too, or the deleted post stays in feeds as anyone else's would.
 */
import { and, eq, inArray, or } from 'drizzle-orm'
import { atPosts, postPairs } from '../db/atBridgeSchema'
import type { db } from '../db/client'
import { withdrawObject } from './ApRemoteIngestionService'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Takes out what came back of a deleted post. The caller has checked that `uri` is the author's own. */
export async function withdrawCopies(tx: Transaction, author: { webId: string, atprotoDid?: string | null }, uri: string): Promise<void> {
  const pairs = await tx.select().from(postPairs).where(or(eq(postPairs.firstUri, uri), eq(postPairs.secondUri, uri)))
  const others = pairs.flatMap(pair => [pair.firstUri, pair.secondUri]).filter(other => other !== uri)
  // A pair says two posts are one; only what is the author's own by its address follows the deleted one.
  const objects = [uri, ...others.filter(other => other.startsWith(`${author.webId}/`))].filter(item => item.startsWith('https://') || item.startsWith('http://'))
  // This leaves a mark that also keeps out a copy arriving after the delete.
  for (const object of new Set(objects)) await withdrawObject(object, author.webId, null, undefined, tx)
  const records = [uri, ...others].filter(item => author.atprotoDid && item.startsWith(`at://${author.atprotoDid}/`))
  if (records.length) {
    await tx.update(atPosts).set({ isPublic: false }).where(and(inArray(atPosts.atUri, records), eq(atPosts.authorDid, author.atprotoDid!)))
  }
}
