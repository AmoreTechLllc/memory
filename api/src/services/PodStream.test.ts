import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { frameMeansChange, openActivityStream, PodStreamLoginRequired, PodStreamTooMany, ticketCookie } from './PodStream'

describe('the live stream from the sidecar', () => {
  test('the ticket comes from Set-Cookie, and nothing else is taken from it', () => {
    expect(ticketCookie('ap_stream_ticket=abc.DEF-1; Path=/streaming; HttpOnly; Secure')).toBe('ap_stream_ticket=abc.DEF-1')
    expect(ticketCookie('other=1; Path=/, ap_stream_ticket=t2; HttpOnly')).toBe('ap_stream_ticket=t2')
    expect(ticketCookie('ap_stream_ticket=bad value; Path=/')).toBeNull()
    expect(ticketCookie(null)).toBeNull()
  })

  test('only notification and refresh frames mean a change', () => {
    expect(frameMeansChange('event: notification\nid: 1\ndata: {"x":1}')).toBe(true)
    expect(frameMeansChange('event: feed\ndata: {"reason":"refresh_required"}')).toBe(true)
    expect(frameMeansChange('event: activitypub\ndata: {}')).toBe(false)
    expect(frameMeansChange(': heartbeat')).toBe(false)
  })

  let server: ReturnType<typeof Bun.serve>
  const seen: { path: string; auth: string | null; cookie: string | null; body?: string }[] = []
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        const auth = req.headers.get('authorization')
        seen.push({ path: url.pathname, auth, cookie: req.headers.get('cookie'), body: req.method === 'POST' ? await req.text() : undefined })
        if (auth !== 'Bearer pod-token' && auth !== 'Bearer held') return new Response('{}', { status: 401 })
        if (url.pathname === '/streaming/stream' && auth === 'Bearer held') {
          // Stays open, as a real stream does.
          return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(': open\n\n')) } }), { headers: { 'Content-Type': 'text/event-stream' } })
        }
        if (url.pathname === '/streaming/control') {
          return new Response('{}', { status: 201, headers: { 'Set-Cookie': 'ap_stream_ticket=T1; Path=/streaming; HttpOnly' } })
        }
        if (url.pathname === '/streaming/control/subscriptions') return Response.json({ topics: ['notifications'] })
        if (url.pathname === '/streaming/stream') {
          return new Response(
            'retry: 3000\n\nevent: notification\ndata: {"secret":"text from a muted account"}\n\nevent: notification\ndata: {}\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } },
          )
        }
        return new Response('', { status: 404 })
      },
    })
    process.env.FEDIFY_SIDECAR_URL = `http://localhost:${server.port}`
  })
  afterAll(() => server.stop(true))

  test('opens with the account token, subscribes to notifications, and passes on only that something changed', async () => {
    const stream = await openActivityStream({ token: 'pod-token', userId: 1 } as any, new AbortController().signal)
    const text = await new Response(stream).text()
    expect(text).toContain('event: activity\ndata: {}')
    expect(text).not.toContain('muted')
    expect(seen.find(s => s.path === '/streaming/control/subscriptions')?.body).toBe('{"topics":["notifications"]}')
    expect(seen.filter(s => s.path === '/streaming/stream')[0]?.cookie).toBe('ap_stream_ticket=T1')
  })

  test('an account holds at most six streams, and a closed one makes room', async () => {
    const aborts = Array.from({ length: 6 }, () => new AbortController())
    const streams = await Promise.all(aborts.map(a => openActivityStream({ token: 'held', userId: 3 } as any, a.signal)))
    await expect(openActivityStream({ token: 'held', userId: 3 } as any, new AbortController().signal)).rejects.toBeInstanceOf(PodStreamTooMany)
    await streams[0].cancel()
    const again = await openActivityStream({ token: 'held', userId: 3 } as any, new AbortController().signal)
    await again.cancel()
    for (const s of streams.slice(1)) await s.cancel()
  })

  test('a failed setup gives its place back', async () => {
    for (let i = 0; i < 8; i += 1) {
      await expect(openActivityStream({ token: 'stale', userId: 4 } as any, new AbortController().signal)).rejects.toBeInstanceOf(PodStreamLoginRequired)
    }
  })

  test('a token the Pod refuses asks for a new sign-in', async () => {
    await expect(openActivityStream({ token: 'stale', userId: 2 } as any, new AbortController().signal)).rejects.toBeInstanceOf(PodStreamLoginRequired)
  })
})
