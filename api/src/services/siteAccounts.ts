/**
 * The accounts of websites, from Wikidata: one stored list, so nothing a reader opens ever asks Wikidata.
 *
 * About once a week, one query gives every item with an official website and a Bluesky or Mastodon account. It takes the
 * old list's place only when it looks whole; otherwise the old list stays, and the next try waits.
 *
 * Anyone can edit Wikidata, and a site's items can be about one of its shows or reporters. So the list only says which
 * accounts to look at: one is a site's when its own profile links to the site (services/pageSite.ts).
 */
import { eq, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { siteAccounts } from '../db/atBridgeSchema'
import { readTextCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'
import { FEDI_HANDLE, isDid } from './AccountProfiles'

const ENDPOINT = process.env.WIKIDATA_SPARQL_URL || 'https://query-next.wikidata.org/sparql'
/** An address Wikimedia can write to, which it asks of every client. Without one, Wikidata is never asked. */
const CONTACT = process.env.WIKIDATA_CONTACT?.trim() ?? ''
export const SITE_ACCOUNTS_QUERY = `PREFIX wdt: <http://www.wikidata.org/prop/direct/>
SELECT ?item ?site ?bluesky ?mastodon ?kind WHERE {
  ?item wdt:P856 ?site .
  OPTIONAL { ?item wdt:P12361 ?bluesky }
  OPTIONAL { ?item wdt:P4033 ?mastodon }
  OPTIONAL { ?item wdt:P31 ?kind }
  FILTER(BOUND(?bluesky) || BOUND(?mastodon))
}`

const EVERY_DAYS = 7
/** How often a running server looks whether the list is due. */
const LOOK_EVERY_MS = 6 * 60 * 60 * 1000
const FIRST_LOOK_MS = 60_000
const TIMEOUT_MS = 90_000
const MAX_BYTES = 20_000_000
/** The list had about 14,000 sites in December 2026. */
export const MAX_SITES = 60_000
export const MIN_SITES = 2_000
/** A new list smaller than this part of the old one is taken for a broken answer. */
const MIN_KEPT_PART = 0.7
/** Accounts a site can have in the list, per network, and still be looked at: with more, no single one is taken for the site's. */
export const MAX_LISTED = 5
/** One more than that is kept, which shows that there are too many. */
const MAX_PER_ITEM = MAX_LISTED + 1
const MAX_KINDS = 5
const MAX_ITEMS = 100
const ROWS_PER_INSERT = 1_000

export type SiteAccount = Pick<typeof siteAccounts.$inferSelect, 'item' | 'host' | 'kinds' | 'bluesky' | 'mastodon'>

const HUMAN = 'Q5'
/** A television programme or series, a radio programme, a podcast: these can give their broadcaster's website. */
const SHOWS = new Set(['Q15416', 'Q5398426', 'Q1555508', 'Q24634210'])
const BLUESKY_HANDLE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
const ITEM = /^https?:\/\/www\.wikidata\.org\/entity\/(Q[1-9][0-9]{0,14})$/

/** The host of an address that is a site's front page, without "www."; null for a page inside a site. */
export function frontPageHost(address: string): string | null {
  try {
    const url = new URL(address)
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.port || url.username || !/^\/*$/.test(url.pathname)) return null
    const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
    return host.includes('.') && host.length <= 253 ? host : null
  } catch {
    return null
  }
}

/** CSV as SPARQL endpoints write it (RFC 4180), each row with its line end. Null without the last one, or inside quotes: such an answer was cut off. */
export function parseCsv(text: string): string[][] | null {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let at = 0; at < text.length; at += 1) {
    const c = text[at]!
    if (quoted) {
      if (c !== '"') cell += c
      else if (text[at + 1] === '"') { cell += c; at += 1 } else quoted = false
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(cell); cell = '' } else if (c === '\n') {
      row.push(cell.replace(/\r$/, ''))
      rows.push(row)
      row = []
      cell = ''
    } else cell += c
  }
  return quoted || cell || row.length ? null : rows
}

/** The sites in an answer to the query, an entry per site and item; null when it isn't such an answer. */
export function readSiteAccounts(csv: string): SiteAccount[] | null {
  const [head, ...rows] = parseCsv(csv) ?? []
  if (head?.join() !== 'item,site,bluesky,mastodon,kind' || rows.some(row => row.length !== head.length)) return null
  const found = new Map<string, SiteAccount>()
  const add = (list: string[], value: string | null | undefined, most = MAX_PER_ITEM) => {
    if (value && list.length < most && !list.includes(value)) list.push(value)
  }
  /** Items that can't speak for a site, whatever website they give. */
  const others = new Set<string>()
  for (const [itemUri = '', site = '', bluesky = '', mastodon = '', kindUri = ''] of rows) {
    const item = ITEM.exec(itemUri)?.[1]
    const host = frontPageHost(site)
    if (!item || !host) continue
    const kind = ITEM.exec(kindUri)?.[1]
    if (kind && (kind === HUMAN || SHOWS.has(kind))) others.add(item)
    const key = `${host} ${item}`
    const entry = found.get(key) ?? { item, host, kinds: [], bluesky: [], mastodon: [] }
    found.set(key, entry)
    add(entry.kinds, kind, MAX_KINDS)
    const handle = bluesky.trim().replace(/^@/, '')
    add(entry.bluesky, isDid(handle) ? handle : BLUESKY_HANDLE.test(handle.toLowerCase()) && handle.length <= 253 ? handle.toLowerCase() : null)
    const fediverse = FEDI_HANDLE.exec(mastodon.trim())
    add(entry.mastodon, fediverse && `${fediverse[1]}@${fediverse[2]!.toLowerCase()}`)
  }
  return [...found.values()].filter(({ item, bluesky, mastodon }) => !others.has(item) && (bluesky.length > 0 || mastodon.length > 0))
}

async function askWikidata(): Promise<string | null> {
  const { response } = await secureFetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Accept': 'text/csv', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': `PaperSiteAccounts/1.0 (${CONTACT})` },
    body: new URLSearchParams({ query: SITE_ACCOUNTS_QUERY }).toString(),
    timeoutMs: TIMEOUT_MS,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    maxRedirects: 0,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Wikidata answered ${response.status}`)
  }
  return readTextCapped(response, MAX_BYTES)
}

/**
 * Reads the list again when it is a week old. Of several servers only one asks. Returns the number of entries saved, or
 * null when it wasn't due; throws when the answer can't be used, and the old list stays.
 */
export async function refreshSiteAccounts(ask = askWikidata, force = false): Promise<number | null> {
  return db.transaction(async tx => {
    const { rows: [lock] } = await tx.execute<{ held: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtextextended('site_accounts', 0)) AS held`)
    if (!lock?.held) return null
    const { rows: [old] } = await tx.execute<{ count: number, fresh: boolean | null }>(sql`
      SELECT count(*)::int AS count, max(${siteAccounts.readAt}) > now() - make_interval(days => ${EVERY_DAYS}) AS fresh FROM ${siteAccounts}`)
    if (old?.fresh && !force) return null
    const answer = await ask()
    const entries = answer === null ? null : readSiteAccounts(answer)
    if (!entries) throw new Error('the answer was cut off or not the list')
    const least = Math.max(MIN_SITES, Math.ceil((old?.count ?? 0) * MIN_KEPT_PART))
    if (entries.length < least || entries.length > MAX_SITES) throw new Error(`${entries.length} entries, expected ${least} to ${MAX_SITES}`)
    // DELETE, not TRUNCATE: readers keep seeing the old list until this commits.
    await tx.delete(siteAccounts)
    for (let at = 0; at < entries.length; at += ROWS_PER_INSERT) await tx.insert(siteAccounts).values(entries.slice(at, at + ROWS_PER_INSERT))
    return entries.length
  })
}

/** What the list has for a site, by its host without "www.". */
export async function siteAccountsOf(host: string): Promise<SiteAccount[]> {
  return db.select().from(siteAccounts).where(eq(siteAccounts.host, host)).orderBy(siteAccounts.item).limit(MAX_ITEMS)
}

export function startSiteAccounts(): Timer | null {
  if (!CONTACT) {
    console.info('[site accounts] off: WIKIDATA_CONTACT is not set')
    return null
  }
  const look = async () => {
    try {
      const saved = await refreshSiteAccounts()
      if (saved !== null) console.info('[site accounts] list replaced', { entries: saved })
    } catch (error) {
      console.warn('[site accounts] kept the old list:', error instanceof Error ? error.message : error)
    }
  }
  setTimeout(() => { void look() }, FIRST_LOOK_MS).unref?.()
  const timer = setInterval(() => { void look() }, LOOK_EVERY_MS)
  timer.unref?.()
  return timer
}
