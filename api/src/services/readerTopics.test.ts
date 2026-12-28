import { expect, test } from 'bun:test'
import { INTERESTS, interestById } from '../interests'
import { readerTopics, signalsOf, topicOf, type Topics } from './readerTopics'

const topics = (own: string[], ...ids: string[]): Topics => ({ own: new Set(own), interests: ids.map(id => interestById(id)!.tags) })
const about = (text: string, chosen: Topics, hashtags: string[] = []) => topicOf(signalsOf([text], hashtags), chosen)

test('hashtags count for more than words, and the reader\'s own before an interest\'s', () => {
  expect(about('Look #Anime', topics([], 'anime'))).toEqual({ tag: 'anime', strength: 1 })
  expect(about('My favourite anime', topics([], 'anime'))).toEqual({ tag: 'anime', strength: 0.5 })
  expect(about('manga and sewing', topics(['sewing'], 'anime'), ['#manga', '#Sewing'])).toEqual({ tag: 'sewing', strength: 1 })
  expect(about('Nothing of it', topics(['sewing'], 'anime'))).toBeNull()
})

test('a phrase is its hashtag, within one sentence', () => {
  expect(about('On machine learning today', topics([], 'ai'))?.tag).toBe('machinelearning')
  expect(about('My machine. Learning is fun', topics([], 'ai'))).toBeNull()
})

test('words that say little on their own need another', () => {
  expect(about('I was running late', topics([], 'fitness'))).toBeNull()
  expect(about('Running, then the gym', topics([], 'fitness'))?.tag).toBe('gym')
  expect(about('Reading books', topics([], 'books'))?.tag).toBe('books')
  expect(about('#running late', topics([], 'fitness'))).toEqual({ tag: 'running', strength: 1 })
  // French for "I have", and an address.
  expect(about('je ai vu', topics([], 'ai'))).toBeNull()
  expect(about('What AI can do', topics([], 'ai'))?.tag).toBe('ai')
  expect(about('https://a.example/anime', topics([], 'anime'))).toBeNull()
})

test('a heap of hashtags counts as words', () => {
  const heap = Array.from({ length: 12 }, (_, at) => `tag${at}`)
  expect(about('', topics([], 'anime'), [...heap.slice(1), 'anime'])).toEqual({ tag: 'anime', strength: 1 })
  expect(about('', topics([], 'anime'), [...heap, 'anime'])).toEqual({ tag: 'anime', strength: 0.5 })
  expect(about(heap.map(tag => `#${tag}`).join(' ') + ' #anime', topics([], 'anime'))).toEqual({ tag: 'anime', strength: 0.5 })
})

test('broken markup takes no long time', () => {
  const started = performance.now()
  signalsOf(['<'.repeat(1_000_000), '<a '.repeat(500_000)])
  expect(performance.now() - started).toBeLessThan(500)
})

test('a reader\'s topics, without those that can\'t be read', async () => {
  const user = (id: string) => ({ userId: 1, token: 't', endpoint: 'e', getWebId: () => `https://a.example/${id}` }) as any
  const sources = { interests: async () => ['anime'], followed: async () => new Set(['manga', 'tides']), featured: async () => ['Sewing'] }
  expect(await readerTopics(user('one'), sources)).toEqual({ own: new Set(['tides', 'sewing']), interests: [INTERESTS.find(({ id }) => id === 'anime')!.tags] })
  const fails = async () => { throw new Error('down') }
  expect(await readerTopics(user('two'), { ...sources, interests: fails, featured: fails })).toEqual({ own: new Set(['manga', 'tides']), interests: [] })
})
