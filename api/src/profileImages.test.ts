import { describe, expect, test } from 'bun:test'
import { DEFAULT_MAX_PROFILE_IMAGE_BYTES, isProfileImageKind, parseProfileImageLimit, PROFILE_IMAGE_MEDIA_TYPES, withProfileImage } from './profileImages'

describe('profile images', () => {
  test('only the photo and the header can be set', () => {
    expect(isProfileImageKind('icon')).toBe(true)
    expect(isProfileImageKind('image')).toBe(true)
    expect(isProfileImageKind('attachment')).toBe(false)
  })

  test('still images only', () => {
    for (const type of ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']) expect(PROFILE_IMAGE_MEDIA_TYPES.test(type)).toBe(true)
    for (const type of ['image/svg+xml', 'video/mp4', 'text/html']) expect(PROFILE_IMAGE_MEDIA_TYPES.test(type)).toBe(false)
  })

  test('replaces only the one picture', () => {
    const actor = { id: 'https://pod.example/alice', name: 'Alice', icon: { type: 'Image', url: 'old' }, image: { type: 'Image', url: 'header' } }
    expect(withProfileImage(actor, 'icon', 'https://pod.example/alice/data/semapps/file/x', 'image/webp')).toEqual({
      ...actor,
      icon: { type: 'Image', mediaType: 'image/webp', url: 'https://pod.example/alice/data/semapps/file/x' },
    })
  })

  test('limit falls back on bad values', () => {
    expect(parseProfileImageLimit(undefined)).toBe(DEFAULT_MAX_PROFILE_IMAGE_BYTES)
    expect(parseProfileImageLimit('1000')).toBe(1000)
    expect(parseProfileImageLimit('-1')).toBe(DEFAULT_MAX_PROFILE_IMAGE_BYTES)
  })
})
