import { describe, expect, it } from 'bun:test'
import { NO_CONTENT_SAFETY, type ContentSafety } from './contentSafety'
import {
  BLACKSKY_MODERATION_DID,
  BLUESKY_MODERATION_DID,
  DEFAULT_LABEL_SETTINGS,
  decideAccount,
  decidePost,
  labelVisibility,
  definitionFor,
  publicLabels,
  type LabelDefinition,
  type LabelSettings,
} from './moderationDecision'

const BSKY = BLUESKY_MODERATION_DID
const CUSTOM = 'did:plc:customlabeler'
const safety = (overrides: Partial<ContentSafety> = {}): ContentSafety => ({ ...NO_CONTENT_SAFETY, selfLabels: [], ...overrides })
const settings = (overrides: Partial<LabelSettings> = {}): LabelSettings => ({ ...DEFAULT_LABEL_SETTINGS, ...overrides })
const definitions = new Map<string, Map<string, LabelDefinition>>([
  [CUSTOM, new Map<string, LabelDefinition>([
    ['spoiler', { identifier: 'spoiler', severity: 'inform', blurs: 'content', defaultSetting: 'warn', name: 'Spoiler' }],
    ['rude', { identifier: 'rude', severity: 'alert', blurs: 'none', defaultSetting: 'warn' }],
    ['gross', { identifier: 'gross', severity: 'none', blurs: 'media', defaultSetting: 'warn' }],
    ['explicit', { identifier: 'explicit', severity: 'none', blurs: 'content', defaultSetting: 'warn', adultOnly: true }],
    ['quiet', { identifier: 'quiet', severity: 'none', blurs: 'none', defaultSetting: 'warn' }],
  ])],
])

describe('labelVisibility (the Pod rule)', () => {
  it('uses Bluesky defaults: porn hide, sexual warn, nudity ignore, graphic-media warn, adult ones hidden while adult content is off', () => {
    const adultOn = settings({ adultContentEnabled: true })
    expect(labelVisibility('porn', BSKY, definitionFor('porn', BSKY, null), adultOn).visibility).toBe('hide')
    expect(labelVisibility('sexual', BSKY, definitionFor('sexual', BSKY, null), adultOn).visibility).toBe('warn')
    expect(labelVisibility('nudity', BSKY, definitionFor('nudity', BSKY, null), adultOn).visibility).toBe('ignore')
    expect(labelVisibility('graphic-media', BSKY, definitionFor('graphic-media', BSKY, null), adultOn).visibility).toBe('warn')
    for (const label of ['porn', 'sexual', 'graphic-media']) {
      expect(labelVisibility(label, BSKY, definitionFor(label, BSKY, null), settings())).toEqual({ visibility: 'hide', adultLocked: true })
    }
    // Nudity is not adult-only.
    expect(labelVisibility('nudity', BSKY, definitionFor('nudity', BSKY, null), settings()).visibility).toBe('ignore')
  })

  it('takes the labeler-specific setting over the one for every labeler, and old label names as the new ones', () => {
    const prefs = settings({
      adultContentEnabled: true,
      labels: [
        { labeler: null, label: 'sexual', visibility: 'ignore' },
        { labeler: BSKY, label: 'sexual', visibility: 'hide' },
        { labeler: null, label: 'graphic-media', visibility: 'ignore' },
      ],
    })
    expect(labelVisibility('sexual', BSKY, definitionFor('sexual', BSKY, null), prefs).visibility).toBe('hide')
    expect(labelVisibility('sexual', BLACKSKY_MODERATION_DID, definitionFor('sexual', BLACKSKY_MODERATION_DID, null), prefs).visibility).toBe('ignore')
    expect(labelVisibility('gore', BSKY, definitionFor('gore', BSKY, null), prefs).visibility).toBe('ignore')
  })

  it('never lets a setting change the system labels', () => {
    const prefs = settings({ labels: [{ labeler: BSKY, label: '!hide', visibility: 'ignore' }] })
    expect(labelVisibility('!hide', BSKY, definitionFor('!hide', BSKY, null), prefs).visibility).toBe('hide')
  })

  it('ignores a custom value its labeler does not define', () => {
    expect(definitionFor('made-up', CUSTOM, definitions)).toBeNull()
    const decision = decidePost({ hasMedia: true, contentSafety: safety(), postLabels: [{ src: CUSTOM, val: 'made-up' }] }, settings(), definitions, 'list')
    expect(decision.action).toBe('none')
  })
})

describe('decidePost: labelers', () => {
  it('hides a porn-labelled post from lists and keeps it reachable, media blurred and locked, when opened', () => {
    const input = { hasMedia: true, contentSafety: safety(), postLabels: [{ src: BSKY, val: 'porn' }] }
    const list = decidePost(input, settings(), null, 'list')
    expect(list.action).toBe('hide')
    expect(list.adultLocked).toBe(true)
    const view = decidePost(input, settings(), null, 'view')
    expect(view.action).toBe('blur-media')
    expect(view.adultLocked).toBe(true)
    expect(view.noOverride).toBe(true)
    expect(view.reasons[0]).toMatchObject({ kind: 'label', label: 'porn', labeler: BSKY, adultOnly: true })
  })

  it('with adult content on, sexual blurs media (Warn) and nothing is locked', () => {
    const decision = decidePost({ hasMedia: true, contentSafety: safety(), postLabels: [{ src: BSKY, val: 'sexual' }] }, settings({ adultContentEnabled: true }), null, 'list')
    expect(decision).toMatchObject({ action: 'blur-media' })
    expect(decision.adultLocked).toBeUndefined()
  })

  it('a media label on a post without media is a badge at most', () => {
    const decision = decidePost({ hasMedia: false, contentSafety: safety(), postLabels: [{ src: CUSTOM, val: 'gross' }] }, settings(), definitions, 'list')
    expect(decision.action).toBe('none')
  })

  it('a label that blurs content covers in lists; opened directly it is a badge unless adult-only', () => {
    const input = { hasMedia: false, contentSafety: safety(), postLabels: [{ src: CUSTOM, val: 'spoiler' }] }
    expect(decidePost(input, settings(), definitions, 'list').action).toBe('cover')
    expect(decidePost(input, settings(), definitions, 'view').action).toBe('inform')
    const adult = { ...input, postLabels: [{ src: CUSTOM, val: 'explicit' }] }
    expect(decidePost(adult, settings({ adultContentEnabled: true }), definitions, 'view').action).toBe('cover')
    expect(decidePost(adult, settings(), definitions, 'list')).toMatchObject({ action: 'hide', adultLocked: true })
  })

  it('a label that blurs nothing informs by its severity, and none means nothing to show', () => {
    expect(decidePost({ hasMedia: false, contentSafety: safety(), postLabels: [{ src: CUSTOM, val: 'rude' }] }, settings(), definitions, 'list'))
      .toMatchObject({ action: 'inform', reasons: [{ kind: 'label', severity: 'alert' }] })
    expect(decidePost({ hasMedia: false, contentSafety: safety(), postLabels: [{ src: CUSTOM, val: 'quiet' }] }, settings(), definitions, 'list').action).toBe('none')
  })

  it('Off for a label lets the post through', () => {
    const prefs = settings({ labels: [{ labeler: CUSTOM, label: 'spoiler', visibility: 'ignore' }] })
    expect(decidePost({ hasMedia: false, contentSafety: safety(), postLabels: [{ src: CUSTOM, val: 'spoiler' }] }, prefs, definitions, 'list').action).toBe('none')
  })

  it('Hide on a custom label removes the post from lists and covers it when opened', () => {
    const prefs = settings({ labels: [{ labeler: CUSTOM, label: 'rude', visibility: 'hide' }] })
    const input = { hasMedia: false, contentSafety: safety(), postLabels: [{ src: CUSTOM, val: 'rude' }] }
    expect(decidePost(input, prefs, definitions, 'list').action).toBe('hide')
    expect(decidePost(input, prefs, definitions, 'view').action).toBe('cover')
  })

  it('!hide hides and cannot be opened; !no-unauthenticated means nothing to signed-in viewers', () => {
    const decision = decidePost({ hasMedia: false, contentSafety: safety(), postLabels: [{ src: BSKY, val: '!hide' }] }, settings(), null, 'view')
    expect(decision).toMatchObject({ action: 'cover', noOverride: true })
    expect(decidePost({ hasMedia: false, contentSafety: safety(), postLabels: [{ src: BSKY, val: '!no-unauthenticated' }] }, settings(), null, 'list').action).toBe('none')
  })

  it('applies account labels to the author\'s posts', () => {
    const decision = decidePost({ hasMedia: false, contentSafety: safety(), accountLabels: [{ src: CUSTOM, val: 'spoiler' }] }, settings(), definitions, 'list')
    expect(decision).toMatchObject({ action: 'cover', reasons: [{ kind: 'account-label', label: 'spoiler', labeler: CUSTOM }] })
  })

  it('never removes or locks the viewer\'s own posts', () => {
    const decision = decidePost({ hasMedia: true, contentSafety: safety(), postLabels: [{ src: BSKY, val: 'porn' }], isOwn: true }, settings(), null, 'list')
    expect(decision.action).toBe('blur-media')
    expect(decision.adultLocked).toBeUndefined()
  })

  it('names the labeler and marks labels that could not be read', () => {
    const names = { labelerName: (did: string) => (did === BSKY ? 'Bluesky Moderation' : null) }
    const decision = decidePost({ hasMedia: true, contentSafety: safety(), postLabels: [{ src: BSKY, val: 'graphic-media' }], labelsUnavailable: true }, settings({ adultContentEnabled: true }), null, 'list', names)
    expect(decision).toMatchObject({ action: 'blur-media', labelsUnavailable: true, reasons: [{ labelerName: 'Bluesky Moderation' }] })
  })
})

describe('decidePost: locks under a stronger cover', () => {
  const porn = { hasMedia: true, contentSafety: safety({ selfLabels: ['porn'], contentWarning: 'cw' }) }

  it('adult media under a content warning: the warning opens to the text, the media stays blurred and locked', () => {
    const decision = decidePost(porn, settings(), null, 'view')
    expect(decision).toMatchObject({ action: 'cover', blurMedia: true, mediaLocked: true, adultLocked: true, noOverride: true })
    expect(decision.reasons.map(reason => reason.kind)).toEqual(['content-warning', 'self-label'])
  })

  it('adult media under a warn keyword filter, and under a labeler\'s label, keeps the media locked too', () => {
    const keyword = decidePost({ hasMedia: true, contentSafety: safety(), postLabels: [{ src: BSKY, val: 'sexual' }], keyword: { action: 'warn', title: 'Politics' } }, settings(), null, 'view')
    expect(keyword).toMatchObject({ action: 'cover', blurMedia: true, mediaLocked: true, adultLocked: true, noOverride: true })
  })

  it('a locked cover locks everything: no mediaLocked, so nothing on the post opens', () => {
    const decision = decidePost({ hasMedia: true, contentSafety: safety({ contentWarning: 'cw' }), postLabels: [{ src: BSKY, val: '!hide' }, { src: BSKY, val: 'porn' }] }, settings(), null, 'view')
    expect(decision).toMatchObject({ action: 'cover', blurMedia: true, noOverride: true, adultLocked: true })
    expect(decision.mediaLocked).toBeUndefined()
  })

  it('nothing is locked with adult content on, or on the viewer\'s own post', () => {
    for (const decision of [decidePost(porn, settings({ adultContentEnabled: true }), null, 'view'), decidePost({ ...porn, isOwn: true }, settings(), null, 'view')]) {
      expect(decision).toMatchObject({ action: 'cover', blurMedia: true })
      expect(decision.mediaLocked).toBeUndefined()
      expect(decision.noOverride).toBeUndefined()
      expect(decision.adultLocked).toBeUndefined()
    }
  })

  it('an ordinary warning over ordinary sensitive media stays openable', () => {
    const decision = decidePost({ hasMedia: true, contentSafety: safety({ sensitive: true, contentWarning: 'cw' }) }, settings(), null, 'view')
    expect(decision).toMatchObject({ action: 'cover', blurMedia: true })
    expect(decision.mediaLocked).toBeUndefined()
    expect(decision.noOverride).toBeUndefined()
  })
})

describe('decidePost: what the author said', () => {
  it('honours self-labels as Bluesky does: adult ones hide while adult content is off', () => {
    const input = { hasMedia: true, contentSafety: safety({ sensitive: true, selfLabels: ['graphic-media'] }) }
    expect(decidePost(input, settings(), null, 'list')).toMatchObject({ action: 'hide', adultLocked: true, reasons: [{ kind: 'self-label', label: 'graphic-media' }] })
    expect(decidePost(input, settings({ adultContentEnabled: true }), null, 'list').action).toBe('blur-media')
  })

  it('ignores self-applied system labels and custom values', () => {
    const decision = decidePost({ hasMedia: true, contentSafety: safety({ selfLabels: ['!hide', '!warn', 'whatever'] }) }, settings(), null, 'list')
    expect(decision.action).toBe('none')
  })

  it('a content warning covers the post, or shows expanded with the warning when the viewer expands them', () => {
    const input = { hasMedia: false, contentSafety: safety({ sensitive: true, contentWarning: 'Spoilers for the finale' }) }
    expect(decidePost(input, settings(), null, 'list')).toMatchObject({ action: 'cover', reasons: [{ kind: 'content-warning', title: 'Spoilers for the finale' }] })
    expect(decidePost(input, settings({ expandContentWarnings: true }), null, 'list').action).toBe('inform')
  })

  it('media marked sensitive: warn blurs it, hide leaves the post out of lists, off shows it', () => {
    const input = { hasMedia: true, contentSafety: safety({ sensitive: true }) }
    expect(decidePost(input, settings({ sensitiveMedia: 'warn' }), null, 'list')).toMatchObject({ action: 'blur-media', reasons: [{ kind: 'sensitive' }] })
    expect(decidePost(input, settings({ sensitiveMedia: 'hide' }), null, 'list').action).toBe('hide')
    expect(decidePost(input, settings({ sensitiveMedia: 'hide' }), null, 'view').action).toBe('blur-media')
    expect(decidePost(input, settings({ sensitiveMedia: 'off' }), null, 'list').action).toBe('none')
  })

  it('a sensitive post without media, and a post with media nobody flagged, show as they are', () => {
    expect(decidePost({ hasMedia: false, contentSafety: safety({ sensitive: true }) }, settings(), null, 'list').action).toBe('none')
    expect(decidePost({ hasMedia: true, contentSafety: safety() }, settings({ sensitiveMedia: 'hide' }), null, 'list').action).toBe('none')
  })

  it('a warning over sensitive media covers the post and keeps the media blurred once opened', () => {
    const decision = decidePost({ hasMedia: true, contentSafety: safety({ sensitive: true, contentWarning: 'cw' }) }, settings(), null, 'list')
    expect(decision).toMatchObject({ action: 'cover', blurMedia: true })
    expect(decision.reasons.map(reason => reason.kind)).toEqual(['content-warning', 'sensitive'])
  })

  it('does not judge a self-labelled post twice by its sensitive flag', () => {
    const decision = decidePost({ hasMedia: true, contentSafety: safety({ sensitive: true, selfLabels: ['nudity'] }) }, settings({ sensitiveMedia: 'hide' }), null, 'list')
    expect(decision.action).toBe('none')
  })

  it('takes warn and blur keyword filters as covers and media blurs', () => {
    expect(decidePost({ hasMedia: false, contentSafety: safety(), keyword: { action: 'warn', title: 'Politics' } }, settings(), null, 'list'))
      .toMatchObject({ action: 'cover', reasons: [{ kind: 'keyword-filter', title: 'Politics' }] })
    expect(decidePost({ hasMedia: true, contentSafety: safety(), keyword: { action: 'blur', title: null } }, settings(), null, 'list').action).toBe('blur-media')
  })

  it('the strongest reason decides and comes first', () => {
    const decision = decidePost({
      hasMedia: true,
      contentSafety: safety({ contentWarning: 'cw' }),
      postLabels: [{ src: CUSTOM, val: 'rude' }, { src: CUSTOM, val: 'gross' }],
    }, settings(), definitions, 'list')
    expect(decision.action).toBe('cover')
    expect(decision.reasons.map(reason => reason.action)).toEqual(['cover', 'blur-media', 'inform'])
  })
})

describe('decideAccount and publicLabels', () => {
  it('blurs the avatar for a media label, covers the profile for a content label, hides for Hide', () => {
    expect(decideAccount([{ src: CUSTOM, val: 'gross' }], settings(), definitions).action).toBe('blur-media')
    expect(decideAccount([{ src: CUSTOM, val: 'spoiler' }], settings(), definitions).action).toBe('cover')
    expect(decideAccount([{ src: BSKY, val: 'porn' }], settings(), null)).toMatchObject({ action: 'hide', adultLocked: true })
    expect(decideAccount([], settings(), null)).toEqual({ action: 'none', reasons: [] })
  })

  it('lists each label once with the labeler and label names', () => {
    const names = { labelerName: (did: string) => (did === CUSTOM ? 'Custom' : null) }
    expect(publicLabels([{ src: CUSTOM, val: 'spoiler' }, { src: CUSTOM, val: 'spoiler' }, { src: BSKY, val: 'porn' }], definitions, names)).toEqual([
      { src: CUSTOM, val: 'spoiler', labelerName: 'Custom', name: 'Spoiler' },
      { src: BSKY, val: 'porn', labelerName: null, name: 'Adult content' },
    ])
  })
})
