import { createHash, createHmac } from 'node:crypto'
import { and, eq, inArray, like, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { atIdentities, blockMarks, receivedBlocks } from '../db/atBridgeSchema'
import { users } from '../db/schema'
import { getJwtSecret } from './jwtSecret'
import { publiclyBlockedBy } from './publicBlocks'
import { onBlockedServer, serversAreBlocked } from './serverBlocks'

/**
 * A block hides two people from each other. The blocker's side comes from their Pod with every request; the blocked
 * person's Pod is never told, so for people who both use Memory this keeps a mark of who blocks whom. The blocked
 * account is only a keyed hash, so the table alone doesn't say who was blocked: a private block stays between its
 * owner and their Pod.
 *
 * Accounts blocked one by one are all marked. Members of a blocked list are marked only when they use Memory (a list
 * can name thousands of people, and a mark is only ever read for someone who is here).
 */

export type BlockOwner = { webId: string | null; did: string | null }
/** The members of the lists an account blocks; `complete` is false when a list could not be read in full. */
export type BlockedListMembers = { keys: ReadonlySet<string>; complete: boolean }

/** The account as marks name it. */
export function blockOwnerOf(user: unknown): BlockOwner {
  const { getWebId, webId, atprotoDid } = (user ?? {}) as { getWebId?: unknown; webId?: unknown; atprotoDid?: unknown }
  const own = typeof getWebId === 'function' ? getWebId.call(user) : webId
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)
  return { webId: text(own), did: text(atprotoDid) }
}

const LIST_PROTOCOLS = new Set(['atproto-list', 'activitypub-list'])
const MAX_MARKS = 10_000
const BATCH = 5_000
/** Unchanged blocks are not compared with the table again for this long (someone on a blocked list may join meanwhile). */
const RECHECK_MS = 5 * 60_000
const MAX_REMEMBERED = 5_000
const checked = new Map<string, { digest: string; at: number }>()

const keyOf = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '')
const hashOf = (key: string) => createHmac('sha256', getJwtSecret()).update(`block-mark:${key}`).digest('hex')
/** How marks and received blocks name the account that is blocked. */
export const subjectHashOf = (id: string) => hashOf(keyOf(id))

function batches<T>(items: readonly T[]): T[][] {
  const out: T[][] = []
  for (let start = 0; start < items.length; start += BATCH) out.push(items.slice(start, start + BATCH))
  return out
}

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

const namesList = (entry: Record<string, unknown>) => LIST_PROTOCOLS.has(keyOf(entry.subjectProtocol)) && keyOf(entry.enforcement) !== 'settings-only'

/** Both ids (WebID and DID, lower case) of the Memory accounts among these ids, by each id asked for. */
async function memoryAccounts(keys: readonly string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>()
  for (const batch of batches(keys)) {
    const rows = await db.select({ webId: users.webId, did: users.atprotoDid }).from(users)
      .where(or(inArray(sql`lower(${users.webId})`, batch), inArray(sql`lower(${users.atprotoDid})`, batch)))
    for (const row of rows) {
      const ids = [keyOf(row.webId), keyOf(row.did)].filter(Boolean)
      for (const id of ids) found.set(id, ids)
    }
  }
  return found
}

/**
 * Makes the owner's marks match the blocks just read from their Pod. While a blocked list could not be read in full,
 * marks are only added: an earlier one may be for a member of that list.
 */
export async function markBlocks(
  owner: BlockOwner,
  entries: ReadonlyArray<Record<string, unknown>>,
  lists?: BlockedListMembers,
): Promise<void> {
  const ownerWebId = keyOf(owner.webId)
  if (!ownerWebId) return
  const ownerDid = keyOf(owner.did) || null
  const complete = lists ? lists.complete : !entries.some(namesList)
  const single = [...blockedKeysOf(entries)]
  if (single.length > MAX_MARKS) console.warn('[block marks] more blocks than are marked', { blocks: single.length, marked: MAX_MARKS })
  const direct = single.slice(0, MAX_MARKS)
  const members = [...(lists?.keys ?? [])]

  const digest = createHash('sha256')
    .update(JSON.stringify([ownerDid, complete, [...direct].sort(), [...members].sort()])).digest('hex')
  const last = checked.get(ownerWebId)
  if (last?.digest === digest && Date.now() - last.at < RECHECK_MS) return

  // Someone here is marked by both of their ids, whichever one the block or the list names.
  const here = await memoryAccounts([...new Set([...direct, ...members])])
  const wantedKeys = new Set(direct)
  for (const key of [...direct, ...members]) for (const id of here.get(key) ?? []) wantedKeys.add(id)
  // Never the owner, who can be on a list they block.
  for (const id of [ownerWebId, ownerDid]) if (id) wantedKeys.delete(id)
  const wanted = new Set([...wantedKeys].map(hashOf))

  const stored = await db.select({ hash: blockMarks.subjectHash, did: blockMarks.ownerDid })
    .from(blockMarks).where(eq(blockMarks.ownerWebId, ownerWebId))
  const known = new Set(stored.filter(row => row.did === ownerDid).map(row => row.hash))
  const added = [...wanted].filter(hash => !known.has(hash))
  const gone = complete ? stored.map(row => row.hash).filter(hash => !wanted.has(hash)) : []
  for (const batch of batches(gone)) {
    await db.delete(blockMarks).where(and(eq(blockMarks.ownerWebId, ownerWebId), inArray(blockMarks.subjectHash, batch)))
  }
  for (const batch of batches(added)) {
    await db.insert(blockMarks).values(batch.map(subjectHash => ({ ownerWebId, ownerDid, subjectHash })))
      .onConflictDoUpdate({ target: [blockMarks.ownerWebId, blockMarks.subjectHash], set: { ownerDid } })
  }
  checked.delete(ownerWebId)
  checked.set(ownerWebId, { digest, at: Date.now() })
  if (checked.size > MAX_REMEMBERED) checked.delete(checked.keys().next().value!)
}

/** The accounts known to block this viewer, by WebID or actor and DID in lower case: those that use Memory, and those whose server said so. */
export async function blockersOf(viewer: BlockOwner): Promise<Set<string>> {
  const hashes = [keyOf(viewer.webId), keyOf(viewer.did)].filter(Boolean).map(hashOf)
  const blockers = new Set<string>()
  if (!hashes.length) return blockers
  const [rows, received] = await Promise.all([
    db.select({ webId: blockMarks.ownerWebId, did: blockMarks.ownerDid })
      .from(blockMarks).where(inArray(blockMarks.subjectHash, hashes)),
    db.select({ blocker: receivedBlocks.blocker })
      .from(receivedBlocks).where(and(inArray(receivedBlocks.subjectHash, hashes), eq(receivedBlocks.undone, false))),
  ])
  for (const { blocker } of received) blockers.add(blocker)
  for (const row of rows) {
    blockers.add(row.webId)
    if (row.did) blockers.add(row.did)
  }
  return blockers
}

/** Whether any of one person's ids (WebID, DID) blocks the viewer, here or on Bluesky; the viewer's own blocks don't count. */
export async function blocksViewer(viewer: BlockOwner, ids: ReadonlyArray<string | null | undefined>): Promise<boolean> {
  const theirs = ids.filter((id): id is string => !!id)
  const own = [keyOf(viewer.webId), keyOf(viewer.did)]
  if (!theirs.length || theirs.some(id => own.includes(keyOf(id)))) return false
  const [blockers, here, onBluesky] = await Promise.all([
    blockersOf(viewer),
    memoryAccounts(theirs.map(keyOf)),
    publiclyBlockedBy(viewer.did, theirs),
  ])
  return onBluesky.size > 0 || theirs.some(id => (here.get(keyOf(id)) ?? [keyOf(id)]).some(alias => blockers.has(alias)))
}

/** A list without the people who have a block between them and the user, whoever made it. */
export async function withoutBlocked<T>(user: unknown, items: T[], idsOf: (item: T) => ReadonlyArray<string | null | undefined>): Promise<T[]> {
  const blocked = await blockedAmong(user, items.flatMap(item => [...idsOf(item)]))
  return blocked.size ? items.filter(item => !idsOf(item).some(id => !!id && blocked.has(id))) : items
}

/** Of these ids, those of accounts on a server this provider blocks. A DID names no server, the stored handle of a bridged copy does. */
async function onBlockedServers(ids: readonly string[]): Promise<Set<string>> {
  const found = new Set(ids.filter(onBlockedServer))
  const dids = serversAreBlocked() ? ids.filter(id => id.startsWith('did:') && !found.has(id)) : []
  for (const batch of batches(dids)) {
    try {
      const copies = await db.select({ did: atIdentities.did, handle: atIdentities.handle })
        .from(atIdentities).where(and(inArray(atIdentities.did, batch), like(atIdentities.handle, '%.brid.gy')))
      for (const { did, handle } of copies) if (onBlockedServer(handle)) found.add(did)
    } catch (error) {
      console.warn('[block marks] could not read the servers of bridged accounts:', error instanceof Error ? error.message : error)
    }
  }
  return found
}

/** Of these accounts (WebIDs or DIDs, as given), those with a block between them and the viewer, whoever made it, here or on Bluesky, and those on a server this provider blocks. */
export async function blockedBetween(viewer: BlockOwner, ids: readonly string[]): Promise<Set<string>> {
  const own = new Set([keyOf(viewer.webId), keyOf(viewer.did)].filter(Boolean))
  const asked = [...new Set(ids)].filter(id => keyOf(id) && !own.has(keyOf(id)))
  if (!asked.length) return new Set()
  if (!own.size) return onBlockedServers(asked)
  const [blockers, marked, here, onBluesky, barred] = await Promise.all([
    blockersOf(viewer),
    markedBy(viewer),
    memoryAccounts(asked.map(keyOf)),
    publiclyBlockedBy(viewer.did, asked),
    onBlockedServers(asked),
  ])
  return new Set(asked.filter(id => barred.has(id) || onBluesky.has(id) || (here.get(keyOf(id)) ?? [keyOf(id)])
    .some(alias => blockers.has(alias) || marked.has(alias))))
}

/** As blockedBetween, for leaving people out of a list: when the marks can't be read, only those on blocked servers are, and it is logged. */
export async function blockedAmong(user: unknown, ids: ReadonlyArray<string | null | undefined>): Promise<Set<string>> {
  const given = ids.filter((id): id is string => !!id)
  try {
    return await blockedBetween(blockOwnerOf(user), given)
  } catch (error) {
    console.warn('[block marks] could not check blocks:', error instanceof Error ? error.message : error)
    return onBlockedServers(given)
  }
}

/** Accounts known by name, plus those only known by their mark: `has` answers for both, the rest only for the first. */
export class MarkedAccounts extends Set<string> {
  private readonly hashes: ReadonlySet<string>
  constructor(named: Iterable<string>, hashes: ReadonlySet<string>) {
    super(named)
    this.hashes = hashes
  }

  /** The same marks with these accounts known by name. */
  with(named: Iterable<string>): MarkedAccounts {
    return new MarkedAccounts(named, this.hashes)
  }

  override has(key: string): boolean {
    return super.has(key) || (this.hashes?.size > 0 && this.hashes.has(hashOf(key)))
  }
}

/** The accounts this owner is marked as blocking. */
export async function markedBy(owner: BlockOwner): Promise<MarkedAccounts> {
  const ownerWebId = keyOf(owner.webId)
  const rows = ownerWebId
    ? await db.select({ hash: blockMarks.subjectHash }).from(blockMarks).where(eq(blockMarks.ownerWebId, ownerWebId))
    : []
  return new MarkedAccounts([], new Set(rows.map(row => row.hash)))
}
