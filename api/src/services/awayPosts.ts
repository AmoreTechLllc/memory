/**
 * "While you were away": the posts of the people someone follows from the hours they weren't looking, taken evenly
 * from across those hours.
 *
 * A feed that is newest first shows a returning reader the last hour or two, which is whoever is awake when they are.
 * People who post while the reader sleeps, on another continent above all, are at the bottom of a night's posts and
 * seldom reached. Here the time away is cut into equal parts and each part gives as many posts as any other, so an
 * hour in which few people wrote counts as much as a busy one.
 */

const HOUR_MS = 60 * 60 * 1000

/** No further back than a day: the day's rhythm has come round once, and older posts are for the feed itself. */
export const AWAY_MAX_MS = 24 * HOUR_MS
/** Away for less than this, the feed itself still shows what was missed. */
export const AWAY_MIN_MS = HOUR_MS
/** The parts the time away is cut into: four hours each for a whole day. */
export const AWAY_PARTS = 6
/** From one person, so that someone who posted all night is not the whole of it. */
export const AWAY_PER_AUTHOR = 2

export interface AwayPart {
  /** Posts after this moment. */
  from: Date
  /** Up to and with this moment. */
  to: Date
}

/**
 * The time someone was away as equal parts, newest first. Null when there is nothing to show for it: a moment that
 * can't be read or hasn't come yet, or an absence too short to have missed anything.
 */
export function awayParts(lastSeen: string | Date | null | undefined, now: Date = new Date()): AwayPart[] | null {
  const seen = lastSeen instanceof Date ? lastSeen.getTime() : typeof lastSeen === 'string' ? Date.parse(lastSeen) : NaN
  const end = now.getTime()
  if (!Number.isFinite(seen) || !Number.isFinite(end) || seen >= end) return null
  const start = Math.max(seen, end - AWAY_MAX_MS)
  if (end - start < AWAY_MIN_MS) return null
  const width = (end - start) / AWAY_PARTS
  return Array.from({ length: AWAY_PARTS }, (_, index) => ({
    from: new Date(Math.round(end - (index + 1) * width)),
    to: new Date(Math.round(end - index * width)),
  }))
}

interface Spreadable {
  id: number
  authorWebId: string
  createdAt: Date | null
  feedSortAt?: Date | null
}

const timeOf = (row: Spreadable): number => (row.feedSortAt ?? row.createdAt)?.getTime() ?? NaN

/**
 * At most `limit` of these posts, each part of the time away giving one in turn, its newest first, until the limit is
 * reached or nothing is left. Nobody has more than `perAuthor` of them. The answer is newest first.
 *
 * The same posts always give the same answer: nothing here is drawn by chance, so a page read twice doesn't change.
 */
export function spreadAcross<T extends Spreadable>(rows: readonly T[], parts: readonly AwayPart[], limit: number, perAuthor: number = AWAY_PER_AUTHOR): T[] {
  if (limit <= 0 || parts.length === 0) return []
  const newestFirst = (a: T, b: T) => timeOf(b) - timeOf(a) || b.id - a.id
  const queues = parts.map(part => rows
    .filter((row) => { const at = timeOf(row); return at > part.from.getTime() && at <= part.to.getTime() })
    .sort(newestFirst))
  const taken: T[] = []
  const byAuthor = new Map<string, number>()
  for (let left = true; left && taken.length < limit;) {
    left = false
    for (const queue of queues) {
      while (queue.length && taken.length < limit) {
        const row = queue.shift()!
        const author = row.authorWebId.toLowerCase()
        const count = byAuthor.get(author) ?? 0
        if (count >= perAuthor) continue
        byAuthor.set(author, count + 1)
        taken.push(row)
        left = true
        break
      }
    }
  }
  return taken.sort(newestFirst)
}
