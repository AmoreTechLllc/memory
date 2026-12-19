import { describe, expect, mock, test } from 'bun:test'

mock.module('../services/session', () => ({
  signInFromHeaders: async (_headers: unknown, _jwt: unknown, user: Record<string, unknown>) => {
    Object.assign(user, { userId: 1, token: 'pod-token', userName: 'alice', endpoint: 'https://pod.example' })
    return true
  },
}))

const uploads: Array<{ name: string; type: string; size: number }> = []
mock.module('../services/ActivityPod', () => ({
  default: {
    uploadMedia: async (_user: unknown, file: File) => {
      uploads.push({ name: file.name, type: file.type, size: file.size })
      return { url: 'https://pod.example/alice/data/semapps/file/x.png', mediaType: file.type, size: file.size }
    },
  },
}))

mock.module('../services/MediaAttachments', () => ({
  buildPrivateMediaSlug: () => 'slug',
  chooseMediaType: (declared: string | null, sniffed: string | null) => sniffed || declared,
  cleanupExpiredMediaAttachments: async () => {},
  createUploadingMediaAttachment: async () => ({ id: 'att-1' }),
  deleteOwnedUnattachedMediaAttachment: async () => {},
  getOwnedMediaAttachment: async () => null,
  isMediaAttachmentId: () => true,
  markMediaAttachmentFailed: async () => {},
  markMediaAttachmentUploaded: async (id: string, url: string) => ({ id, url, state: 'uploaded' }),
  normalizeMediaType: (type: string) => type || null,
  sanitizeAltText: (value: unknown) => (typeof value === 'string' ? value : null),
  sniffMediaType: () => 'image/png',
  SUPPORTED_ATTACHMENT_MEDIA_TYPES: /^image\//,
  toActivityPubMediaAttachment: () => ({ type: 'Image' }),
  toPublicMediaAttachment: () => ({}),
}))

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])

function uploadRequest(): Request {
  const form = new FormData()
  form.set('file', new File([png], 'photo.png', { type: 'image/png' }))
  form.set('altText', 'A test picture')
  return new Request('http://localhost/v1/media/uploads', { method: 'POST', body: form, headers: { auth: 'session' } })
}

describe('media uploads', () => {
  test('a multipart upload reaches the Pod when Elysia has already read the body', async () => {
    const { default: plugin } = await import('./mediaUploads')
    const { Elysia } = await import('elysia')
    // The API runs Elysia with aot: false (src/index.ts), which reads every body before the handler runs.
    const app = new Elysia({ aot: false, prefix: '/v1' }).use(plugin)
    uploads.length = 0
    const response = await app.handle(uploadRequest())
    expect(response.status).toBe(200)
    expect(uploads).toEqual([{ name: 'photo.png', type: 'image/png', size: png.length }])
  })

  test('readUploadForm reads the parsed body, a FormData body, or the raw request', async () => {
    const { readUploadForm } = await import('./mediaUploads')
    const file = new File([png], 'a.png', { type: 'image/png' })
    expect(await readUploadForm({ file: [file], altText: 'x' }, uploadRequest())).toEqual({ file, altText: 'x' })
    const fromRaw = await readUploadForm(undefined, uploadRequest())
    expect(fromRaw?.file).toBeInstanceOf(File)
    expect(fromRaw?.altText).toBe('A test picture')
    const used = uploadRequest()
    await used.arrayBuffer()
    expect(await readUploadForm(undefined, used)).toBeNull()
  })
})
