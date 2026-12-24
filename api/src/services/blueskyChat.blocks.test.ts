import { afterAll, describe, expect, test } from 'bun:test'
import { blueskyChat, BlueskyChatRefusal } from './ProviderAccount'

const ME = 'did:plc:me'
const BAD = 'did:plc:bad'
const OK = 'did:plc:ok'
const blocked = async (ids: string[]) => new Set(ids.filter(id => id === BAD))
const convo = (id: string, dids: string[], group = false) => ({
  id, members: dids.map(did => ({ did })), ...(group ? { kind: { $type: 'chat.bsky.convo.defs#groupConvo' } } : {}),
})

describe('Bluesky chat across a block', () => {
  const asked: string[] = []
  let answer: unknown = {}
  const pod = Bun.serve({ port: 0, fetch(request: Request) { asked.push(new URL(request.url).pathname); return Response.json(answer) } })
  const user = { endpoint: `http://127.0.0.1:${pod.port}`, token: 't' } as any
  afterAll(() => pod.stop(true))

  test('leaves out the chat with that person, and keeps groups and other chats', async () => {
    answer = { convos: [convo('a', [ME, BAD]), convo('b', [ME, OK]), convo('c', [ME, BAD], true)], cursor: 'next' }
    expect(await blueskyChat(user, 'GET', 'chat.bsky.convo.listConvos', {}, blocked)).toEqual({
      convos: [convo('b', [ME, OK]), convo('c', [ME, BAD], true)], cursor: 'next',
    })
  })

  test('leaves their messages out of a group', async () => {
    answer = { messages: [{ id: 1, sender: { did: BAD } }, { id: 2, sender: { did: OK } }, { id: 3 }] }
    expect(await blueskyChat(user, 'GET', 'chat.bsky.convo.getMessages', { convoId: 'c' }, blocked)).toEqual({
      messages: [{ id: 2, sender: { did: OK } }, { id: 3 }],
    })
  })

  test('starts no chat with them, but can take them out of a group', async () => {
    asked.length = 0
    await expect(blueskyChat(user, 'GET', 'chat.bsky.convo.getConvoForMembers', { members: BAD }, blocked)).rejects.toBeInstanceOf(BlueskyChatRefusal)
    await expect(blueskyChat(user, 'POST', 'chat.bsky.group.addMembers', { convoId: 'c', members: [BAD] }, blocked)).rejects.toBeInstanceOf(BlueskyChatRefusal)
    expect(asked).toEqual([])
    answer = {}
    await blueskyChat(user, 'POST', 'chat.bsky.group.removeMembers', { convoId: 'c', members: [BAD] }, blocked)
    expect(asked).toHaveLength(1)
  })
})
