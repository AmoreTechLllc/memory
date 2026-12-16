// Writes the user's own Bluesky records (likes, reposts, replies) through ActivityPods,
// which signs them into the user's repo. Subjects are referenced by their stored CID.
import ky, { HTTPError } from 'ky'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { atPosts } from '../db/atBridgeSchema'
import type User from '../decorater/User'

const TIMEOUT_MS = 10_000
const TID_ALPHABET = '234567abcdefghijklmnopqrstuvwxyz'
const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]+$/
const RKEY = /^[a-zA-Z0-9._:~-]{1,512}$/
const NSID = /^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z][a-zA-Z0-9-]*)+$/

export type StrongRef = { uri: string, cid: string }
export type AtRecordUri = { did: string, collection: string, rkey: string }

let lastTidMicros = 0

// A record key in AT "TID" form: 53 bits of microseconds and a 10-bit clock id, base32-sortable.
export function newTid(now = Date.now()): string {
  lastTidMicros = Math.max(now * 1000, lastTidMicros + 1)
  let value = (BigInt(lastTidMicros) << 10n) | BigInt(Math.floor(Math.random() * 1024))
  let tid = ''
  for (let i = 0; i < 13; i += 1) {
    tid = TID_ALPHABET[Number(value & 31n)] + tid
    value >>= 5n
  }
  return tid
}

export function parseAtRecordUri(value: unknown): AtRecordUri | null {
  if (typeof value !== 'string' || !value.startsWith('at://')) return null
  const [did, collection, rkey, ...rest] = value.slice('at://'.length).split('/')
  if (rest.length || !did || !collection || !rkey) return null
  if (!DID.test(did) || !NSID.test(collection) || !RKEY.test(rkey)) return null
  return { did, collection, rkey }
}

// The URI of a record this user owns in the given collection, or undefined for anything else.
export function ownRecordUri(value: unknown, did: string, collection: string): string | undefined {
  const parsed = parseAtRecordUri(value)
  if (!parsed || parsed.did !== did || parsed.collection !== collection) return
  return `at://${did}/${collection}/${parsed.rkey}`
}

// A strong reference to an ingested Bluesky post, or null when its CID is not known.
export async function postRef(atUri: string): Promise<(StrongRef & { replyRootUri: string | null }) | null> {
  if (!parseAtRecordUri(atUri)) return null
  const [row] = await db
    .select({ cid: atPosts.cid, replyRootUri: atPosts.replyRootUri })
    .from(atPosts)
    .where(eq(atPosts.atUri, atUri))
    .limit(1)
  return row?.cid ? { uri: atUri, cid: row.cid, replyRootUri: row.replyRootUri } : null
}

function recordUrl(user: User, record: AtRecordUri): string {
  const base = user.endpoint.replace(/\/$/, '')
  return `${base}/atproto/record/${encodeURIComponent(record.did)}/${record.collection}/${encodeURIComponent(record.rkey)}`
}

// Creates the record under the caller-chosen key, so a retry can never add a second copy.
export async function createAtRecord(user: User, target: AtRecordUri, record: Record<string, unknown>): Promise<StrongRef> {
  const response = await ky.post(recordUrl(user, target), {
    headers: { Authorization: `Bearer ${user.token}` },
    json: { record },
    timeout: TIMEOUT_MS,
    retry: 0,
    redirect: 'error',
  }).json<{ uri?: unknown, cid?: unknown }>()
  const uri = `at://${target.did}/${target.collection}/${target.rkey}`
  if (response.uri !== uri || typeof response.cid !== 'string' || !response.cid) {
    throw new Error('ActivityPods did not confirm the record')
  }
  return { uri, cid: response.cid }
}

// Deletes the record; one that no longer exists counts as deleted.
export async function deleteAtRecord(user: User, target: AtRecordUri): Promise<void> {
  try {
    await ky.delete(recordUrl(user, target), {
      headers: { Authorization: `Bearer ${user.token}` },
      timeout: TIMEOUT_MS,
      retry: 0,
      redirect: 'error',
    })
  } catch (error) {
    if (error instanceof HTTPError && error.response.status === 404) return
    throw error
  }
}

// Bluesky limits post text to 300 graphemes.
export function graphemeCount(text: string): number {
  return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length
}
