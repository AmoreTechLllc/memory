import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { localeFromHeaders, translate, type HeaderBag } from '../i18n'
import { appRightMissing } from '../services/appRights'
import { podRequest } from '../services/podRequest'
import { lookupActorNames } from './atBridge'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

// Reports of posts, comments, feeds, lists, starter packs, accounts and whole fediverse servers. The Pod keeps them
// for its moderators, works out where else each one goes (the other fediverse server's admins, or Bluesky's moderation service) and says what became of it; Memory passes
// them on as the app the owner approved, with the right it already has for moderation lists.

const CATEGORIES = [
  'spam', 'scam', 'impersonation', 'harassment', 'hate', 'private-info', 'violence', 'sexual', 'intimate-images',
  'child-safety', 'self-harm', 'illegal', 'copyright', 'other',
] as const

/** What is reported by its own address; the rest is an account or a whole server. */
const THINGS = ['post', 'feed', 'list', 'pack'] as const
const KINDS = [...THINGS, 'account', 'server'] as const
const isThing = (kind: unknown) => (THINGS as readonly unknown[]).includes(kind)

/** The Pod hands the report on before it answers, trying again when that takes a while. */
const TIMEOUT_MS = 30_000

type Viewer = { endpoint?: string | null; token?: string | null }
type PodReport = Record<string, any>

async function callPodReports(user: Viewer, path: string, body?: unknown): Promise<{ status: number; type: string | null; payload: any }> {
  const endpoint = user.endpoint?.replace(/\/$/, '')
  if (!endpoint || !user.token) return { status: 0, type: null, payload: null }
  try {
    const response = await podRequest(`${endpoint}/api/dashboard/apps/moderation/reports${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${user.token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const payload: any = await response.json().catch(() => null)
    return { status: response.status, type: typeof payload?.type === 'string' ? payload.type : null, payload }
  } catch (error) {
    console.error('[reports] the Pod could not be reached', error instanceof Error ? error.message : error)
    return { status: 0, type: null, payload: null }
  }
}

function failWith(set: any, headers: HeaderBag, { status, type }: { status: number; type: string | null }) {
  const locale = localeFromHeaders(headers)
  const answer = (code: number, name: string, key: string) => {
    set.status = code
    return apiError(name, translate(locale, key))
  }
  if (status === 400) return type === 'OWN_ACCOUNT' ? answer(400, 'OWN_ACCOUNT', 'reports.ownAccount') : answer(400, 'INVALID_REPORT', 'reports.invalid')
  if (status === 401) return answer(401, 'POD_SESSION_EXPIRED', 'onboarding.podSessionExpired')
  if (status === 403) return appRightMissing(set, locale, 'apods:WriteModeration')
  if (status === 404) return answer(409, 'REPORTS_UNSUPPORTED', 'reports.unsupported')
  if (status === 429) return answer(429, 'TOO_MANY_REPORTS', 'reports.tooMany')
  return answer(502, 'POD_UNAVAILABLE', 'reports.failed')
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : null)

/** The reports with the names Memory has for the accounts they are about. */
async function named(reports: PodReport[]) {
  const ids = reports.map(report => text(report.subject?.account?.uri)).filter((id): id is string => id !== null)
  const names = ids.length === 0 ? null : await lookupActorNames(ids, ids).catch(error => {
    console.warn('[reports] could not name the reported accounts', error instanceof Error ? error.name : 'unknown error')
    return null
  })
  return reports.map(report => {
    const account = report.subject?.account ?? {}
    const found = names?.get(account.uri)
    return {
      id: String(report.id),
      category: String(report.category),
      comment: text(report.comment),
      status: ['open', 'resolved', 'dismissed'].includes(report.status) ? report.status : 'open',
      createdAt: text(report.createdAt),
      closedAt: text(report.closedAt),
      subject: {
        kind: (KINDS as readonly unknown[]).includes(report.subject?.kind) ? report.subject.kind : 'post',
        uri: text(report.subject?.uri),
        host: text(report.subject?.host),
        account: { uri: text(account.uri), name: found?.name ?? null, handle: found?.handle ?? text(account.handle), avatar: found?.avatar ?? null },
      },
      to: (Array.isArray(report.to) ? report.to : []).map((place: PodReport) => ({
        kind: String(place.kind), host: text(place.host), state: text(place.state), why: text(place.why),
      })),
    }
  })
}

export async function sendReport({ user, body, set, headers }: any) {
  const answer = await callPodReports(user, '', {
    data: {
      subject: { kind: body.kind, uri: body.uri, ...(isThing(body.kind) && body.account ? { account: body.account } : {}) },
      category: body.category,
      ...(body.comment?.trim() ? { comment: body.comment.trim() } : {}),
      forward: body.forward !== false,
      clientContext: { app: 'paper', surface: body.kind },
    },
  })
  if (answer.status < 200 || answer.status > 299 || !answer.payload?.data) return failWith(set, headers, answer)
  return { data: (await named([answer.payload.data]))[0], duplicate: answer.payload.duplicate === true }
}

export async function listReports({ user, query, set, headers }: any) {
  const answer = await callPodReports(user, `?${new URLSearchParams({ limit: '50', ...(query.cursor ? { cursor: query.cursor } : {}) })}`)
  if (answer.status !== 200 || !Array.isArray(answer.payload?.data)) return failWith(set, headers, answer)
  return { data: { items: await named(answer.payload.data), cursor: text(answer.payload.cursor) } }
}

const reportsPlugin = new Elysia({ name: 'reports' })
  .use(setupPlugin)
  .post('/reports', sendReport, {
    ...signedIn,
    body: t.Object({
      kind: t.Union(KINDS.map(kind => t.Literal(kind))),
      uri: t.String({ minLength: 1, maxLength: 2048 }),
      account: t.Optional(t.String({ minLength: 1, maxLength: 2048 })),
      category: t.Union(CATEGORIES.map(category => t.Literal(category))),
      comment: t.Optional(t.String({ maxLength: 2000 })),
      forward: t.Optional(t.Boolean()),
    }),
    detail: {
      description:
        'Report a post or comment (`kind: post`, `uri` its at:// or ActivityPub address, `account` its author), a feed, list or starter pack (`kind: feed | list | pack`, addressed the same way; a Mastodon collection is a `pack`), an account (`uri` its DID or actor URL) or a whole fediverse server (`kind: server`, `uri` any address on it). ' +
        'Paper\'s moderators always get it. One about someone elsewhere also goes to their server\'s admins (without the reporter\'s name) or to the ' +
        'reporter\'s Bluesky moderation service, unless `forward` is false; one about a server stays with Paper. `to` says where it went: { kind: moderators | server | bluesky, host, state: ' +
        'sending | sent | failed | not-sent, why }. Errors: 400 INVALID_REPORT or OWN_ACCOUNT, 403 APP_RIGHT_MISSING, 409 REPORTS_UNSUPPORTED (an older Pod), 429 TOO_MANY_REPORTS, 502 POD_UNAVAILABLE.',
    },
  })
  .get('/reports', listReports, {
    ...signedIn,
    query: t.Object({ cursor: t.Optional(t.String({ maxLength: 128 })) }),
    detail: { description: 'The reports the account made, newest first, each with its status (open, resolved or dismissed) and where it went. 50 a page; `cursor` reads on.' },
  })

export default reportsPlugin
