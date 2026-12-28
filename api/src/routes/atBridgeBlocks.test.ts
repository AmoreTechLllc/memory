import { describe, expect, test } from 'bun:test'
import { withCopiesOf } from '../services/bridgedCopies'
import { withoutHiddenReposters } from './atBridge'

const actor = (actorId: string, day: number) => ({ actorId, boostedAt: new Date(Date.UTC(2026, 11, day)) })
const row = (actors: Array<ReturnType<typeof actor>>, count = actors.length): any => ({
  id: 'p', createdAt: new Date(Date.UTC(2026, 11, 1)), repostCount: count, feedSortAt: new Date(Date.UTC(2026, 11, 9)),
  repostGroup: { actors, count, boostedAt: actors[0].boostedAt },
})
const hiding = (...ids: string[]): any => ({ hiddenSubjectKeys: new Set(ids) })

describe('reposts across a block', () => {
  test('a blocked person is not named among those who reposted, and the post keeps the others', () => {
    const [left] = withoutHiddenReposters([row([actor('did:plc:BAD', 9), actor('did:plc:ok', 5)], 4)], hiding('did:plc:bad'))
    expect(left.repostGroup!.actors.map((a: { actorId: string }) => a.actorId)).toEqual(['did:plc:ok'])
    expect(left.repostCount).toBe(3)
    expect(left.feedSortAt).toEqual(new Date(Date.UTC(2026, 11, 5)))
  })

  test('with nobody else, the post stands on its own at its own time', () => {
    const [left] = withoutHiddenReposters([row([actor('did:plc:bad', 9)])], hiding('did:plc:bad'))
    expect(left.repostGroup).toBeNull()
    expect(left.feedSortAt).toEqual(left.createdAt!)
  })

  test('posts without a hidden reposter are untouched', () => {
    const rows = [row([actor('did:plc:ok', 5)])]
    expect(withoutHiddenReposters(rows, hiding('did:plc:bad'))[0]).toBe(rows[0])
  })
})

test('hiding a Bluesky account or its Bridgy Fed copy hides both', () => {
  const both = ['did:plc:bad', 'https://bsky.brid.gy/ap/did:plc:bad']
  for (const id of both) expect([...withCopiesOf([id])].sort()).toEqual(both)
  expect([...withCopiesOf(['https://a.example/users/x'])]).toEqual(['https://a.example/users/x'])
})
