import { afterAll, afterEach, expect, test } from 'bun:test'
import { connect, createServer, type Socket } from 'node:net'
import { TUNNEL_LIMITS, isTunnelPath, newTunnel, tunnelFrom, tunnelHandler, tunnelHost, type TunnelData } from './keyTunnel'

/** A stand-in for the service: it echoes, and says "bye" and closes on "quit". */
const reached: string[] = []
const service = createServer((socket: Socket) => {
  socket.on('error', () => {})
  socket.on('data', bytes => {
    reached.push(bytes.toString())
    if (bytes.toString() === 'quit') socket.end('bye')
    else if (bytes.toString() === 'flood') socket.write('x'.repeat(5000))
    else socket.write(bytes.toString())
  })
})
await new Promise<void>(done => service.listen(0, '127.0.0.1', done))
const port = (service.address() as { port: number }).port
afterAll(() => void service.close())

const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
  reached.length = 0
})

function relay(limits: Partial<typeof TUNNEL_LIMITS> = {}, to = port) {
  const asked: string[] = []
  const server = Bun.serve<TunnelData>({
    port: 0,
    websocket: tunnelHandler({
      accountOf: async token => (token === 'good' ? 1 : token === 'other' ? 2 : null),
      open: host => {
        asked.push(host)
        return connect({ host: '127.0.0.1', port: to })
      },
      limits: { ...TUNNEL_LIMITS, ...limits },
    }),
    fetch: (request, bun) => (bun.upgrade(request, { data: newTunnel(new URL(request.url).searchParams.get('to') ?? 'api.openai.com', request.headers.get('x-real-ip') ?? '') }) ? undefined : new Response(null, { status: 400 })),
  })
  servers.push(server)
  return { url: `ws://127.0.0.1:${server.port}/`, asked }
}

/** Everything said on a connection, and how it closed. */
async function dial(url: string, first?: string | Uint8Array) {
  const socket = new WebSocket(url)
  socket.binaryType = 'arraybuffer'
  const heard: string[] = []
  let wake = () => {}
  socket.onmessage = ({ data }) => {
    heard.push(typeof data === 'string' ? data : `bytes:${Buffer.from(data).toString().slice(0, 20)}`)
    wake()
  }
  const closed = new Promise<number>(done => { socket.onclose = event => { done(event.code); wake() } })
  await new Promise(done => { socket.onopen = done })
  if (first !== undefined) socket.send(first)
  const next = async (count: number) => {
    while (heard.length < count && socket.readyState === WebSocket.OPEN) await new Promise<void>(done => { wake = done })
    return heard
  }
  return { socket, heard, closed, next }
}

test('it leads to the services listed and nowhere else', () => {
  for (const host of ['api.openai.com', 'api.deepl.com', 'api-free.deepl.com', 'translate-api.proton.me']) expect(tunnelHost(`/v1/tunnel/${host}:443`, {})).toBe(host)
  for (const path of ['/v1/tunnel/evil.example:443', '/v1/tunnel/api.openai.com:22', '/v1/tunnel/api.openai.com.evil.example:443', '/v1/tunnel/127.0.0.1:443', '/v1/tunnel/', '/v1/tunnel/constructor:443', '/v1/tunnel/x@api.openai.com:443']) {
    expect([path, tunnelHost(path, {})]).toEqual([path, null])
  }
  expect(tunnelHost('/v1/tunnel/api.openai.com:443', { KEY_TUNNEL: 'off' })).toBeNull()
  expect(isTunnelPath('/v1/tunnel/x') && isTunnelPath('/tunnel/x')).toBe(true)
  expect(isTunnelPath('/v1/tunnels') || isTunnelPath('/v1/posts/tunnel/x')).toBe(false)
})

test('the address in a header counts only behind a proxy that writes it', () => {
  const request = new Request('http://x/', { headers: { 'x-real-ip': '1.1.1.1' } })
  expect(tunnelFrom(request, '9.9.9.9', {})).toBe('9.9.9.9')
  expect(tunnelFrom(request, '9.9.9.9', { RAILWAY_ENVIRONMENT_ID: 'x' })).toBe('1.1.1.1')
  expect(tunnelFrom(request, '9.9.9.9', { TRUST_REAL_IP: 'true' })).toBe('1.1.1.1')
  expect(tunnelFrom(new Request('http://x/'), '9.9.9.9', { TRUST_REAL_IP: 'true' })).toBe('9.9.9.9')
})

test('bytes pass both ways once signed in, and the service closing closes it', async () => {
  const { url, asked } = relay()
  const line = await dial(url, 'good')
  expect(await line.next(1)).toEqual(['ok'])
  line.socket.send(Buffer.from('hello'))
  expect(await line.next(2)).toEqual(['ok', 'bytes:hello'])
  line.socket.send(Buffer.from('quit'))
  expect(await line.next(3)).toEqual(['ok', 'bytes:hello', 'bytes:bye'])
  expect(await line.closed).toBe(1000)
  expect(asked).toEqual(['api.openai.com'])
})

test('without a session, or with bytes before "ok", nothing reaches the service', async () => {
  const { url, asked } = relay()
  expect(await (await dial(url, 'bad')).closed).toBe(4401)
  expect(await (await dial(url, new Uint8Array([1]))).closed).toBe(1008)
  expect(await (await dial(url, 'x'.repeat(20_000))).closed).toBe(1008)
  const eager = await dial(url, 'good')
  eager.socket.send(Buffer.from('early'))
  expect(await eager.closed).toBe(1008)
  expect(reached).toEqual([])
  expect(asked.length).toBeLessThanOrEqual(1)
})

test('an account has a few at once, and gets its places back', async () => {
  const { url } = relay({ perAccount: 2 })
  const open = [await dial(url, 'good'), await dial(url, 'good')]
  for (const line of open) await line.next(1)
  expect(await (await dial(url, 'good')).closed).toBe(4429)
  expect(await (await dial(url, 'other')).next(1)).toEqual(['ok'])
  // Translating doesn't take the places of the look at a post, or the other way round.
  expect(await (await dial(`${url}?to=api.deepl.com`, 'good')).next(1)).toEqual(['ok'])
  open[0]!.socket.close()
  await open[0]!.closed
  await Bun.sleep(20)
  expect(await (await dial(url, 'good')).next(1)).toEqual(['ok'])
})

test('an account opens so many an hour, and the server holds so many', async () => {
  const hourly = relay({ perAccountHour: 1 })
  const first = await dial(hourly.url, 'good')
  await first.next(1)
  first.socket.close()
  await first.closed
  expect(await (await dial(hourly.url, 'good')).closed).toBe(4429)

  const full = relay({ total: 1 })
  expect(await (await dial(full.url, 'good')).next(1)).toEqual(['ok'])
  expect(await (await dial(full.url, 'other')).closed).toBe(4429)
})

test('those who don\'t sign in can\'t take the places of those who do', async () => {
  const { url } = relay({ waitingPerAddress: 2, total: 1 })
  const from = (address: string) => new WebSocket(url, { headers: { 'x-real-ip': address } } as any)
  const closed = (socket: WebSocket) => new Promise<number>(done => { socket.onclose = event => done(event.code) })
  const silent = [from('1.1.1.1'), from('1.1.1.1')]
  await Promise.all(silent.map(socket => new Promise(done => { socket.onopen = done })))
  expect(await closed(from('1.1.1.1'))).toBe(4429)
  expect(await (await dial(url, 'good')).next(1)).toEqual(['ok'])
  // Their places come back as they leave.
  silent[0]!.close()
  await closed(silent[0]!)
  await Bun.sleep(20)
  const next = from('1.1.1.1')
  await new Promise(done => { next.onopen = done })
  await Bun.sleep(20)
  expect(next.readyState).toBe(WebSocket.OPEN)
})

test('too much either way, silence and time end it', async () => {
  const up = await dial(relay({ bytesUp: 10 }).url, 'good')
  await up.next(1)
  up.socket.send(Buffer.alloc(11))
  expect(await up.closed).toBe(1009)
  expect(reached).toEqual([])

  const down = await dial(relay({ bytesDown: 4000 }).url, 'good')
  await down.next(1)
  down.socket.send(Buffer.from('flood'))
  expect(await down.closed).toBe(1009)

  expect(await (await dial(relay({ signInMs: 30 }).url)).closed).toBe(1000)
  expect(await (await dial(relay({ idleMs: 30 }).url, 'good')).closed).toBe(1000)
  expect(await (await dial(relay({ openMs: 30 }).url, 'good')).closed).toBe(1000)
})

test('a service that can\'t be reached is told, without a trace of the token', async () => {
  const warned: unknown[][] = []
  const warn = console.warn
  console.warn = (...said: unknown[]) => void warned.push(said)
  try {
    expect(await (await dial(relay({}, 1).url, 'good')).closed).toBe(1011)
  } finally {
    console.warn = warn
  }
  expect(warned).toEqual([['[tunnel] api.openai.com could not be reached']])
})
