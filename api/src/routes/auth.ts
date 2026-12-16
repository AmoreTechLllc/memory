import { users } from "../db/schema"
import ActivityPod from "../services/ActivityPod"
import {
  type PodProviderSignInResponse,
  type SelectUsers,
  signinResponse,
  signUpBody,
  signinBody
} from "../types"
import { eq } from "drizzle-orm"
import Elysia, { t } from "elysia"
import { db } from "../db/client"
import setupPlugin from "./setup"
import { getTokenObject, isCurrentSessionToken, sessionTokenFromHeaders } from "../services/jwt"
import User from "../decorater/User"
import { syncAtprotoIdentity } from '../services/WebIdProfileService'
import { localeFromHeaders, translate } from "../i18n"
import { toPublicUser } from "../services/PodTokenService"
import { encryptToken } from "../services/TokenVault"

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

const authPlugin = new Elysia({name: 'auth'})
  .use(setupPlugin)
  .post(
    '/signin',
    async ({ body, jwt, headers, set }) => {
      const status = (code: number, message: string) => {
        set.status = code
        return message
      }
      const locale = localeFromHeaders(headers)
      const auth = sessionTokenFromHeaders(headers)
      // check if user is already logged in
      if (auth && isCurrentSessionToken(await jwt.verify(auth))) {
        return status(204, translate(locale, 'auth.alreadyLoggedIn'))
      }
      const { username, password, providerEndpoint } = body

      let providerResponse: PodProviderSignInResponse

      // try to signIn to the endpoint
      try {
        providerResponse = await ActivityPod.signIn(providerEndpoint, username, password)
      } catch (e) {
        console.error('Error while logging in to endpoint: ', e)
        return status(400, translate(locale, 'auth.endpointBadStatus'))
      }

      // check if the endpoint returned a token
      if (providerResponse.token === undefined) {
        return status(400, translate(locale, 'auth.endpointNoToken'))
      } else {
        let dbUser: SelectUsers[] = []
        // the endpoint returned like expected now check if the user is already in the database
        try {
          dbUser = await db.select().from(users).where(eq(users.webId, providerResponse.webId))
          if (dbUser.length === 0) {
            // the user is not in the database yet, so we need to create a new user
            dbUser = await db
              .insert(users)
              .values({
                name: username as string,
                email: username as string,
                webId: providerResponse.webId,
                providerEndpoint: providerEndpoint,
                podToken: encryptToken(providerResponse.token)
              })
              .returning()
          } else {
            // User exists: refresh the stored pod-native token so OIDC sign-ins
            // can retrieve it for outbox writes.
            dbUser = await db
              .update(users)
              .set({ podToken: encryptToken(providerResponse.token) })
              .where(eq(users.webId, providerResponse.webId))
              .returning()
          }
        } catch (e) {
          console.error('Error while checking if user is in the database: ', e)
          return status(500, translate(locale, 'auth.userCheckFailed'))
        }
        const linkedUser = await maybeSyncAtprotoIdentity(
          dbUser[0],
          providerResponse.webId,
          providerResponse.token,
        )

        // generate signed token for signIn
        const tokenObject = getTokenObject(new User(linkedUser))
        const token = await jwt.sign(tokenObject)

        return {
          token,
          user: toPublicUser(linkedUser)
        }
      }
    },
    {
      body: signinBody,
      response: {
        200: signinResponse,
        204: t.String(),
        400: t.String(),
        500: t.String()
      },
      detail: { description: 'Logs in a with a pod provider and sets an auth cookie for the user' }
    }
  )
  .get(
    '/logout',
    async ({ cookie: { auth }, headers }) => {
      const locale = localeFromHeaders(headers)
      auth.remove()
      return translate(locale, 'auth.loggedOut')
    },
    {
      detail: { description: 'Removes the auth cookie' }
    }
  )
  .post(
    '/signup',
    async ({ body, headers, jwt, set }) => {
      const status = (code: number, message: string) => {
        set.status = code
        return message
      }
      const locale = localeFromHeaders(headers)
      const auth = sessionTokenFromHeaders(headers)
      // check if user is already logged in
      if (auth && isCurrentSessionToken(await jwt.verify(auth))) {
        return translate(locale, 'auth.alreadyLoggedIn')
      }
      const { username, password, email, providerEndpoint } = body

      // try to sign up the user with the current provider
      try {
        const providerResponse = await ActivityPod.signup(providerEndpoint, username, password, email)
        let userResponse: SelectUsers[] = []

        if (providerResponse.token === undefined) {
          return status(400, translate(locale, 'auth.providerNoToken'))
        } else {
          // the provider created a new user, so we need to create a new user in the database
          try {
            const user = await db.select().from(users).where(eq(users.webId, providerResponse.webId))
            if (user.length === 0) {
              // the user is not in the database yet, so we need to create a new user
              userResponse = await db.insert(users).values({
                name: username as string,
                email,
                webId: providerResponse.webId,
                providerEndpoint: providerEndpoint,
                podToken: encryptToken(providerResponse.token)
              }).returning()
            } else {
              userResponse = await db
                .update(users)
                .set({ podToken: encryptToken(providerResponse.token) })
                .where(eq(users.webId, providerResponse.webId))
                .returning()
            }
          } catch (e) {
            console.error('Error while checking if user is in the database: ', e)
            return status(500, translate(locale, 'auth.userCheckFailed'))
          }
          const linkedUser = await maybeSyncAtprotoIdentity(
            userResponse[0],
            providerResponse.webId,
            providerResponse.token,
          )

          const authToken = await jwt.sign(getTokenObject(new User(linkedUser)))

          return {
            token: authToken,
            user: toPublicUser(linkedUser)
          }
        }
      } catch (e: any) {
        if (e.name === 'HTTPError') {
          const errorJson = await e.response.json()
          console.error('Error while signing up the user', errorJson)
          return status(errorJson.code, errorJson.message)
        }
        console.error('Error while signing up the user', e)
        return status(400, translate(locale, 'auth.providerError'))
      }
    },
    {
      detail: { description: 'Signs up a new user' },
      body: signUpBody,
      response: {
        200: signinResponse,
        400: t.String(),
        500: t.String(),
      }
    }
  )

export default authPlugin
