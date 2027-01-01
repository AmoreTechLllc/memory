import { extractHashtagsFromText } from '../utils/hashtags'
import { NO_CONTENT_SAFETY, type ContentSafety } from '../services/contentSafety'
import {
  DEFAULT_LABEL_SETTINGS,
  decideAccount,
  decidePost,
  publicLabels,
  type LabelDefinitions,
  type LabelSettings,
  type ModerationDecision,
  type ViewContext,
} from '../services/moderationDecision'
import type { LabelIndex } from '../services/labelLookup'
import { onBlockedServer } from '../services/serverBlocks'

export type ProjectedFeedSource = 'activitypods' | 'atproto'

/** Where a filter applies, as the Pod names it. A filter with no contexts applies everywhere. */
export type FilterContext = 'home' | 'notifications' | 'public' | 'feeds' | 'thread' | 'account' | 'search' | 'messages'

export type ViewerModerationFilter = {
  /** hide and filter remove the post; warn puts it behind a warning; blur hides its media and keeps the text. */
  action: 'hide' | 'warn' | 'filter' | 'blur'
  matchType: 'word' | 'phrase'
  terms: string[]
  includeHashtagVariants: boolean
  /** null: everywhere. */
  contexts?: FilterContext[] | null
  /** tags: match hashtags only. */
  scope?: 'text' | 'tags'
  /** How an app that can should show a warned post. */
  presentation?: 'dim' | 'tag' | null
  title?: string | null
}

export type ModerationVisibilityAction = 'off' | 'warn' | 'hide'

/** Whether the viewer sees nothing by this account (its id in lower case): muted, blocked, blocking them, or on a server this provider blocks. */
export const hidesAccount = (state: ViewerModerationState, key: string): boolean =>
  state.hiddenSubjectKeys.has(key) || state.publicBlockers?.has(key) === true || onBlockedServer(key)

export type ViewerModerationState = {
  hiddenSubjectKeys: Set<string>
  /** People on this page who block the viewer on Bluesky without being on Memory (attachPublicBlocks); lower case. */
  publicBlockers?: Set<string>
  /** Of the hidden ones, whom the viewer mutes with no block between them. */
  mutedKeys?: ReadonlySet<string>
  filters: ViewerModerationFilter[]
  /** The view these rows are for; a filter limited to other contexts doesn't apply. Unset: every filter applies. */
  filterContext?: FilterContext
  /** Media marked sensitive (ActivityPub `sensitive`): hide, warn (blur) or off. */
  sensitiveMediaAction: ModerationVisibilityAction
  /** Content warnings start expanded (Mastodon's setting). */
  expandContentWarnings?: boolean
  /** The viewer's Pod label settings; null or unset: the defaults (adult content off). */
  labelSettings?: LabelSettings | null
  /** Labels on this page's posts and authors, from the viewer's labelers (attachPageLabels). */
  labelIndex?: LabelIndex | null
  /** The viewer's labelers' own label definitions. */
  labelDefinitions?: LabelDefinitions | null
  /** The viewer's own ids (WebID, DID, lower case): their own posts are never removed. */
  viewerKeys?: Set<string>
  /** No longer read: labels are looked up per post (labelIndex). */
  atprotoLabelerAction?: ModerationVisibilityAction
  /** No longer read. */
  hasEnabledAtprotoLabelers?: boolean
}

export type PublicLabel = { src: string, val: string, labelerName?: string | null, name?: string | null }

export type ModerationWarning = {
  reason: 'sensitive-media' | 'atproto-labeler' | 'keyword-filter' | 'content-warning'
  message: string
  /** keyword-filter only: warn (the post behind a warning) or blur (its media blurred, the text shown). */
  filterAction?: 'warn' | 'blur'
  /** keyword-filter only: dim or tag, for an app that shows a warned post that way. */
  presentation?: 'dim' | 'tag' | null
  /** keyword-filter only: the filter's title, or the term that matched. */
  filterTitle?: string | null
}

export type ThreadProjectionRow = {
  authorWebId: string
  source: ProjectedFeedSource
  atUri: string | null
  objectUri: string | null
  candidateUri?: string | null
  content: string
  title: string | null
  summary: string | null
  hashtags: string[]
  hasMedia?: boolean | null
  /** The record's CID (ATProto), for label lookups. */
  cid?: string | null
  /** The language its author declared. */
  language?: string | null
  /** What the author said: sensitive, content warning, self-labels. */
  contentSafety?: ContentSafety | null
  moderationWarning?: ModerationWarning | null
  moderation?: ModerationDecision | null
  labels?: PublicLabel[]
  authorLabels?: PublicLabel[]
  authorModeration?: ModerationDecision | null
  createdAt: Date | null
  replyParentUri?: string | null
  replyRootUri?: string | null
  /** Everything under the post that starts the thread. */
  threadReplyCount?: number | null
  /** What opening this very post lists: the whole thread for the post that starts it, a reply's own answers for a reply. */
  replyCount?: number | null
  threadParticipantCount?: number | null
  threadLastActivityAt?: Date | null
}

export type ViewerThreadMetrics = {
  replyCount: number
  participantCount: number
  lastActivityAt: Date | null
}

export type VisibleThreadWindow<T> = {
  page: T[]
  nextOffset: number
}

function normalizeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function parseAtUri(value: string): { did: string; collection?: string; rkey?: string } | null {
  if (!value.startsWith('at://')) return null
  const parts = value.replace('at://', '').split('/').filter(Boolean)
  if (parts.length < 1) return null
  return {
    did: parts[0],
    collection: parts[1],
    rkey: parts[2],
  }
}

function normalizeModerationSubjectKey(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().toLowerCase() : null
}

function getPrimaryParticipantKey(row: ThreadProjectionRow): string | null {
  if (row.source === 'atproto') {
    const did = row.atUri ? normalizeModerationSubjectKey(parseAtUri(row.atUri)?.did) : null
    if (did) return did
  }

  return normalizeModerationSubjectKey(row.authorWebId)
}

function getRowSubjectKeys(row: ThreadProjectionRow): Set<string> {
  const keys = new Set<string>()
  const authorWebId = normalizeModerationSubjectKey(row.authorWebId)
  if (authorWebId) keys.add(authorWebId)

  if (row.source === 'atproto') {
    const atDid = row.atUri ? normalizeModerationSubjectKey(parseAtUri(row.atUri)?.did) : null
    if (atDid) keys.add(atDid)
  }

  return keys
}

function getRowSearchCorpus(row: ThreadProjectionRow): { combined: string; tokens: Set<string> } {
  const parts = [
    row.content,
    row.title ?? null,
    row.summary ?? null,
    ...(Array.isArray(row.hashtags) ? row.hashtags : []).flatMap(hashtag => {
      const normalized = normalizeString(hashtag)?.toLowerCase()
      if (!normalized) return []
      return normalized.startsWith('#') ? [normalized, normalized.slice(1)] : [normalized, `#${normalized}`]
    }),
  ]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(value => value.toLowerCase())

  const combined = parts.join(' ')
  const tokens = new Set((combined.match(/[\p{L}\p{N}_#@.:-]+/gu) ?? []).map(token => token.toLowerCase()))
  return { combined, tokens }
}

function expandFilterTerms(filter: ViewerModerationFilter): string[] {
  const expanded = new Set<string>()

  for (const term of filter.terms) {
    const normalized = term.trim().toLowerCase()
    if (!normalized) continue
    expanded.add(normalized)

    if (!filter.includeHashtagVariants) continue
    if (normalized.startsWith('#')) {
      const withoutHash = normalized.slice(1)
      if (withoutHash) expanded.add(withoutHash)
    } else {
      expanded.add(`#${normalized}`)
    }
  }

  return [...expanded]
}

function filterAppliesHere(filter: ViewerModerationFilter, context: FilterContext | undefined): boolean {
  if (!context || !filter.contexts || filter.contexts.length === 0) return true
  return filter.contexts.includes(context)
}

/** The first filter whose terms the row matches, among those that apply in the state's view. */
function matchingViewerKeywordFilter(
  row: ThreadProjectionRow,
  filters: ViewerModerationFilter[],
  context: FilterContext | undefined,
  actions: ReadonlySet<ViewerModerationFilter['action']>,
): { filter: ViewerModerationFilter; term: string } | null {
  if (filters.length === 0) return null

  let corpus: ReturnType<typeof getRowSearchCorpus> | null = null
  let tagCorpus: ReturnType<typeof getRowSearchCorpus> | null = null
  for (const filter of filters) {
    if (!actions.has(filter.action) || !filterAppliesHere(filter, context)) continue
    // A blur filter has nothing to blur on a post without media: a later filter may still warn.
    if (filter.action === 'blur' && !rowHasMedia(row)) continue

    const searched = filter.scope === 'tags'
      ? (tagCorpus ??= getRowSearchCorpus({ ...row, content: '', title: null, summary: null }))
      : (corpus ??= getRowSearchCorpus(row))
    const terms = expandFilterTerms(filter)
    const term = filter.matchType === 'phrase'
      ? terms.find(candidate => searched.combined.includes(candidate))
      : terms.find(candidate => searched.tokens.has(candidate))

    if (term) return { filter, term }
  }

  return null
}

const REMOVING_ACTIONS: ReadonlySet<ViewerModerationFilter['action']> = new Set(['hide', 'filter'])
const WARNING_ACTIONS: ReadonlySet<ViewerModerationFilter['action']> = new Set(['warn', 'blur'])
const NOTIFICATION_WARNING_ACTIONS: ReadonlySet<ViewerModerationFilter['action']> = new Set(['warn'])

/**
 * A notification's text (a reply, a mention, a quote, a message) against the viewer's keyword filters, as feeds
 * match posts, in the notifications context: hide (hide and filter filters) wins over warn. Blur filters have no
 * media to blur here.
 */
export function notificationFilterMatch(
  text: string,
  filters: ViewerModerationFilter[],
): { action: 'hide' | 'warn'; title: string | null } | null {
  if (!text || filters.length === 0) return null
  // The notification carries its text only: its hashtags are read from it, for filters that match hashtags only.
  const hashtags = extractHashtagsFromText(text)
  const row = { content: text, title: null, summary: null, hashtags } as unknown as ThreadProjectionRow
  const hidden = matchingViewerKeywordFilter(row, filters, 'notifications', REMOVING_ACTIONS)
  if (hidden) return { action: 'hide', title: hidden.filter.title ?? hidden.term }
  const warned = matchingViewerKeywordFilter(row, filters, 'notifications', NOTIFICATION_WARNING_ACTIONS)
  return warned ? { action: 'warn', title: warned.filter.title ?? warned.term } : null
}

function matchesViewerKeywordFilter(row: ThreadProjectionRow, state: ViewerModerationState): boolean {
  return matchingViewerKeywordFilter(row, state.filters, state.filterContext, REMOVING_ACTIONS) !== null
}

function rowHasMedia(row: ThreadProjectionRow): boolean {
  return row.hasMedia === true
}

/** The DID of an ATProto row's author, for account labels. */
export function rowAuthorDid(row: ThreadProjectionRow): string | null {
  if (row.source !== 'atproto') return null
  const did = row.atUri ? parseAtUri(row.atUri)?.did : null
  if (did && did.startsWith('did:')) return did
  return row.authorWebId.startsWith('did:') ? row.authorWebId : null
}

function effectiveLabelSettings(state: ViewerModerationState | null): LabelSettings {
  const base = state?.labelSettings ?? DEFAULT_LABEL_SETTINGS
  if (!state) return base
  return {
    ...base,
    sensitiveMedia: state.sensitiveMediaAction,
    expandContentWarnings: state.labelSettings ? state.labelSettings.expandContentWarnings : state.expandContentWarnings === true,
  }
}

function labelerNamesOf(state: ViewerModerationState | null) {
  const names = new Map<string, string>()
  for (const labeler of effectiveLabelSettings(state).labelers) if (labeler.name) names.set(labeler.did, labeler.name)
  for (const labeler of DEFAULT_LABEL_SETTINGS.labelers) if (labeler.name && !names.has(labeler.did)) names.set(labeler.did, labeler.name)
  return { labelerName: (did: string) => names.get(did) ?? null }
}

function isOwnRow(row: ThreadProjectionRow, state: ViewerModerationState | null): boolean {
  if (!state?.viewerKeys?.size) return false
  for (const key of getRowSubjectKeys(row)) if (state.viewerKeys.has(key)) return true
  return false
}

/**
 * The decision for a row: labels on it and its author, what its author said, the viewer's settings and warn or
 * blur keyword filters. `list` for feeds and replies (hide removes the row), `view` for a post opened directly.
 */
export function decideRow(row: ThreadProjectionRow, state: ViewerModerationState | null, context: ViewContext = 'list'): ModerationDecision {
  const settings = effectiveLabelSettings(state)
  const authorDid = rowAuthorDid(row)
  const index = state?.labelIndex ?? null
  const postUri = row.source === 'atproto' ? row.atUri : null
  const keyword = state ? matchingViewerKeywordFilter(row, state.filters, state.filterContext, WARNING_ACTIONS) : null
  const labelsUnavailable = Boolean(index && ((postUri && index.unavailable.has(postUri)) || (authorDid && index.unavailable.has(authorDid))))
  return decidePost({
    hasMedia: rowHasMedia(row),
    contentSafety: row.contentSafety ?? NO_CONTENT_SAFETY,
    postLabels: postUri ? index?.bySubject.get(postUri) ?? [] : [],
    accountLabels: authorDid ? index?.bySubject.get(authorDid) ?? [] : [],
    isOwn: isOwnRow(row, state),
    keyword: keyword ? { action: keyword.filter.action === 'blur' ? 'blur' : 'warn', title: keyword.filter.title ?? keyword.term } : null,
    labelsUnavailable,
  }, settings, state?.labelDefinitions ?? null, context, labelerNamesOf(state))
}

/** The warning the current Paper shows, from the decision (kept while Paper moves to `moderation`). */
function legacyWarning(row: ThreadProjectionRow, decision: ModerationDecision, state: ViewerModerationState | null): ModerationWarning | null {
  if (decision.action !== 'cover' && decision.action !== 'blur-media') return null
  const top = decision.reasons.filter(reason => reason.action === decision.action)
  const keywordReason = top.find(reason => reason.kind === 'keyword-filter')
  if (keywordReason && state) {
    const keyword = matchingViewerKeywordFilter(row, state.filters, state.filterContext, WARNING_ACTIONS)
    if (keyword) {
      const filterTitle = keyword.filter.title ?? keyword.term
      return {
        reason: 'keyword-filter',
        message: keyword.filter.action === 'blur' ? `Media blurred: ${filterTitle}` : `Filtered: ${filterTitle}`,
        filterAction: keyword.filter.action === 'blur' ? 'blur' : 'warn',
        presentation: keyword.filter.action === 'warn' ? keyword.filter.presentation ?? null : null,
        filterTitle,
      }
    }
  }
  const primary = top[0]
  if (!primary) return null
  switch (primary.kind) {
    case 'label':
    case 'account-label':
      return {
        reason: 'atproto-labeler',
        message: `Hidden preview: ${primary.labelerName ?? 'a labeler you use'} labeled this ${primary.kind === 'account-label' ? 'account' : 'post'} "${primary.label}".`,
      }
    case 'content-warning':
      return { reason: 'content-warning', message: `Content warning: ${primary.title ?? ''}`.trim() }
    case 'keyword-filter':
      return { reason: 'keyword-filter', message: `Filtered: ${primary.title ?? ''}`.trim(), filterAction: primary.action === 'blur-media' ? 'blur' : 'warn', presentation: null, filterTitle: primary.title ?? null }
    default:
      return { reason: 'sensitive-media', message: 'Hidden preview: marked as sensitive by its author.' }
  }
}

/** Whether the post or its author is on a server this provider blocks, which nobody here sees. */
const fromBlockedServer = (row: ThreadProjectionRow): boolean => onBlockedServer(row.authorWebId) || onBlockedServer(row.objectUri)

/**
 * Whether the row is left out: from a blocked server, a muted or blocked author, a hide filter, or (in a list) a label
 * or setting that hides it. Opened directly (`view`) only mutes, blocks and hide filters leave a post out; labels cover it.
 */
export function isRowHiddenForViewer(row: ThreadProjectionRow, state: ViewerModerationState | null, context: ViewContext = 'list'): boolean {
  if (fromBlockedServer(row)) return true
  if (state) {
    const rowSubjectKeys = getRowSubjectKeys(row)
    for (const key of rowSubjectKeys) {
      if (hidesAccount(state, key)) return true
    }

    if (matchesViewerKeywordFilter(row, state)) return true
  }
  // Without a viewer state the author's own labels and flags still apply, with the defaults (adult content off).
  if (context === 'view' || (!state && !row.contentSafety)) return false
  return decideRow(row, state, 'list').action === 'hide'
}

/** Why a post isn't shown where a reply to it is. `filter`: one of the viewer's keyword filters, with its name. */
export type HiddenReason = { reason: 'muted' | 'filter' | 'settings' | 'unavailable', title?: string }

/** What to tell the viewer of a row that isRowHiddenForViewer leaves out. Any block, whoever made it, only reads as unavailable. */
export function hiddenReasonOf(row: ThreadProjectionRow, state: ViewerModerationState | null): HiddenReason {
  if (fromBlockedServer(row)) return { reason: 'unavailable' }
  if (!state) return { reason: 'settings' }
  const keys = [...getRowSubjectKeys(row)]
  if (keys.some(key => state.publicBlockers?.has(key))) return { reason: 'unavailable' }
  if (keys.some(key => state.mutedKeys?.has(key))) return { reason: 'muted' }
  if (keys.some(key => state.hiddenSubjectKeys.has(key))) return { reason: 'unavailable' }
  const match = matchingViewerKeywordFilter(row, state.filters, state.filterContext, REMOVING_ACTIONS)
  return match ? { reason: 'filter', title: match.filter.title ?? match.term } : { reason: 'settings' }
}

export function filterViewerModeratedRows<T extends ThreadProjectionRow>(
  rows: T[],
  state: ViewerModerationState | null,
): { visible: T[]; hiddenCount: number } {
  if (rows.length === 0 || (!state && !rows.some(row => row.contentSafety || fromBlockedServer(row)))) {
    return { visible: rows, hiddenCount: 0 }
  }

  const visible: T[] = []
  let hiddenCount = 0

  for (const row of rows) {
    if (isRowHiddenForViewer(row, state)) {
      hiddenCount += 1
      continue
    }
    visible.push(row)
  }

  return { visible, hiddenCount }
}

/**
 * Puts each row's decision on it, for Paper: `moderation`, `contentSafety`, `labels` (on the post), `authorLabels`
 * and `authorModeration` (on its author), and `moderationWarning`, derived from the decision for the current Paper.
 * `view` is for a post opened directly: what would remove it from a list covers it instead.
 */
export function applyViewerWarningFlags<T extends ThreadProjectionRow>(
  rows: T[],
  state: ViewerModerationState | null,
  context: ViewContext = 'list',
): T[] {
  if (rows.length === 0) return rows
  const names = labelerNamesOf(state)
  const settings = effectiveLabelSettings(state)
  const definitions = state?.labelDefinitions ?? null
  const index = state?.labelIndex ?? null

  return rows.map(row => {
    const decision = decideRow(row, state, context)
    const postUri = row.source === 'atproto' ? row.atUri : null
    const authorDid = rowAuthorDid(row)
    const postLabels = postUri ? index?.bySubject.get(postUri) ?? [] : []
    const accountLabels = authorDid ? index?.bySubject.get(authorDid) ?? [] : []
    return {
      ...row,
      contentSafety: row.contentSafety ?? { ...NO_CONTENT_SAFETY, selfLabels: [] },
      moderation: decision,
      labels: publicLabels(postLabels, definitions, names),
      authorLabels: publicLabels(accountLabels, definitions, names),
      authorModeration: decideAccount(accountLabels, settings, definitions, names, {
        isOwn: isOwnRow(row, state),
        labelsUnavailable: Boolean(authorDid && index?.unavailable.has(authorDid)),
      }),
      moderationWarning: legacyWarning(row, decision, state),
    }
  })
}

export function getThreadRootUri(row: ThreadProjectionRow): string | null {
  return normalizeString(row.replyRootUri)
    ?? normalizeString(row.candidateUri)
    ?? normalizeString(row.objectUri)
    ?? normalizeString(row.atUri)
    ?? null
}

/** The address a post is opened by. */
export function getPostUri(row: Pick<ThreadProjectionRow, 'atUri' | 'objectUri' | 'candidateUri'>): string | null {
  return normalizeString(row.atUri) ?? normalizeString(row.objectUri) ?? normalizeString(row.candidateUri)
}

/** Each address with the replies that opening it lists: those that name it as the thread's start, and the answers under it at any depth. */
export function groupRepliesByPost<T extends ThreadProjectionRow>(rows: T[], uris: readonly string[]): Map<string, T[]> {
  const byParent = new Map<string, T[]>()
  const byRoot = new Map<string, T[]>()
  const add = (map: Map<string, T[]>, uri: string | null, row: T) => {
    if (!uri) return
    const known = map.get(uri)
    if (known) known.push(row)
    else map.set(uri, [row])
  }
  for (const row of rows) {
    add(byParent, normalizeString(row.replyParentUri), row)
    add(byRoot, normalizeString(row.replyRootUri), row)
  }
  return new Map(uris.map(uri => {
    const listed = new Set([...(byRoot.get(uri) ?? []), ...(byParent.get(uri) ?? [])])
    // A Set goes on to what is added while it is read, and takes nothing twice.
    for (const row of listed) {
      const own = getPostUri(row)
      if (own && own !== uri) for (const answer of byParent.get(own) ?? []) listed.add(answer)
    }
    return [uri, [...listed].filter(row => getPostUri(row) !== uri)]
  }))
}

export function buildViewerThreadMetrics<T extends ThreadProjectionRow>(rows: T[]): ViewerThreadMetrics {
  const participants = new Set<string>()
  let lastActivityAt: Date | null = null

  for (const row of rows) {
    const participantKey = getPrimaryParticipantKey(row)
    if (participantKey) participants.add(participantKey)

    if (row.createdAt && (!lastActivityAt || row.createdAt.getTime() > lastActivityAt.getTime())) {
      lastActivityAt = row.createdAt
    }
  }

  return {
    replyCount: rows.length,
    participantCount: participants.size,
    lastActivityAt,
  }
}

export function applyViewerThreadMetrics<T extends ThreadProjectionRow>(
  rows: T[],
  metricsByRootUri: ReadonlyMap<string, ViewerThreadMetrics>,
): T[] {
  return rows.map(row => {
    const rootUri = getThreadRootUri(row)
    const metrics = rootUri ? metricsByRootUri.get(rootUri) : null
    const own = metricsByRootUri.get(getPostUri(row) ?? '')
    if (!metrics && !own) return row

    return {
      ...row,
      ...(metrics ? {
        threadReplyCount: metrics.replyCount,
        threadParticipantCount: metrics.participantCount,
        threadLastActivityAt: metrics.lastActivityAt,
      } : {}),
      ...(own ? { replyCount: own.replyCount } : {}),
    }
  })
}

export function appendVisibleThreadWindow<T extends ThreadProjectionRow>(
  window: VisibleThreadWindow<T>,
  batch: T[],
  limit: number,
  moderationState: ViewerModerationState | null,
): VisibleThreadWindow<T> {
  const page = [...window.page]
  let nextOffset = window.nextOffset

  for (const row of batch) {
    nextOffset += 1
    if (isRowHiddenForViewer(row, moderationState)) continue
    page.push(row)
    if (page.length >= limit + 1) break
  }

  return { page, nextOffset }
}

export function finalizeVisibleThreadWindow<T>(
  page: T[],
  nextOffset: number,
  limit: number,
  exhausted: boolean,
): { visiblePage: T[]; nextCursorOffset: number | null; hasMore: boolean } {
  const hasMore = page.length > limit || !exhausted
  return {
    visiblePage: hasMore ? page.slice(0, limit) : page,
    nextCursorOffset: hasMore ? nextOffset : null,
    hasMore,
  }
}
