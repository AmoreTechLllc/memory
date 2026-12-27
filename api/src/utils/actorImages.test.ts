import { expect, test } from 'bun:test'
import { actorImageAlt } from './actorImages'

test('reads how an actor describes a picture, only of one that can be shown', () => {
  const url = 'https://files.example/a.jpg'
  expect(actorImageAlt({ type: 'Image', url, name: ' A sunny face ' })).toBe('A sunny face')
  expect(actorImageAlt([{ type: 'Image', url, summary: 'A tree' }])).toBe('A tree')
  for (const image of [url, null, { url }, { url, name: 4 }, { name: 'No file' }]) expect(actorImageAlt(image)).toBeNull()
})
