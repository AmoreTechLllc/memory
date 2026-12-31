import ky from 'ky'
import { currentPodSession, dpopProof, podSessionFor, renewalFailed, renewRefusedPodSession, type PodSession } from './podSession'

/**
 * fetch for every request that carries an account's Pod sign-in as `Authorization: Bearer <token>`.
 *
 * The token given is only how the account is found: what goes out is its latest token, renewed first when it is about
 * to end, with a DPoP proof made for this one request when the Pod tied the token to Memory's key. A 401 brings one
 * renewal and one more try. When the sign-in could not be renewed for a passing reason, the 401 comes back as a 503: a
 * 401 tells the app that the sign-in ended, and the app then signs the person out. A request with any other token, or to
 * anywhere but the account's own provider, goes out as it is.
 */
export async function podRequest(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const given = input instanceof Request ? input : null
  const url = given ? given.url : String(input)
  const headers = new Headers(init?.headers ?? given?.headers)
  const token = /^Bearer (\S+)$/i.exec(headers.get('authorization') ?? '')?.[1]
  const found = token ? podSessionFor(token, url) : null
  if (!found) return fetch(input, init)

  const method = init?.method ?? given?.method ?? 'GET'
  const send = (request: string | URL | Request, session: PodSession) => {
    headers.set('Authorization', `Bearer ${session.token}`)
    if (session.key) headers.set('DPoP', dpopProof(session.key, method, url, session.token))
    else headers.delete('DPoP')
    // Said again beside a Request: Bun follows a redirect that only the Request says not to.
    return fetch(request, { ...init, headers, redirect: init?.redirect ?? given?.redirect })
  }

  const session = await currentPodSession(found)
  // A body that can be read only once goes out once: a streamed upload is not tried again.
  const again = !(init?.body instanceof ReadableStream)
  const spare = given && again && session.renewable ? given.clone() : given
  const response = await send(input, session)
  if (response.status !== 401) return response
  const renewed = again ? await renewRefusedPodSession(session) : null
  if (!renewed) {
    if (!renewalFailed(session)) return response
    await response.body?.cancel().catch(() => undefined)
    return Response.json({ error: 'POD_SIGN_IN_NOT_RENEWED' }, { status: 503 })
  }
  await response.body?.cancel().catch(() => undefined)
  return send(spare ?? input, renewed)
}

/** ky, with every request going through podRequest. */
export const podKy = ky.create({ fetch: (input, init) => podRequest(input as string | URL | Request, init) })
