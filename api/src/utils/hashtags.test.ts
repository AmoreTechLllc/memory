import { describe, expect, it } from 'bun:test'
import {
  extractHashtagsFromFacets,
  extractHashtagsFromText,
  mergeHashtags,
  normalizeHashtag,
  toActivityPubHashtagTags,
} from './hashtags'

describe('hashtags utils', () => {
  it('normalizes raw hashtag tokens', () => {
    expect(normalizeHashtag('Fediverse')).toBe('#fediverse')
    expect(normalizeHashtag('#InterOp_2026')).toBe('#interop_2026')
    expect(normalizeHashtag('#')).toBeNull()
  })

  it('takes tags in scripts that write vowels with marks, and the dots allowed inside a tag', () => {
    expect(normalizeHashtag('हिन्दी')).toBe('#हिन्दी')
    expect(extractHashtagsFromText('#ภาษาไทย and #ぼっち・ざ・ろっく, #jazz·')).toEqual(['#ภาษาไทย', '#ぼっち・ざ・ろっく', '#jazz'])
    expect(normalizeHashtag('two words')).toBeNull()
    expect(normalizeHashtag('a'.repeat(64))).toBe(`#${'a'.repeat(64)}`)
    expect(normalizeHashtag('a'.repeat(65))).toBeNull()
  })

  it('extracts hashtags from text and deduplicates', () => {
    expect(extractHashtagsFromText('Hello #Fediverse and #fediverse #ActivityPub')).toEqual([
      '#fediverse',
      '#activitypub',
    ])
  })

  it('extracts canonical facet tags for the Bluesky-facing feed path', () => {
    expect(
      extractHashtagsFromFacets([
        {
          features: [
            { tag: 'Fediverse' },
            { tag: '#Interop' },
            { tag: 'fediverse' },
            { tag: '' },
            { type: 'app.bsky.richtext.facet#link', uri: 'https://example.com' },
          ],
        },
      ]),
    ).toEqual(['#fediverse', '#interop'])
  })

  it('merges in-band and out-of-band hashtags', () => {
    expect(mergeHashtags('Shipping #FEP', ['interop', '#fep', '  #ActivityPub  '])).toEqual([
      '#fep',
      '#interop',
      '#activitypub',
    ])
  })

  it('maps hashtags to ActivityPub tag objects', () => {
    expect(toActivityPubHashtagTags(['#fediverse'], 'https://memory.example/')).toEqual([
      {
        type: 'Hashtag',
        name: '#fediverse',
        href: 'https://memory.example/tags/fediverse',
      },
    ])
  })
})
