import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import {
  ProviderAccountError,
  removeOwnTranslation,
  setOwnTranslation,
  translateTexts,
  translationLanguages,
  translationStatus,
} from '../services/ProviderAccount'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

/** The Pod's answers an app can act on, by their type. Anything else is a translation that failed (502). */
const KNOWN: Record<string, string> = {
  INVALID_INPUT: 'translation.invalid',
  TRANSLATION_OFF: 'translation.off',
  TRANSLATION_OWN_OFF: 'translation.ownOff',
  TRANSLATION_TOO_LONG: 'translation.tooLong',
  TRANSLATION_LANGUAGE_UNSUPPORTED: 'translation.languageUnsupported',
  TRANSLATION_ACCOUNT_LIMIT: 'translation.accountLimit',
  TRANSLATION_PROVIDER_LIMIT: 'translation.providerLimit',
  TRANSLATION_CREDIT_USED_UP: 'translation.providerLimit',
  TRANSLATION_BUSY: 'translation.busy',
  RATE_LIMITED: 'translation.busy',
  TRANSLATION_KEY_REFUSED: 'translation.keyRefused',
  TRANSLATION_KEY_USED_UP: 'translation.keyUsedUp',
  TRANSLATION_KEY_LOST: 'translation.keyLost',
  TRANSLATION_SERVER_FAILED: 'translation.serverFailed',
}

export function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  if (error instanceof ProviderAccountError) {
    const key = Object.hasOwn(KNOWN, error.type) ? KNOWN[error.type] : undefined
    if (key) {
      set.status = error.status
      return apiError(error.type, translate(locale, key))
    }
    // Not a 401, which signs the app out: the Pod also refuses this way when only translation is not allowed.
    if (error.status === 401) {
      set.status = 403
      return apiError('POD_SESSION_EXPIRED', translate(locale, 'onboarding.podSessionExpired'))
    }
  }
  // Never the error itself: it can hold the request, and so the text or the key.
  console.error(`[translation] ${label} failed`, error instanceof ProviderAccountError ? error.type : (error as Error)?.name)
  set.status = 502
  return apiError('TRANSLATION_FAILED', translate(locale, 'translation.failed'))
}

const TAG = t.String({ minLength: 1, maxLength: 35 })

const translationPlugin = new Elysia({ name: 'translation' })
  .use(setupPlugin)
  .get('/translation', async ({ user, set, headers }: any) => {
    try {
      return { data: await translationStatus(user) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'status')
    }
  }, {
    ...signedIn,
    detail: { description: 'Whether the account\'s Pod translates, and through which service ({ id, name, url }): its own (`own`) or the provider\'s (`providerService`). `ownServices` are those the account can set itself; empty when the Pod takes no personal keys. A key is never answered. `own.free` is DeepL\'s free plan, whose terms let DeepL keep texts; `own.readable` is false when the key has to be entered again.' },
  })
  .get('/translation/languages', async ({ user, set, headers }: any) => {
    try {
      return { data: { languages: (await translationLanguages(user)).languages } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'languages')
    }
  }, {
    ...signedIn,
    detail: { description: 'The languages the service translates: [{ tag, name, source, target }].' },
  })
  .post('/translation', async ({ user, body, set, headers }: any) => {
    try {
      return { data: await translateTexts(user, body) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'translate')
    }
  }, {
    ...signedIn,
    body: t.Object({
      texts: t.Array(t.String({ maxLength: 20_000 }), { minItems: 1, maxItems: 50 }),
      target: TAG,
      source: t.Optional(TAG),
      format: t.Optional(t.Union([t.Literal('text'), t.Literal('html')])),
    }),
    detail: { description: 'Translates up to 50 texts, 20,000 characters together. Leave `source` out when it is not known. Answers { service, target, translations: [{ text, source }] }: show the service\'s name, and clean translated HTML like the original. Memory keeps neither. Errors: 413 TRANSLATION_TOO_LONG, 422 TRANSLATION_LANGUAGE_UNSUPPORTED, TRANSLATION_KEY_REFUSED, TRANSLATION_KEY_USED_UP, TRANSLATION_KEY_LOST or TRANSLATION_SERVER_FAILED, 429 TRANSLATION_ACCOUNT_LIMIT or RATE_LIMITED, 503 TRANSLATION_OFF, TRANSLATION_BUSY or TRANSLATION_PROVIDER_LIMIT, 502 TRANSLATION_FAILED.' },
  })
  .put('/translation/own', async ({ user, body, set, headers }: any) => {
    try {
      return { data: await setOwnTranslation(user, body) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'set own')
    }
  }, {
    ...signedIn,
    body: t.Object({
      service: t.Union([t.Literal('libretranslate'), t.Literal('deepl'), t.Literal('proton')]),
      key: t.Optional(t.String({ maxLength: 512 })),
      url: t.Optional(t.String({ maxLength: 2048 })),
    }),
    detail: { description: 'The account\'s own translation service: a DeepL or Proton `key`, or the https `url` of a LibreTranslate server with its `key` if it asks for one. The Pod tries it, then keeps it encrypted; Memory passes it on and keeps nothing. Answers the new status.' },
  })
  .delete('/translation/own', async ({ user, set, headers }: any) => {
    try {
      return { data: await removeOwnTranslation(user) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'remove own')
    }
  }, {
    ...signedIn,
    detail: { description: 'Removes the account\'s own translation service; the provider\'s is used again. Answers the new status.' },
  })

export default translationPlugin
