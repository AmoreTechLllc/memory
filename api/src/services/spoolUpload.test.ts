import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { UnreadableUploadError, UploadTooLargeError, withSpooledUpload } from './spoolUpload'

const BOUNDARY = 'memory-test-boundary'
const text = (value: string) => new TextEncoder().encode(value)
const joined = (parts: Uint8Array[]) => new Uint8Array(Bun.concatArrayBuffers(parts))
const filePart = (bytes: Uint8Array) => joined([
  text(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n`),
  bytes,
  text('\r\n'),
])
const altPart = text(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="altText"\r\n\r\nUn café ☕\r\n`)
const end = text(`--${BOUNDARY}--\r\n`)
const request = (body: BodyInit, type = `multipart/form-data; boundary=${BOUNDARY}`) =>
  new Request('http://localhost/', { method: 'POST', headers: { 'content-type': type }, body })
const bytes = crypto.getRandomValues(new Uint8Array(40_000))

test('writes the file to disk with its fields, in either order, and removes it afterwards', async () => {
  for (const parts of [[filePart(bytes), altPart, end], [altPart, filePart(bytes), end]]) {
    let path = ''
    await withSpooledUpload(request(joined(parts)), bytes.length, async ({ file, altText }) => {
      path = file!.path
      expect(file).toMatchObject({ name: 'photo.png', type: 'image/png', size: bytes.length })
      expect(new Uint8Array(readFileSync(path))).toEqual(bytes)
      expect(altText).toBe('Un café ☕')
    })
    expect(existsSync(path)).toBe(false)
  }
})

test('removes the file when the work fails', async () => {
  let path = ''
  const work = withSpooledUpload(request(joined([filePart(bytes), end])), bytes.length, async ({ file }) => {
    path = file!.path
    throw new Error('no Pod')
  })
  await expect(work).rejects.toThrow('no Pod')
  expect(existsSync(path)).toBe(false)
})

test('stops reading a file that is too large', async () => {
  let sent = 0
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(sent === 0 ? filePart(new Uint8Array(0)).subarray(0, -2) : new Uint8Array(64 * 1024))
      sent += 1
      if (sent > 10_000) controller.close()
    },
  })
  await expect(withSpooledUpload(request(endless), 1024 * 1024, async () => 'read')).rejects.toBeInstanceOf(UploadTooLargeError)
  expect(sent).toBeLessThan(200)
})

test('refuses a form that is cut short or not a form, and reports a missing file as none', async () => {
  const read = (body: BodyInit, type?: string) => withSpooledUpload(request(body, type), 1024 * 1024, async upload => upload)
  await expect(read(filePart(bytes).subarray(0, 20_000))).rejects.toBeInstanceOf(UnreadableUploadError)
  await expect(read(end, 'multipart/form-data')).rejects.toBeInstanceOf(UnreadableUploadError)
  expect(await read(joined([altPart, end]))).toEqual({ file: null, altText: 'Un café ☕' })
})
