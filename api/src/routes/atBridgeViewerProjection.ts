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

export type ViewerModerationState = {
  hiddenSubjectKeys: Set<string>
  filters: ViewerModerationFilter[]
  /** The view these rows are for; a filter limited to other contexts doesn't apply. Unset: every filter applies. */
  filterContext?: FilterContext
  sensitiveMediaAction: ModerationVisibilityAction
  atprotoLabelerAction: ModerationVisibilityAction
  hasEnabledAtprotoLabelers: boolean
}

export type ModerationWarning = {
  reason: 'sensitive-media' | 'atproto-labeler' | 'keyword-filter'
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
  moderationWarning?: ModerationWarning | null
  createdAt: Date | null
  replyParentUri?: string | null
  replyRootUri?: string | null
  threadReplyCount?: number | null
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

function matchesViewerKeywordFilter(row: ThreadProjectionRow, state: ViewerModerationState): boolean {
  return matchingViewerKeywordFilter(row, state.filters, state.filterContext, REMOVING_ACTIONS) !== null
}

function rowHasMedia(row: ThreadProjectionRow): boolean {
  return row.hasMedia === true
}

function shouldHideForMediaPolicy(row: ThreadProjectionRow, state: ViewerModerationState): boolean {
  if (!rowHasMedia(row)) return false

  if (state.sensitiveMediaAction === 'hide') {
    return true
  }

  if (
    state.hasEnabledAtprotoLabelers &&
    row.source === 'atproto' &&
    state.atprotoLabelerAction === 'hide'
  ) {
    return true
  }

  return false
}

function resolveWarningForRow(row: ThreadProjectionRow, state: ViewerModerationState): ModerationWarning | null {
  const keyword = matchingViewerKeywordFilter(row, state.filters, state.filterContext, WARNING_ACTIONS)
  // A blur filter only has something to blur on a post with media; a warn filter covers the whole post.
  if (keyword && (keyword.filter.action === 'warn' || rowHasMedia(row))) {
    const filterTitle = keyword.filter.title ?? keyword.term
    return {
      reason: 'keyword-filter',
      message: keyword.filter.action === 'blur' ? `Media blurred: ${filterTitle}` : `Filtered: ${filterTitle}`,
      filterAction: keyword.filter.action === 'blur' ? 'blur' : 'warn',
      presentation: keyword.filter.action === 'warn' ? keyword.filter.presentation ?? null : null,
      filterTitle,
    }
  }

  if (!rowHasMedia(row)) return null

  if (
    state.hasEnabledAtprotoLabelers &&
    row.source === 'atproto' &&
    state.atprotoLabelerAction === 'warn'
  ) {
    return {
      reason: 'atproto-labeler',
      message: 'Hidden preview: trusted ATProto labelers flagged this media as sensitive.',
    }
  }

  if (state.sensitiveMediaAction === 'warn') {
    return {
      reason: 'sensitive-media',
      message: 'Hidden preview: your sensitive media preference is set to warn.',
    }
  }

  return null
}

export function isRowHiddenForViewer(row: ThreadProjectionRow, state: ViewerModerationState | null): boolean {
  if (!state) return false

  const rowSubjectKeys = getRowSubjectKeys(row)
  for (const key of rowSubjectKeys) {
    if (state.hiddenSubjectKeys.has(key)) return true
  }

  if (matchesViewerKeywordFilter(row, state)) return true
  if (shouldHideForMediaPolicy(row, state)) return true

  return false
}

export function filterViewerModeratedRows<T extends ThreadProjectionRow>(
  rows: T[],
  state: ViewerModerationState | null,
): { visible: T[]; hiddenCount: number } {
  if (!state || rows.length === 0) {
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

export function applyViewerWarningFlags<T extends ThreadProjectionRow>(
  rows: T[],
  state: ViewerModerationState | null,
): T[] {
  if (!state || rows.length === 0) return rows

  return rows.map(row => {
    const warning = resolveWarningForRow(row, state)
    return {
      ...row,
      moderationWarning: warning,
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
    if (!metrics) return row

    return {
      ...row,
      threadReplyCount: metrics.replyCount,
      threadParticipantCount: metrics.participantCount,
      threadLastActivityAt: metrics.lastActivityAt,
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
