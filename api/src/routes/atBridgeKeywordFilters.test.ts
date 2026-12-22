import { describe, expect, it } from 'bun:test'
import {
  applyViewerWarningFlags,
  filterViewerModeratedRows,
  type ThreadProjectionRow,
  type ViewerModerationFilter,
  type ViewerModerationState,
} from './atBridgeViewerProjection'
import { normalizeViewerFilter, podFilterOf } from './atBridge'

function row(overrides: Partial<ThreadProjectionRow> = {}): ThreadProjectionRow {
  return {
    authorWebId: 'https://pods.example/users/alice',
    source: 'activitypods',
    atUri: null,
    objectUri: 'https://pods.example/posts/1',
    content: 'the finale twist was wild',
    title: null,
    summary: null,
    hashtags: ['photography'],
    createdAt: new Date('2026-12-20T10:00:00.000Z'),
    ...overrides,
  }
}

function state(filters: ViewerModerationFilter[], filterContext?: ViewerModerationState['filterContext']): ViewerModerationState {
  return {
    hiddenSubjectKeys: new Set(),
    filters,
    filterContext,
    sensitiveMediaAction: 'off',
    atprotoLabelerAction: 'off',
    hasEnabledAtprotoLabelers: false,
  }
}

const base = { matchType: 'word' as const, terms: ['twist'], includeHashtagVariants: true }

describe('keyword filters in feeds and threads', () => {
  it('a warn filter puts the post behind a warning instead of skipping it', () => {
    const s = state([{ ...base, action: 'warn', presentation: 'dim', title: 'Spoilers' }])
    const [flagged] = applyViewerWarningFlags([row()], s)
    expect(flagged.moderationWarning).toEqual({
      reason: 'keyword-filter',
      message: 'Filtered: Spoilers',
      filterAction: 'warn',
      presentation: 'dim',
      filterTitle: 'Spoilers',
    })
    expect(filterViewerModeratedRows([row()], s).visible).toHaveLength(1)
  })

  it('a blur filter flags only posts with media', () => {
    const s = state([{ ...base, action: 'blur' }])
    expect(applyViewerWarningFlags([row()], s)[0].moderationWarning).toBeNull()
    expect(applyViewerWarningFlags([row({ hasMedia: true })], s)[0].moderationWarning?.filterAction).toBe('blur')
  })

  it('a blur filter on a post without media does not stop a later warn filter', () => {
    const s = state([{ ...base, action: 'blur' }, { ...base, action: 'warn' }])
    expect(applyViewerWarningFlags([row()], s)[0].moderationWarning?.filterAction).toBe('warn')
  })

  it('a filter limited to other views does not apply here', () => {
    const filter: ViewerModerationFilter = { ...base, action: 'hide', contexts: ['thread'] }
    expect(filterViewerModeratedRows([row()], state([filter], 'home')).visible).toHaveLength(1)
    expect(filterViewerModeratedRows([row()], state([filter], 'thread')).visible).toHaveLength(0)
  })

  it('a tags-only filter ignores the text', () => {
    const textMatch: ViewerModerationFilter = { ...base, action: 'hide', scope: 'tags' }
    expect(filterViewerModeratedRows([row()], state([textMatch])).visible).toHaveLength(1)
    const tagMatch: ViewerModerationFilter = { ...base, terms: ['photography'], action: 'hide', scope: 'tags' }
    expect(filterViewerModeratedRows([row()], state([tagMatch])).visible).toHaveLength(0)
  })
})

describe('normalizeViewerFilter', () => {
  const now = Date.parse('2026-12-22T00:00:00Z')

  it('drops a paused filter or one past its end date', () => {
    expect(normalizeViewerFilter({ action: 'hide', pattern: 'x', enabled: false }, now)).toBeNull()
    expect(normalizeViewerFilter({ action: 'hide', pattern: 'x', expiresAt: '2026-12-21T00:00:00Z' }, now)).toBeNull()
    expect(normalizeViewerFilter({ action: 'hide', pattern: 'x', expiresAt: '2026-12-23T00:00:00Z' }, now)).not.toBeNull()
  })

  it('reads a single context the Pod sent as one value, and drops unknown ones', () => {
    expect(normalizeViewerFilter({ action: 'blur', pattern: 'x', contexts: 'home' }, now)?.contexts).toEqual(['home'])
    expect(normalizeViewerFilter({ action: 'hide', pattern: 'x', contexts: ['timeline'] }, now)?.contexts).toBeNull()
  })

  it('keeps a presentation only on a warn filter', () => {
    expect(normalizeViewerFilter({ action: 'warn', pattern: 'x', presentation: 'tag' }, now)?.presentation).toBe('tag')
    expect(normalizeViewerFilter({ action: 'hide', pattern: 'x', presentation: 'tag' }, now)?.presentation).toBeNull()
  })
})

describe('podFilterOf', () => {
  it('hands apps the Pod filter, lists as lists', () => {
    const filter = podFilterOf({ id: 'https://pod.example/data/filters/1', pattern: 'gore', terms: 'gore', action: 'blur', contexts: 'home', enabled: false })
    expect(filter).toMatchObject({ id: 'https://pod.example/data/filters/1', terms: ['gore'], contexts: ['home'], enabled: false, action: 'blur', scope: 'text' })
  })
})
