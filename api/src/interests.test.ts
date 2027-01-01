import { describe, expect, test } from 'bun:test'
import { INTERESTS, interestById, interestsForTags, itemsForInterest, normalizeTag, tagsForInterests } from './interests'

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

  test('every interest has a Wikidata item, its own first, without repeats', () => {
    for (const { id, items } of INTERESTS) {
      const all = itemsForInterest(id)
      expect(all.slice(0, items.length)).toEqual([...items])
      expect(new Set(all).size).toBe(all.length)
      for (const item of all) expect(item).toMatch(/^Q[1-9]\d*$/)
    }
    expect(itemsForInterest('ai')).toEqual(['Q11660', 'Q2539', 'Q115305900', 'Q117246174'])
    expect(itemsForInterest('unknown')).toEqual([])
  })

  test('every hashtag has an item, a shared meaning when it has several', () => {
    for (const { tags, tagItems } of INTERESTS) expect(Object.keys(tagItems)).toEqual(tags)
    expect(interestById('sports')?.tagItems).toMatchObject({ football: 'Q1081491', soccer: 'Q2736' })
    expect(interestById('books')?.tagItems).toMatchObject({ books: 'Q571', booksky: 'Q571' })
  })
})
