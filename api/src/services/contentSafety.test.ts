import { describe, expect, it } from 'bun:test'
import {
  apObjectHasMedia,
  contentSafetyFromApObject,
  contentSafetyFromCanonical,
  contentSafetyOf,
  normalizeContentWarning,
  selfLabelsFromAtRecord,
} from './contentSafety'

describe('content safety from each network', () => {
  it('reads Mastodon\'s sensitive flag and a note\'s summary as its content warning', () => {
    expect(contentSafetyFromApObject({ sensitive: true, summary: '<p>Spoilers &amp; more</p>' }, 'note'))
      .toEqual({ sensitive: true, contentWarning: 'Spoilers & more', selfLabels: [] })
    expect(contentSafetyFromApObject({ nsfw: 'true' }, 'note').sensitive).toBe(true)
    expect(contentSafetyFromApObject({ 'as:sensitive': true }, 'note').sensitive).toBe(true)
    expect(contentSafetyFromApObject({ summary: '  ' }, 'note')).toEqual({ sensitive: false, contentWarning: null, selfLabels: [] })
  })

  it('keeps an article\'s summary as its teaser unless the article is marked sensitive', () => {
    expect(contentSafetyFromApObject({ summary: 'A teaser' }, 'article').contentWarning).toBeNull()
    expect(contentSafetyFromApObject({ summary: 'Graphic', sensitive: true }, 'article').contentWarning).toBe('Graphic')
  })

  it('tells media attachments from other attachments', () => {
    expect(apObjectHasMedia({ attachment: [{ type: 'Document', mediaType: 'image/png', url: 'https://x/a.png' }] })).toBe(true)
    expect(apObjectHasMedia({ attachment: { type: 'Video', url: 'https://x/a' } })).toBe(true)
    expect(apObjectHasMedia({ attachment: [{ type: 'PropertyValue', name: 'x' }, { type: 'Document', mediaType: 'application/pdf' }] })).toBe(false)
    expect(apObjectHasMedia({})).toBe(false)
  })

  it('reads ATProto self-labels from a post record', () => {
    expect(selfLabelsFromAtRecord({
      text: 'hi',
      labels: { $type: 'com.atproto.label.defs#selfLabels', values: [{ val: 'nudity' }, { val: 'NUDITY' }, { val: 'bad value!' }, { val: 'graphic-media' }] },
    })).toEqual(['nudity', 'graphic-media'])
    expect(selfLabelsFromAtRecord({ labels: { $type: 'other', values: [{ val: 'porn' }] } })).toEqual([])
    expect(selfLabelsFromAtRecord({ text: 'none' })).toEqual([])
  })

  it('reads the sidecar\'s canonical contentSafety, and marks a post with an adult self-label sensitive', () => {
    expect(contentSafetyFromCanonical({ sensitive: false, contentWarning: 'cw', selfLabels: ['porn'] }))
      .toEqual({ sensitive: true, contentWarning: 'cw', selfLabels: ['porn'] })
    expect(contentSafetyFromCanonical(null)).toEqual({ sensitive: false, contentWarning: null, selfLabels: [] })
  })

  it('bounds and cleans what it keeps', () => {
    expect(normalizeContentWarning('a'.repeat(5000))?.length).toBe(2048)
    expect(contentSafetyOf({ sensitive: null, contentWarning: ' x<br>y ', selfLabels: null })).toEqual({ sensitive: false, contentWarning: 'x y', selfLabels: [] })
  })
})
