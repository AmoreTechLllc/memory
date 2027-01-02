/**
 * Every labeler on ATProto that Bluesky knows, to explore and search. Nothing in Bluesky lists them, but the relay can
 * name every repo that holds a labeler record, and the AppView describes them. Public, and the same for every viewer
 * but for adult labels.
 */
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { SENSITIVE_SELF_LABELS } from './contentSafety'
import { profileOf, type LabelerProfile } from './labelerProfiles'

const RELAY = 'https://bsky.network/xrpc/com.atproto.sync.listReposByCollection'
const DID = /^did:(plc:[a-z2-7]{24}|web:[a-zA-Z0-9.%-]{1,253})$/
/** Labels Bluesky's own moderation puts on accounts that shouldn't be recommended to anyone. */
const NOT_RECOMMENDED = new Set(['!hide', '!takedown', '!suspend', '!warn', 'spam', 'scam', 'impersonation', 'misleading', 'security', 'threat', 'intolerant'])

const FRESH_MS = 6 * 60 * 60_000
const RETRY_MS = 60_000
const WAIT_MS = 10_000
const MAX_LABELERS = 5_000
const MAX_LABELS = 1_000
const MAX_LOCALES = 5
const BATCH = 20
const AT_ONCE = 4
/** How many label names come with each labeler. */
const SHOWN_LABELS = 6

type LabelName = { adultOnly: boolean, names: { lang: string, name: string }[] }
type Labeler = { did: string, profile: LabelerProfile, likes: number, adult: boolean, labels: LabelName[], about: string, named: string }

export type DirectoryEntry = { did: string, profile: LabelerProfile, likeCount: number, labelCount: number, labels: string[] }
export type DirectoryPage = { items: DirectoryEntry[], total: number, cursor: string | null }

/** One spelling for what is searched and what is asked: no case, accents or width. */
export const plain = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
/**
 * Whether a searched word is in a text, at the start of one of its words: "ai" is not in "fair". Scripts that don't put
 * spaces between words are searched anywhere.
 */
export function startsWord(text: string, word: string): boolean {
  if (/[^\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Common}]/u.test(word)) return text.includes(word)
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1])) return true
  }
  return false
}
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const objects = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : [])
const label = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 100) : '')

/** One labeler as the AppView describes it; null for one that labels nothing or shouldn't be recommended. */
export function labelerOf(view: unknown): Labeler | null {
  if (!isObject(view) || !isObject(view.creator) || !isObject(view.policies)) return null
  const { creator, policies } = view
  if (typeof creator.did !== 'string' || !DID.test(creator.did) || typeof creator.handle !== 'string') return null
  const marks = [...objects(creator.labels), ...objects(view.labels)].flatMap(mark => (typeof mark.val === 'string' && mark.neg !== true ? [mark.val] : []))
  if (marks.some(mark => NOT_RECOMMENDED.has(mark))) return null

  const defined = new Map<string, LabelName>()
  for (const definition of objects(policies.labelValueDefinitions).slice(0, MAX_LABELS)) {
    const id = label(definition.identifier)
    if (!id) continue
    const names = objects(definition.locales).slice(0, MAX_LOCALES).flatMap(({ lang, name }) => (label(name) ? [{ lang: label(lang).toLowerCase(), name: label(name) }] : []))
    defined.set(id, { adultOnly: definition.adultOnly === true, names: names.length ? names : [{ lang: '', name: id }] })
  }
  // Values it uses without describing them, such as Bluesky's global ones. "!hide" and the like are orders, not names.
  for (const value of Array.isArray(policies.labelValues) ? policies.labelValues.slice(0, MAX_LABELS) : []) {
    const id = label(value)
    if (id && !id.startsWith('!') && !defined.has(id)) defined.set(id, { adultOnly: id === 'porn' || id === 'sexual', names: [{ lang: '', name: id }] })
  }
  if (!defined.size) return null

  const profile = profileOf({
    did: creator.did,
    handle: creator.handle,
    displayName: typeof creator.displayName === 'string' ? creator.displayName : undefined,
    description: typeof creator.description === 'string' ? creator.description : undefined,
    avatar: typeof creator.avatar === 'string' ? creator.avatar : undefined,
  })
  const labels = [...defined.values()]
  return {
    did: creator.did,
    profile,
    likes: typeof view.likeCount === 'number' && Number.isSafeInteger(view.likeCount) && view.likeCount > 0 ? view.likeCount : 0,
    adult: labels.every(({ adultOnly }) => adultOnly) || marks.some(mark => SENSITIVE_SELF_LABELS.has(mark)),
    labels,
    named: plain(`${profile.name ?? ''} ${profile.handle ?? ''}`),
    about: plain(profile.description ?? ''),
  }
}

/** The name of a label in the viewer's language, else in English, else the first it has. */
function nameIn({ names }: LabelName, locale: string): string {
  return (names.find(({ lang }) => lang.split('-')[0] === locale) ?? names.find(({ lang }) => lang.split('-')[0] === 'en') ?? names[0]).name
}

/** Repos that hold a labeler record, as the relay lists them. */
export const readLabelerDids = (fetchImpl: typeof fetch = fetch) => readReposWith('app.bsky.labeler.service', MAX_LABELERS, fetchImpl)

/** Repos that hold a record of this kind, as the relay lists them. */
export async function readReposWith(collection: string, most: number, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const dids = new Set<string>()
  let cursor = ''
  for (let page = 0; page < 10 && dids.size < most; page += 1) {
    const params = new URLSearchParams({ collection, limit: '1000', ...(cursor ? { cursor } : {}) })
    const response = await fetchImpl(`${RELAY}?${params}`, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`The relay answered ${response.status}`)
    const body: unknown = await response.json()
    if (!isObject(body) || !Array.isArray(body.repos)) throw new Error('The relay gave no repos')
    for (const { did } of objects(body.repos)) if (typeof did === 'string' && DID.test(did)) dids.add(did)
    if (typeof body.cursor !== 'string' || !body.cursor || body.cursor === cursor) break
    cursor = body.cursor
  }
  return [...dids].slice(0, most)
}

export function createLabelerDirectory(
  readDids: () => Promise<string[]>,
  readServices: (dids: string[]) => Promise<unknown[]>,
  now: () => number = Date.now,
) {
  let kept: { labelers: Map<string, Labeler>, ranked: Labeler[] } | null = null
  let until = 0
  let reading: Promise<void> | null = null

  const read = async () => {
    const dids = await readDids()
    const batches = Array.from({ length: Math.ceil(dids.length / BATCH) }, (_, i) => dids.slice(i * BATCH, (i + 1) * BATCH))
    const found = new Map<string, Labeler>()
    let failed = 0
    const work = async () => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        try {
          for (const view of await readServices(batch)) {
            const labeler = labelerOf(view)
            if (labeler && batch.includes(labeler.did)) found.set(labeler.did, labeler)
          }
        } catch {
          // What was known of these stays; the others are still worth showing.
          failed += 1
          for (const did of batch) {
            const before = kept?.labelers.get(did)
            if (before) found.set(did, before)
          }
        }
      }
    }
    await Promise.all(Array.from({ length: AT_ONCE }, work))
    if (!found.size) throw new Error('No labelers could be read')
    kept = { labelers: found, ranked: [...found.values()].sort((a, b) => b.likes - a.likes || a.did.localeCompare(b.did)) }
    until = now() + (failed ? RETRY_MS * 10 : FRESH_MS)
  }

  /** A page of the directory, most liked first; null when it couldn't be read yet. */
  return async (
    { search = '', adult, locale, offset = 0, limit = 30 }: { search?: string, adult: boolean, locale: string, offset?: number, limit?: number },
    waitMs = WAIT_MS,
  ): Promise<DirectoryPage | null> => {
    if (!reading && until <= now()) {
      reading = read()
        .catch(error => {
          until = now() + RETRY_MS
          console.warn('[Labelers] The directory could not be read:', error instanceof Error ? error.message : error)
        })
        .finally(() => { reading = null })
    }
    // An old directory is shown while it is read again.
    if (!kept && reading) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([reading, new Promise(resolve => { timer = setTimeout(resolve, waitMs) })])
      clearTimeout(timer)
    }
    if (!kept) return null

    const words = plain(search).split(/\s+/).map(word => word.replace(/^[@#]+/, '')).filter(Boolean).slice(0, 8)
    const hit = (text: string) => words.some(word => startsWord(text, word))
    const matches: { labeler: Labeler, labels: LabelName[], rank: number }[] = []
    for (const labeler of kept.ranked) {
      if (labeler.adult && !adult) continue
      const labels = adult ? labeler.labels : labeler.labels.filter(({ adultOnly }) => !adultOnly)
      if (!words.length) {
        matches.push({ labeler, labels, rank: 0 })
        continue
      }
      const byName = words.every(word => startsWord(labeler.named, word))
      const hits = labels.filter(({ names }) => names.some(({ name }) => hit(plain(name))))
      const text = [labeler.named, labeler.about, ...hits.flatMap(({ names }) => names.map(({ name }) => plain(name)))].join('\n')
      if (!byName && !words.every(word => startsWord(text, word))) continue
      // The labels that were searched for are the ones shown.
      matches.push({ labeler, labels: [...hits, ...labels.filter(one => !hits.includes(one))], rank: byName ? 0 : hits.length ? 1 : 2 })
    }
    matches.sort((a, b) => a.rank - b.rank)
    const end = offset + limit
    return {
      items: matches.slice(offset, end).map(({ labeler, labels }) => ({
        did: labeler.did,
        profile: labeler.profile,
        likeCount: labeler.likes,
        labelCount: labels.length,
        labels: [...new Set(labels.slice(0, SHOWN_LABELS * 2).map(one => nameIn(one, locale)))].slice(0, SHOWN_LABELS),
      })),
      total: matches.length,
      cursor: end < matches.length ? String(end) : null,
    }
  }
}

const appView = new BlueskyAppViewClient({ requestTimeoutMs: 8_000 })
export const labelerDirectory = createLabelerDirectory(readLabelerDids, dids => appView.getLabelers(dids))
