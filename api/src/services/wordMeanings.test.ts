import { expect, test } from 'bun:test'
import type { FeedEntry, MatchedPost } from './ownFeeds'
import { askEvidence, type Evidence, findMeanings, meansOther } from './wordMeanings'

const wd = (item: string) => `http://www.wikidata.org/entity/${item}`
const csv = (head: string, rows: string[][]) => [head, ...rows.map(row => row.map(cell => `"${cell}"`).join(','))].join('\r\n') + '\r\n'
// Q1 the character, Q2 what is in the sky, Q3 a page that only lists meanings, Q7 the game with Q4 and Q5 in it, Q8 a game where hundreds meet.
const wikidata = async (query: string) => {
  const says = (text: string) => query.includes(text)
  if (says('?name ?item ?links')) return csv('name,item,links', [
    ...(says('"Cloud"@en') ? [['Cloud', wd('Q1'), '20'], ['cloud', wd('Q2'), '235'], ['Cloud', wd('Q3'), '23']] : []),
    ...(says('"Final Fantasy VII"@en') ? [['Final Fantasy VII', wd('Q7'), '49']] : []),
  ])
  if (says('SELECT DISTINCT ?a')) return csv('a', [[wd('Q1')]])
  if (says('?item ?fact ?value')) return csv('item,fact,value,language', [
    [wd('Q1'), 'name', 'Cloud Strife', 'en'], [wd('Q1'), 'name', 'クラウド', 'ja'], [wd('Q1'), 'description', 'protagonist of Final Fantasy VII', 'en'],
    [wd('Q2'), 'name', 'cloud', 'en'], [wd('Q3'), 'name', 'Cloud', 'en'], [wd('Q3'), 'kind', wd('Q4167410'), ''],
  ])
  if (says('?item ?work ?of ?how')) return csv('item,work,of,how', [
    [wd('Q1'), wd('Q1'), wd('Q1'), 'self'], [wd('Q2'), wd('Q2'), wd('Q2'), 'self'], [wd('Q1'), wd('Q7'), wd('Q7'), 'work'],
    ...['Q1', 'Q4', 'Q5', 'Q6'].map(item => [wd('Q1'), wd('Q7'), wd(item), 'in']),
    ...Array.from({ length: 60 }, (_, index) => [wd('Q1'), wd('Q8'), wd(`Q${100 + index}`), 'in']),
  ])
  const names: Record<string, string[]> = { Q1: ['Cloud', 'Cloud Strife'], Q2: ['cloud', 'clouds', 'nuage'], Q4: ['Tifa Lockhart'], Q5: ['Rude'], Q6: ['Red XIII'], Q7: ['FF7', 'Final Fantasy VII'], Q100: ['Mickey Mouse'] }
  return csv('of,name', Object.entries(names).filter(([item]) => new RegExp(`wd:${item}\\b`).test(query)).flatMap(([item, all]) => all.map(name => [wd(item), name])))
}

test('a word\'s meanings: what goes with the rest of the feed first, and no pages that only list meanings', async () => {
  expect(await findMeanings('Cloud', ['Final Fantasy VII', '#cloud'], 'en', 'me', wikidata)).toEqual([
    { id: 'Q1', name: 'Cloud Strife', description: 'protagonist of Final Fantasy VII', linked: true },
    { id: 'Q2', name: 'cloud', description: null, linked: false },
  ])
  expect((await findMeanings('Cloud', ['Final Fantasy VII'], 'ja', 'me', wikidata))[0]!.name).toBe('クラウド')
  // A hashtag is asked for as the word.
  expect((await findMeanings('#Cloud', ['#Final Fantasy VII'], 'en', 'me', wikidata))[0]).toMatchObject({ id: 'Q1', linked: true })
  expect(await findMeanings('qwertz', [], 'en', 'me', wikidata)).toEqual([])
  await expect(findMeanings('Tifa', [], 'en', 'me', async () => '<html>')).rejects.toThrow()
})

test('only so many words are looked up at once, and in an hour for one account', async () => {
  let answer = () => {}
  const held = new Promise<void>(resolve => { answer = resolve })
  const slow = async (query: string) => { await held; return wikidata(query) }
  const waiting = Array.from({ length: 12 }, (_, index) => findMeanings(`held${index}`, [], 'en', 'eager', slow))
  await expect(findMeanings('one more', [], 'en', 'someone', slow)).rejects.toThrow('too many')
  answer()
  expect(await Promise.all(waiting)).toEqual(waiting.map(() => []))
  for (let index = 12; index < 120; index++) await findMeanings(`held${index}`, [], 'en', 'eager', slow)
  await expect(findMeanings('one more', [], 'en', 'eager', slow)).rejects.toThrow('too many')
  // What was found lately doesn't count, and others may go on.
  expect(await findMeanings('held3', [], 'en', 'eager', slow)).toEqual([])
  expect(await findMeanings('one more', [], 'en', 'someone', slow)).toEqual([])
})

const cloud: FeedEntry = { type: 'word', value: 'Cloud', about: { id: 'Q1', name: 'Cloud Strife' } }
const post = (content: string, more: Partial<MatchedPost> = {}): MatchedPost => ({ content, source: 'atproto', authorWebId: 'did:plc:a', ...more })

test('what goes with a meaning: the story\'s others and its names, not those of a work where hundreds meet', async () => {
  const evidence = await askEvidence('Cloud', 'Q1', wikidata)
  expect(evidence).toMatchObject({ needed: true, capital: true })
  expect(evidence.withIt.sort()).toEqual(['Cloud Strife', 'FF7', 'Final Fantasy VII', 'Red XIII', 'Rude', 'Tifa', 'Tifa Lockhart'])
  expect(evidence.withOthers.sort()).toEqual(['clouds', 'nuage'])
  expect((await askEvidence('#Cloud', 'Q1', wikidata)).withIt.sort()).toEqual(evidence.withIt)
  await expect(askEvidence('Cloud', 'Q7', wikidata)).rejects.toThrow('no such meaning')
  expect(await askEvidence('Cloud', 'Q2', wikidata)).toMatchObject({ needed: false, capital: false })
})

test('someone from a story is meant when something of the story is there too', async () => {
  const other = meansOther({ include: [cloud] }, new Map([[cloud, await askEvidence('Cloud', 'Q1', wikidata)]]))
  for (const fits of [
    post('Cloud and Tifa on the train'), post('playing ff7, love cloud'), post('Cloud!', { hashtags: ['FinalFantasyVII'] }), post('Cloud #CloudStrife'),
    post('My Cloud wig', { media: [{ alt: 'Red XIII beside me' }] }), post('Cloud again', { quoted: { post: post('Final Fantasy VII is out') } }),
    // Someone who writes no capitals at all.
    post('cloud and rude in one picture'), post('Nothing with the word'),
  ]) expect([fits.content, other(fits)]).toEqual([fits.content, null])
  for (const another of [post('One perfect cloud over the harbour'), post('Backups go to the Cloud'), post('Don\'t be rude, Cloud people'), post('Mickey Mouse on a cloud')]) {
    expect([another.content, other(another)]).toEqual([another.content, cloud])
  }
})

test('a post that is there for something else stays, whatever the word means', async () => {
  const evidence = await askEvidence('Cloud', 'Q1', wikidata)
  const [games, friend, club]: FeedEntry[] = [{ type: 'word', value: 'chocobo' }, { type: 'account', value: 'did:plc:friend' }, { type: 'community', value: 'https://a.example/c/x' }]
  const other = meansOther({ include: [cloud, games!, friend!, club!] }, new Map([[cloud, evidence]]))
  expect(other(post('A chocobo and a cloud'))).toBeNull()
  expect(other(post('A cloud', { authorWebId: 'did:plc:friend' }))).toBeNull()
  expect(other(post('A cloud'), new Set(['https://a.example/c/x']))).toBeNull()
  expect(other(post('A cloud'))).toBe(cloud)
  // Where both are asked for at once, whose post it is says nothing about the word.
  const both = meansOther({ include: [cloud, games!, friend!, club!], together: true }, new Map([[cloud, evidence]]))
  expect(both(post('A cloud', { authorWebId: 'did:plc:friend' }))).toBe(cloud)
  expect(both(post('Tifa and Cloud', { authorWebId: 'did:plc:friend' }))).toBeNull()
  expect(both(post('A chocobo and a cloud', { authorWebId: 'did:plc:friend' }))).toBeNull()
})

test('anything else is meant unless the post has what goes with another meaning, or writes it as one', () => {
  const apple: FeedEntry = { type: 'word', value: 'Apple', about: { id: 'Q312', name: 'Apple Inc.' } }
  const evidence: Evidence = { withIt: ['iPhone'], withOthers: ['Apple Records', 'pommier'], needed: false, capital: true }
  const other = meansOther({ include: [apple] }, new Map([[apple, evidence]]))
  expect([post('Apple shares are up'), post('My apple watch and iPhone'), post('apple shares are up')].map(one => other(one))).toEqual([null, null, null])
  expect([post('The Beatles and Apple Records'), post('An apple a day')].map(one => other(one))).toEqual([apple, apple])
  expect(meansOther({ include: [apple] }, new Map())(post('An apple a day'))).toBeNull()
})
