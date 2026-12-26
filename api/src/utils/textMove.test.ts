import { expect, test } from 'bun:test'
import { placeAfterEdit } from './textMove'

test('a part of a text is found after an edit, not mixed up with the same words elsewhere', () => {
  const before = 'read it here please'
  const place = (after: string) => placeAfterEdit(before, after, 8, 12)
  expect(place(before)).toBe(8)
  expect(place('read it here, please!')).toBe(8)
  expect(place('here we go: read it here please')).toBe(20)
  expect(place('go here')).toBe(3)
  expect(place('read it please')).toBeNull()
})
