import { describe, expect, it } from 'bun:test'
import { attachDetails } from './atBridge'

type Items = Parameters<typeof attachDetails>[0]
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('attachDetails', () => {
  const ann = { actorId: 'did:plc:ann', displayName: 'did:plc:ann' }
  const items = [
    { id: 1, authorName: 'a', content: 'one RE: two', likeCount: 1, type: 'post', repostGroup: { count: 2, actors: [ann] } },
    { id: 2, authorName: 'b', content: 'two', likeCount: 2, type: 'post', repostGroup: null },
  ] as unknown as Items

  it('reads everything at once and keeps what each step adds, for the right post', async () => {
    let running = 0
    let most = 0
    const step = (change: (item: Items[number]) => object) => async (given: Items) => {
      expect(given).toEqual(items)
      most = Math.max(most, ++running)
      await wait(5)
      running -= 1
      return given.map(item => ({ ...item, ...change(item) }))
    }
    const shown = await attachDetails(items, {
      names: step(item => ({ authorName: `Name ${item.id}`, ...(item.repostGroup ? { repostGroup: { ...item.repostGroup, actors: [{ ...ann, displayName: 'Ann' }] } } : {}) })),
      files: step(item => (item.id === 2 ? { media: ['cat'], hasMedia: true } : {})),
      context: step(item => (item.id === 1 ? { content: 'one', quoted: { uri: 'two', post: null } } : {})),
      origin: step(item => ({ likeCount: item.id * 10, type: item.id === 2 ? 'thread_summary' : 'post', ...(item.repostGroup ? { repostGroup: { ...item.repostGroup, count: 9 } } : {}) })),
    })
    expect(most).toBe(4)
    expect(shown as unknown[]).toEqual([
      { id: 1, authorName: 'Name 1', content: 'one', quoted: { uri: 'two', post: null }, likeCount: 10, type: 'post', repostGroup: { count: 9, actors: [{ ...ann, displayName: 'Ann' }] } },
      { id: 2, authorName: 'Name 2', content: 'two', media: ['cat'], hasMedia: true, likeCount: 20, type: 'thread_summary', repostGroup: null },
    ])
  })

  it('leaves posts as they are where a step has nothing to add', async () => {
    const same = async (given: Items) => given
    const took = {}
    expect(await attachDetails(items, { took, names: same, files: same, context: same, origin: same })).toEqual(items)
    expect(Object.keys(took).sort()).toEqual(['context', 'files', 'names', 'origin'])
  })
})
