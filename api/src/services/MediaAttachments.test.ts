import { describe, expect, it } from 'bun:test'
import {
  chooseMediaType,
  hashPostRequest,
  isMediaAttachmentId,
  normalizeMediaAttachmentIds,
  normalizeIdempotencyKey,
  normalizeMediaType,
  sanitizeAltText,
  sanitizeOriginalFilename,
  sniffMediaType,
} from './MediaAttachments'

describe('MediaAttachments helpers', () => {
  it('sniffs GIF bytes and rejects declared/sniffed mismatches', () => {
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00])

    expect(sniffMediaType(gif)).toBe('image/gif')
    expect(chooseMediaType('image/png', 'image/gif')).toBeNull()
    expect(chooseMediaType('image/gif', 'image/gif')).toBe('image/gif')
  })

  it('tells HEIC, AVIF and audio by their first bytes, whatever name the sender uses', () => {
    const start = (text: string) => new Uint8Array([...text].map(char => char.charCodeAt(0)))
    const box = (brands: string) => start(`\0\0\0\x18ftyp${brands}`)

    expect(sniffMediaType(box('heic\0\0\0\0mif1heic'))).toBe('image/heic')
    expect(sniffMediaType(box('mif1\0\0\0\0mif1heic'))).toBe('image/heic')
    expect(sniffMediaType(box('mif1\0\0\0\0mif1avif'))).toBe('image/avif')
    expect(sniffMediaType(box('M4A \0\0\0\0isommp42'))).toBe('audio/mp4')
    expect(sniffMediaType(start('ID3\x04\0\0\0\0\0\0\0\0'))).toBe('audio/mpeg')
    expect(sniffMediaType(start('\xff\xfb\x90\x64\0\0\0\0\0\0\0\0'))).toBe('audio/mpeg')
    expect(sniffMediaType(start('\xff\xf1\x50\x80\0\0\0\0\0\0\0\0'))).toBe('audio/aac')
    expect(sniffMediaType(start('RIFF\0\0\0\0WAVE'))).toBe('audio/wav')

    expect(normalizeMediaType('audio/x-m4a')).toBe('audio/mp4')
    expect(normalizeMediaType('application/octet-stream')).toBeNull()
    // A voice note from Chrome is a WebM that holds sound alone.
    expect(chooseMediaType('audio/webm', 'video/webm')).toBe('audio/webm')
    expect(chooseMediaType('audio/mpeg', 'video/mp4')).toBeNull()
  })

  it('normalizes user-controlled text before persistence or publication', () => {
    expect(sanitizeAltText('  hello\n\tworld  ')).toBe('hello world')
    expect(sanitizeOriginalFilename('../avatar\u0000.png')).toBe('avatar.png')
  })

  it('keeps idempotency hashes stable for equivalent request objects', () => {
    const left = { content: 'hi', attachmentIds: ['b', 'a'], postType: 'note' }
    const right = { postType: 'note', attachmentIds: ['b', 'a'], content: 'hi' }

    expect(hashPostRequest(left)).toBe(hashPostRequest(right))
    expect(normalizeIdempotencyKey(' post-123 ')).toBe('post-123')
    expect(() => normalizeIdempotencyKey('bad key')).toThrow()
  })

  it('validates public media attachment ids before database lookups', () => {
    expect(isMediaAttachmentId('018f3f0b-7a21-7d09-8c28-0e37c15e6caa')).toBe(true)
    expect(isMediaAttachmentId('not-a-uuid')).toBe(false)
  })

  it('normalizes media attachment ids consistently for attach and retry paths', () => {
    expect(normalizeMediaAttachmentIds([
      ' 018f3f0b-7a21-7d09-8c28-0e37c15e6caa ',
      '018f3f0b-7a21-7d09-8c28-0e37c15e6caa',
      '',
    ])).toEqual(['018f3f0b-7a21-7d09-8c28-0e37c15e6caa'])
  })
})
