import { createHmac } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { blockMarks } from '../db/atBridgeSchema'
import { getJwtSecret } from './jwtSecret'

/**
 * A block hides two people from each other. The blocker's side comes from their Pod with every request; the blocked
 * person's Pod is never told, so for people who both use Memory this keeps a mark of who blocks whom. The blocked
 * account is only a keyed hash, so the table alone doesn't say who was blocked: a private block stays between its
 * owner and their Pod. Blocked lists are not marked, only accounts.
 */

export type BlockOwner = { webId: string | null; did: string | null }

const LIST_PROTOCOLS = new Set(['atproto-list', 'activitypub-list'])
const MAX_MARKS = 10_000
const keyOf = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '')
const hashOf = (key: string) => createHmac('sha256', getJwtSecret()).update(`block-mark:${key}`).digest('hex')

/** The accounts these Pod entries block, by actor URI and DID. An app's settings-only entry is not a block. */
export function blockedKeysOf(entries: ReadonlyArray<Record<string, unknown>>): Set<string> {
  const keys = new Set<string>()
  for (const entry of entries) {
    if (LIST_PROTOCOLS.has(keyOf(entry.subjectProtocol)) || keyOf(entry.enforcement) === 'settings-only') continue
    for (const value of [entry.subjectCanonicalId, entry.subjectActorUri, entry.subjectDid]) {
      const key = keyOf(value)
      if (key) keys.add(key)
    }
  }
  return keys
}

/** Makes the owner's marks match the blocks just read from their Pod. */
export async function markBlocks(owner: BlockOwner, entries: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  const ownerWebId = keyOf(owner.webId)
  if (!ownerWebId) return
  const ownerDid = keyOf(owner.did) || null
  const wanted = new Set([...blockedKeysOf(entries)].slice(0, MAX_MARKS).map(hashOf))
  const stored = await db.select({ hash: blockMarks.subjectHash, did: blockMarks.ownerDid })
    .from(blockMarks).where(eq(blockMarks.ownerWebId, ownerWebId))
  const known = new Set(stored.filter(row => row.did === ownerDid).map(row => row.hash))
  const added = [...wanted].filter(hash => !known.has(hash))
  const gone = stored.map(row => row.hash).filter(hash => !wanted.has(hash))
  if (gone.length) {
    await db.delete(blockMarks).where(and(eq(blockMarks.ownerWebId, ownerWebId), inArray(blockMarks.subjectHash, gone)))
  }
  if (added.length) {
    await db.insert(blockMarks).values(added.map(subjectHash => ({ ownerWebId, ownerDid, subjectHash })))
      .onConflictDoUpdate({ target: [blockMarks.ownerWebId, blockMarks.subjectHash], set: { ownerDid } })
  }
}

/** The Memory accounts that block this viewer, by WebID and DID in lower case. */
export async function blockersOf(viewer: BlockOwner): Promise<Set<string>> {
  const hashes = [keyOf(viewer.webId), keyOf(viewer.did)].filter(Boolean).map(hashOf)
  const blockers = new Set<string>()
  if (!hashes.length) return blockers
  const rows = await db.select({ webId: blockMarks.ownerWebId, did: blockMarks.ownerDid })
    .from(blockMarks).where(inArray(blockMarks.subjectHash, hashes))
  for (const row of rows) {
    blockers.add(row.webId)
    if (row.did) blockers.add(row.did)
  }
  return blockers
}
