import { describe, expect, test } from 'bun:test'
import { hasProjectionSchema, parseSidecarProjection } from './sidecarApProjection'

const actor = 'https://origin.example/actors/alice'
const subject = 'https://origin.example/posts/1'
const publicUri = 'https://www.w3.org/ns/activitystreams#Public'
const post = { id: subject, attributedTo: actor, to: [publicUri], type: 'Note',
  content: 'hello', attachment: [{ type: 'Image', url: 'https://origin.example/photo.webp' }],
  sensitive: true }
const base = { schema: 'memory.ap.v1', actor, subject }

describe('sidecar AP projection contract', () => {
  test('retains a normalized public post and its display metadata', () => {
    expect(parseSidecarProjection({ ...base, kind: 'Create', post })).toEqual({
      actor, subject, kind: 'Create', post,
    })
  })
  test('accepts confirmed updates and redacted lifecycle events', () => {
    expect(parseSidecarProjection({ ...base, kind: 'Update', post })?.kind).toBe('Update')
    expect(parseSidecarProjection({ ...base, kind: 'Delete' })).toEqual({ actor, subject, kind: 'Delete' })
    expect(parseSidecarProjection({ ...base, kind: 'Withdraw', updated: '2026-12-01T00:00:00Z' }))
      .toMatchObject({ actor, subject, kind: 'Withdraw', updated: '2026-12-01T00:00:00Z' })
  })
  test('does not accept mismatched or nonpublic posts', () => {
    for (const invalid of [
      { ...post, attributedTo: 'https://origin.example/actors/bob' },
      { ...post, id: 'https://origin.example/posts/2' },
      { ...post, to: [actor] },
      { ...post, to: [publicUri, actor] },
      { ...post, bcc: [actor] },
    ]) expect(parseSidecarProjection({ ...base, kind: 'Create', post: invalid })).toBeNull()
  })
  test('does not accept a body with a withdrawal or unsupported schema', () => {
    expect(parseSidecarProjection({ ...base, kind: 'Withdraw', post })).toBeNull()
    expect(parseSidecarProjection({ ...base, kind: 'Delete', post })).toBeNull()
    expect(parseSidecarProjection({ ...base, schema: 'memory.ap.v2', kind: 'Create', post })).toBeNull()
    expect(hasProjectionSchema({ ...base, schema: 'memory.ap.v2' })).toBe(true)
    expect(hasProjectionSchema({ type: 'Create' })).toBe(false)
  })
  test('supports a native cross-origin announce without an embedded post', () => {
    const booster = 'https://boost.example/users/bob'
    expect(parseSidecarProjection({ ...base, actor: booster, kind: 'Announce',
      activityId: 'https://boost.example/activities/1' })).toMatchObject({ actor: booster, subject, kind: 'Announce' })
    expect(parseSidecarProjection({ ...base, actor: booster, kind: 'Delete' })).toBeNull()
  })
})
