import User from '../decorater/User'
import cors from '@elysiajs/cors'
import { corsOriginPolicy } from '../services/corsOrigins'
import { sessionTtlSeconds } from '../services/jwt'
import jwt from '@elysiajs/jwt'
import Elysia from 'elysia'
import { applyLocaleHeaders, localeFromHeaders, translate } from '../i18n'
import { apiError } from '../errors'
import { signInFromHeaders } from '../services/session'
import { getJwtSecret } from '../services/jwtSecret'
import { currentRole, hasRole, type Role } from '../services/roles'

const JWT_SECRET = getJwtSecret()

// Shared by every route module: jwt, CORS, `status`, a per-request `user` and the `isSignedIn` macro.
const setupPlugin = new Elysia({ name: 'setup' })
  .use(
    jwt({
      name: 'jwt',
      secret: JWT_SECRET,
      // The plugin ignores exp passed to sign(), so the session lifetime is set here.
      exp: `${sessionTtlSeconds()}s`
    })
  )
  // A browser asks before each call to another address whether it may. It keeps the answer as long as it can: 2 hours in
  // Chrome, 10 minutes in Safari. The plugin's own 5 seconds made it ask before nearly every call.
  .use(cors({ origin: corsOriginPolicy(), maxAge: 86_400 }))
  // Scoped so it reaches the routes of every module that uses this plugin, not only its own.
  .derive({ as: 'scoped' }, context => {
    const { headers, set } = context
    const locale = localeFromHeaders(headers)
    applyLocaleHeaders(set, locale)
    const existing = (context as { user?: unknown }).user

    return {
      status: (status: number, message: string) => {
        set.status = status as any
        return message
      },
      // One User per request, shared by every module in it; never shared across requests.
      user: existing instanceof User ? existing : new User()
    }
  })
  .macro({
    isSignedIn: (enabled: boolean) => {
      if (!enabled) return

      return {
        async beforeHandle({ headers, jwt, set, user }: any) {
          if (await signInFromHeaders(headers, jwt, user)) return
          const locale = localeFromHeaders(headers)
          applyLocaleHeaders(set, locale)
          set.status = 401
          return apiError('UNAUTHORIZED', translate(locale, 'common.mustBeSignedIn'))
        }
      }
    },
    // Signed in, with at least this role. The role is read from the database on each
    // request, not from the session token, so a demotion applies at once.
    requireRole: (required: Role | false) => {
      if (!required) return

      return {
        async beforeHandle({ headers, jwt, set, user }: any) {
          const locale = localeFromHeaders(headers)
          if (!(await signInFromHeaders(headers, jwt, user))) {
            applyLocaleHeaders(set, locale)
            set.status = 401
            return apiError('UNAUTHORIZED', translate(locale, 'common.mustBeSignedIn'))
          }
          if (hasRole(await currentRole(user.userId), required)) return
          applyLocaleHeaders(set, locale)
          set.status = 403
          return apiError('FORBIDDEN', translate(locale, 'common.forbidden'))
        }
      }
    }
  })

export default setupPlugin
