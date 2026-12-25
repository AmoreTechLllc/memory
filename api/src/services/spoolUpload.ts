import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Busboy, type BusboyInstance } from '@fastify/busboy'

export type SpooledFile = { path: string; name: string; type: string; size: number }
export type SpooledUpload = { file: SpooledFile | null; altText: string | null }

export class UploadTooLargeError extends Error {}
/** The body isn't a readable multipart form, or it was cut short. */
export class UnreadableUploadError extends Error {}

const MAX_FIELD_BYTES = 64 * 1024

/**
 * Reads a multipart upload with its `file` written to disk as it arrives, so its size never matters to the server's
 * memory, and hands it to `work`. The file is removed afterwards, whatever happens.
 */
export async function withSpooledUpload<T>(
  request: Request,
  maxBytes: number,
  work: (upload: SpooledUpload) => Promise<T>
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'memory-upload-'))
  try {
    return await work(await spool(request, maxBytes, directory))
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(error => {
      console.error('[spoolUpload] could not remove an upload from disk:', error)
    })
  }
}

async function spool(request: Request, maxBytes: number, directory: string): Promise<SpooledUpload> {
  if (!request.body) throw new UnreadableUploadError('The upload has no body')
  const upload: SpooledUpload = { file: null, altText: null }
  let source: Readable | undefined
  let write: Promise<void> | undefined
  let failure: Error | undefined
  let form: BusboyInstance
  try {
    form = new Busboy({
      headers: { 'content-type': request.headers.get('content-type') ?? '' },
      // One byte over the limit is what tells a file that is too large from one that just fits.
      limits: { files: 1, fileSize: maxBytes + 1, fields: 10, fieldSize: MAX_FIELD_BYTES, parts: 12, headerPairs: 100 },
    })
  } catch (error) {
    throw new UnreadableUploadError('The upload is not a readable form', { cause: error })
  }
  form.on('field', (name, value) => {
    if (name === 'altText' && upload.altText === null) upload.altText = value
  })
  form.on('file', (field, stream, name, _encoding, type) => {
    if (field !== 'file') {
      stream.resume()
      return
    }
    const file: SpooledFile = {
      path: join(directory, randomUUID()),
      name: name ?? '',
      type,
      size: 0,
    }
    upload.file = file
    // Stops reading at once: the rest of a file that is too large is never received.
    stream.on('limit', () => form.destroy(new UploadTooLargeError('The file is too large')))
    source = stream
    write = pipeline(stream, createWriteStream(file.path, { flags: 'wx', mode: 0o600 })).catch(error => {
      failure ??= error
      form.destroy(error)
    })
  })
  try {
    await pipeline(Readable.fromWeb(request.body as never), form)
  } catch (error) {
    failure = error instanceof UploadTooLargeError ? error : (failure ?? (error as Error))
    // The parser leaves a file it was cut off from open, and its write would wait for more.
    source?.destroy(failure)
  }
  await write
  if (failure instanceof UploadTooLargeError) throw failure
  if (failure) {
    // A full or broken disk is the server's fault, not the form's.
    if ('syscall' in failure) throw failure
    throw new UnreadableUploadError('The upload could not be read', { cause: failure })
  }
  if (upload.file) upload.file.size = (await stat(upload.file.path)).size
  return upload
}
