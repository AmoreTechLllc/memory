/**
 * The viewer's label settings, as their Pod keeps them: GET /api/dashboard/apps/moderation/labels (read:moderation)
 * gives the labelers they subscribe to, Off / Warn / Hide per label (Bluesky's contentLabelPref), the adult content
 * switch, and the Mastodon-style settings (media marked sensitive hide / warn / off, expand content warnings).
 * PUT / PATCH on the same path (write:moderation) changes them, except adult content: only the account owner turns
 * that on or off, on the Pod's own Settings page, and the Pod refuses it from apps (403 ADULT_CONTENT_WEB_ONLY).
 *
 * Read with the account's own Pod session, never another address. One read serves a session for a short while
 * (fresh 30 s; an older copy, up to 10 minutes, answers at once while a new read runs behind it), and a request
 * never waits long for it: without a usable copy it goes on with the defaults (adult content off) and the read
 * serves the next request.
 */
import { createHash } from 'node:crypto'
import {
  DEFAULT_LABEL_SETTINGS,
  type LabelPreference,
  type LabelSettings,
  type LabelVisibility,
  type SensitiveMediaSetting,
  type SubscribedLabeler,
} from './moderationDecision'
import { isLabelIdentifier } from './labelSyntax'
import { podRequest } from './podRequest'

export const LABELS_PATH = '/api/dashboard/apps/moderation/labels'
export const ADULT_CONTENT_WEB_ONLY = 'ADULT_CONTENT_WEB_ONLY'
const FRESH_MS = 30_000
const STALE_MS = 10 * 60_000
const RETRY_AFTER_MS = 30_000
const MAX_SESSIONS = 5000
/** How long a feed waits for settings it has no copy of. */
export const SETTINGS_WAIT_MS = 1500
const REQUEST_TIMEOUT_MS = 5000

const DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/
const VISIBILITIES: ReadonlySet<string> = new Set(['ignore', 'warn', 'hide'])
const SENSITIVE: ReadonlySet<string> = new Set(['hide', 'warn', 'off'])

/** A labeler's name on the Pod; null for the stand-in it writes when nobody gave one ("ATProto labeler did:plc:..."). */
function nameOf(name: unknown, did: string): string | null {
  const given = typeof name === 'string' ? name.trim() : ''
  return given && !given.includes(did) ? given.slice(0, 120) : null
}

/** The Pod's answer (`{ data: {...} }`) as settings; null when it isn't one. */
export function parseLabelSettings(payload: unknown): LabelSettings | null {
  const root = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null
  const data = root && root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : root
  if (!data || !Array.isArray(data.labels) && !Array.isArray(data.labelers)) return null
  // No labelers list in the answer: the Pod said nothing about them, so the defaults stand. A list (even an empty
  // one, or one with every labeler turned off) is the account's own choice and holds.
  if (!Array.isArray(data.labelers)) {
    return { ...settingsFrom(data, []), labelers: DEFAULT_LABEL_SETTINGS.labelers.map(labeler => ({ ...labeler })) }
  }
  const labelers: SubscribedLabeler[] = []
  for (const raw of data.labelers) {
    const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
    const did = typeof entry?.did === 'string' ? entry.did.trim() : ''
    if (!DID.test(did) || labelers.some(labeler => labeler.did === did)) continue
    labelers.push({ did, name: nameOf(entry?.name, did), enabled: entry?.enabled !== false })
  }
  return settingsFrom(data, labelers)
}

function settingsFrom(data: Record<string, unknown>, labelers: SubscribedLabeler[]): LabelSettings {
  const labels: LabelPreference[] = []
  for (const raw of Array.isArray(data.labels) ? data.labels : []) {
    const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
    if (!entry || typeof entry.label !== 'string' || !isLabelIdentifier(entry.label)) continue
    if (typeof entry.visibility !== 'string' || !VISIBILITIES.has(entry.visibility)) continue
    const labeler = typeof entry.labeler === 'string' && DID.test(entry.labeler) ? entry.labeler : null
    labels.push({ labeler, label: entry.label, visibility: entry.visibility as LabelVisibility })
  }
  return {
    labelers,
    labels,
    // Only an explicit true turns adult content on.
    adultContentEnabled: data.adultContentEnabled === true,
    sensitiveMedia: typeof data.sensitiveMedia === 'string' && SENSITIVE.has(data.sensitiveMedia)
      ? data.sensitiveMedia as SensitiveMediaSetting
      : DEFAULT_LABEL_SETTINGS.sensitiveMedia,
    expandContentWarnings: data.expandContentWarnings === true,
  }
}

/**
 * The labelers to ask for labels. null: no settings could be had, so the sidecar's defaults (Bluesky, Blacksky).
 * Otherwise the enabled ones the Pod lists, which may be none: the account turned them all off (or follows none),
 * and then no labeler is asked at all (the author's own flags, self-labels and the viewer's filters still apply).
 */
export function labelersToQuery(settings: LabelSettings | null): string[] | null {
  if (!settings) return null
  return settings.labelers.filter(labeler => labeler.enabled).map(labeler => labeler.did).slice(0, 20)
}

type Entry = { settings: LabelSettings, readAt: number }

export class LabelSettingsCache {
  private entries = new Map<string, Entry>()
  private reading = new Map<string, Promise<LabelSettings>>()
  private failedAt = new Map<string, number>()
  private epochs = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Keeps a copy the Pod just answered with (after a change made here), so the next feed shows it. */
  put(key: string, settings: LabelSettings): void {
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1)
    this.reading.delete(key)
    this.failedAt.delete(key)
    this.store(key, settings)
  }

  forget(key: string): void {
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1)
    this.entries.delete(key)
    this.reading.delete(key)
    this.failedAt.delete(key)
  }

  private store(key: string, settings: LabelSettings) {
    this.entries.delete(key)
    this.entries.set(key, { settings, readAt: this.now() })
    while (this.entries.size > MAX_SESSIONS) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
      this.epochs.delete(oldest)
    }
  }

  /**
   * The settings within waitMs: a fresh copy at once; an older one at once while a new read runs; else the read,
   * if it answers in time. null: none in time (the read goes on for the next request).
   */
  async get(key: string, read: () => Promise<LabelSettings>, waitMs = SETTINGS_WAIT_MS): Promise<LabelSettings | null> {
    const now = this.now()
    const cached = this.entries.get(key)
    if (cached && now - cached.readAt < FRESH_MS) return cached.settings
    const usable = cached && now - cached.readAt < STALE_MS ? cached.settings : null
    const failed = this.failedAt.get(key)
    if (failed !== undefined && now - failed < RETRY_AFTER_MS) return usable
    let running = this.reading.get(key)
    if (!running) {
      const epoch = this.epochs.get(key) ?? 0
      const current = () => (this.epochs.get(key) ?? 0) === epoch
      const request = read()
        .then(settings => {
          if (current()) {
            this.failedAt.delete(key)
            this.store(key, settings)
          }
          return settings
        })
        .catch(error => {
          if (current()) this.failedAt.set(key, this.now())
          throw error
        })
        .finally(() => {
          if (this.reading.get(key) === request) this.reading.delete(key)
        })
      this.reading.set(key, request)
      running = request
    }
    running.catch(() => { /* Noted above; the caller goes on without. */ })
    if (usable) return usable
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), waitMs) })
    try {
      return await Promise.race([running.catch(() => null), deadline])
    } finally {
      clearTimeout(timer)
    }
  }
}

export type PodSession = { endpoint?: string | null, token?: string | null, webId?: string | null }

export function podBaseUrl(user: PodSession): string | null {
  const endpoint = typeof user.endpoint === 'string' ? user.endpoint.trim() : ''
  if (!endpoint) return null
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  } catch {
    return null
  }
  return endpoint.replace(/\/+$/, '')
}

/** One cache entry per Pod session: the settings are the account's own and the session's rights decide them. */
export function sessionKey(user: PodSession): string | null {
  const base = podBaseUrl(user)
  const token = typeof user.token === 'string' ? user.token : ''
  if (!base || !token) return null
  return `${base}\n${createHash('sha256').update(token).digest('hex').slice(0, 32)}`
}

export class PodLabelsError extends Error {
  constructor(readonly status: number, readonly type: string | null, readonly body: unknown) {
    super(`Pod labels route answered ${status}${type ? ` ${type}` : ''}`)
    this.name = 'PodLabelsError'
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** A call to the account's own Pod labels route; the Pod's answer, or PodLabelsError with its status and type. */
export async function callPodLabels(
  user: PodSession,
  method: 'GET' | 'PATCH',
  body?: unknown,
  fetchImpl: FetchLike = podRequest,
): Promise<unknown> {
  const base = podBaseUrl(user)
  if (!base || !user.token) throw new PodLabelsError(401, 'POD_SESSION_MISSING', null)
  const response = await fetchImpl(`${base}${LABELS_PATH}`, {
    method,
    headers: {
      Authorization: `Bearer ${user.token}`,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null
  if (!response.ok) {
    const type = typeof payload?.type === 'string' ? payload.type : typeof payload?.code === 'string' ? payload.code : null
    throw new PodLabelsError(response.status, type, payload)
  }
  return payload
}

export const labelSettingsCache = new LabelSettingsCache()

/**
 * The viewer's settings for this request, or null when none could be had in time (no Pod session, the Pod refused,
 * or it is slow): the caller then uses the defaults, adult content off.
 */
export async function viewerLabelSettings(
  user: PodSession,
  options: { cache?: LabelSettingsCache, fetchImpl?: FetchLike, waitMs?: number } = {},
): Promise<LabelSettings | null> {
  const key = sessionKey(user)
  if (!key) return null
  const cache = options.cache ?? labelSettingsCache
  return cache.get(key, async () => {
    const settings = parseLabelSettings(await callPodLabels(user, 'GET', undefined, options.fetchImpl))
    if (!settings) throw new Error('The Pod labels answer was not readable')
    return settings
  }, options.waitMs)
}

/**
 * Whether starter packs and feeds for adults may be found by the viewer: only once they turned adult content on at their Pod,
 * and not when they chose to hide adult posts everywhere all the same. Settings that can't be read count as off.
 */
export async function wantsAdultContent(user: PodSession, options?: Parameters<typeof viewerLabelSettings>[1]): Promise<boolean> {
  const settings = await viewerLabelSettings(user, options).catch(() => null)
  return settings?.adultContentEnabled === true
    && !settings.labels.some(pref => pref.labeler === null && pref.visibility === 'hide' && (pref.label === 'porn' || pref.label === 'sexual'))
}
