import { expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import mediaUploadsPlugin from './mediaUploads'

// As src/index.ts builds it. Nobody is signed in here; mediaUploads.integration.test.ts covers the uploads themselves.
const app = new Elysia({ aot: false }).use(mediaUploadsPlugin)

test('turns a stranger away without reading their upload', async () => {
  let sent = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1
      if (sent > 1_000) controller.close()
      else controller.enqueue(new Uint8Array(64 * 1024))
    },
  })
  const response = await app.handle(new Request('http://localhost/media/uploads', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=x' },
    body,
  }))
  expect(response.status).toBe(401)
  expect(sent).toBeLessThan(10)
})
