import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { accountProxyUrl, clearAccountProxyCache, readAsAccount } from './podRead'

// Two stand-in servers on different ports, so different origins: the account's own provider, and a remote host.
const remoteSeen: { authorization: string | null }[] = []
const remote = Bun.serve({
  port: 0,
  fetch(request) {
    remoteSeen.push({ authorization: request.headers.get('authorization') })
    return Response.json({ id: 'remote', type: 'Note' })
  },
})
const remoteOrigin = `http://127.0.0.1:${remote.port}`

let ownOrigin = ""
let proxyUrlOverride: string | null = null
const proxySeen: { authorization: string | null, id: string | null, method: string | null }[] = []
const own = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/alice') {
      return Response.json({ id: `${ownOrigin}/alice`, type: 'Person', endpoints: { proxyUrl: proxyUrlOverride ?? `${ownOrigin}/alice/proxy` } })
    }
    if (url.pathname === '/alice/proxy' && request.method === 'POST') {
      const form = await request.formData()
      proxySeen.push({ authorization: request.headers.get('authorization'), id: form.get('id') as string | null, method: form.get('method') as string | null })
      return Response.json({ id: form.get('id'), type: 'Note', via: 'proxy' })
    }
    if (url.pathname === '/alice/note') return Response.json({ id: `${ownOrigin}/alice/note`, type: 'Note' })
    if (url.pathname === '/alice/moved') return Response.redirect(`${remoteOrigin}/note`, 302)
    return new Response('not found', { status: 404 })
  },
})
ownOrigin = `http://127.0.0.1:${own.port}`
const account = () => ({ token: 'pod-session', webId: `${ownOrigin}/alice` })
const options = { accept: 'application/activity+json', retry: 0, timeout: 2_000 }

beforeEach(() => {
  remoteSeen.length = 0
  proxySeen.length = 0
  proxyUrlOverride = null
  clearAccountProxyCache()
})

afterAll(() => {
  remote.stop(true)
  own.stop(true)
})

describe('reading as the account', () => {
  test('reads its own provider directly with its session', async () => {
    const body = await (await readAsAccount(account(), `${ownOrigin}/alice/note`, options)).json() as Record<string, unknown>
    expect(body.type).toBe('Note')
    expect(proxySeen).toHaveLength(0)
  })

  test('reads anywhere else through its own Pod proxy, and the remote host never gets the session', async () => {
    const body = await (await readAsAccount(account(), `${remoteOrigin}/note`, options)).json() as Record<string, unknown>
    expect(body.via).toBe('proxy')
    expect(proxySeen).toEqual([{ authorization: 'Bearer pod-session', id: `${remoteOrigin}/note`, method: 'GET' }])
    expect(remoteSeen).toHaveLength(0)
  })

  test('refuses a proxy endpoint that is not on its own provider', async () => {
    proxyUrlOverride = `${remoteOrigin}/steal`
    await expect(accountProxyUrl(account(), options)).rejects.toThrow()
    await expect(readAsAccount(account(), `${remoteOrigin}/note`, options)).rejects.toThrow()
    expect(remoteSeen).toHaveLength(0)
  })

  test('does not follow a redirect off its own provider', async () => {
    await expect(readAsAccount(account(), `${ownOrigin}/alice/moved`, options)).rejects.toThrow()
    expect(remoteSeen).toHaveLength(0)
  })
})
