/**
 * Encrypted Chat: what Memory reads from other servers for it. A device adds someone to an MLS group with one of
 * their KeyPackages, which their server publishes in a public `keyPackages` collection on their actor (the W3C
 * SocialCG "MLS in ActivityPub" spec, as Bonfire and Emissary serve it). Memory fetches that collection with the
 * same guarded fetch it reads profiles with (no private addresses, capped size), and passes on only KeyPackages
 * that are well formed and belong to that actor. The device checks the KeyPackage itself (its signature and
 * credential) before it uses one.
 */
import { SOURCES, type ProfileSources } from './AccountProfiles'
import { isPublicHttpUrl } from '../utils/urlGuards'

type Json = Record<string, unknown>

const ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"'
const MLS_NS = 'https://purl.archive.org/socialweb/mls#'
// A KeyPackage is at most 16 KiB (the Pod's limit); its base64 is at most this long.
const MAX_KEY_PACKAGE_CHARS = Math.ceil((16 * 1024) / 3) * 4
const MAX_KEY_PACKAGES = 10
const MAX_FETCHES = 12
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

export interface RemoteKeyPackage {
  id: string
  content: string
  ciphersuite: string | null
  published: string | null
}

const idOf = (v: unknown): string | null =>
  typeof v === 'string' ? v : v && typeof v === 'object' ? (typeof (v as Json).id === 'string' ? (v as Json).id as string : null) : null

const typesOf = (v: Json): string[] => {
  const raw = v.type ?? v['@type']
  return (Array.isArray(raw) ? raw : [raw]).filter((t): t is string => typeof t === 'string')
}

function onHost(uri: string | null, host: string): uri is string {
  if (!uri || !isPublicHttpUrl(uri)) return false
  try {
    return new URL(uri).host === host
  } catch {
    return false
  }
}

/** One KeyPackage as the spec describes it, the actor's own, or null. */
export function keyPackageOf(raw: unknown, actorUri: string): RemoteKeyPackage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const doc = raw as Json
  const types = typesOf(doc)
  if (!types.some(t => t === 'KeyPackage' || t === 'mls:KeyPackage' || t === `${MLS_NS}KeyPackage`)) return null
  const id = idOf(doc)
  if (!id || !isPublicHttpUrl(id)) return null
  if (idOf(doc.attributedTo) !== actorUri) return null
  if (doc.mediaType !== 'message/mls') return null
  if ((doc.encoding ?? 'base64') !== 'base64') return null
  const content = typeof doc.content === 'string' ? doc.content : ''
  if (!content || content.length > MAX_KEY_PACKAGE_CHARS || content.length % 4 !== 0 || !BASE64.test(content)) return null
  return {
    id,
    content,
    ciphersuite: typeof doc.ciphersuite === 'string' ? doc.ciphersuite.slice(0, 200) : null,
    published: typeof doc.published === 'string' ? doc.published.slice(0, 40) : null,
  }
}

/**
 * Up to 10 of an actor's KeyPackages, read from their own server. Only the actor's own host is read: a collection,
 * page or item on another host is skipped, so a server can't send Memory elsewhere.
 */
export async function remoteKeyPackages(actorUri: string, sources: ProfileSources = SOURCES): Promise<RemoteKeyPackage[]> {
  if (!isPublicHttpUrl(actorUri)) return []
  let fetches = 0
  const fetchJson = async (uri: string) => (fetches++ < MAX_FETCHES ? sources.fetchJson(uri, ACCEPT) : null)
  const actor = await fetchJson(actorUri)
  if (!actor || actor.id !== actorUri) return []
  const host = new URL(actorUri).host
  const ref = actor.keyPackages ?? actor['mls:keyPackages'] ?? actor[`${MLS_NS}keyPackages`]
  const collectionUri = idOf(ref)
  if (!onHost(collectionUri, host)) return []
  let page: Json | null = ref && typeof ref === 'object' && ((ref as Json).orderedItems || (ref as Json).items)
    ? ref as Json
    : await fetchJson(collectionUri)
  if (page && !page.orderedItems && !page.items && page.first) {
    const first = page.first
    const firstUri = idOf(first)
    page = first && typeof first === 'object' && ((first as Json).orderedItems || (first as Json).items)
      ? first as Json
      : onHost(firstUri, host) ? await fetchJson(firstUri) : null
  }
  const entries = page ? (Array.isArray(page.orderedItems) ? page.orderedItems : Array.isArray(page.items) ? page.items : []) : []
  const found: RemoteKeyPackage[] = []
  for (const entry of entries) {
    if (found.length >= MAX_KEY_PACKAGES) break
    const embedded = entry && typeof entry === 'object' && (entry as Json).content ? entry : null
    const uri = idOf(entry)
    const doc = embedded ?? (onHost(uri, host) ? await fetchJson(uri) : null)
    if (!doc || (!embedded && idOf(doc) !== uri)) continue
    if (!onHost(idOf(doc), host)) continue
    const keyPackage = keyPackageOf(doc, actorUri)
    if (keyPackage) found.push(keyPackage)
  }
  return found
}
