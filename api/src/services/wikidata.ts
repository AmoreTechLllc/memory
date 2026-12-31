/**
 * Questions to Wikidata's query service, naming who asks, as Wikimedia wants it; after a refusal it is left alone for a
 * while. It is only sent names from public headlines and of verified accounts, and the
 * words people put in the feeds they make, those of private feeds included; never who asks or whose feed it is.
 */
import { readTextCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'

const ENDPOINT = process.env.WIKIDATA_SPARQL_URL || 'https://query-next.wikidata.org/sparql'
/** An address Wikimedia can write to, which it asks of every client. Without one, Wikidata is never asked. */
const CONTACT = process.env.WIKIDATA_CONTACT?.trim() ?? ''
export const mayAskWikidata = (): boolean => CONTACT !== '' && Date.now() >= refusedUntil

/** After a refusal by Wikidata or a Wikipedia, neither is asked anything for this long, questions already waiting included. */
const REFUSED_MS = 30 * 60_000
let refusedUntil = 0
export function noteAnswer(status: number): void {
  if (status === 403 || status === 429) refusedUntil = Date.now() + REFUSED_MS
}
/** Called right before each question. */
export function throwIfRefused(): void {
  if (Date.now() < refusedUntil) throw new Error('Wikimedia refused a question lately')
}

/** How Paper names itself to Wikimedia's servers. */
export const wikimediaClient = (client: string): string => `${client}/1.0 (${CONTACT})`

export async function askWikidata(client: string, query: string, { timeoutMs, maxBytes }: { timeoutMs: number, maxBytes: number }): Promise<string | null> {
  throwIfRefused()
  const { response } = await secureFetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Accept': 'text/csv', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': wikimediaClient(client) },
    body: new URLSearchParams({ query }).toString(),
    timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    maxRedirects: 0,
  })
  noteAnswer(response.status)
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Wikidata answered ${response.status}`)
  }
  return readTextCapped(response, maxBytes)
}
