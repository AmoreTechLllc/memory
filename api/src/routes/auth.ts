import { users } from "../db/schema"
import ActivityPod from "../services/ActivityPod"
import {
  type PodProviderSignInResponse,
  type SelectUsers,
  apiErrorBody,
  signinResponse,
  signUpBody,
  signinBody
} from "../types"
import { eq } from "drizzle-orm"
import Elysia, { t } from "elysia"
import { HTTPError } from "ky"
import { db } from "../db/client"
import setupPlugin from "./setup"
import { expiresAtOf, getTokenObject } from "../services/jwt"
import { loadSessionUser, revokeSession, sessionFromHeaders } from "../services/session"
import User from "../decorater/User"
import { syncAtprotoIdentity } from '../services/WebIdProfileService'
import { type ApiLocale, localeFromHeaders, translate } from "../i18n"
import { toPublicUser } from "../services/PodTokenService"
import { chatIdentity } from "../services/ProviderAccount"
import { encryptToken } from "../services/TokenVault"
import { dropPodSignIn } from "../services/podSession"
import { apiError } from "../errors"

const ATPROTO_LINK_DEADLINE_MS = 1_500

async function maybeSyncAtprotoIdentity(
  dbUser: SelectUsers,
  webId: string,
  accessToken: string,
): Promise<SelectUsers> {
  const syncPromise = syncAtprotoIdentity(dbUser, webId, accessToken)
  const deadline = new Promise<null>((resolve) => {
    setTimeout(() => resolve(null), ATPROTO_LINK_DEADLINE_MS)
  })

  const synced = await Promise.race([syncPromise, deadline])
  return synced ?? dbUser
}

type Failure = { status: number, code: string, messageKey: string }

// ActivityPods' sign-up error keys, as the API reports them.
const SIGNUP_FAILURES: Record<string, Omit<Failure, 'status'> & { status: number }> = {
  'username.already.exists': { status: 409, code: 'USERNAME_TAKEN', messageKey: 'auth.usernameTaken' },
  'email.already.exists': { status: 409, code: 'EMAIL_TAKEN', messageKey: 'auth.emailTaken' },
  'username.invalid': { status: 400, code: 'USERNAME_INVALID', messageKey: 'auth.usernameInvalid' },
  'username.too-short': { status: 400, code: 'USERNAME_TOO_SHORT', messageKey: 'auth.usernameTooShort' },
  'username.reserved': { status: 400, code: 'USERNAME_RESERVED', messageKey: 'auth.usernameReserved' },
  'email.invalid': { status: 400, code: 'EMAIL_INVALID', messageKey: 'auth.emailInvalid' },
  'password.too-short': { status: 400, code: 'PASSWORD_TOO_SHORT', messageKey: 'auth.passwordTooShort' },
}

const PROVIDER_UNAVAILABLE: Failure = { status: 502, code: 'PROVIDER_UNAVAILABLE', messageKey: 'auth.providerUnavailable' }

// What a failed sign-up call to the pod provider means for the client.
export async function signupFailure(error: unknown): Promise<Failure> {
  if (!(error instanceof HTTPError)) return PROVIDER_UNAVAILABLE
  const body = await error.response.clone().json().catch(() => null) as { message?: unknown } | null
  const key = typeof body?.message === 'string' ? body.message : ''
  return SIGNUP_FAILURES[key] ?? PROVIDER_UNAVAILABLE
}

// What a failed sign-in call to the pod provider means: a 4xx is wrong credentials, anything else an outage.
export function signinFailure(error: unknown): Failure {
  if (error instanceof HTTPError && error.response.status >= 400 && error.response.status < 500) {
    return { status: 401, code: 'INVALID_CREDENTIALS', messageKey: 'auth.invalidCredentials' }
  }
  return PROVIDER_UNAVAILABLE
}

// Stores (or refreshes) the local user for a pod sign-in and issues a session token.
async function startSession(
  jwt: { sign: (payload: any) => Promise<string> },
  provider: PodProviderSignInResponse,
  fields: { name: string, email: string, providerEndpoint: string },
) {
  const [existing] = await db.select().from(users).where(eq(users.webId, provider.webId))
  const [dbUser] = existing
    ? await db.transaction(async tx => {
      const updated = await tx.update(users).set({ podToken: encryptToken(provider.token) })
        .where(eq(users.webId, provider.webId)).returning()
      await dropPodSignIn(tx, existing.id)
      return updated
    })
    : await db.insert(users).values({
      name: fields.name,
      email: fields.email,
      webId: provider.webId,
      providerEndpoint: fields.providerEndpoint,
      podToken: encryptToken(provider.token),
    }).returning()

  const linkedUser = await maybeSyncAtprotoIdentity(dbUser, provider.webId, provider.token)
  const token = await jwt.sign(getTokenObject(new User(linkedUser)))
  return { token, expiresAt: expiresAtOf(token), user: toPublicUser(linkedUser) }
}

function fail(set: { status?: number | string }, locale: ApiLocale, failure: Failure) {
  set.status = failure.status
  return apiError(failure.code, translate(locale, failure.messageKey))
}

const errorResponses = {
  400: apiErrorBody,
  401: apiErrorBody,
  409: apiErrorBody,
  422: apiErrorBody,
  500: apiErrorBody,
  502: apiErrorBody,
}

const sessionErrors = { 401: apiErrorBody }

const authPlugin = new Elysia({name: 'auth'})
  .use(setupPlugin)
  .post(
    '/signin',
    async ({ body, jwt, headers, set }) => {
      const locale = localeFromHeaders(headers)
      const { username, password, providerEndpoint } = body

      let provider: PodProviderSignInResponse
      try {
        provider = await ActivityPod.signIn(providerEndpoint, username, password)
      } catch (error) {
        const failure = signinFailure(error)
        if (failure.status >= 500) console.error('Sign-in: pod provider failed', error)
        return fail(set, locale, failure)
      }
      if (!provider?.token || !provider.webId) {
        console.error('Sign-in: pod provider returned no token')
        return fail(set, locale, PROVIDER_UNAVAILABLE)
      }

      return startSession(jwt, provider, { name: username, email: username, providerEndpoint })
    },
    {
      body: signinBody,
      response: { 200: signinResponse, ...errorResponses },
      detail: {
        description:
          'Signs in with the pod provider and returns a session token and the user. ' +
          'Send the token as `Authorization: Bearer <token>`; it expires at `expiresAt`. ' +
          'Any token already sent with the request is ignored, so this also replaces a session. ' +
          'Errors: 401 INVALID_CREDENTIALS, 422 VALIDATION, 502 PROVIDER_UNAVAILABLE.'
      }
    }
  )
  .post(
    '/signup',
    async ({ body, headers, jwt, set }) => {
      const locale = localeFromHeaders(headers)
      const { username, password, email, providerEndpoint } = body

      let provider: PodProviderSignInResponse
      try {
        provider = await ActivityPod.signup(providerEndpoint, username, password, email)
      } catch (error) {
        const failure = await signupFailure(error)
        if (failure.status >= 500) console.error('Sign-up: pod provider failed', error)
        return fail(set, locale, failure)
      }
      if (!provider?.token || !provider.webId) {
        console.error('Sign-up: pod provider returned no token')
        return fail(set, locale, PROVIDER_UNAVAILABLE)
      }

      return startSession(jwt, provider, { name: username, email, providerEndpoint })
    },
    {
      body: signUpBody,
      response: { 200: signinResponse, ...errorResponses },
      detail: {
        description:
          'Creates an account and its pod with the pod provider, then signs in. This can take several seconds. ' +
          'Returns the same session as /signin. The Bluesky identity (`atprotoDid`) is created in the background ' +
          'and is usually still null here; it is linked on a later request. ' +
          'Errors: 409 USERNAME_TAKEN / EMAIL_TAKEN; 400 USERNAME_INVALID, USERNAME_TOO_SHORT, USERNAME_RESERVED, ' +
          'EMAIL_INVALID, PASSWORD_TOO_SHORT; 422 VALIDATION (for example a password under 8 characters); ' +
          '502 PROVIDER_UNAVAILABLE.'
      }
    }
  )

// Ends the session in the request: its token stops working at once.
async function logout({ headers, jwt, set }: any) {
  const session = await sessionFromHeaders(headers, jwt)
  if (!session) {
    set.status = 401
    return apiError('UNAUTHORIZED', translate(localeFromHeaders(headers), 'common.mustBeSignedIn'))
  }
  await revokeSession(session)
  return { ok: true as const }
}

const logoutResponse = { 200: t.Object({ ok: t.Literal(true) }), ...sessionErrors }

// The signed-in account as it stands now. A client keeps the user it got at sign-in, but the ATProto DID and
// handle are often linked only after sign-up, so it reads this to pick them up without signing in again.
export async function currentSession({ headers, jwt, set }: any) {
  const session = await sessionFromHeaders(headers, jwt)
  const user = new User()
  if (session) await loadSessionUser(session, user)
  let [dbUser] = user.userId ? await db.select().from(users).where(eq(users.id, user.userId)).limit(1) : []
  if (!dbUser) {
    set.status = 401
    return apiError('UNAUTHORIZED', translate(localeFromHeaders(headers), 'common.mustBeSignedIn'))
  }
  // A DID linked after sign-in: the WebID profile, or else the account's own Pod, says which it is.
  if (!dbUser.atprotoDid && user.webId && user.token) {
    dbUser = await syncAtprotoIdentity(dbUser, user.webId, user.token, () => chatIdentity(user)) ?? dbUser
  }
  set.headers['cache-control'] = 'no-store'
  return { user: toPublicUser(dbUser) }
}

const sessionResponse = { 200: t.Object({ user: signinResponse.properties.user }), ...sessionErrors }

export const logoutPlugin = new Elysia({ name: 'auth-logout' })
  .use(setupPlugin)
  .post('/logout', logout, {
    response: logoutResponse,
    detail: { description: 'Ends the current session: the token sent with the request stops working at once.' },
  })
  .get('/session', currentSession, {
    response: sessionResponse,
    detail: { description: 'The signed-in account as it stands now, so a client can pick up a DID linked after sign-in.' },
  })
  .get('/logout', logout, {
    response: logoutResponse,
    detail: { description: 'Deprecated: use POST /logout. Ends the current session.', deprecated: true },
  })

export default new Elysia({ name: 'auth-all' }).use(authPlugin).use(logoutPlugin)
