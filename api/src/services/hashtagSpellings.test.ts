import { expect, test } from 'bun:test'
import { apart, halves } from './hashtagSpellings'

test('words written as one are taken apart where capitals and numbers show it', () => {
  for (const [written, words] of Object.entries({
    FinalFantasy: 'final fantasy', '#FinalFantasy': 'final fantasy', 'Final Fantasy': 'final fantasy', NFLDraft: 'nfl draft', WorldCup2026: 'world cup 2026',
    '2026WorldCup': '2026 world cup', BlackLivesMatter: 'black lives matter', LifeIsAJourney: 'life is a journey', ReleaseTheJSON: 'release the json',
    final_fantasy: 'final fantasy', 'Spider-Man': 'spider man', NFL: 'nfl', nfl: 'nfl', iPhone: 'iphone', eBay: 'ebay', PS5: 'ps5', F1: 'f1', '49ers': '49ers',
    'ÉcoleÉté': 'école été', 'हिन्दी': 'हिन्दी', '!!': '', "' | & :*": '',
  })) expect([written, apart(written)]).toEqual([written, words])
})

test('one long word is cut into two longer ones only', () => {
  expect(halves('finalfantasy')).toContain('final fantasy')
  for (const word of ['nfl', 'again', 'island', 'world2026', 'x'.repeat(31)]) expect(halves(word)).toEqual([])
  expect(halves('therapist')).not.toContain('the rapist')
  expect(halves('overtime')).toEqual([])
})
