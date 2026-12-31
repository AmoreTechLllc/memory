/**
 * Who says that a Bluesky account is who it claims to be: Bluesky itself, or an organization Bluesky trusts to say so
 * (https://docs.bsky.app/docs/advanced-guides/verification). The AppView says which of these still hold; one made for an
 * earlier name or handle doesn't. The fediverse has nothing like it: there, links are checked one by one (profileLinks).
 */
import { BlueskyAppViewClient } from './BlueskyAppViewClient'

export interface Verifier {
  did: string
  /** Null when it couldn't be looked up. */
  name: string | null
  /** An organization Bluesky trusts to verify others; false for Bluesky itself. */
  trusted: boolean
  at: string | null
}

type Json = Record<string, unknown>
export type NamesOf = (dids: string[]) => Promise<Map<string, string>>

const BLUESKY = 'did:plc:z72i7hdynmk6r22z27h6tvur'
const MAX_VERIFIERS = 10
const NAME_MS = 24 * 60 * 60_000

const names = new Map<string, { name: string, until: number }>()
const appView = BlueskyAppViewClient.fromEnv()

/** Bluesky's trusted verifiers, or Bluesky itself, checked who this is. */
export function isVerified(view: Json): boolean {
  const verification = view.verification as Json | null | undefined
  return verification?.verifiedStatus === 'valid' || verification?.trustedVerifierStatus === 'valid'
}

/** There are few verifiers, and they rarely change their names. */
async function namesFromAppView(dids: string[]): Promise<Map<string, string>> {
  const now = Date.now()
  const open = dids.filter(did => (names.get(did)?.until ?? 0) <= now)
  if (open.length) {
    for (const { did, displayName, handle } of await appView.getProfiles(open)) names.set(did, { name: (displayName?.trim() || handle).slice(0, 100), until: now + NAME_MS })
  }
  return new Map(dids.flatMap(did => (names.has(did) ? [[did, names.get(did)!.name] as const] : [])))
}

/** Who verified this account, Bluesky first and then the earliest; null when it isn't verified. Empty for one that is trusted to verify others and that nobody else verified. */
export async function verifiedBy(view: Json | null, namesOf: NamesOf = namesFromAppView): Promise<Verifier[] | null> {
  if (!view || !isVerified(view)) return null
  const said = (view.verification as Json).verifications
  const found = new Map<string, string | null>()
  for (const one of (Array.isArray(said) ? said : []) as Array<Json | null>) {
    if (one?.isValid !== true || typeof one.issuer !== 'string' || !one.issuer.startsWith('did:') || found.has(one.issuer)) continue
    const at = typeof one.createdAt === 'string' ? Date.parse(one.createdAt) : NaN
    found.set(one.issuer, at > 0 && at <= Date.now() ? new Date(at).toISOString() : null)
    if (found.size === MAX_VERIFIERS) break
  }
  const others = [...found.keys()].filter(did => did !== BLUESKY)
  const known = others.length ? await namesOf(others).catch(() => new Map<string, string>()) : new Map<string, string>()
  return [...found]
    .map(([did, at]) => ({ did, name: did === BLUESKY ? 'Bluesky' : known.get(did) ?? null, trusted: did !== BLUESKY, at }))
    .sort((a, b) => Number(a.trusted) - Number(b.trusted) || (a.at ?? '~').localeCompare(b.at ?? '~'))
}
