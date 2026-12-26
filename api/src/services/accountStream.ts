/**
 * Live word that something of an account's own changed, over the Durable Streams protocol: its notifications, its
 * encrypted chat, or what its apps keep a copy of (its settings and follows, its bookmarks).
 *
 * Writing: the account's Pod says so of notifications and chat to the fedify-sidecar, which passes it on (POST
 * /at/webhook/account-events); Memory itself notes the rest (services/ownChanges). Only the account and the kind are
 * kept, never what happened or who did it.
 *
 * Reading: the signed-in account alone reads its own stream (GET /v1/streams/account), one `{"changed":"activity"}`,
 * or another of ACCOUNT_CHANGES, each time. Paper then reads its list again as always, where mutes, blocks and filters apply. The
 * stream is kept whether or not anybody is connected, so a device that was away goes on from its last offset.
 *
 * Storage: each account has streams of its own on the server, one segment per day (services/durableStreams), under a
 * keyed hash of its address, so the server's files don't name accounts. Each expires a day after it ended.
 */
import { createHmac } from 'node:crypto'
import type User from '../decorater/User'
import { headStream, readStream, SegmentedStream, streamSettings, StreamReadError, type StreamRequest } from './durableStreams'

const DAY_MS = 24 * 3_600_000
const AT_ONCE = 20

export const ACCOUNT_CHANGES = ['activity', 'chat', 'settings', 'bookmarks'] as const
export type AccountChange = (typeof ACCOUNT_CHANGES)[number]
export type AccountEvent = { account: string, what: AccountChange }

/** The account's address as the Pod writes it. Null: not a web address. */
function addressOf(account: string): string | null {
  try {
    const url = new URL(account)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

function streamOf(address: string): SegmentedStream {
  const key = createHmac('sha256', streamSettings()?.token ?? '').update(`account-stream\n${address}`).digest('hex')
  // Nobody closes a segment: an account's stream may be quiet for days.
  return new SegmentedStream(`accounts/${key}`, DAY_MS, false)
}

async function append(address: string, changes: AccountChange[]): Promise<void> {
  const stream = streamOf(address)
  const segment = stream.segmentAt(Date.now())
  const entries = changes.map(what => ({ c: what }))
  let response = await stream.append(segment, entries)
  if (response.status === 404) {
    await stream.ensure(segment)
    response = await stream.append(segment, entries)
  }
  if (!response.ok) throw new Error(`the stream answered ${response.status}`)
}

/**
 * Stores what changed, once per account and kind. Throws when the server didn't take all of it: the sender keeps it and
 * sends it again (hearing of a change twice does no harm). False: no Durable Streams server is set up here.
 */
export async function noteAccountChanges(events: AccountEvent[]): Promise<boolean> {
  if (!streamSettings()) return false
  const byAccount = new Map<string, Set<AccountChange>>()
  for (const { account, what } of events) {
    const address = addressOf(account)
    if (address) byAccount.set(address, (byAccount.get(address) ?? new Set()).add(what))
  }
  const accounts = [...byAccount]
  for (let at = 0; at < accounts.length; at += AT_ONCE) {
    await Promise.all(accounts.slice(at, at + AT_ONCE).map(([address, changes]) => append(address, [...changes])))
  }
  return true
}

function ownStream(user: User): SegmentedStream {
  const address = addressOf(user.getWebId())
  if (!address) throw new StreamReadError(503, 'This account has no address of its own.')
  return streamOf(address)
}

const isChange = (value: unknown): value is AccountChange => ACCOUNT_CHANGES.includes(value as AccountChange)

/** The protocol's GET on the account's own stream. */
export function readAccountStream(user: User, request: StreamRequest): Promise<Response> {
  return readStream(ownStream(user), request, entries =>
    [...new Set(entries.map(entry => (entry as { c?: unknown } | null)?.c).filter(isChange))].map(changed => JSON.stringify({ changed })))
}

/** The protocol's HEAD on the account's own stream. */
export const headAccountStream = (user: User, signal: AbortSignal) => headStream(ownStream(user), signal)
