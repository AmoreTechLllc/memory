/**
 * Finding public lists of people by their words.
 *
 * ATProto lists are public records, but no service searches them. So Memory reads them once and keeps what is needed to
 * find them: the relay names the accounts that have made a list, and the AppView gives each one's lists. That goes slowly
 * and steadily (some 800,000 accounts, about five days), then starts again after two weeks; accounts that make their first
 * list come at the end of the relay's list, which is looked at every hour. Lists made in Paper are put in as soon as their
 * maker makes them public, and taken out as soon as they aren't.
 *
 * Only lists to read, with at least MIN_MEMBERS people, and none whose own words say they are for keeping people away:
 * those would mostly bring together targets. Who is on a list is never kept, and a list that is opened is read anew.
 *
 * PUBLIC_LISTS_MAX: how many ATProto lists are kept at most (default 600,000, some 300 MB); 0 turns the reading off.
 */
import { and, eq, gte, inArray, like, lt, notInArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { publicLists, publicListsRead } from '../db/atBridgeSchema'
import { postWords } from '../db/postText'
import { readTextCapped } from '../utils/readJsonBodyCapped'

const RELAY = 'https://relay1.us-east.bsky.network'
const APP_VIEW = 'https://public.api.bsky.app'
const DEFAULT_MAX = 600_000
export const MIN_MEMBERS = 5
/** Accounts asked for in one step; a step that is cut off is done again. */
const ACCOUNTS = 200
/** Between two requests to the AppView. It takes 10 a second, and Memory asks it other things too. */
const PAUSE_MS = 400
const LEASE_MS = 5 * 60_000
const LOOK_EVERY_MS = 60 * 60_000
const ROUND_MS = 14 * 86_400_000
const TIMEOUT_MS = 20_000
const MAX_BYTES = 5_000_000
/** The AppView gives 100 lists a page. */
const PAGES = 5

export interface PublicList { uri: string, creator: string, name: string, description: string | null, avatar: string | null, members: number, copy?: string | null }

const DID = /^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253})$/
const AWAY = /\b(?:block(?:s|ed|lists?)?|mute(?:s|d|lists?)?|trolls?|spam(?:mers?|bots?)?|scam(?:mers?|s)?|nazis?|morons?|idiots?|assholes?|bigots?|racists?|terfs?|\w*phob(?:es?|ic)|haters?|grifters?|pedos?|shit ?lists?|avoid|do not (?:follow|engage)|dni)\b/i
const HIDDEN = new Set(['!hide', '!takedown', '!suspend', 'spam', 'porn', 'sexual', 'intolerant', 'threat'])

export const maxLists = () => {
  const given = process.env.PUBLIC_LISTS_MAX
  const max = given === undefined || given === '' ? DEFAULT_MAX : Number(given)
  return Number.isInteger(max) && max > 0 ? max : 0
}

const line = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/[\s\u0000-\u001F]+/g, ' ').trim().slice(0, max) : ''
export const labelled = (labels: unknown) => Array.isArray(labels) && labels.some(label => label?.neg !== true && HIDDEN.has(label?.val))
/** Whether a list may be found by strangers, by what it says of itself. */
export const findable = ({ name, description }: Pick<PublicList, 'name' | 'description'>) => !AWAY.test(`${name} ${description ?? ''}`)

/** The lists of an answer of the AppView that can be found. */
export function readLists(creator: string, raw: unknown): PublicList[] {
  return (Array.isArray(raw) ? raw : []).flatMap((given): PublicList[] => {
    const { uri, purpose, listItemCount, avatar, labels } = given ?? {}
    const name = line(given?.name, 200)
    if (typeof uri !== 'string' || !uri.startsWith(`at://${creator}/app.bsky.graph.list/`) || !name) return []
    if (purpose !== 'app.bsky.graph.defs#curatelist' || !(listItemCount >= MIN_MEMBERS) || labelled(labels)) return []
    const list = { uri, creator, name, description: line(given.description, 300) || null, avatar: typeof avatar === 'string' && avatar.startsWith('https://') ? avatar : null, members: Number(listItemCount) }
    return findable(list) ? [list] : []
  })
}

/** An answer, null for one that says there is no such account. Anything else that isn't an answer throws. */
export type Ask = (url: string) => Promise<Record<string, unknown> | null>
const ask: Ask = async (url) => {
  const response = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (response.ok) {
    const text = await readTextCapped(response, MAX_BYTES)
    if (text === null) throw new Error('the answer is too large')
    return JSON.parse(text)
  }
  await response.body?.cancel().catch(() => undefined)
  if (response.status === 400 || response.status === 404) return null
  throw new Error(`HTTP ${response.status}`)
}

async function listsOf(creator: string, get: Ask, pause: () => Promise<unknown>): Promise<PublicList[]> {
  const found: PublicList[] = []
  let cursor: unknown
  for (let page = 0; page < PAGES; page++) {
    if (page) await pause()
    const answer = await get(`${APP_VIEW}/xrpc/app.bsky.graph.getLists?${new URLSearchParams({ actor: creator, limit: '100', ...(typeof cursor === 'string' ? { cursor } : {}) })}`)
    found.push(...readLists(creator, answer?.lists))
    if (typeof answer?.cursor !== 'string' || !answer.cursor || answer.cursor === cursor) break
    cursor = answer.cursor
  }
  return found
}

const NEWER = {
  creator: sql`excluded.creator`, name: sql`excluded.name`, description: sql`excluded.description`,
  avatar: sql`excluded.avatar`, members: sql`excluded.members`, copy: sql`excluded.copy`, readAt: sql`now()`,
}

/** Puts in what these accounts have now, and takes out what they no longer have. `room`: how many lists may be added; those known already are brought up to date either way. */
async function keep(accounts: readonly string[], lists: readonly PublicList[], room: number): Promise<void> {
  let left = Math.max(0, room)
  // Account by account: a statement takes only so many values.
  for (const account of accounts) {
    const its = lists.filter(({ creator }) => creator === account)
    const uris = its.map(({ uri }) => uri)
    left -= await db.transaction(async (tx) => {
      await tx.delete(publicLists).where(and(eq(publicLists.creator, account), like(publicLists.uri, 'at://%'), ...(uris.length ? [notInArray(publicLists.uri, uris)] : [])))
      if (!uris.length) return 0
      const known = new Set((await tx.select({ uri: publicLists.uri }).from(publicLists).where(inArray(publicLists.uri, uris))).map(({ uri }) => uri))
      const added = its.filter(({ uri }) => !known.has(uri)).slice(0, left)
      const rows = [...its.filter(({ uri }) => known.has(uri)), ...added]
      if (rows.length) await tx.insert(publicLists).values(rows).onConflictDoUpdate({ target: publicLists.uri, set: NEWER })
      return added.length
    })
  }
}

/**
 * Reads the lists of the next accounts. Of several servers only one does. Whether there are more to read now; null when
 * it isn't time, or another server has it.
 */
export async function readSome(get: Ask = ask, pause: () => Promise<unknown> = () => Bun.sleep(PAUSE_MS)): Promise<boolean | null> {
  await db.insert(publicListsRead).values({ id: 1, leasedUntil: new Date(0) }).onConflictDoNothing()
  const lease = new Date(Date.now() + LEASE_MS)
  const [state] = await db.update(publicListsRead).set({ leasedUntil: lease })
    .where(and(eq(publicListsRead.id, 1), lt(publicListsRead.leasedUntil, new Date()))).returning()
  if (!state) return null
  const free = (change: Partial<typeof publicListsRead.$inferInsert> = {}) =>
    db.update(publicListsRead).set({ ...change, leasedUntil: new Date(0) }).where(and(eq(publicListsRead.id, 1), eq(publicListsRead.leasedUntil, lease)))
  try {
    const now = Date.now()
    const again = state.endedAt !== null && now - state.startedAt.getTime() > ROUND_MS
    if (state.endedAt && !again && now - state.endedAt.getTime() < LOOK_EVERY_MS) { await free(); return null }
    const from = again ? null : state.cursor
    const page = await get(`${process.env.PUBLIC_LISTS_RELAY || RELAY}/xrpc/com.atproto.sync.listReposByCollection?${new URLSearchParams({ collection: 'app.bsky.graph.list', limit: String(ACCOUNTS), ...(from ? { cursor: from } : {}) })}`)
    if (!Array.isArray(page?.repos)) throw new Error('the relay named no accounts')
    const accounts = [...new Set((page.repos as { did?: unknown }[]).flatMap(({ did }) => typeof did === 'string' && DID.test(did) ? [did] : []))]
    const lists: PublicList[] = []
    const read: string[] = []
    let failures = 0
    for (const account of accounts) {
      await pause()
      try {
        lists.push(...await listsOf(account, get, pause))
        read.push(account)
      } catch (error) {
        // One that can't be read now keeps what is known of it, but a service that is away must not be skipped over.
        if (++failures > 5) throw error
      }
    }
    await keep(read, lists, maxLists() - await db.$count(publicLists, like(publicLists.uri, 'at://%')))
    const next = typeof page.cursor === 'string' && page.cursor ? page.cursor : null
    // At the end the place is kept: accounts that make their first list later come after it.
    await free({ cursor: next ?? from, endedAt: next ? null : new Date(), ...(again ? { startedAt: new Date(now) } : {}) })
    return next !== null
  } catch (error) {
    await free().catch(() => undefined)
    throw error
  }
}

export function startPublicLists(): void {
  if (!maxLists()) {
    console.info('[public lists] off: PUBLIC_LISTS_MAX is 0')
    return
  }
  const later = (ms: number) => { setTimeout(() => { void go() }, ms).unref?.() }
  const go = async () => {
    try {
      later(await readSome() ? 1_000 : 10 * 60_000)
    } catch (error) {
      console.warn('[public lists] reading goes on later:', error instanceof Error ? error.message : error)
      later(5 * 60_000)
    }
  }
  later(90_000)
}

/**
 * The public lists an account made in Paper, as they are now. With `only`, what is known of its others stays. One that goes
 * takes its copy on ATProto with it, which may have been read already: `copy` is where that was, if the caller knows.
 * Returns the copies that are gone.
 */
export async function keepOwnLists(creator: string, lists: readonly PublicList[], only?: string, copy?: string | null): Promise<string[]> {
  const open = lists.filter(findable)
  const uris = open.map(({ uri }) => uri)
  return db.transaction(async (tx) => {
    const removed = await tx.delete(publicLists).where(and(eq(publicLists.creator, creator), like(publicLists.uri, 'http%'),
      ...(only ? [eq(publicLists.uri, only)] : []), ...(uris.length ? [notInArray(publicLists.uri, uris)] : []))).returning({ copy: publicLists.copy })
    const copies = [...new Set([...removed.map(row => row.copy), ...(only && !uris.includes(only) ? [copy] : [])])].filter(uri => typeof uri === 'string')
    if (copies.length) await tx.delete(publicLists).where(inArray(publicLists.uri, copies))
    if (open.length) await tx.insert(publicLists).values([...open]).onConflictDoUpdate({ target: publicLists.uri, set: NEWER })
    return copies
  })
}
/** One made in Paper that turned out to be private or gone. */
export const dropPaperList = (creator: string, uri: string) => keepOwnLists(creator, [], uri)

/** Lists whose name or description has all these words (the last one may be cut short), the closest first. */
export async function searchLists(text: string, limit: number): Promise<PublicList[]> {
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu)?.slice(0, 8) ?? []
  if (!words.length) return []
  // Only letters and digits are left of what was typed, so it can't be read as an operator.
  const query = sql`to_tsquery('simple'::regconfig, ${words.map((word, at) => at === words.length - 1 ? `${word}:*` : word).join(' & ')})`
  const { uri, creator, name, description, avatar, members, copy } = publicLists
  return db.select({ uri, creator, name, description, avatar, members, copy }).from(publicLists)
    // Those made in Paper are known here from their first person on, as their copy on ATProto stands for them.
    .where(and(gte(members, MIN_MEMBERS), sql`${postWords(description, name)} @@ ${query} AND NOT EXISTS (SELECT 1 FROM ${publicLists} AS own WHERE own.copy = ${publicLists}.uri)`))
    .orderBy(sql`(lower(${name}) = ${words.join(' ')}) DESC, (to_tsvector('simple'::regconfig, ${name}) @@ ${query}) DESC, least(${members}, 150) DESC, ${uri}`)
    .limit(limit)
}

/** The at:// copy of a public list made in Paper, and the list such a copy is of, as far as they are known here. */
export const copyOf = async (uri: string) => (await db.select({ copy: publicLists.copy }).from(publicLists).where(eq(publicLists.uri, uri)).limit(1))[0]?.copy ?? null
export const originalOf = async (copy: string) => (await db.select({ uri: publicLists.uri }).from(publicLists).where(eq(publicLists.copy, copy)).limit(1))[0]?.uri ?? null
