import { t } from 'elysia'
import { HTTPError } from 'ky'
import { translate, type ApiLocale } from '../i18n'

const RIGHT = /^apods:[A-Za-z]{1,64}$/

/** The Pod refused because the account has not given Memory this right yet. Only its owner can, on the Pod's own page. */
export class AppRightMissingError extends Error {
  constructor(public readonly right: string) {
    super(`The Pod has not given Memory the right ${right}`)
    this.name = 'AppRightMissingError'
  }
}

/** The Pod's 403 that names the right Memory lacks (`data.missingRight`), as an AppRightMissingError; null for anything else. */
export async function missingRightIn(error: unknown): Promise<AppRightMissingError | null> {
  if (error instanceof AppRightMissingError) return error
  if (!(error instanceof HTTPError) || error.response.status !== 403) return null
  const body = await error.response.clone().json().catch(() => null) as { data?: { missingRight?: unknown } | null } | null
  const right = body?.data?.missingRight
  return typeof right === 'string' && RIGHT.test(right) ? new AppRightMissingError(right) : null
}

/** Runs a call to the Pod; a refusal for want of a right is thrown as AppRightMissingError, any other failure as it is. */
export async function namingMissingRight<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    throw await missingRightIn(error) ?? error
  }
}

export const rightMissingAnswer = t.Object({
  error: t.Object({ code: t.String(), message: t.String(), details: t.Optional(t.Object({ right: t.String() })) }),
})

/**
 * 403 APP_RIGHT_MISSING: the app can send the person to their Pod's approval page (GET /activitypods/notifications/status,
 * authorizeUrl). Never a 401: the sign-in is fine.
 */
export function appRightMissing(set: { status?: number | string }, locale: ApiLocale, right: string) {
  set.status = 403
  return { error: { code: 'APP_RIGHT_MISSING', message: translate(locale, 'app.rightMissing'), details: { right } } }
}
