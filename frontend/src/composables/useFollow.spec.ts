import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '@/i18n'

const fetchMock = vi.fn()
global.fetch = fetchMock

vi.mock('@/stores/authStore', () => ({
  useAuthStore: () => ({
    isLoggedIn: true,
    user: { webId: 'https://pod.example/alice' },
    token: 'token-123',
    logout: vi.fn(),
  }),
}))

import { useFollow } from './useFollow'

describe('useFollow', () => {
  beforeEach(() => {
    localStorage.clear()
    setLocale('en')
    fetchMock.mockReset()
  })

  it('rejects non-https follow targets before making a request', async () => {
    localStorage.setItem('token', 'token-123')
    const { follow, followError, isFollowing } = useFollow()

    await expect(follow('javascript:alert(1)')).resolves.toBe(false)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(isFollowing('javascript:alert(1)')).toBe(false)
    expect(followError.value).toBe('Choose a valid https:// ActivityPub URL to follow')
  })

  it('marks a resource as followed after a successful request', async () => {
    localStorage.setItem('token', 'token-123')
    fetchMock.mockResolvedValue({ ok: true, status: 200 })
    const objectUri = 'https://remote.example/articles/1'
    const { follow, followError, isFollowing } = useFollow()

    await expect(follow(objectUri)).resolves.toBe(true)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(isFollowing(objectUri)).toBe(true)
    expect(followError.value).toBeNull()
  })
})
