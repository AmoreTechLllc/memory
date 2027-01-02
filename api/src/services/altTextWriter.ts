/**
 * A first version of a picture's or a video's alt text, by the model of the account's Pod (POST /api/alt-text). Paper
 * asks only when the author taps for it, and the author checks it. Memory passes the small pictures on and keeps nothing.
 */
import { HTTPError } from 'ky'
import type User from '../decorater/User'
import { AppRightMissingError, namingMissingRight } from './appRights'
import { MAX_ALT_TEXT_LENGTH } from './altText'
import { podKy } from './podRequest'

/** What writes it: `own` is false when the picture leaves the Pod's own servers. */
export interface AltTextModel { name: string, url: string, own: boolean }
export interface AltTextRequest { kind: 'picture' | 'gif' | 'video', pictures: string[], language?: string }

export class AltTextError extends Error {
  constructor(readonly reason: 'off' | 'busy' | 'too-often' | 'unavailable') {
    super(`Alt text could not be written: ${reason}`)
  }
}

/** Longer than the Pod waits for its model. */
const WRITE_TIMEOUT_MS = 100_000
const STATUS_TIMEOUT_MS = 10_000

function modelOf(value: unknown): AltTextModel | null {
  const { name, url, own } = (value ?? {}) as Partial<AltTextModel>
  return typeof name === 'string' && typeof url === 'string' && /^https:\/\//.test(url) ? { name, url, own: own === true } : null
}

async function askPod(user: User, body?: AltTextRequest): Promise<Record<string, unknown>> {
  return await podKy(`${user.endpoint.replace(/\/$/, '')}/api/alt-text`, {
    method: body ? 'post' : 'get', ...(body ? { json: body } : {}),
    headers: { Authorization: `Bearer ${user.token}` }, timeout: body ? WRITE_TIMEOUT_MS : STATUS_TIMEOUT_MS, retry: 0, redirect: 'error',
  }).json<Record<string, unknown>>()
}

/** The model that would write it, or null where there is none. Asking lets a model that sleeps get ready. */
export async function altTextModel(user: User): Promise<AltTextModel | null> {
  try {
    const answer = await askPod(user)
    return answer.available === true ? modelOf(answer.model) : null
  } catch {
    // A Pod from before this, or one that doesn't answer: the author writes it, as always.
    return null
  }
}

export async function writeAltText(user: User, request: AltTextRequest): Promise<string> {
  try {
    const { text } = await namingMissingRight(() => askPod(user, request))
    if (typeof text === 'string' && text.trim()) return text.trim().slice(0, MAX_ALT_TEXT_LENGTH)
    throw new AltTextError('unavailable')
  } catch (error) {
    if (error instanceof AltTextError || error instanceof AppRightMissingError) throw error
    if (!(error instanceof HTTPError)) throw new AltTextError('unavailable')
    const { status } = error.response
    if (status === 401 || status === 403) throw error
    if (status === 429) throw new AltTextError('too-often')
    const said = await error.response.clone().json().catch(() => null) as { data?: { reason?: unknown } | null } | null
    const reason = said?.data?.reason
    throw new AltTextError(reason === 'off' || reason === 'busy' ? reason : 'unavailable')
  }
}
