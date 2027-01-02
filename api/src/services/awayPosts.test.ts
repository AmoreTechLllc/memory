import { describe, expect, test } from 'bun:test'
import { AWAY_PARTS, awayParts, spreadAcross } from './awayPosts'

const HOUR = 3_600_000
const now = new Date('2027-01-02T12:00:00Z')
const ago = (hours: number) => new Date(now.getTime() - hours * HOUR)
let next = 0
const post = (hours: number, author = `https://a.example/${++next}`) => ({ id: ++next, authorWebId: author, createdAt: ago(hours) })

describe('the time away', () => {
  test('is cut into equal parts, newest first, that leave no gap and share no moment', () => {
    const parts = awayParts(ago(9), now)!
    expect(parts).toHaveLength(AWAY_PARTS)
    expect(parts[0]!.to).toEqual(now)
    expect(parts.at(-1)!.from).toEqual(ago(9))
    for (let index = 1; index < parts.length; index++) expect(parts[index]!.to).toEqual(parts[index - 1]!.from)
    for (const part of parts) expect(part.to.getTime() - part.from.getTime()).toBe(1.5 * HOUR)
  })

  test('goes back a day at most', () => {
    expect(awayParts(ago(24 * 30), now)!.at(-1)!.from).toEqual(ago(24))
    expect(awayParts(ago(24).toISOString(), now)!.at(-1)!.from).toEqual(ago(24))
  })

  test('is nothing when it was short, hasn\'t come yet or can\'t be read', () => {
    for (const lastSeen of [ago(0.5), now, ago(-3), 'yesterday', '', null, undefined, new Date(NaN)]) expect(awayParts(lastSeen, now)).toBeNull()
    expect(awayParts(ago(1), now)).not.toBeNull()
  })
})

describe('posts from across the time away', () => {
  const parts = awayParts(ago(12), now)! // six parts of two hours

  test('come as many from a quiet part as from a busy one', () => {
    // Forty in the last two hours, and one in each part before.
    const busy = Array.from({ length: 40 }, (_, index) => post(0.1 + index * 0.04))
    const quiet = [3, 5, 7, 9, 11].map(hours => post(hours))
    const shown = spreadAcross([...busy, ...quiet], parts, 6)
    expect(shown).toHaveLength(6)
    for (const row of quiet) expect(shown).toContain(row)
    // Newest first, and the one from the busy part is its newest.
    expect(shown[0]).toBe(busy[0]!)
    expect(shown.map(row => row.createdAt.getTime())).toEqual([...shown].map(row => row.createdAt.getTime()).sort((a, b) => b - a))
  })

  test('go round again when there is room left', () => {
    const rows = [post(1), post(1.5), post(1.8), post(11)]
    expect(spreadAcross(rows, parts, 3)).toEqual([rows[0]!, rows[1]!, rows[3]!])
    expect(spreadAcross(rows, parts, 10)).toEqual(rows)
  })

  test('have no more than two from one person, whatever the case of their address', () => {
    const ada = 'https://a.example/Ada'
    const rows = [post(1, ada), post(3, ada.toLowerCase()), post(5, ada), post(7, ada), post(9)]
    const shown = spreadAcross(rows, parts, 10)
    expect(shown.filter(row => row.authorWebId.toLowerCase() === ada.toLowerCase())).toHaveLength(2)
    expect(shown).toContain(rows[4]!)
    expect(spreadAcross(rows, parts, 10, 1)).toHaveLength(2)
  })

  test('leave out what was posted before or after, and are the same each time', () => {
    const rows = [post(13), post(-1), { id: ++next, authorWebId: 'https://a.example/x', createdAt: null }, post(12), post(0), post(6)]
    const shown = spreadAcross(rows, parts, 10)
    // Twelve hours ago exactly is when they were last there: seen already. This moment is not.
    expect(shown).toEqual([rows[4]!, rows[5]!])
    expect(spreadAcross([...rows].reverse(), parts, 10)).toEqual(shown)
    expect(spreadAcross(rows, parts, 0)).toEqual([])
    expect(spreadAcross(rows, [], 5)).toEqual([])
  })

  test('go by the time a post is placed in the feed, where it has one', () => {
    const moved = { id: ++next, authorWebId: 'https://a.example/m', createdAt: ago(30), feedSortAt: ago(3) }
    expect(spreadAcross([moved], parts, 5)).toEqual([moved])
  })
})
