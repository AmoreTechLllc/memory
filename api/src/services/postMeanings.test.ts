import { expect, test } from 'bun:test'
import { aboutTag, aboutTags, tasteOfPosts } from './postMeanings'

const none = { items: async (texts: readonly string[]) => texts.map(() => []) }
const post = (content: string, more: object = {}) => ({ content, hashtags: [], authorWebId: 'did:plc:a', isPublic: true, ...more })

test('a hashtag stands for its Wikidata item and its interests, or for itself', () => {
  const about = aboutTags(['#NFL', 'nfl', '#SomethingOfItsOwn', '###'])
  expect(about.filter(name => /^Q\d+$/.test(name))).toHaveLength(1)
  expect(about.some(name => name.startsWith('interest:'))).toBe(true)
  expect(about).toContain('#somethingofitsown')
  expect(new Set(about).size).toBe(about.length)
})

test('public posts alone are read, by their words and author, and answers go to their own post', async () => {
  const asked: any[] = []
  const posts = [post('<p>A match</p>', { title: 'Cup' }), post('Only for friends', { isPublic: false }), post('<p></p>'), post('By nobody', { authorWebId: 'acct:x' }), post('Rain', { hashtags: ['#weather'] })]
  const { tastes, complete } = await tasteOfPosts(posts, 300, (async (path: string, json: any, ...rest: unknown[]) => {
    asked.push([path, json, ...rest])
    return { meanings: [{ numbers: 'AAA=', category: 'sports' }, null], complete: false }
  }) as any, none)
  expect(asked).toEqual([['meanings', { posts: [{ text: 'Cup\nA match', author: 'did:plc:a' }, { text: 'Rain', author: 'did:plc:a' }] }, 300, true]])
  expect(tastes.map(({ numbers }) => numbers)).toEqual(['AAA=', null, null, null, null])
  expect(tastes[0]!.about).toEqual(['category:sports'])
  expect(tastes[4]!.about).toEqual(aboutTags(['weather']))
  expect(complete).toBe(false)
})

test('many posts are asked for in parts, and one part that fails leaves the others', async () => {
  let parts = 0
  const { tastes, complete } = await tasteOfPosts(Array.from({ length: 150 }, (_, i) => post(`Post ${i}`)), 300, (async (_: string, { posts }: any) => {
    parts += 1
    if (posts.length === 100) throw new Error('no answer')
    return { meanings: posts.map(() => ({ numbers: 'AAA=', category: null })), complete: true }
  }) as any, none)
  expect(parts).toBe(2)
  expect(tastes.filter(({ numbers }) => numbers)).toHaveLength(50)
  expect(complete).toBe(false)
  expect(await tasteOfPosts([], 300, undefined, none)).toEqual({ tastes: [], complete: true })
})

test('names count as their Wikidata item, and videos the same people like come along when asked for', async () => {
  const [one, other, hidden] = ['one', 'other', 'hidden'].map(key => `at://did:plc:a/app.bsky.feed.post/${key}`)
  const asked: any[] = []
  const request = (async (path: string, json: any) => {
    asked.push([path, json])
    return path === 'liked-together' ? { videos: [{ uri: one, near: [[other, 0.2], ['bad']] }, { uri: other, near: [] }] } : { meanings: json.posts.map(() => null), complete: true }
  }) as any
  const posts = [post('In Paris', { atUri: one, hashtags: ['#nfl'] }), post('Here', { atUri: other }), post('Friends', { atUri: hidden, isPublic: false }), post('Elsewhere')]
  const items = async (texts: readonly string[]) => texts.map(text => (text.includes('Paris') ? ['Q90'] : []))
  const { tastes } = await tasteOfPosts(posts, 300, request, { near: true, items })
  expect(asked.find(([path]) => path === 'liked-together')).toEqual(['liked-together', { posts: [one, other] }])
  expect(tastes.map(({ near }) => near)).toEqual([[[other, 0.2]], undefined, undefined, undefined] as any)
  expect(tastes[0]!.about).toEqual([...aboutTags(['nfl']), 'Q90'])
  asked.length = 0
  await tasteOfPosts(posts, 300, request, { items })
  expect(asked.map(([path]) => path)).toEqual(['meanings'])
  expect([aboutTag('#NFL'), aboutTag('#SomethingOfItsOwn'), aboutTag('#')]).toEqual([aboutTags(['nfl'])[0]!, '#somethingofitsown', null])
})
