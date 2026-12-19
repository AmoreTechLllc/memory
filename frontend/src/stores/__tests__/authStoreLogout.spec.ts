import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const calls: string[] = []
const push = vi.fn(async () => {})
vi.mock('vue-router', () => ({ useRouter: () => ({ push, currentRoute: { value: { name: 'settings' } } }) }))
vi.mock('@/db/localDb', () => ({
  clearLocalData: vi.fn(async () => { calls.push('clearLocalData') }),
  clearAllAppStorage: vi.fn(async () => { calls.push('clearAllAppStorage') }),
}))
vi.mock('@/controller/oidc', () => ({ beginOidcSignIn: vi.fn(), finishOidcSignIn: vi.fn(), DEFAULT_PROVIDER_ENDPOINT: 'http://localhost:3000' }))

import { useAuthStore } from '../authStore'

describe('authStore.logout', () => {
  beforeEach(() => {
    calls.length = 0
    localStorage.clear()
    localStorage.setItem('token', 'session-token')
    localStorage.setItem('loggedIn', 'true')
    localStorage.setItem('user', JSON.stringify({ id: 1, name: 'alice' }))
    localStorage.setItem('memory.session.startedAt', String(Date.now()))
    setActivePinia(createPinia())
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('ends the session on the server first, then erases the device data and the token', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push(`fetch ${init.method} ${new URL(url).pathname}`)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    expect(auth.isLoggedIn).toBe(true)

    expect(await auth.logout('private')).toBe(true)

    expect(calls).toEqual(['fetch POST /api/logout', 'clearLocalData'])
    const headers = new Headers(fetchMock.mock.calls[0][1].headers as HeadersInit)
    expect(headers.get('auth')).toBe('session-token')
    expect(auth.isLoggedIn).toBe(false)
    expect(auth.token).toBe('')
    expect(localStorage.getItem('token')).toBeNull()
    expect(push).toHaveBeenCalledWith({ name: 'signin' })
  })

  it('still signs out on the device when the server cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))
    const auth = useAuthStore()
    expect(await auth.logout('private')).toBe(true)
    expect(calls).toEqual(['clearLocalData'])
    expect(auth.isLoggedIn).toBe(false)
  })

  it('makes no server call when there is no session token', async () => {
    localStorage.removeItem('token')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await useAuthStore().logout('standard')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
