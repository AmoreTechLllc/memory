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

/** The same picture without where it was taken; a new array when something was taken out. */
export function stripLocation(original: Uint8Array, mediaType: string): Uint8Array {
  if (mediaType !== 'image/jpeg' && mediaType !== 'image/webp') return original
  const bytes = original.slice()
  let changed = false
  if (mediaType === 'image/jpeg') {
    // Segments follow one another up to the picture itself (SOS).
    for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda;) {
      const end = at + 2 + ((bytes[at + 2] << 8) | bytes[at + 3])
      if (end <= at + 4 || end > bytes.length) break
      if (bytes[at + 1] === 0xe1 && EXIF_HEADER.every((byte, index) => bytes[at + 4 + index] === byte)) {
        changed = blankGps(bytes, at + 10, end) || changed
      }
      at = end
    }
  } else {
    // RIFF chunks: a name, a size and the content, padded to an even length.
    const view = new DataView(bytes.buffer)
    for (let at = 12; at + 8 <= bytes.length;) {
      const size = view.getUint32(at + 4, true)
      const end = at + 8 + size
      if (end > bytes.length) break
      if (String.fromCharCode(...bytes.subarray(at, at + 4)) === 'EXIF') {
        const header = EXIF_HEADER.every((byte, index) => bytes[at + 8 + index] === byte) ? EXIF_HEADER.length : 0
        changed = blankGps(bytes, at + 8 + header, end) || changed
      }
      at = end + (size % 2)
    }
  }
  return changed ? bytes : original
}
