/**
 * bun heicToJpeg.ts <input.heic> <output.jpg>
 * Decodes with libheif (WebAssembly) and encodes with sharp. libheif turns the picture upright; nothing of its metadata,
 * such as where it was taken, is written to the JPEG.
 */
import { deflateSync } from 'node:zlib'
import decode from 'heic-decode'
import sharp from 'sharp'

/** 48 megapixels is the most an iPhone takes. */
const MAX_PIXELS = 50_000_000

const ascii = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))
const uint32 = (bytes: Uint8Array, at: number) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(at)
const uint32Bytes = (value: number) => {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, value)
  return bytes
}
const joined = (parts: Uint8Array[]) => new Uint8Array(Bun.concatArrayBuffers(parts))

/** The colour profile of the picture ("colr" box of type "prof"); iPhones use Display P3. */
function colourProfile(heic: Uint8Array): Uint8Array | null {
  const at = Buffer.from(heic.buffer).indexOf('colrprof', 0, 'latin1')
  if (at < 4) return null
  const end = at - 4 + uint32(heic, at - 4)
  if (end > heic.length || end - at - 8 < 128) return null
  const profile = heic.slice(at + 8, end)
  // Every ICC profile starts with its own length and has this signature.
  return ascii(profile, 36, 40) === 'acsp' && uint32(profile, 0) === profile.length ? profile : null
}

/** A PNG with the profile put in, so that sharp converts the colours to sRGB. */
function withProfile(png: Uint8Array, profile: Uint8Array): Uint8Array {
  const name = new TextEncoder().encode('iCCPphoto\0\0')
  const content = joined([name, new Uint8Array(deflateSync(profile))])
  const afterHeader = 33
  return joined([
    png.subarray(0, afterHeader),
    uint32Bytes(content.length - 4), content, uint32Bytes(Bun.hash.crc32(content)),
    png.subarray(afterHeader),
  ])
}

const [input, output] = process.argv.slice(2)
const heic = new Uint8Array(await Bun.file(input).arrayBuffer())
const images = await decode.all({ buffer: heic })
const [image] = images
if (image.width * image.height > MAX_PIXELS) throw new Error(`The picture has too many pixels: ${image.width}x${image.height}`)
const { data, width, height } = await image.decode()
images.dispose()

const pixels = sharp(new Uint8Array(data.buffer), { raw: { width, height, channels: 4 } })
const profile = colourProfile(heic)
const picture = profile
  ? sharp(withProfile(new Uint8Array(await pixels.png({ compressionLevel: 1 }).toBuffer()), profile))
  : pixels
await picture.flatten({ background: '#fff' }).jpeg({ quality: 90 }).toFile(output)
