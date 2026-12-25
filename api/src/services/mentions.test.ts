import { expect, test } from 'bun:test'
import User from '../decorater/User'
import { lookUpMentions, mentionHref } from './mentions'

const user = new User()
user.endpoint = 'https://pods.example'
user.userName = 'alice'

const DID = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const asked: string[] = []
const sources = {
  fetchJson: async (url: string) => {
    asked.push(url)
    if (url === 'https://remote.example/.well-known/webfinger?resource=acct%3Abob%40remote.example') {
      return { links: [{ rel: 'self', type: 'application/activity+json', href: 'https://remote.example/users/bob' }] }
    }
    return null
  },
  blueskyProfile: async (actor: string) =>
    actor === 'carol.bsky.social' ? { did: DID, handle: 'carol.bsky.social' }
      : actor === 'old.bsky.social' ? { did: DID, handle: 'new.bsky.social' }
        : null,
}
const none = async () => new Map<string, string>()

test('a mention is the account its own server names, and anything else stays text', async () => {
  const { found, unknown } = await lookUpMentions('Hi @bob@remote.example @carol.bsky.social @who@remote.example @nobody.bsky.social', user, sources, none)
  expect(found).toEqual([
    { name: '@bob@remote.example', uri: 'https://remote.example/users/bob', did: null },
    { name: '@carol.bsky.social', uri: null, did: DID },
  ])
  expect(found.map(mentionHref)).toEqual(['https://remote.example/users/bob', `https://bsky.app/profile/${DID}`])
  expect(unknown).toEqual(['@who@remote.example', '@nobody.bsky.social'])
})

test('a handle that has moved on to another name is not a match', async () => {
  expect((await lookUpMentions('@old.bsky.social', user, sources, none)).unknown).toEqual(['@old.bsky.social'])
})

test('a Bluesky handle of an account on our own servers is one person on both networks', async () => {
  const { found } = await lookUpMentions('@carol.bsky.social', user, sources, async () => new Map([[DID, 'https://pods.example/carol']]))
  expect(found).toEqual([{ name: '@carol.bsky.social', uri: 'https://pods.example/carol', did: DID }])
})

test('a failing look-up leaves the mention unknown', async () => {
  const broken = { ...sources, fetchJson: async () => { throw new Error('down') } }
  expect((await lookUpMentions('@bob@remote.example', user, broken, none)).unknown).toEqual(['@bob@remote.example'])
})
