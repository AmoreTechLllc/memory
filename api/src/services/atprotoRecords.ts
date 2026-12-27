// Writes the user's own Bluesky records (likes, reposts, replies) through ActivityPods,
// which signs them into the user's repo. Subjects are referenced by their stored CID.
import { HTTPError } from 'ky'
import { podKy as ky } from './podRequest'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { atPosts } from '../db/atBridgeSchema'
import type User from '../decorater/User'
import { ownRecordsOfSubject } from './AtprotoRepoReader'
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { missingRightIn, namingMissingRight } from './appRights'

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

const appView = BlueskyAppViewClient.fromEnv()

/** A strong reference to a Bluesky post: as Memory has it, else as the network does. Null when neither knows it. */
export async function postRef(atUri: string, find: typeof appView.getPost = uri => appView.getPost(uri)): Promise<(StrongRef & { replyRootUri: string | null }) | null> {
  if (!parseAtRecordUri(atUri)) return null
  const [row] = await db
    .select({ cid: atPosts.cid, replyRootUri: atPosts.replyRootUri })
    .from(atPosts)
    .where(eq(atPosts.atUri, atUri))
    .limit(1)
  return row?.cid ? { uri: atUri, cid: row.cid, replyRootUri: row.replyRootUri } : find(atUri)
}

// The Pod's route for an app writing the signed-in account's own ATProto records
// (activity-pods: services/app-atproto-records-api.service.mts). The Pod writes to the account's
// own repo, whatever DID the app names, so the answer is checked against the URI expected here.
function recordsUrl(user: User, action: 'create' | 'update' | 'delete'): string {
  const base = user.endpoint.replace(/\/$/, '')
  return `${base}/api/atproto/records${action === 'create' ? '' : `/${action}`}`
}

// Creates the record under the caller-chosen key, so a retry can never add a second copy.
export const createAtRecord = (user: User, target: AtRecordUri, record: Record<string, unknown>) => writeAtRecord(user, 'create', target, record)

/** Puts the record in place of the one there. Only a post can be changed; the Pod answers 404 RecordNotFound when it is gone. */
export const updateAtRecord = (user: User, target: AtRecordUri, record: Record<string, unknown>) => writeAtRecord(user, 'update', target, record)

async function writeAtRecord(user: User, action: 'create' | 'update', target: AtRecordUri, record: Record<string, unknown>): Promise<StrongRef> {
  const response = await namingMissingRight(() => ky.post(recordsUrl(user, action), {
    headers: { Authorization: `Bearer ${user.token}` },
    json: { collection: target.collection, rkey: target.rkey, record: { ...record, $type: target.collection } },
    timeout: TIMEOUT_MS,
    retry: 0,
    redirect: 'error',
  }).json<{ uri?: unknown, cid?: unknown }>())
  const uri = `at://${target.did}/${target.collection}/${target.rkey}`
  if (response.uri !== uri || typeof response.cid !== 'string' || !response.cid) {
    throw new Error('ActivityPods did not confirm the record')
  }
  return { uri, cid: response.cid }
}

// Deletes the record. A record already gone (the repo's 404 RecordNotFound, passed on by the Pod)
// counts as deleted, and answers false; any other refusal, such as the Pod's 404 for an account with
// no ATProto identity, is an error.
export async function deleteAtRecord(user: User, target: AtRecordUri): Promise<boolean> {
  try {
    await ky.post(recordsUrl(user, 'delete'), {
      headers: { Authorization: `Bearer ${user.token}` },
      json: { collection: target.collection, rkey: target.rkey },
      timeout: TIMEOUT_MS,
      retry: 0,
      redirect: 'error',
    })
    return true
  } catch (error) {
    if (error instanceof HTTPError && error.response.status === 404 && await errorName(error) === 'RecordNotFound') return false
    throw await missingRightIn(error) ?? error
  }
}

async function errorName(error: HTTPError): Promise<unknown> {
  return (await error.response.clone().json().catch(() => null) as { error?: unknown } | null)?.error
}

export type FindOwnRecords = (did: string, collection: string, subjectUri: string) => Promise<string[]>

/**
 * Ends the account's like or repost of a post by deleting its records: those known here (`uris`), or, when none of
 * them is there any more, whatever the account's repository has. The PDS keeps one such record per post, so a like
 * made since from another app has taken the place of the one made here.
 */
export async function deleteRecordsOfSubject(
  user: User, did: string, collection: string, subjectUri: string, uris: string[], find: FindOwnRecords = ownRecordsOfSubject,
): Promise<void> {
  let found = false
  let refused: unknown = null
  for (const uri of new Set(uris)) {
    try {
      found = await deleteAtRecord(user, parseAtRecordUri(uri)!) || found
    } catch (error) {
      // The sidecar also answers 403 WriteNotAllowed for a like or repost that is no longer in the repository.
      if (!(error instanceof HTTPError) || error.response.status !== 403 || await errorName(error) !== 'WriteNotAllowed') throw error
      refused = error
    }
  }
  if (found) return
  let left: string[]
  try {
    left = await find(did, collection, subjectUri)
  } catch (error) {
    if (refused) throw refused
    console.warn('[atprotoRecords] Could not look for other records of the post:', error instanceof Error ? error.message : error)
    return
  }
  for (const uri of left) {
    const target = parseAtRecordUri(uri)
    if (target?.did === did && target.collection === collection) await deleteAtRecord(user, target)
  }
}

// Bluesky limits post text to 300 graphemes.
export function graphemeCount(text: string): number {
  return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length
}
