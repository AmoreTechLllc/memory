import { describe, expect, test } from 'bun:test'
import { ACCESS_NEEDS_VERSION, MEMORY_SPECIAL_RIGHTS } from './accessNeeds'
import { APP_MODIFIED_AT, APP_MODIFIED_FOR_ACCESS_NEEDS } from './ActivityPodsNotifications'

describe('Memory app document', () => {
  test('its date moves with its access needs, so the Pod asks the person to approve a change', () => {
    // When this fails, set APP_MODIFIED_AT to now and APP_MODIFIED_FOR_ACCESS_NEEDS to the new version.
    expect(APP_MODIFIED_FOR_ACCESS_NEEDS).toBe(ACCESS_NEEDS_VERSION)
    expect(Number.isNaN(Date.parse(APP_MODIFIED_AT))).toBe(false)
  })

  test('asks the Pod for moderation access, which feeds and onboarding use', () => {
    expect(MEMORY_SPECIAL_RIGHTS).toContain('apods:WriteModeration')
  })

  test('can block, mute, unblock and unmute as the owner, like a Mastodon client', () => {
    expect(MEMORY_SPECIAL_RIGHTS).toContain('apods:WriteBlocks')
    expect(MEMORY_SPECIAL_RIGHTS).toContain('apods:WriteMutes')
  })

  test('asks for following, and for likes and boosts, apart from posting', () => {
    expect(MEMORY_SPECIAL_RIGHTS).toContain('apods:Follow')
    expect(MEMORY_SPECIAL_RIGHTS).toContain('apods:Interact')
  })

  test('can change the public profile: its name, bio, photo and banner', () => {
    expect(MEMORY_SPECIAL_RIGHTS).toContain('apods:UpdateWebId')
  })
})
