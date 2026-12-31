/**
 * Lists of people made in Paper, by their address on their maker's Pod: <provider>/<name>/data/people-lists/<id>.
 * Its maker reads one through the Pod's own API; anyone else only gets what the Pod shows to everyone, so a private
 * list is never read for others.
 */
import type User from '../decorater/User'
import { getOwnList, providerOrigin, ProviderAccountError } from './ProviderAccount'
import { readTextCapped } from '../utils/readJsonBodyCapped'

const PAPER_LIST = /^(https?:\/\/[^/]+)(\/[^?#]{1,300})\/data\/people-lists\/([A-Za-z0-9_-]{1,128})$/
const TIMEOUT_MS = 10_000
const MAX_BYTES = 1_000_000

export interface PaperList {
  uri: string
  /** The maker's actor URI. */
  owner: string
  name: string
  description: string | null
  isPublic: boolean
  members: string[]
}

/** Whose list an address is and its id; null for anything that isn't a list of the provider the reader's Pod is on. */
export function paperListAt(user: User, uri: string): { owner: string, id: string } | null {
  const found = PAPER_LIST.exec(uri)
  if (!found || !user.endpoint || found[1] !== providerOrigin(user.endpoint)) return null
  return { owner: `${found[1]}${found[2]}`, id: found[3]! }
}

const isMine = (user: User, owner: string) => Boolean(user.token && user.webId && user.webId === owner)

/** What the Pod shows of a list to everyone; null when that is nothing. Throws when it can't be asked. */
async function publicList(uri: string, owner: string): Promise<PaperList | null> {
  const response = await fetch(uri, { headers: { accept: 'application/ld+json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
  if ([401, 403, 404, 410].includes(response.status)) return null
  const text = response.ok ? await readTextCapped(response, MAX_BYTES) : null
  if (text === null) throw new Error(`a list was not read: HTTP ${response.status}`)
  const { type, name, summary, attributedTo, items, atprotoMembers } = JSON.parse(text)
  if (type !== 'Collection' || attributedTo !== owner || typeof name !== 'string') return null
  const members = [items, atprotoMembers].flat().filter((value): value is string => typeof value === 'string' && /^(https?:\/\/|did:)/.test(value))
  return { uri, owner, name, description: typeof summary === 'string' ? summary : null, isPublic: true, members }
}

/** A list as this reader may see it; null when there is none for them. `asOthers`: as anyone else would. */
export async function readPaperList(user: User, uri: string, asOthers = false): Promise<PaperList | null> {
  const at = paperListAt(user, uri)
  if (!at) return null
  if (asOthers || !isMine(user, at.owner)) return publicList(uri, at.owner)
  try {
    const { name, description, isPublic, people } = await getOwnList(user, at.id)
    return { uri, owner: at.owner, name, description, isPublic, members: people.map(({ value }) => value) }
  } catch (error) {
    if (error instanceof ProviderAccountError && error.status === 404) return null
    throw error
  }
}

/** Whether a list of the reader's own is for nobody else to see. */
export const isPrivateList = async (user: User, uri: string) =>
  paperListAt(user, uri) !== null && await readPaperList(user, uri, true) === null
