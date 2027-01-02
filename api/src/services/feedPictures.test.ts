import { expect, test } from 'bun:test'
import { feedPictureTarget, withPictures } from './feedPictures'
import type { OwnFeed } from './ProviderAccount'

test('a link to a feed\'s picture lasts through tomorrow, and changes with the picture', () => {
  const now = Date.UTC(2026, 11, 31, 8)
  const id = '0f9b7c1e-2d3a-4b5c-8d6e-7f8091a2b3c4'
  const feed = { id, name: 'Games', avatar: 'https://pod.example/a/1.png', banner: null } as OwnFeed
  const token = (file: string, at = now) => withPictures({ userId: 7 }, { ...feed, avatar: file }, at).avatar!.split('/').pop()!
  const link = token('https://pod.example/a/1.png')
  expect(withPictures({ userId: 7 }, feed, now).banner).toBeNull()
  expect(token('https://pod.example/a/1.png', now + 3_600_000)).toBe(link)
  expect(token('https://pod.example/a/2.png')).not.toBe(link)
  expect(feedPictureTarget(link, now + 86_400_000)).toEqual({ userId: 7, id, kind: 'avatar' })
  expect(feedPictureTarget(link, now + 2 * 86_400_000)).toBeNull()
  expect(feedPictureTarget(link.replace(/^7/, '8'), now)).toBeNull()
})
