import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs'

/**
 * Takes the place a photo was taken out of it before it is published: phones write it into the picture (EXIF GPS).
 * Only those bytes are blanked, so the picture, its turning and everything else stay as they were.
 */

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] // "Exif\0\0"
const GPS_POINTER = 0x8825
const ENTRY_BYTES = 12
/** Bytes per value of each TIFF type, 1 to 12. */
const TYPE_BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8]

/** Blanks the GPS directory of the TIFF block that starts at `start` and ends before `end`. */
function blankGps(bytes: Uint8Array, start: number, end: number): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, end - start)
  if (view.byteLength < 8) return false
  const order = view.getUint16(0)
  if (order !== 0x4949 && order !== 0x4d4d) return false
  const little = order === 0x4949
  if (view.getUint16(2, little) !== 42) return false
  /** A directory's entries, as places in the block; empty when it doesn't fit. */
  const entries = (directory: number): number[] => {
    if (directory < 8 || directory + 2 > view.byteLength) return []
    const count = view.getUint16(directory, little)
    if (directory + 2 + count * ENTRY_BYTES > view.byteLength) return []
    return Array.from({ length: count }, (_, index) => directory + 2 + index * ENTRY_BYTES)
  }
  const pointer = entries(view.getUint32(4, little)).find(entry => view.getUint16(entry, little) === GPS_POINTER)
  if (pointer === undefined) return false
  const gps = view.getUint32(pointer + 8, little)
  const found = entries(gps)
  for (const entry of found) {
    const size = (TYPE_BYTES[view.getUint16(entry + 2, little)] ?? 0) * view.getUint32(entry + 4, little)
    const value = view.getUint32(entry + 8, little)
    // Longer values stand elsewhere in the block.
    if (size > 4 && value >= 8 && value + size <= view.byteLength) bytes.fill(0, start + value, start + value + size)
    bytes.fill(0, start + entry, start + entry + ENTRY_BYTES)
  }
  if (found.length > 0) view.setUint16(gps, 0, little)
  return found.length > 0
}

/** Reads `length` bytes of the picture from `at`; fewer at its end. */
type ReadBytes = (at: number, length: number) => Uint8Array

/** Where the picture's EXIF blocks are, as TIFF blocks: from `start` to before `end`. */
function* exifBlocks(read: ReadBytes, size: number, mediaType: string): Generator<{ start: number; end: number }> {
  const hasExifHeader = (at: number) => {
    const found = read(at, EXIF_HEADER.length)
    return EXIF_HEADER.every((byte, index) => found[index] === byte)
  }
  if (mediaType === 'image/jpeg') {
    // Segments follow one another up to the picture itself (SOS).
    for (let at = 2; at + 4 <= size;) {
      const [marker, kind, high, low] = read(at, 4)
      if (marker !== 0xff || kind === 0xda) return
      const end = at + 2 + ((high << 8) | low)
      if (end <= at + 4 || end > size) return
      if (kind === 0xe1 && hasExifHeader(at + 4)) yield { start: at + 10, end }
      at = end
    }
  } else if (mediaType === 'image/webp') {
    // RIFF chunks: a name, a size and the content, padded to an even length.
    for (let at = 12; at + 8 <= size;) {
      const header = read(at, 8)
      const length = new DataView(header.buffer, header.byteOffset, 8).getUint32(4, true)
      const end = at + 8 + length
      if (end > size) return
      if (String.fromCharCode(...header.subarray(0, 4)) === 'EXIF') {
        yield { start: at + 8 + (hasExifHeader(at + 8) ? EXIF_HEADER.length : 0), end }
      }
      at = end + (length % 2)
    }
  }
}

/** The same picture without where it was taken; a new array when something was taken out. */
export function stripLocation(original: Uint8Array, mediaType: string): Uint8Array {
  const bytes = original.slice()
  let changed = false
  for (const { start, end } of exifBlocks((at, length) => bytes.subarray(at, at + length), bytes.length, mediaType)) {
    if (start < end) changed = blankGps(bytes, start, end) || changed
  }
  return changed ? bytes : original
}

const READ_AHEAD_BYTES = 64 * 1024

/** The same for a picture on disk, changed in place; only its EXIF blocks are held in memory. */
export async function stripLocationInFile(path: string, mediaType: string): Promise<boolean> {
  if (mediaType !== 'image/jpeg' && mediaType !== 'image/webp') return false
  const file = openSync(path, 'r+')
  try {
    let window: Uint8Array = new Uint8Array(0)
    let windowStart = 0
    const read: ReadBytes = (at, length) => {
      if (at < windowStart || at + length > windowStart + window.length) {
        const buffer = new Uint8Array(Math.max(length, READ_AHEAD_BYTES))
        window = buffer.subarray(0, readSync(file, buffer, 0, buffer.length, at))
        windowStart = at
      }
      return window.subarray(at - windowStart, at - windowStart + length)
    }
    let changed = false
    for (const { start, end } of exifBlocks(read, fstatSync(file).size, mediaType)) {
      if (start >= end) continue
      const block = read(start, end - start).slice()
      if (!blankGps(block, 0, block.length)) continue
      for (let written = 0; written < block.length;) {
        written += writeSync(file, block, written, block.length - written, start + written)
      }
      changed = true
    }
    return changed
  } finally {
    closeSync(file)
  }
}
