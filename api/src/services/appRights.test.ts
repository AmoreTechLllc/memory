import { afterAll, beforeEach, expect, test } from 'bun:test'
import type User from '../decorater/User'
import ActivityPod from './ActivityPod'
import { createAtRecord, deleteAtRecord } from './atprotoRecords'
import { AppRightMissingError, missingRightIn } from './appRights'
import { getFollowedHashtags, isConsentRefusal } from './ProviderAccount'
import { listMine } from './StarterPacks'

let answer: () => Response = () => new Response(null, { status: 500 })
const pod = Bun.serve({ port: 0, fetch: () => answer() })
const origin = `http://127.0.0.1:${pod.port}`
const user = { endpoint: origin, userName: 'alice', token: 'pod-session', getWebId: () => `${origin}/alice` } as unknown as User
const refuse = (data?: unknown) => () => Response.json({ name: 'ForbiddenError', code: 403, type: 'FORBIDDEN', data }, { status: 403 })
const failure = (work: Promise<unknown>) => work.then(() => { throw new Error('expected a refusal') }, (error: unknown) => error)

afterAll(() => pod.stop(true))
beforeEach(() => { answer = refuse({ missingRight: 'apods:Follow' }) })

const LIKE = { did: 'did:plc:alice', collection: 'app.bsky.feed.like', rkey: '3kabc' }

test('every follow, like and record write names the right the Pod says is missing', async () => {
  const calls = [
    () => ActivityPod.followObject(user, 'https://social.example/bob'),
    () => ActivityPod.undoFollow(user, 'https://social.example/bob'),
    () => ActivityPod.publishEngagement('like', user, 'https://social.example/posts/1'),
    () => createAtRecord(user, LIKE, {}),
    () => deleteAtRecord(user, LIKE),
  ]
  for (const call of calls) {
    const error = await failure(call())
    expect(error).toBeInstanceOf(AppRightMissingError)
    expect((error as AppRightMissingError).right).toBe('apods:Follow')
  }
})

test('a refusal for any other reason stays what it was', async () => {
  for (const data of [undefined, null, {}, { missingRight: 'https://evil.example/x' }, { missingRight: 7 }]) {
    answer = refuse(data)
    const error = await failure(ActivityPod.followObject(user, 'https://social.example/bob'))
    expect(error).not.toBeInstanceOf(AppRightMissingError)
  }
  answer = () => Response.json({ data: { missingRight: 'apods:Follow' } }, { status: 401 })
  expect(await missingRightIn(await failure(ActivityPod.followObject(user, 'https://social.example/bob')))).toBeNull()
})

test('the provider\'s other answers never read a missing right as an ended sign-in', async () => {
  expect(isConsentRefusal(await failure(getFollowedHashtags(user)))).toBe(true)
  expect(await failure(listMine(user))).toBeInstanceOf(AppRightMissingError)
})
