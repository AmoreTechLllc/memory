import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { ProviderAccountError, aiStatus, checkWithAi, removeOwnAi, setOwnAi } from '../services/ProviderAccount'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

/** The Pod's answers an app can act on, by their type. Anything else is an AI service that failed (502). */
const KNOWN: Record<string, string> = {
  INVALID_INPUT: 'ai.invalid',
  AI_OFF: 'ai.off',
  AI_OWN_OFF: 'ai.ownOff',
  AI_BUSY: 'ai.busy',
  RATE_LIMITED: 'ai.busy',
  AI_KEY_REFUSED: 'ai.keyRefused',
  AI_KEY_USED_UP: 'ai.keyUsedUp',
  AI_KEY_LOST: 'ai.keyLost',
  AI_SERVICE_KEEPS: 'ai.keeps',
  AI_SERVER_FAILED: 'ai.serverFailed',
  AI_MODEL_NEEDED: 'ai.modelNeeded',
  AI_MODEL_UNFIT: 'ai.modelUnfit',
}

export function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  if (error instanceof ProviderAccountError) {
    const key = Object.hasOwn(KNOWN, error.type) ? KNOWN[error.type] : undefined
    if (key) {
      set.status = error.status
      return apiError(error.type, translate(locale, key), error.models && { models: error.models })
    }
    // Not a 401, which signs the app out: the Pod also refuses this way when only this is not allowed.
    if (error.status === 401) {
      set.status = 403
      return apiError('POD_SESSION_EXPIRED', translate(locale, 'onboarding.podSessionExpired'))
    }
  }
  // Never the error itself: it can hold the request, and so the text or the key.
  console.error(`[ai] ${label} failed`, error instanceof ProviderAccountError ? error.type : (error as Error)?.name)
  set.status = 502
  return apiError('AI_FAILED', translate(locale, 'ai.failed'))
}

const aiPlugin = new Elysia({ name: 'ai' })
  .use(setupPlugin)
  .get('/ai', async ({ user, set, headers }: any) => {
    try {
      return { data: await aiStatus(user) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'status')
    }
  }, {
    ...signedIn,
    detail: { description: 'The AI service the account set for itself on its Pod (`own`: { service: { id, name }, url, model, readable }), or null, and the `services` it can set; none when the Pod takes no personal keys. The key is never answered; `own.readable` is false when it has to be entered again.' },
  })
  .put('/ai/own', async ({ user, body, set, headers }: any) => {
    try {
      return { data: await setOwnAi(user, body) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'set own')
    }
  }, {
    ...signedIn,
    body: t.Object({
      service: t.Union([t.Literal('openai'), t.Literal('server')]),
      key: t.Optional(t.String({ maxLength: 512 })),
      url: t.Optional(t.String({ maxLength: 2048 })),
      model: t.Optional(t.String({ maxLength: 200 })),
    }),
    detail: { description: 'The account\'s own AI service: an OpenAI `key`, used only for OpenAI\'s moderation tool (which keeps nothing), or the https `url` of a model server the person runs, with its `model`, and its `key` if it asks for one. The Pod tries it, then keeps it encrypted; Memory passes it on and keeps nothing. Answers the new status. Errors: 422 AI_KEY_REFUSED, AI_KEY_USED_UP, AI_SERVER_FAILED, AI_SERVICE_KEEPS, AI_MODEL_UNFIT or AI_MODEL_NEEDED (`details.models` lists them), 409 AI_OWN_OFF, 429 RATE_LIMITED, 503 AI_BUSY, 502 AI_FAILED.' },
  })
  .delete('/ai/own', async ({ user, set, headers }: any) => {
    try {
      return { data: await removeOwnAi(user) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'remove own')
    }
  }, {
    ...signedIn,
    detail: { description: 'Removes the account\'s own AI service and its key. Answers the new status.' },
  })
  .post('/ai/check', async ({ user, body, set, headers }: any) => {
    try {
      return { data: await checkWithAi(user, body.text) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'check')
    }
  }, {
    ...signedIn,
    body: t.Object({ text: t.String({ maxLength: 20_000 }) }),
    detail: { description: 'Asks the account\'s own AI service what a post may come across as: { service, kinds } with any of "hate", "threat", "self-harm" and "rude", none for most. Send only a post that is about to be public. It is advice to the author: publish all the same when this fails or takes long. Neither Memory nor the Pod keeps the text. 409 AI_OFF when no service is set.' },
  })

export default aiPlugin
