import { afterAll, expect, test } from 'bun:test'
import type { SelectUsers } from '../types'
import { getRightsPage } from './ActivityPodsNotifications'

let status: Record<string, unknown> = {}
let redirect = 'https://pod.example/authorize'
let origin = ''
const pod = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/.well-known/app-status') return Response.json(status)
    if (pathname === '/alice') return Response.json({ id: `${origin}/alice`, 'interop:hasAuthorizationAgent': `${origin}/.auth-agent/alice` })
    if (pathname === '/.auth-agent/alice') return Response.json({ 'interop:hasAuthorizationRedirectEndpoint': redirect })
    return new Response('not found', { status: 404 })
  },
})
origin = `http://127.0.0.1:${pod.port}`
const alice = { webId: `${origin}/alice`, providerEndpoint: origin } as SelectUsers

afterAll(() => pod.stop(true))

test('a version that waits for approval opens the approval page', async () => {
  for (status of [{ installed: false }, { installed: true, upgradeNeeded: true }]) {
    const found = await getRightsPage(alice, 'pod-session')
    expect(found?.page).toBe('approve')
    const url = new URL(found!.url)
    expect(url.origin + url.pathname).toBe('https://pod.example/authorize')
    expect(url.searchParams.get('client_id')).toBeTruthy()
  }
})

test('a right left out of an approved version opens the app settings', async () => {
  status = { installed: true, upgradeNeeded: false }
  expect(await getRightsPage(alice, 'pod-session')).toEqual({ page: 'settings', url: 'https://pod.example/apps' })
  redirect = 'https://pod.example/my/authorize/?from=pod#top'
  expect(await getRightsPage(alice, 'pod-session')).toEqual({ page: 'settings', url: 'https://pod.example/my/apps' })
})

test('no page is guessed when the provider lays its pages out differently', async () => {
  redirect = 'https://pod.example/consent'
  expect(await getRightsPage(alice, 'pod-session')).toBeNull()
})
