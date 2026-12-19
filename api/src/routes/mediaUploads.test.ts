import { describe, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { readUploadForm } from './mediaUploads'

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])

function uploadRequest(path = '/upload'): Request {
  const form = new FormData()
  form.set('file', new File([png], 'photo.png', { type: 'image/png' }))
  form.set('altText', 'A test picture')
  return new Request(`http://localhost${path}`, { method: 'POST', body: form })
}

describe('media upload form', () => {
  test('reads the file when Elysia has already read the body (the API runs with aot: false)', async () => {
    // src/index.ts builds its routes with aot: false, which parses every body before the handler runs,
    // so the raw request can no longer be read there.
    const app = new Elysia({ aot: false }).post('/upload', async ({ body, request }) => {
      const form = await readUploadForm(body, request)
      const file = form?.file
      return { name: file instanceof File ? file.name : null, size: file instanceof File ? file.size : 0, altText: form?.altText ?? null }
    })
    const response = await app.handle(uploadRequest())
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result).toMatchObject({ name: 'photo.png', size: png.length, altText: 'A test picture' })
  })

  test('reads a parsed body, a FormData body or the raw request, and gives null for a used one', async () => {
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
