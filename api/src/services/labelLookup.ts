/**
 * Labeler labels for the posts and authors on a page, read from the fedify-sidecar with Memory's sidecar token
 * (the same token and address as the discovery routes): POST /internal/labels/query, and the labelers' own label
 * definitions from POST /internal/labels/labelers. Only public subjects are sent (ATProto post URIs with their CID
 * where known, and account DIDs) with the labelers the viewer subscribes to; nothing about the viewer.
 *
 * A page never waits long: subjects go in batches of 100, all at once, within one budget. Whatever is not answered
 * in time is "not known" for that page (the post's own sensitive flag and self-labels still apply) and the
 * response says so, so Paper can show a quiet "labels unavailable" state. The sidecar caches answers, so the next
 * page usually has them.
 */
import type { AppliedLabel, LabelDefinition, LabelDefinitions } from './moderationDecision'
import { isLabelIdentifier } from './labelSyntax'

export const MAX_SUBJECTS_PER_CALL = 100
/** At most this many subjects per page; the rest are read on a later page. */
export const MAX_SUBJECTS_PER_PAGE = 400
export const LABELS_WAIT_MS = 2000
const DEFINITIONS_FRESH_MS = 10 * 60_000
const DEFINITIONS_STALE_MS = 6 * 60 * 60_000
const DEFINITIONS_RETRY_MS = 60_000
const MAX_DEFINITION_SETS = 200

const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
// Only the sidecar's own token: never another service's secret sent to the sidecar's address.
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''
/** MEMORY_LABEL_LOOKUP=off stops label reads (escape hatch; on by default). */
export const labelLookupEnabled = () => !/^(off|false|0|no)$/i.test((process.env.MEMORY_LABEL_LOOKUP ?? '').trim())
export const labelLookupConfigured = () => labelLookupEnabled() && Boolean(sidecarBaseUrl() && sidecarToken())

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type LabelSubject = { uri: string, cid?: string | null }

export type LabelIndex = {
  /** Labels by subject (post URI or DID). */
  bySubject: Map<string, AppliedLabel[]>
  /** Subjects some labeler could not be read for, or that were not asked in time. */
  unavailable: Set<string>
  /** Subjects already asked in this request (labelled or not), so a later lookup in the same request skips them. */
  checked?: Set<string>
  /** Labelers the sidecar read (the viewer's, or its defaults). */
  labelers: string[]
}

const DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/
const AT_URI = /^at:\/\/did:[a-z]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9.]+\/[a-zA-Z0-9._:~-]{1,512}$/
const CID = /^[a-zA-Z0-9]{8,256}$/

export function isLabelSubject(uri: string): boolean {
  return DID.test(uri) || AT_URI.test(uri)
}

function appliedLabelsOf(raw: unknown, labelers: ReadonlySet<string> | null): AppliedLabel[] {
  if (!Array.isArray(raw)) return []
  const out: AppliedLabel[] = []
  for (const item of raw) {
    const label = item && typeof item === 'object' ? item as Record<string, unknown> : null
    if (!label || typeof label.src !== 'string' || typeof label.val !== 'string') continue
    if (!DID.test(label.src) || !isLabelIdentifier(label.val)) continue
    // Only the labelers asked: an answer can't add a labeler the viewer doesn't follow.
    if (labelers && !labelers.has(label.src)) continue
    if (typeof label.exp === 'string' && Date.parse(label.exp) <= Date.now()) continue
    out.push({ src: label.src, val: label.val, ...(typeof label.uri === 'string' ? { uri: label.uri } : {}), ...(typeof label.cts === 'string' ? { cts: label.cts } : {}) })
  }
  return out
}

/**
 * Labels for the subjects (deduplicated, at most MAX_SUBJECTS_PER_PAGE), from `labelers` (null: the sidecar's
 * defaults, Bluesky and Blacksky). Never throws: what fails or is late is marked unavailable.
 */
export async function queryLabels(
  subjects: readonly LabelSubject[],
  labelers: readonly string[] | null,
  options: { fetchImpl?: FetchLike, waitMs?: number, log?: Pick<Console, 'warn'> } = {},
): Promise<LabelIndex> {
  const index: LabelIndex = { bySubject: new Map(), unavailable: new Set(), checked: new Set(), labelers: labelers ? [...labelers] : [] }
  const unique = new Map<string, LabelSubject>()
  for (const subject of subjects) {
    if (!subject?.uri || !isLabelSubject(subject.uri)) continue
    const existing = unique.get(subject.uri)
    if (!existing || (!existing.cid && subject.cid)) unique.set(subject.uri, subject)
  }
  const all = [...unique.values()]
  if (all.length === 0) return index
  // No labelers (the viewer turned them all off): nothing to ask, and nothing is missing.
  if (labelers && labelers.length === 0) {
    for (const subject of all) index.checked!.add(subject.uri)
    return index
  }
  const asked = all.slice(0, MAX_SUBJECTS_PER_PAGE)
  for (const subject of asked) index.checked!.add(subject.uri)
  for (const subject of all.slice(MAX_SUBJECTS_PER_PAGE)) index.unavailable.add(subject.uri)
  if (!labelLookupConfigured()) {
    for (const subject of asked) index.unavailable.add(subject.uri)
    return index
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const log = options.log ?? console
  const allowed = labelers ? new Set(labelers) : null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.waitMs ?? LABELS_WAIT_MS)
  const batches: LabelSubject[][] = []
  for (let i = 0; i < asked.length; i += MAX_SUBJECTS_PER_CALL) batches.push(asked.slice(i, i + MAX_SUBJECTS_PER_CALL))
  const seenLabelers = new Set<string>(labelers ?? [])
  try {
    await Promise.all(batches.map(async batch => {
      try {
        const response = await fetchImpl(`${sidecarBaseUrl()}/internal/labels/query`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${sidecarToken()}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            subjects: batch.map(subject => subject.cid && CID.test(subject.cid) ? { uri: subject.uri, cid: subject.cid } : subject.uri),
            ...(labelers ? { labelers } : {}),
          }),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`sidecar answered ${response.status}`)
        const body = await response.json() as { subjects?: unknown, labelers?: unknown }
        const answered = new Set<string>()
        for (const raw of Array.isArray(body.subjects) ? body.subjects : []) {
          const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
          const uri = typeof entry?.uri === 'string' ? entry.uri : null
          if (!uri || !unique.has(uri)) continue
          answered.add(uri)
          const labels = appliedLabelsOf(entry?.labels, allowed)
          if (labels.length) index.bySubject.set(uri, [...(index.bySubject.get(uri) ?? []), ...labels])
          if (Array.isArray(entry?.unavailable) && entry.unavailable.length > 0) index.unavailable.add(uri)
        }
        for (const raw of Array.isArray(body.labelers) ? body.labelers : []) {
          const did = raw && typeof raw === 'object' ? (raw as { did?: unknown }).did : null
          if (typeof did === 'string' && DID.test(did)) seenLabelers.add(did)
        }
        for (const subject of batch) if (!answered.has(subject.uri)) index.unavailable.add(subject.uri)
      } catch (error) {
        for (const subject of batch) index.unavailable.add(subject.uri)
        log.warn('[Labels] Label lookup unavailable', { subjects: batch.length, error: controller.signal.aborted ? 'timeout' : String(error) })
      }
    }))
  } finally {
    clearTimeout(timer)
  }
  index.labelers = [...seenLabelers]
  return index
}

function definitionOf(raw: unknown): LabelDefinition | null {
  const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
  // Labelers can't define the system values ("!" ones): those keep Bluesky's global definitions.
  if (!entry || !isLabelIdentifier(entry.identifier) || entry.identifier.startsWith('!')) return null
  const severity = entry.severity === 'alert' || entry.severity === 'inform' || entry.severity === 'none' ? entry.severity : null
  const blurs = entry.blurs === 'content' || entry.blurs === 'media' || entry.blurs === 'none' ? entry.blurs : null
  if (!severity || !blurs) return null
  const defaultSetting = entry.defaultSetting === 'ignore' || entry.defaultSetting === 'warn' || entry.defaultSetting === 'hide'
    ? entry.defaultSetting
    : 'warn'
  const locales = Array.isArray(entry.locales) ? entry.locales as Array<Record<string, unknown>> : []
  const english = locales.find(locale => typeof locale?.lang === 'string' && locale.lang.toLowerCase().startsWith('en')) ?? locales[0]
  const name = typeof english?.name === 'string' && english.name.trim() ? english.name.trim().slice(0, 64) : null
  return { identifier: entry.identifier, severity, blurs, defaultSetting, adultOnly: entry.adultOnly === true, name }
}

/** The sidecar's labelers answer as definitions by labeler. */
export function parseLabelerDefinitions(body: unknown): { definitions: Map<string, Map<string, LabelDefinition>>, raw: unknown[] } {
  const definitions = new Map<string, Map<string, LabelDefinition>>()
  const labelers = body && typeof body === 'object' && Array.isArray((body as { labelers?: unknown }).labelers)
    ? (body as { labelers: unknown[] }).labelers
    : []
  for (const raw of labelers) {
    const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
    if (!entry || typeof entry.did !== 'string' || !DID.test(entry.did)) continue
    const own = new Map<string, LabelDefinition>()
    for (const def of Array.isArray(entry.definitions) ? entry.definitions : []) {
      const parsed = definitionOf(def)
      if (parsed) own.set(parsed.identifier, parsed)
    }
    definitions.set(entry.did, own)
  }
  return { definitions, raw: labelers }
}

type DefinitionsEntry = { body: unknown, definitions: Map<string, Map<string, LabelDefinition>>, readAt: number }

/** Labeler definitions are public and change rarely: one read serves every viewer for ten minutes. */
export class LabelerDefinitionsCache {
  private entries = new Map<string, DefinitionsEntry>()
  private reading = new Map<string, Promise<DefinitionsEntry>>()
  private failedAt = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  private keyOf(labelers: readonly string[] | null) {
    return labelers ? [...new Set(labelers)].sort().join(',') : '*'
  }

  /** The answer for these labelers within waitMs, or null (the read goes on for the next request). */
  async get(
    labelers: readonly string[] | null,
    options: { fetchImpl?: FetchLike, waitMs?: number } = {},
  ): Promise<{ body: unknown, definitions: LabelDefinitions } | null> {
    if (!labelLookupConfigured()) return null
    // No labelers: no labeler definitions, only Bluesky's global ones (read with the defaults' answer).
    if (labelers && labelers.length === 0) {
      const defaults = await this.get(null, options)
      if (!defaults) return null
      const body = defaults.body && typeof defaults.body === 'object' ? defaults.body as Record<string, unknown> : {}
      return { body: { ...body, labelers: [] }, definitions: new Map() }
    }
    const key = this.keyOf(labelers)
    const now = this.now()
    const cached = this.entries.get(key)
    if (cached && now - cached.readAt < DEFINITIONS_FRESH_MS) return cached
    const usable = cached && now - cached.readAt < DEFINITIONS_STALE_MS ? cached : null
    const failed = this.failedAt.get(key)
    if (failed !== undefined && now - failed < DEFINITIONS_RETRY_MS) return usable
    let running = this.reading.get(key)
    if (!running) {
      const fetchImpl = options.fetchImpl ?? fetch
      const request = (async () => {
        const response = await fetchImpl(`${sidecarBaseUrl()}/internal/labels/labelers`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${sidecarToken()}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(labelers ? { labelers: [...new Set(labelers)].slice(0, 20) } : {}),
          signal: AbortSignal.timeout(8000),
        })
        if (!response.ok) throw new Error(`sidecar answered ${response.status}`)
        const body = await response.json()
        const entry: DefinitionsEntry = { body, definitions: parseLabelerDefinitions(body).definitions, readAt: this.now() }
        this.failedAt.delete(key)
        this.entries.delete(key)
        this.entries.set(key, entry)
        while (this.entries.size > MAX_DEFINITION_SETS) {
          const oldest = this.entries.keys().next().value
          if (oldest === undefined) break
          this.entries.delete(oldest)
        }
        return entry
      })()
        .catch(error => {
          this.failedAt.set(key, this.now())
          throw error
        })
        .finally(() => {
          if (this.reading.get(key) === request) this.reading.delete(key)
        })
      this.reading.set(key, request)
      running = request
    }
    running.catch(() => { /* Noted above. */ })
    if (usable) return usable
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.waitMs ?? LABELS_WAIT_MS) })
    try {
      return await Promise.race([running.catch(() => null), deadline])
    } finally {
      clearTimeout(timer)
    }
  }
}

export const labelerDefinitionsCache = new LabelerDefinitionsCache()
