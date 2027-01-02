/**
 * As Home opens it asks for several feeds at once, and each needs what the viewer hides, read anew from their Pod so
 * that a block applies at once. Requests of the same moment share one such read instead of each asking the Pod for the
 * same. Nothing is kept once it is read.
 *
 * A change made through Memory ends the sharing before its own answer goes out (services/ownChanges), so whoever asks
 * after it reads anew. One made elsewhere, on the Pod's own pages, can be missed by a read that began up to JOIN_MS before.
 */
const JOIN_MS = 250

type Reading = { account: string, since: number, answer: Promise<unknown> }
const underWay = new Map<string, Reading>()

/** `session` keeps one sign-in's read from another's: each is allowed what its own token is. */
export function readOncePerViewer<T>(account: string, session: string, read: () => Promise<T>, now = Date.now()): Promise<T> {
  const key = `${account}\n${session}`
  const other = underWay.get(key)
  if (other && now - other.since < JOIN_MS) return other.answer as Promise<T>
  const mine: Reading = { account, since: now, answer: read() }
  underWay.set(key, mine)
  const over = () => { if (underWay.get(key) === mine) underWay.delete(key) }
  mine.answer.then(over, over)
  return mine.answer as Promise<T>
}

/** What this account hides has just changed: reads under way may not have it. */
export function forgetViewerReads(account: string): void {
  for (const [key, reading] of underWay) if (reading.account === account) underWay.delete(key)
}
