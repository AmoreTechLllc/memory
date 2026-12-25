/**
 * Who a mention in a post means: `@user@host` on the fediverse, `@handle.tld` on Bluesky. Each is looked up at its own
 * server and kept only when that server names the account, so a post never links, tells or includes someone else.
 */
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import type User from '../decorater/User'
import { mentionsIn } from '../utils/noteHtml'
import { linkedActor, SOURCES, webfinger, type ProfileSources } from './AccountProfiles'

export const MAX_MENTIONS = 20

export interface MentionedAccount {
  /** As written in the text, "@bob@example.org". */
  name: string
  /** The account's fediverse address, when it has one. */
  uri: string | null
  /** Its Bluesky DID, when that is known. */
  did: string | null
}

/** The page a mention links to: the account on the fediverse, or its Bluesky profile when it is only there. */
export const mentionHref = (account: MentionedAccount): string => account.uri ?? `https://bsky.app/profile/${account.did}`

const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/

/** Accounts of this app by DID: their own server already says that both identities are one. */
async function localWebIds(dids: string[]): Promise<Map<string, string>> {
  if (!dids.length) return new Map()
  const rows = await db.select({ did: users.atprotoDid, webId: users.webId }).from(users).where(inArray(users.atprotoDid, dids))
  return new Map(rows.flatMap(row => row.did ? [[row.did, row.webId] as const] : []))
}

/** An account of the person's own provider that uses Memory, which needs no look-up over the network. */
async function neighbour(name: string, user: User): Promise<string | null> {
  const webId = `${user.endpoint.replace(/\/$/, '')}/${name.toLowerCase()}`
  const [row] = await db.select({ webId: users.webId }).from(users).where(eq(users.webId, webId)).limit(1)
  return row?.webId ?? null
}

export interface MentionLookup {
  found: MentionedAccount[]
  /** Mentions no server answered for, as written. */
  unknown: string[]
}

export async function lookUpMentions(
  text: string,
  user: User,
  sources: ProfileSources = SOURCES,
  webIdsOf: typeof localWebIds = localWebIds,
): Promise<MentionLookup> {
  const names = mentionsIn(text).slice(0, MAX_MENTIONS)
  const home = new URL(user.getWebId()).host.toLowerCase()
  const looked = await Promise.all(names.map(async (name): Promise<MentionedAccount | null> => {
    const [account, host] = name.slice(1).split('@')
    try {
      if (host) {
        const uri = (host.toLowerCase() === home ? await neighbour(account, user) : null) ?? await webfinger(account, host, sources)
        return uri ? { name, uri, did: null } : null
      }
      const view = await sources.blueskyProfile(account)
      const did = typeof view?.did === 'string' && DID.test(view.did) ? view.did : null
      // The answer has to be for the handle that was typed: a DID or an old name isn't it.
      if (!did || String(view?.handle ?? '').toLowerCase() !== account.toLowerCase()) return null
      const uri = (await webIdsOf([did])).get(did) ?? (await linkedActor(did, sources))?.uri ?? null
      return { name, uri, did }
    } catch (error) {
      console.warn('[mentions] look-up failed', { host: host ?? null, error: error instanceof Error ? error.message : String(error) })
      return null
    }
  }))
  return {
    found: looked.filter((account): account is MentionedAccount => account !== null),
    unknown: names.filter((_, index) => looked[index] === null),
  }
}
