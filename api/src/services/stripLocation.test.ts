import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripLocation, stripLocationInFile } from './stripLocation'

// An 8 by 8 picture, turned (orientation 6), by a "Phone", taken at 51.5035 N 0.1276 W.
const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/4QCmRXhpZgAATU0AKgAAAAgAAwEPAAIAAAAGAAAAMgESAAMAAAABAAYAAIglAAQAAAABAAAAOAAAAABQaG9uZQAABAABAAIAAAACTgAAAAACAAUAAAADAAAAbgADAAIAAAACVwAAAAAEAAUAAAADAAAAhgAAAAAAAAAzAAAAAQAAAB4AAAABAAAAGQAAAAIAAAAAAAAAAQAAAAcAAAABAAABjwAAAAr/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDwGiiimI//2Q=='
const WEBP = 'UklGRtwAAABXRUJQVlA4WAoAAAAIAAAABwAABwAAVlA4IBgAAAAwAQCdASoIAAgAAUAmJaQAA3AA/v0gUABFWElGngAAAE1NACoAAAAIAAMBDwACAAAABgAAADIBEgADAAAAAQAGAACIJQAEAAAAAQAAADgAAAAAUGhvbmUAAAQAAQACAAAAAk4AAAAAAgAFAAAAAwAAAG4AAwACAAAAAlcAAAAABAAFAAAAAwAAAIYAAAAAAAAAMwAAAAEAAAAeAAAAAQAAABkAAAACAAAAAAAAAAEAAAAHAAAAAQAAAY8AAAAK'
const bytesOf = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))
const has = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(Buffer.from(text, 'latin1'))

for (const [mediaType, base64] of [['image/jpeg', JPEG], ['image/webp', WEBP]] as const) {
  test(`takes the place out of a ${mediaType} and leaves the rest`, () => {
    const original = bytesOf(base64)
    const untouched = original.slice()
    const stripped = stripLocation(original, mediaType)
    expect(original).toEqual(untouched)
    expect(stripped).not.toEqual(original)
    expect(stripped.length).toBe(original.length)
    expect(has(stripped, 'Phone')).toBe(true)
    // Nothing more to take out: no entry of the place is left.
    expect(stripLocation(stripped, mediaType)).toBe(stripped)
  })
}

test('a picture without a place, or one cut short, is left as it is', () => {
  for (const bytes of [new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), bytesOf(JPEG).slice(0, 40), new Uint8Array(3)]) {
    expect(stripLocation(bytes, 'image/jpeg')).toBe(bytes)
    expect(stripLocation(bytes, 'image/webp')).toBe(bytes)
  }
})

test('a picture on disk ends up the same as one in memory', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'strip-location-'))
  try {
    const path = join(directory, 'picture')
    // The EXIF block of a WebP stands after the picture: put it past what is read ahead.
    const farther = new Uint8Array(Bun.concatArrayBuffers([
      bytesOf(WEBP).slice(0, 12), new TextEncoder().encode('JUNK'), new Uint8Array([0, 0, 2, 0]), new Uint8Array(128 * 1024), bytesOf(WEBP).slice(12),
    ]))
    for (const [mediaType, bytes] of [['image/jpeg', bytesOf(JPEG)], ['image/webp', bytesOf(WEBP)], ['image/webp', farther]] as const) {
      writeFileSync(path, bytes)
      expect(await stripLocationInFile(path, mediaType)).toBe(true)
      expect(new Uint8Array(readFileSync(path))).toEqual(new Uint8Array(stripLocation(bytes, mediaType)))
      expect(await stripLocationInFile(path, mediaType)).toBe(false)
    }
    writeFileSync(path, bytesOf(JPEG).slice(0, 40))
    expect(await stripLocationInFile(path, 'image/jpeg')).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
