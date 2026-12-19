import { describe, expect, test } from 'bun:test'
import { dedupeFeedRows } from './atBridge'

type Row = Parameters<typeof dedupeFeedRows>[0][number]

function row(overrides: Partial<Row>): Row {
  return {
    id: 1,
    content: 'Hello',
    source: 'activitypods',
    atUri: null,
    objectUri: 'https://pod.example/alice/data/as/note/1',
    authorId: null,
    createdAt: new Date('2026-12-19T11:00:00.000Z'),
    ...overrides,
  } as Row
}

describe('dedupeFeedRows', () => {
  test('keeps Memory\'s own row over a later ActivityPub copy of the same post', () => {
    const local = row({ id: 7, authorId: 3, createdAt: new Date('2026-12-19T11:00:00.000Z') })
    const copy = row({ id: 99, authorId: null, createdAt: new Date('2026-12-19T11:00:05.000Z') })
    expect(dedupeFeedRows([copy, local])).toEqual([local])
    expect(dedupeFeedRows([local, copy])).toEqual([local])
  })

  test('keeps the newest of two rows of the same kind', () => {
    const older = row({ id: 1, createdAt: new Date('2026-12-19T11:00:00.000Z') })
    const newer = row({ id: 2, createdAt: new Date('2026-12-19T11:00:05.000Z') })
    expect(dedupeFeedRows([older, newer])).toEqual([newer])
  })
})
