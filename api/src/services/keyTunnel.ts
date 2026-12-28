import { connect, type Socket } from 'node:net'
import type { ServerWebSocket } from 'bun'

/**
 * A tunnel for people's own keys. Some services a person can bring a key for refuse web pages, so the page can't ask
 * them itself; and nobody but that person may have the key, this server and their Pod's host included. So the page
 * speaks TLS with the service itself (Paper's src/lib/tunnel.ts), and this passes the sealed bytes on:
 *
 *   page  ── wss ──>  /v1/tunnel/api.openai.com:443  ── tcp ──>  api.openai.com:443
 *
 * What passes can't be read or changed here without the page noticing: it checks the service's certificate.
 *
 * Only for signed-in accounts, only to the services below, and with bounds that a few small requests fit well within,
 * so it is of no use as a way to elsewhere. The first message is the session token (a URL or a header would end up in
 * logs), answered with "ok" once the service is connected. Nothing of a tunnel is logged but that one failed to open.
 *
 * KEY_TUNNEL=off turns it off.
 */

/** Where a tunnel may lead: the services Paper takes a person's own key for that refuse web pages. */
export const TUNNEL_HOSTS: ReadonlySet<string> = new Set([
  // Its moderation tool, which keeps nothing.
  'api.openai.com',
  // Translation; the second is for keys of DeepL's free plan.
  'api.deepl.com',
  'api-free.deepl.com',
  'translate-api.proton.me',
])

export const TUNNEL_LIMITS = {
  /** For the token to arrive. */
  signInMs: 3_000,
  connectMs: 10_000,
  /** Without a byte either way. */
  idleMs: 30_000,
  /** Altogether. */
  openMs: 120_000,
  bytesUp: 256 * 1024,
  bytesDown: 1024 * 1024,
  /** To one service for one account: open at once, and opened in an hour. One service can't use up another's. */
  perAccount: 4,
  perAccountHour: 600,
  /** Open at once here, signed in. */
  total: 500,
  /** Not signed in yet, at once: from one address, and from all. They can't take the places of those who are. */
  waitingPerAddress: 20,
  waiting: 500,
}

export interface TunnelData {
  host: string
  /** Where it comes from, to count those who haven't signed in. */
  from: string
  state: 'waiting' | 'signing-in' | 'open' | 'closed'
  account?: number
  socket?: Socket
  up: number
  down: number
  idle?: ReturnType<typeof setTimeout>
  end?: ReturnType<typeof setTimeout>
}
type Client = ServerWebSocket<TunnelData>

const PATH = /\/tunnel\/([a-z0-9.-]{1,253}):443$/
export const isTunnelPath = (pathname: string) => /^(\/v1)?\/tunnel(\/|$)/.test(pathname)

/** The service a path leads to, or null: a tunnel leads nowhere else. */
export function tunnelHost(pathname: string, env: Record<string, string | undefined> = process.env): string | null {
  if ((env.KEY_TUNNEL ?? '').trim().toLowerCase() === 'off') return null
  const host = PATH.exec(pathname)?.[1]
  return host && TUNNEL_HOSTS.has(host) ? host : null
}

/**
 * Whom a connection comes from. The header is believed only where a proxy that writes it itself is in front: on Railway,
 * or where TRUST_REAL_IP=true says so. Anyone who reaches this directly could write another one each time.
 */
export function tunnelFrom(request: Request, peer: string | undefined, env: Record<string, string | undefined> = process.env): string {
  const proxied = Boolean(env.RAILWAY_ENVIRONMENT_ID) || env.TRUST_REAL_IP === 'true'
  return (proxied && request.headers.get('x-real-ip')) || (peer ?? '')
}

export const newTunnel = (host: string, from: string): TunnelData => ({ host, from, state: 'waiting', up: 0, down: 0 })

interface Parts {
  /** The account a session token belongs to, or null. */
  accountOf: (token: string) => Promise<number | null>
  open?: (host: string) => Socket
  limits?: typeof TUNNEL_LIMITS
  now?: () => number
}

export function tunnelHandler({ accountOf, open = host => connect({ host, port: 443 }), limits = TUNNEL_LIMITS, now = Date.now }: Parts) {
  let total = 0
  let waiting = 0
  const addresses = new Map<string, number>()
  const held = new Map<string, number>()
  const hours = new Map<string, { from: number, count: number }>()

  /** A place for one more, given back when the tunnel closes. */
  const take = (account: number, host: string): boolean => {
    const at = now()
    const whose = `${account} ${host}`
    if (hours.size > 10_000) for (const [id, { from }] of hours) if (at - from >= 3_600_000) hours.delete(id)
    const hour = hours.get(whose)
    const current = hour && at - hour.from < 3_600_000 ? hour : { from: at, count: 0 }
    if (current.count >= limits.perAccountHour || (held.get(whose) ?? 0) >= limits.perAccount || total >= limits.total) return false
    hours.set(whose, { ...current, count: current.count + 1 })
    held.set(whose, (held.get(whose) ?? 0) + 1)
    return true
  }

  /** Counts one that hasn't signed in, or takes it off again. */
  const wait = (from: string, by: 1 | -1) => {
    waiting += by
    const count = (addresses.get(from) ?? 0) + by
    if (count > 0) addresses.set(from, count)
    else addresses.delete(from)
    return count
  }

  /** Closes both ends, once. */
  const shut = (client: Client, code = 1000, reason = '') => {
    const { data } = client
    if (data.state === 'closed') return
    data.state = 'closed'
    clearTimeout(data.idle)
    clearTimeout(data.end)
    data.socket?.destroy()
    if (data.account === undefined) wait(data.from, -1)
    else {
      total--
      const whose = `${data.account} ${data.host}`
      const left = (held.get(whose) ?? 1) - 1
      if (left > 0) held.set(whose, left)
      else held.delete(whose)
    }
    client.close(code, reason)
  }
  const stir = (client: Client, ms = limits.idleMs) => {
    clearTimeout(client.data.idle)
    client.data.idle = setTimeout(() => shut(client, 1000, 'idle'), ms)
  }

  const signIn = async (client: Client, token: string) => {
    const { data } = client
    data.state = 'signing-in'
    const account = await accountOf(token).catch(() => null)
    // It can have closed meanwhile.
    if (data.state !== 'signing-in') return
    if (account === null) return shut(client, 4401, 'signed out')
    if (!take(account, data.host)) return shut(client, 4429, 'too many')
    data.account = account
    wait(data.from, -1)
    total++
    stir(client, limits.connectMs)
    const socket = open(data.host)
    data.socket = socket
    socket.setNoDelay(true)
    socket.on('connect', () => {
      if (data.state !== 'signing-in') return
      data.state = 'open'
      stir(client)
      client.send('ok')
    })
    socket.on('data', bytes => {
      if (data.state !== 'open') return
      data.down += bytes.length
      if (data.down > limits.bytesDown) return shut(client, 1009, 'too much')
      stir(client)
      client.send(new Uint8Array(bytes))
    })
    socket.on('error', () => {
      if (data.state === 'signing-in') console.warn(`[tunnel] ${data.host} could not be reached`)
      shut(client, 1011, 'unreachable')
    })
    socket.on('close', () => shut(client))
  }

  return {
    // The token or one TLS record and its framing; Bun closes on more.
    maxPayloadLength: 64 * 1024,
    idleTimeout: 60,
    open(client: Client) {
      const mine = wait(client.data.from, 1)
      client.data.end = setTimeout(() => shut(client, 1000, 'time is up'), limits.openMs)
      stir(client, limits.signInMs)
      if (mine > limits.waitingPerAddress || waiting > limits.waiting) shut(client, 4429, 'too many')
    },
    message(client: Client, message: string | Buffer) {
      const { data } = client
      if (data.state === 'waiting' && typeof message === 'string' && message.length <= 16_384) return void signIn(client, message)
      if (data.state === 'closed') return
      // Bytes come only after "ok", and a word never after the token.
      if (data.state !== 'open' || typeof message === 'string') return shut(client, 1008, 'unexpected')
      data.up += message.length
      if (data.up > limits.bytesUp) return shut(client, 1009, 'too much')
      stir(client)
      data.socket!.write(new Uint8Array(message))
    },
    close(client: Client) {
      shut(client)
    },
  }
}
