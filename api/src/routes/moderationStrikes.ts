import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { appRightMissing } from '../services/appRights'
import { podRequest } from '../services/podRequest'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

// What this server's moderators removed of the account's own (a post, or a space it runs), and its one appeal per
// decision. The Pod keeps both and decides what may be appealed (post-takedowns.mts there); Memory passes them on as the
// app the owner approved, with the right it already has for reports and moderation lists.

const TIMEOUT_MS = 10_000
const MAX_APPEAL = 2000
type Viewer = { endpoint?: string | null; token?: string | null }

const text = (value: unknown) => (typeof value === 'string' && value ? value : null)

async function callPod(user: Viewer, path: string, body?: unknown): Promise<{ status: number; type: string | null; payload: any }> {
  const endpoint = user.endpoint?.replace(/\/$/, '')
  if (!endpoint || !user.token) return { status: 0, type: null, payload: null }
  try {
    const response = await podRequest(`${endpoint}/api/dashboard/moderation/strikes${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${user.token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const payload: any = await response.json().catch(() => null)
    return { status: response.status, type: text(payload?.type), payload }
  } catch (error) {
    console.error('[strikes] the Pod could not be reached', error instanceof Error ? error.message : error)
    return { status: 0, type: null, payload: null }
  }
}

function failWith(set: any, headers: any, { status, type }: { status: number; type: string | null }) {
  const locale = localeFromHeaders(headers)
  const answer = (code: number, name: string, key: string) => {
    set.status = code
    return apiError(name, translate(locale, key))
  }
  if (type === 'ALREADY_APPEALED') return answer(409, 'ALREADY_APPEALED', 'strikes.alreadyAppealed')
  if (type === 'APPEAL_CLOSED') return answer(409, 'APPEAL_CLOSED', 'strikes.appealClosed')
  if (type === 'NOT_ACTIVE') return answer(409, 'NOT_ACTIVE', 'strikes.notActive')
  if (status === 401) return answer(401, 'POD_SESSION_EXPIRED', 'onboarding.podSessionExpired')
  if (status === 403) return appRightMissing(set, locale, 'apods:WriteModeration')
  if (status === 404) return answer(404, 'NOT_FOUND', 'strikes.notFound')
  return answer(502, 'POD_UNAVAILABLE', 'strikes.failed')
}

/** One decision, with only what its author may see; null when it can't be read. */
function strikeOf(raw: any) {
  const id = text(raw?.id)
  if (!id || (raw.kind !== 'post' && raw.kind !== 'space')) return null
  const { appeal } = raw
  return {
    id,
    kind: raw.kind as 'post' | 'space',
    uri: text(raw.target?.apObjectId) ?? text(raw.target?.atUri) ?? text(raw.target?.space),
    said: text(raw.snapshot?.text),
    category: text(raw.reasonType) ?? 'other',
    reason: text(raw.reason),
    status: raw.status === 'lifted' ? 'lifted' : 'active',
    createdAt: text(raw.createdAt),
    liftedAt: text(raw.liftedAt),
    appeal: appeal
      ? {
          at: text(appeal.at),
          decision: appeal.decision === 'upheld' || appeal.decision === 'rejected' ? appeal.decision : null,
          decidedAt: text(appeal.decidedAt),
          note: text(appeal.note),
        }
      : null,
    appealUntil: raw.appealOpen === true ? text(raw.appealUntil) : null,
  }
}

export async function listStrikes({ user, set, headers }: any) {
  const answer = await callPod(user, '')
  if (answer.status !== 200 || !Array.isArray(answer.payload?.strikes)) return failWith(set, headers, answer)
  return { data: { items: answer.payload.strikes.map(strikeOf).filter((strike: unknown) => strike !== null) } }
}

export async function appealStrike({ user, params, body, set, headers }: any) {
  const words = body.text.trim()
  if (!words) {
    set.status = 400
    return apiError('INVALID_APPEAL', translate(localeFromHeaders(headers), 'strikes.appealEmpty'))
  }
  const answer = await callPod(user, `/${encodeURIComponent(params.id)}/appeal`, { text: words })
  const strike = strikeOf(answer.payload?.strike)
  if (answer.status < 200 || answer.status > 299 || !strike) return failWith(set, headers, answer)
  return { data: strike }
}

const moderationStrikesPlugin = new Elysia({ name: 'moderationStrikes' })
  .use(setupPlugin)
  .get('/moderation/strikes', listStrikes, {
    ...signedIn,
    detail: {
      description:
        "What this server's moderators removed of the account's own, newest first: `kind` post or space, its address (`uri`), what it said, why (`category`, `reason`), " +
        '`status` active or lifted, its `appeal` with the moderators\' `decision` (upheld, rejected, or null while waiting), and `appealUntil` while one can still be made. ' +
        'Errors: 403 APP_RIGHT_MISSING, 502 POD_UNAVAILABLE.',
    },
  })
  .post('/moderation/strikes/:id/appeal', appealStrike, {
    ...signedIn,
    params: t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) }),
    body: t.Object({ text: t.String({ minLength: 1, maxLength: MAX_APPEAL }) }),
    detail: {
      description:
        'Appeal one decision, once, within 20 days, in the account\'s own words (`text`, up to 2000 characters). Answers the decision as it is now. ' +
        'Errors: 400 INVALID_APPEAL, 403 APP_RIGHT_MISSING, 404 NOT_FOUND, 409 ALREADY_APPEALED, APPEAL_CLOSED or NOT_ACTIVE, 502 POD_UNAVAILABLE.',
    },
  })

export default moderationStrikesPlugin
