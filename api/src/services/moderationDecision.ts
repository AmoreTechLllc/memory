/**
 * One decision per post (and per author) from everything that bears on how it shows, on either network:
 *
 *  - labels from the labelers the viewer subscribes to, on the post and on its author's account (ATProto);
 *  - the author's own self-labels (ATProto) and sensitive flag and content warning (ActivityPub, Mastodon style);
 *  - the viewer's Pod settings: Off / Warn / Hide per label (per labeler or for every labeler), the adult content
 *    switch, sensitive media hide / warn / off, and whether content warnings start expanded;
 *  - the viewer's warn and blur keyword filters (hide filters and mutes remove posts before this).
 *
 * Label semantics follow Bluesky (@atproto/api moderation): a label's definition says what it blurs (content,
 * media or nothing) and how severe it is (alert, inform or none); Hide removes the post from lists but a post
 * opened directly stays reachable behind a cover; while adult content is off every adult-only label hides and
 * cannot be clicked through. The visibility rule is the Pod's own (label-preferences.mts effectiveLabelVisibility).
 * Pure: no I/O, so every rule is tested on its own (moderationDecision.test.ts).
 */
import type { ContentSafety } from './contentSafety'

export type LabelVisibility = 'ignore' | 'warn' | 'hide'
export type LabelPreference = { labeler: string | null, label: string, visibility: LabelVisibility }
export type SensitiveMediaSetting = 'hide' | 'warn' | 'off'

export type SubscribedLabeler = { did: string, name: string | null, enabled: boolean }

/** The viewer's settings, as the Pod's GET /api/dashboard/apps/moderation/labels gives them. */
export type LabelSettings = {
  labelers: SubscribedLabeler[]
  labels: LabelPreference[]
  adultContentEnabled: boolean
  sensitiveMedia: SensitiveMediaSetting
  expandContentWarnings: boolean
}

export const BLUESKY_MODERATION_DID = 'did:plc:ar7c4by46qjdydhdevvrndac'
export const BLACKSKY_MODERATION_DID = 'did:plc:d2mkddsbmnrgr3domzg5qexf'
/** The labelers every account follows unless it changed them on the Pod: Bluesky's and Blacksky's. */
export const DEFAULT_LABELERS: readonly SubscribedLabeler[] = Object.freeze([
  { did: BLUESKY_MODERATION_DID, name: 'Bluesky Moderation', enabled: true },
  { did: BLACKSKY_MODERATION_DID, name: 'Blacksky Moderation', enabled: true },
])

/** Used when the Pod's settings can't be read: adult content off, Mastodon's and Bluesky's defaults. */
export const DEFAULT_LABEL_SETTINGS: LabelSettings = Object.freeze({
  labelers: [...DEFAULT_LABELERS],
  labels: [],
  adultContentEnabled: false,
  sensitiveMedia: 'warn',
  expandContentWarnings: false,
}) as LabelSettings

export type LabelDefinition = {
  identifier: string
  severity: 'alert' | 'inform' | 'none'
  blurs: 'content' | 'media' | 'none'
  defaultSetting?: LabelVisibility
  adultOnly?: boolean
  /** false: the viewer can't change it (system labels). */
  configurable?: boolean
  /** The label's name for people, in English when the labeler gives one. */
  name?: string | null
}

/** Definitions labelers declare, by labeler DID then label value. */
export type LabelDefinitions = ReadonlyMap<string, ReadonlyMap<string, LabelDefinition>>

/** A label a labeler applies (com.atproto.label.defs#label, already verified, negations and expiries applied). */
export type AppliedLabel = { src: string, val: string, uri?: string, cts?: string }

export type ModerationAction = 'none' | 'inform' | 'blur-media' | 'cover' | 'hide'

export type ModerationReason = {
  kind: 'label' | 'account-label' | 'self-label' | 'sensitive' | 'content-warning' | 'keyword-filter'
  label?: string
  labeler?: string
  labelerName?: string | null
  severity?: LabelDefinition['severity']
  visibility?: LabelVisibility | SensitiveMediaSetting
  /** keyword-filter: the filter's title or the term that matched; content-warning: the warning. */
  title?: string | null
  adultOnly?: boolean
  /** What this reason alone does to the post. */
  action: Exclude<ModerationAction, 'none'>
}

export type ModerationDecision = {
  action: ModerationAction
  reasons: ModerationReason[]
  /**
   * An adult-only label while adult content is off covers or blurs something on the post (turned on only on the
   * Pod's website). Taken from every reason, not only the strongest.
   */
  adultLocked?: boolean
  /**
   * Something the post is covered or blurred by can't be opened (a system label such as !hide, or adultLocked).
   * Taken from every reason that covers or blurs, so a weaker locked reason (adult media) still locks under a
   * stronger unlocked one (a content warning). Without mediaLocked: nothing on the post opens.
   */
  noOverride?: boolean
  /** With a cover: the media stays blurred once the cover is opened (Mastodon's sensitive media under a warning). */
  blurMedia?: boolean
  /**
   * With a cover, blurMedia and noOverride: only the media is locked. The cover (a content warning or a keyword
   * filter) opens to show the text, and the media stays blurred and can't be revealed (adult media under a
   * content warning while adult content is off).
   */
  mediaLocked?: boolean
  /** Some labelers could not be read for this post: labels may be missing. */
  labelsUnavailable?: boolean
}

export type ViewContext = 'list' | 'view'

const RANK: Record<ModerationAction, number> = { none: 0, inform: 1, 'blur-media': 2, cover: 3, hide: 4 }

export const GLOBAL_LABEL_DEFINITIONS: ReadonlyMap<string, LabelDefinition> = new Map<string, LabelDefinition>([
  ['!hide', { identifier: '!hide', severity: 'alert', blurs: 'content', defaultSetting: 'hide', configurable: false, name: 'Hidden by moderators' }],
  ['!warn', { identifier: '!warn', severity: 'none', blurs: 'content', defaultSetting: 'warn', configurable: false, name: 'Content warning' }],
  ['porn', { identifier: 'porn', severity: 'none', blurs: 'media', defaultSetting: 'hide', adultOnly: true, name: 'Adult content' }],
  ['sexual', { identifier: 'sexual', severity: 'none', blurs: 'media', defaultSetting: 'warn', adultOnly: true, name: 'Sexually suggestive' }],
  ['nudity', { identifier: 'nudity', severity: 'none', blurs: 'media', defaultSetting: 'ignore', adultOnly: false, name: 'Non-sexual nudity' }],
  ['graphic-media', { identifier: 'graphic-media', severity: 'none', blurs: 'media', defaultSetting: 'warn', adultOnly: true, name: 'Graphic media' }],
])

/** Values an author may apply to their own post and Bluesky honours (the system labels are not among them). */
const SELF_APPLICABLE: ReadonlySet<string> = new Set(['porn', 'sexual', 'nudity', 'graphic-media'])
const LEGACY_TO_GLOBAL: Readonly<Record<string, string>> = { gore: 'graphic-media', nsfw: 'porn', suggestive: 'sexual' }
/** !no-unauthenticated only hides from signed-out viewers; Memory's viewers are signed in. */
const IGNORED_SYSTEM = new Set(['!no-unauthenticated'])

export function canonicalLabel(label: string): string {
  return LEGACY_TO_GLOBAL[label] ?? label
}

/** A labeler's own definition of the value first, then Bluesky's global one; none: Bluesky ignores the label. */
export function definitionFor(label: string, labeler: string | null, definitions: LabelDefinitions | null): LabelDefinition | null {
  const identifier = canonicalLabel(label)
  const own = labeler && !identifier.startsWith('!') ? definitions?.get(labeler)?.get(identifier) : undefined
  return own ?? GLOBAL_LABEL_DEFINITIONS.get(identifier) ?? null
}

/** What the viewer set for the label: the Pod's effectiveLabelVisibility rule. */
export function labelVisibility(
  label: string,
  labeler: string | null,
  definition: LabelDefinition | null,
  settings: LabelSettings,
): { visibility: LabelVisibility, adultLocked: boolean } {
  const identifier = canonicalLabel(label)
  if (definition?.configurable === false) return { visibility: definition.defaultSetting ?? 'hide', adultLocked: false }
  if (definition?.adultOnly && settings.adultContentEnabled !== true) return { visibility: 'hide', adultLocked: true }
  const own = labeler ? settings.labels.find(pref => pref.labeler === labeler && pref.label === identifier) : undefined
  if (own) return { visibility: own.visibility, adultLocked: false }
  const global = settings.labels.find(pref => pref.labeler === null && pref.label === identifier)
  if (global) return { visibility: global.visibility, adultLocked: false }
  if (definition) return { visibility: definition.defaultSetting ?? 'ignore', adultLocked: false }
  return { visibility: 'ignore', adultLocked: false }
}

type Cause = ModerationReason & { locked: boolean, noOverride: boolean }

function informOrNone(definition: LabelDefinition): 'inform' | 'none' {
  return definition.severity === 'none' ? 'none' : 'inform'
}

/** What one label does, by its target (the post or its author's account) and where the post is shown. */
function labelEffect(
  definition: LabelDefinition,
  visibility: LabelVisibility,
  target: 'content' | 'account',
  context: ViewContext,
  hasMedia: boolean,
): ModerationAction {
  if (visibility === 'ignore') return 'none'
  if (visibility === 'hide' && context === 'list') return 'hide'
  if (visibility === 'hide') {
    // Opened directly: reachable, behind a cover (or its media blurred, for a label that blurs media).
    if (target === 'content' && definition.blurs === 'media') return hasMedia ? 'blur-media' : 'cover'
    if (target === 'account' && definition.blurs === 'media') return informOrNone(definition)
    return 'cover'
  }
  // Warn.
  if (definition.blurs === 'content') {
    if (context === 'list' || definition.adultOnly) return 'cover'
    return informOrNone(definition)
  }
  if (definition.blurs === 'media') {
    if (target === 'account') return informOrNone(definition)
    return hasMedia ? 'blur-media' : informOrNone(definition)
  }
  return informOrNone(definition)
}

export type LabelNames = { labelerName?: (did: string) => string | null }

function labelCauses(
  labels: readonly AppliedLabel[],
  kind: 'label' | 'account-label' | 'self-label',
  target: 'content' | 'account',
  settings: LabelSettings,
  definitions: LabelDefinitions | null,
  context: ViewContext,
  hasMedia: boolean,
  names: LabelNames,
): Cause[] {
  const causes: Cause[] = []
  const seen = new Set<string>()
  for (const applied of labels) {
    const value = canonicalLabel(applied.val)
    if (IGNORED_SYSTEM.has(value)) continue
    const labeler = kind === 'self-label' ? null : applied.src
    if (kind === 'self-label' && !SELF_APPLICABLE.has(value)) continue
    const key = `${labeler ?? ''}\n${value}`
    if (seen.has(key)) continue
    seen.add(key)
    const definition = definitionFor(value, labeler, definitions)
    if (!definition) continue
    const { visibility, adultLocked } = labelVisibility(value, labeler, definition, settings)
    const action = labelEffect(definition, visibility, target, context, hasMedia)
    if (action === 'none') continue
    causes.push({
      kind,
      label: value,
      ...(labeler ? { labeler, labelerName: names.labelerName?.(labeler) ?? null } : {}),
      severity: definition.severity,
      visibility,
      adultOnly: definition.adultOnly === true,
      action,
      locked: adultLocked,
      noOverride: adultLocked || value === '!hide',
    })
  }
  return causes
}

export type PostModerationInput = {
  hasMedia: boolean
  contentSafety: ContentSafety
  /** Labels on the post from the viewer's labelers. */
  postLabels?: readonly AppliedLabel[]
  /** Labels on the author's account from the viewer's labelers. */
  accountLabels?: readonly AppliedLabel[]
  /** The viewer's own post: never removed, and its covers can always be opened (as Bluesky treats your own). */
  isOwn?: boolean
  /** A warn or blur keyword filter that matched. */
  keyword?: { action: 'warn' | 'blur', title: string | null } | null
  labelsUnavailable?: boolean
}

function combine(causes: Cause[], labelsUnavailable: boolean | undefined, isOwn: boolean): ModerationDecision {
  const sorted = [...causes].sort((a, b) => RANK[b.action] - RANK[a.action])
  const action: ModerationAction = sorted[0]?.action ?? 'none'
  const decision: ModerationDecision = {
    action,
    reasons: sorted.map(({ locked: _locked, noOverride: _noOverride, ...reason }) => reason),
  }
  // Locks come from every reason that covers or blurs, not only the strongest: an ordinary content warning or
  // keyword cover over locked adult media must never make that media revealable. (A locked inform-only reason,
  // such as an adult label on the author's account, covers nothing, so it locks nothing.)
  const locking = isOwn ? [] : sorted.filter(cause => RANK[cause.action] >= RANK['blur-media'])
  if (locking.some(cause => cause.locked)) decision.adultLocked = true
  if (locking.some(cause => cause.noOverride)) decision.noOverride = true
  if (action === 'cover' && sorted.some(cause => cause.action === 'blur-media')) {
    decision.blurMedia = true
    const coverLocked = locking.some(cause => cause.action === 'cover' && cause.noOverride)
    const mediaLocked = locking.some(cause => cause.action === 'blur-media' && cause.noOverride)
    if (mediaLocked && !coverLocked) decision.mediaLocked = true
  }
  if (labelsUnavailable) decision.labelsUnavailable = true
  return decision
}

/**
 * The decision for a post. In a list (feeds, replies) `hide` removes it; opened directly (`view`) it is never
 * removed: what would hide it puts it behind a cover instead.
 */
export function decidePost(
  input: PostModerationInput,
  settings: LabelSettings,
  definitions: LabelDefinitions | null,
  context: ViewContext,
  names: LabelNames = {},
): ModerationDecision {
  const isOwn = input.isOwn === true
  // Your own posts are never removed from your own lists.
  const effective: ViewContext = isOwn ? 'view' : context
  const { contentSafety, hasMedia } = input
  const causes: Cause[] = [
    ...labelCauses(input.postLabels ?? [], 'label', 'content', settings, definitions, effective, hasMedia, names),
    ...labelCauses(input.accountLabels ?? [], 'account-label', 'account', settings, definitions, effective, hasMedia, names),
    ...labelCauses(contentSafety.selfLabels.map(val => ({ src: '', val })), 'self-label', 'content', settings, definitions, effective, hasMedia, names),
  ]

  if (contentSafety.contentWarning) {
    causes.push({
      kind: 'content-warning',
      title: contentSafety.contentWarning,
      action: settings.expandContentWarnings ? 'inform' : 'cover',
      locked: false,
      noOverride: false,
    })
  }

  // Mastodon's "media marked as sensitive": the author's flag, unless self-labels already say what the media is
  // (those follow the label settings above, so a post isn't judged twice).
  const labelledByAuthor = contentSafety.selfLabels.some(label => SELF_APPLICABLE.has(canonicalLabel(label)))
  if (contentSafety.sensitive && hasMedia && !labelledByAuthor && settings.sensitiveMedia !== 'off') {
    const action: ModerationReason['action'] = settings.sensitiveMedia === 'hide' && effective === 'list' ? 'hide' : 'blur-media'
    causes.push({ kind: 'sensitive', visibility: settings.sensitiveMedia, action, locked: false, noOverride: false })
  }

  if (input.keyword) {
    causes.push({
      kind: 'keyword-filter',
      title: input.keyword.title,
      action: input.keyword.action === 'blur' ? 'blur-media' : 'cover',
      locked: false,
      noOverride: false,
    })
  }

  return combine(causes, input.labelsUnavailable, isOwn)
}

/**
 * The decision for an account (a post's author, a profile): its labels from the viewer's labelers. blur-media here
 * means its avatar and banner are blurred; cover, that its profile is behind a warning; hide, that its posts are
 * left out of lists.
 */
export function decideAccount(
  accountLabels: readonly AppliedLabel[],
  settings: LabelSettings,
  definitions: LabelDefinitions | null,
  names: LabelNames = {},
  options: { isOwn?: boolean, labelsUnavailable?: boolean } = {},
): ModerationDecision {
  const causes: Cause[] = []
  const seen = new Set<string>()
  for (const applied of accountLabels) {
    const value = canonicalLabel(applied.val)
    if (IGNORED_SYSTEM.has(value)) continue
    const key = `${applied.src}\n${value}`
    if (seen.has(key)) continue
    seen.add(key)
    const definition = definitionFor(value, applied.src, definitions)
    if (!definition) continue
    const { visibility, adultLocked } = labelVisibility(value, applied.src, definition, settings)
    if (visibility === 'ignore') continue
    let action: ModerationAction
    if (visibility === 'hide' && !options.isOwn) action = 'hide'
    else if (definition.blurs === 'media') action = 'blur-media'
    else if (definition.blurs === 'content') action = 'cover'
    else action = informOrNone(definition)
    if (action === 'none') continue
    causes.push({
      kind: 'account-label',
      label: value,
      labeler: applied.src,
      labelerName: names.labelerName?.(applied.src) ?? null,
      severity: definition.severity,
      visibility,
      adultOnly: definition.adultOnly === true,
      action,
      locked: adultLocked,
      noOverride: adultLocked || value === '!hide',
    })
  }
  return combine(causes, options.labelsUnavailable, options.isOwn === true)
}

/** The labels to show on a post or account: each once, with its labeler's name and the label's own name. */
export function publicLabels(
  labels: readonly AppliedLabel[],
  definitions: LabelDefinitions | null,
  names: LabelNames = {},
): Array<{ src: string, val: string, labelerName?: string | null, name?: string | null }> {
  const out: Array<{ src: string, val: string, labelerName?: string | null, name?: string | null }> = []
  const seen = new Set<string>()
  for (const label of labels) {
    const key = `${label.src}\n${label.val}`
    if (seen.has(key)) continue
    seen.add(key)
    const definition = definitionFor(label.val, label.src, definitions)
    out.push({ src: label.src, val: label.val, labelerName: names.labelerName?.(label.src) ?? null, name: definition?.name ?? null })
  }
  return out
}
