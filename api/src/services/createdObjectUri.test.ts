import { afterEach, describe, expect, test } from 'bun:test'
import ActivityPod from './ActivityPod'
import User from '../decorater/User'

const originalFetch = globalThis.fetch

function alice(): User {
  const user = new User()
  user.userId = 1
  user.userName = 'alice'
  user.endpoint = 'https://pod.example'
  user.token = 'token'
  return user
}

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('ActivityPod.resolveCreatedObjectUri', () => {
  const outbox = 'https://pod.example/alice/outbox'

  test('reads the object of the activity the Pod points to', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: 'https://pod.example/alice/data/as/create/1',
      type: 'Create',
      object: 'https://pod.example/alice/data/as/note/1',
    }), { headers: { 'Content-Type': 'application/ld+json' } })) as unknown as typeof fetch
    expect(await ActivityPod.resolveCreatedObjectUri(alice(), 'https://pod.example/alice/data/as/create/1', outbox))
      .toBe('https://pod.example/alice/data/as/note/1')
  })

  test('does not follow a location off the user\'s Pod', async () => {
    let called = false
    globalThis.fetch = (async () => { called = true; return new Response('{}') }) as unknown as typeof fetch
    expect(await ActivityPod.resolveCreatedObjectUri(alice(), 'https://evil.example/alice/x', outbox)).toBeNull()
    expect(called).toBe(false)
  })

  test('gives no URI when the object is not on the user\'s Pod', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      type: 'Create',
      object: 'https://evil.example/note/1',
    }))) as unknown as typeof fetch
    expect(await ActivityPod.resolveCreatedObjectUri(alice(), '/alice/data/as/create/1', outbox)).toBeNull()
  })
})

describe('toCreateActivity', () => {
  test('wraps a post typed with the full IRI in a Create, audience on the activity', async () => {
    const { toCreateActivity } = await import('./ActivityPod')
    const activity = toCreateActivity({
      '@context': 'https://www.w3.org/ns/activitystreams',
      type: 'https://www.w3.org/ns/activitystreams#Note',
      attributedTo: 'https://pod.example/alice',
      content: 'Hello',
      to: ['https://pod.example/alice/followers'],
      target: 'https://pod.example/bob',
    })
    expect(activity.type).toBe('Create')
    expect(activity.actor).toBe('https://pod.example/alice')
    expect(activity.to).toEqual(['https://pod.example/alice/followers'])
    expect(activity.target).toBe('https://pod.example/bob')
    const object = activity.object as Record<string, unknown>
    expect(object.type).toBe('Note')
    expect(object.target).toBeUndefined()
    expect(object['@context']).toBeUndefined()
  })

  test('leaves a Create as it is', async () => {
    const { toCreateActivity } = await import('./ActivityPod')
    const create = { type: 'Create', object: { type: 'Note' } }
    expect(toCreateActivity(create)).toBe(create)
  })
})
