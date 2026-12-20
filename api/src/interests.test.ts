import { describe, expect, test } from 'bun:test'
import { INTERESTS, interestById, interestsForTags, normalizeTag, tagsForInterests } from './interests'

describe('interest catalog', () => {
  test('AI follows both its hashtag and the spelled-out one', () => {
    expect(interestById('ai')?.tags).toEqual(expect.arrayContaining(['ai', 'artificialintelligence']))
  })

  test('every tag is a stored hashtag: lower case, no #', () => {
    for (const interest of INTERESTS) for (const tag of interest.tags) expect(tag).toMatch(/^[a-z0-9_]+$/)
  })

  test('tags for several interests come without repeats, in order', () => {
    const tags = tagsForInterests(['ai', 'tech', 'ai', 'unknown'])
    expect(tags[0]).toBe('ai')
    expect(new Set(tags).size).toBe(tags.length)
    expect(tags).toContain('technology')
  })

  test('hashtags are matched without regard to case or a leading #', () => {
    expect(normalizeTag('#ArtificialIntelligence')).toBe('artificialintelligence')
    expect(normalizeTag('##AI')).toBe('ai')
    expect(normalizeTag('two words')).toBeNull()
    expect(interestsForTags(['#AI', '#Mastodon'])).toEqual(['ai', 'open-social-web'])
  })
})
