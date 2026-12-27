/**
 * Questions to Wikidata's query service. One at a time and with a pause between them, naming who asks, as Wikimedia
 * wants it; after a refusal it is left alone for a while. Only names from public headlines are ever sent, never who reads.
 */
import { readTextCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'

const ENDPOINT = process.env.WIKIDATA_SPARQL_URL || 'https://query-next.wikidata.org/sparql'
/** An address Wikimedia can write to, which it asks of every client. Without one, Wikidata is never asked. */
const CONTACT = process.env.WIKIDATA_CONTACT?.trim() ?? ''
export const mayAskWikidata = (): boolean => CONTACT !== ''

/** How Paper names itself to Wikimedia's servers. */
export const wikimediaClient = (client: string): string => `${client}/1.0 (${CONTACT})`

export async function askWikidata(client: string, query: string, { timeoutMs, maxBytes }: { timeoutMs: number, maxBytes: number }): Promise<string | null> {
  const { response } = await secureFetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Accept': 'text/csv', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': wikimediaClient(client) },
    body: new URLSearchParams({ query }).toString(),
    timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    maxRedirects: 0,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Wikidata answered ${response.status}`)
  }
  return readTextCapped(response, maxBytes)
}
