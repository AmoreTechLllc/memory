import type User from '../decorater/User'
import { podRequest } from './podRequest'

const ANSWER_TIMEOUT_MS = 30_000

/** What of the Pod's answer goes on: nothing else it says is about the file. */
const PASSED_HEADERS = ['content-length', 'content-range', 'accept-ranges']

/**
 * A file that only the Pod has, read with the sign-in of `user`, or the part of it a player asks for; null when the
 * account can't have it (any more), or it isn't of a kind that `shows` takes.
 */
export async function podFile(
  user: Pick<User, 'token'>,
  url: string,
  shows: (type: string) => boolean,
  range?: string,
  signal?: AbortSignal,
): Promise<Response | null> {
  // The time limit is for the answer to begin: a video is read for as long as it plays.
  const begin = new AbortController()
  const timer = setTimeout(() => begin.abort(), ANSWER_TIMEOUT_MS)
  let response: Response
  try {
    response = await podRequest(url, {
      headers: { Authorization: `Bearer ${user.token}`, ...(range && /^bytes=[\d-]{1,40}$/.test(range) ? { Range: range } : {}) },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, begin.signal]) : begin.signal,
    })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (response.status !== 416 && (!response.ok || !shows(type))) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  const headers = new Headers({ 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' })
  if (shows(type)) headers.set('Content-Type', type)
  for (const name of PASSED_HEADERS) {
    const value = response.headers.get(name)
    if (value) headers.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers })
}
