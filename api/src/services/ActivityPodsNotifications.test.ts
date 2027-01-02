import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { db } from '../db/client'
import { isDirectMessageTo, maybePersistDirectMessage, withdrawDirectMessage } from './ActivityPodsNotifications'

type DbLike = Record<string, unknown>

function createSelectChain(rows: unknown[]) {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: () => Promise.resolve(rows),
  }
  return chain
}

describe('maybePersistDirectMessage', () => {
  const dbLike = db as unknown as DbLike
  const originalSelect = dbLike.select
  const originalTransaction = dbLike.transaction

  let insertedValues: unknown[]
  let transactionCalls: number

  beforeEach(() => {
    insertedValues = []
    transactionCalls = 0

    dbLike.select = () => createSelectChain([
      {
        id: 7,
        webId: 'https://alice.example/profile/card#me',
        podToken: 'pod-token',
      },
    ])

    dbLike.transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
      transactionCalls += 1
      const tx = {
        select: (_fields?: unknown) => createSelectChain([]),
        update: (_table: unknown) => ({
          set: (_vals: unknown) => ({
            where: (_cond: unknown) => ({
              returning: (_fields: unknown) => Promise.resolve([{ rev: 1 }]),
            }),
          }),
        }),
        insert: (_table: unknown) => ({
          values: (vals: unknown) => {
            insertedValues.push(vals)
            return {
              onConflictDoNothing: async () => [],
            }
          },
        }),
      }
      return fn(tx)
    }
  })

  afterEach(() => {
    dbLike.select = originalSelect
    dbLike.transaction = originalTransaction
  })

  it('persists an embedded transient Add(Create(Note)) direct message', async () => {
    const payload = {
      type: 'Add',
      object: {
        id: 'https://bridge.example/_bridge/canonical/abc#event',
        type: 'Create',
        actor: 'https://bob.example/profile/card#me',
        to: ['https://alice.example/profile/card#me'],
        cc: [],
        published: '2026-05-02T12:00:00.000Z',
        object: {
          id: 'https://bridge.example/_bridge/canonical/abc#note',
          type: 'Note',
          to: ['https://alice.example/profile/card#me'],
          cc: [],
          content: '  hello\u0000world  ',
          tag: [
            { type: 'Mention', href: 'https://alice.example/profile/card#me' },
            { type: 'Mention', href: 'https://mallory.example/profile/card#me' },
            { type: 'Hashtag', name: '#PrivateTag' },
          ],
          attachment: [
            { type: 'Link', url: 'https://cdn.example/files/demo.png', mediaType: 'image/png' },
          ],
        },
      },
      target: 'https://alice.example/inbox',
    }

    await maybePersistDirectMessage(7, payload)

    expect(transactionCalls).toBe(1)
    expect(insertedValues.length).toBe(4)

    const chatMessageInsert = insertedValues[3] as {
      senderDid: string
      text: string
      id: string
      convoId: string
      mentions: string[]
      hashtags: string[]
      attachments: Array<Record<string, unknown>>
      objectUri: string | null
    }

    expect(chatMessageInsert.senderDid).toBe('https://bob.example/profile/card#me')
    expect(chatMessageInsert.text).toBe('helloworld')
    expect(chatMessageInsert.id.length).toBe(36)
    expect(chatMessageInsert.convoId.startsWith('convo_')).toBe(true)
    expect(chatMessageInsert.mentions).toEqual(['https://alice.example/profile/card#me'])
    expect(chatMessageInsert.hashtags).toEqual(['privatetag'])
    expect(chatMessageInsert.attachments.length).toBe(1)
    expect(chatMessageInsert.objectUri).toBe('https://bridge.example/_bridge/canonical/abc#note')
  })

  it('does nothing for non-Add payloads', async () => {
    await maybePersistDirectMessage(7, {
      type: 'Create',
      object: {},
    })

    expect(transactionCalls).toBe(0)
    expect(insertedValues.length).toBe(0)
  })

  it('does not persist when audience is public', async () => {
    await maybePersistDirectMessage(7, {
      type: 'Add',
      object: {
        id: 'https://remote.example/activities/123',
        type: 'Create',
        actor: 'https://bob.example/profile/card#me',
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        object: {
          id: 'https://remote.example/objects/123',
          type: 'Note',
          content: 'public post',
        },
      },
    })

    expect(transactionCalls).toBe(0)
    expect(insertedValues.length).toBe(0)
  })

  it("tells a direct message from a followers-only post", () => {
    const me = 'https://pod.example/me'
    const bob = 'https://social.example/users/bob'
    const direct = (audience: Record<string, unknown>, object = audience) => isDirectMessageTo(me, audience, object)
    expect(direct({ to: [me] })).toBe(true)
    expect(direct({ to: me, cc: ['https://social.example/users/ann'] })).toBe(true)
    expect(direct({ to: [{ id: me }] })).toBe(true)
    expect(direct({})).toBe(true)
    // Mastodon's followers-only post, and the same with a mention of this account.
    expect(direct({ to: [`${bob}/followers`] })).toBe(false)
    expect(direct({ to: [`${bob}/followers`], cc: [me] })).toBe(false)
    expect(direct({ to: [me] }, { to: [me], cc: [`${bob}/followers`] })).toBe(false)
    expect(direct({ to: ['https://social.example/circles/4'] })).toBe(false)
    expect(direct({ to: [me], cc: ['as:Public'] })).toBe(false)
  })

  it('does not put a followers-only post into chat', async () => {
    const audience = { to: ['https://bob.example/followers'], cc: ['https://alice.example/profile/card#me'] }
    await maybePersistDirectMessage(7, {
      type: 'Add',
      object: {
        id: 'https://bob.example/activities/9', type: 'Create', actor: 'https://bob.example/profile/card#me', ...audience,
        published: '2026-05-02T12:00:00.000Z',
        object: { id: 'https://bob.example/objects/9', type: 'Note', content: 'for my followers', ...audience },
      },
    })
    expect(transactionCalls).toBe(0)
  })

  it("empties the copy of a message its sender deleted", async () => {
    const original = dbLike.update
    const changes: unknown[] = []
    dbLike.update = () => ({ set: (values: unknown) => ({ where: async () => { changes.push(values) } }) })
    try {
      await withdrawDirectMessage({ type: 'Create', actor: 'https://bob.example/b', object: 'https://bob.example/o/1' })
      await withdrawDirectMessage({ type: 'Delete', actor: 'https://bob.example/b', object: 'https://bob.example/b' })
      expect(changes).toEqual([])
      await withdrawDirectMessage({ type: 'Delete', actor: 'https://bob.example/b', object: { id: 'https://bob.example/o/1', type: 'Tombstone' } })
      expect(changes).toEqual([expect.objectContaining({ text: '', attachments: [], deletedAt: expect.any(Date) })])
    } finally {
      dbLike.update = original
    }
  })

  it('does not persist self-messages', async () => {
    await maybePersistDirectMessage(7, {
      type: 'Add',
      object: {
        id: 'https://remote.example/activities/555',
        type: 'Create',
        actor: 'https://alice.example/profile/card#me',
        to: ['https://alice.example/profile/card#me'],
        object: {
          id: 'https://remote.example/objects/555',
          type: 'Note',
          content: 'self note',
        },
      },
    })

    expect(transactionCalls).toBe(0)
    expect(insertedValues.length).toBe(0)
  })
})
