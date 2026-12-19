import type { SignInBody, SignUpBody, SignInResponse } from '#api/types'
import { ApiClient } from '@/controller/api'
import { buildApiHeaders, getApiBaseUrl } from '@/controller/http'
import { beginOidcSignIn, finishOidcSignIn, DEFAULT_PROVIDER_ENDPOINT } from '@/controller/oidc'
import { type ApiErrors, type ProviderEndpoints, type User } from '@/types'
import { treaty } from '@elysiajs/eden'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { getSessionPolicyConfig } from '@/utils/sessionPolicy'
import { t } from '@/i18n'
import { clearLocalData, clearAllAppStorage } from '@/db/localDb'

/**
 * Logout mode controls how aggressively local data is cleared on sign-out.
 *
 * Every mode first ends the session on the server (POST /logout).
 *
 * standard     — end the session and clear tokens; keep the local PGlite
 *                cache so the next sign-in on the same device loads instantly.
 * private      — end the session + wipe all user-scoped PGlite tables
 *                (fail-closed: blocks re-auth until wipe succeeds). This is
 *                what Settings > Sign out uses.
 * device-reset — sign out all state, drop the entire IndexedDB database, and
 *                clear all app localStorage keys (device handoff / incident).
 */
export type LogoutMode = 'standard' | 'private' | 'device-reset'
type BlockedLogoutMode = Extract<LogoutMode, 'private' | 'device-reset'>

const SESSION_STARTED_AT_KEY = 'memory.session.startedAt'
const LOGOUT_BLOCKED_KEY = 'memory.logout.blocked'
const LOGOUT_BLOCKED_MODE_KEY = 'memory.logout.blockedMode'
const AUTH_USER_KEY = 'user'
const AUTH_LOGGED_IN_KEY = 'loggedIn'
const AUTH_TOKEN_KEY = 'token'
const STORAGE_PREFIX = 'memory.'
const OIDC_TRANSACTION_KEY = 'memory.oidc.transaction'

const LOGOUT_MAX_ATTEMPTS = 4
const LOGOUT_BACKOFF_BASE_MS = 180
const LOGOUT_BACKOFF_JITTER_MS = 120
const LOGOUT_SERVER_TIMEOUT_MS = 5000

const AUTH_STORAGE_KEYS = [AUTH_USER_KEY, AUTH_LOGGED_IN_KEY, AUTH_TOKEN_KEY, SESSION_STARTED_AT_KEY, LOGOUT_BLOCKED_KEY, LOGOUT_BLOCKED_MODE_KEY] as const
const sessionPolicyConfig = getSessionPolicyConfig()

export const useAuthStore = defineStore('auth', () => {
  // Default state
  const user = ref<User>()
  const isLoggedIn = ref<boolean>(false)
  const token = ref<string>('')
  const authError = ref<string>('')
  const logoutBlocked = ref<boolean>(false)
  const logoutBlockedMode = ref<BlockedLogoutMode | null>(null)
  // API
  // Eden treaty requires the Elysia App type parameter for full inference;
  // without it the client cannot be statically typed on the frontend.

  const client = treaty(getApiBaseUrl(), {
    onRequest() {
      return {
        headers: buildApiHeaders({ authToken: token.value || undefined })
      }
    }
  }) as any // eslint-disable-line @typescript-eslint/no-explicit-any
  const apiClient = new ApiClient()
  // Role, as the API reported it at sign-in. Anything missing or unknown counts as
  // 'user', so admin screens stay hidden unless the API says otherwise. The API checks
  // the role again on every admin request, so this only decides what to show.
  const role = computed<'user' | 'moderator' | 'admin'>(() => {
    const value = (user.value as { role?: unknown } | null | undefined)?.role
    return value === 'admin' || value === 'moderator' ? value : 'user'
  })
  const isAdmin = computed(() => role.value === 'admin')
  const isStaff = computed(() => role.value === 'admin' || role.value === 'moderator')

  // Vue Hooks
  const router = useRouter()

  function sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  function getBackoffDelayMs(attempt: number) {
    const expo = LOGOUT_BACKOFF_BASE_MS * (2 ** attempt)
    const jitter = Math.floor(Math.random() * LOGOUT_BACKOFF_JITTER_MS)
    return expo + jitter
  }

  async function withExponentialBackoff<T>(operation: () => Promise<T>, label: string, maxAttempts = LOGOUT_MAX_ATTEMPTS): Promise<T> {
    let lastError: unknown = null

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await operation()
      } catch (err) {
        lastError = err
        if (attempt === maxAttempts - 1) break
        await sleep(getBackoffDelayMs(attempt))
      }
    }

    throw new Error(`[authStore] ${label} failed after ${maxAttempts} attempts`, { cause: lastError })
  }

  function removeStorageKey(storage: Storage, key: string) {
    try {
      storage.removeItem(key)
    } catch {
      // Ignore storage availability and quota exceptions.
    }
  }

  function clearAuthStorageKeys() {
    for (const key of AUTH_STORAGE_KEYS) {
      removeStorageKey(localStorage, key)
    }
    removeStorageKey(sessionStorage, OIDC_TRANSACTION_KEY)
  }

  function clearMemoryScopedStorage() {
    const localKeysToRemove: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (!key) continue
      if (key.startsWith(STORAGE_PREFIX) || AUTH_STORAGE_KEYS.includes(key as typeof AUTH_STORAGE_KEYS[number])) {
        localKeysToRemove.push(key)
      }
    }
    for (const key of localKeysToRemove) {
      removeStorageKey(localStorage, key)
    }

    const sessionKeysToRemove: string[] = []
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i)
      if (!key) continue
      if (key.startsWith(STORAGE_PREFIX)) {
        sessionKeysToRemove.push(key)
      }
    }
    for (const key of sessionKeysToRemove) {
      removeStorageKey(sessionStorage, key)
    }
  }

  async function clearBrowserCaches() {
    if (typeof caches === 'undefined') return
    try {
      const cacheKeys = await caches.keys()
      await Promise.all(cacheKeys.map(key => caches.delete(key)))
    } catch {
      // Best effort only; do not block logout if browser cache API is unavailable.
    }
  }

  function applySignedOutState() {
    logoutBlocked.value = false
    logoutBlockedMode.value = null
    isLoggedIn.value = false
    token.value = ''
    user.value = undefined
    clearAuthStorageKeys()
  }

  async function routeToSignIn() {
    if (router.currentRoute.value.name === 'signin') return
    await router.push({ name: 'signin' })
  }

  function clearSessionStorage() {
    removeStorageKey(localStorage, SESSION_STARTED_AT_KEY)
  }

  function setLogoutBlocked(newValue: boolean, mode: BlockedLogoutMode | null = null) {
    logoutBlocked.value = newValue
    localStorage.setItem(LOGOUT_BLOCKED_KEY, newValue.toString())
    logoutBlockedMode.value = newValue ? mode : null
    if (newValue && mode) {
      localStorage.setItem(LOGOUT_BLOCKED_MODE_KEY, mode)
    } else {
      removeStorageKey(localStorage, LOGOUT_BLOCKED_MODE_KEY)
    }
  }

  function markSessionStartedNow() {
    localStorage.setItem(SESSION_STARTED_AT_KEY, String(Date.now()))
  }

  function getSessionStartedAt(): number | null {
    const raw = localStorage.getItem(SESSION_STARTED_AT_KEY)
    if (!raw) return null
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) return null
    return parsed
  }

  function hasFreshBrowserSession() {
    if (!isLoggedIn.value || !token.value) return false
    const startedAt = getSessionStartedAt()
    if (!startedAt) return false
    return Date.now() - startedAt <= sessionPolicyConfig.sessionMaxAgeMs
  }

  // Setters
  function setUser(newValue: User | undefined) {
    user.value = newValue
    if (!newValue) {
      removeStorageKey(localStorage, AUTH_USER_KEY)
      return
    }
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify(newValue))
  }

  function setLoggedIn(newValue: boolean) {
    isLoggedIn.value = newValue
    if (!newValue) {
      removeStorageKey(localStorage, AUTH_LOGGED_IN_KEY)
      return
    }
    localStorage.setItem(AUTH_LOGGED_IN_KEY, 'true')
  }

  function setToken(newValue: string) {
    token.value = newValue
    if (!newValue) {
      removeStorageKey(localStorage, AUTH_TOKEN_KEY)
      return
    }
    localStorage.setItem(AUTH_TOKEN_KEY, newValue)
  }

  function setAuthError(newValue: string) {
    authError.value = newValue
  }

  // Util Functions
  /**
   * Check if there is a user in the local storage
   */
  function initStore() {
    const localUser = localStorage.getItem(AUTH_USER_KEY)
    if (localUser && localUser !== 'undefined') {
      user.value = JSON.parse(localUser)
    }

    const localLoggedIn = localStorage.getItem(AUTH_LOGGED_IN_KEY)
    if (localLoggedIn) {
      isLoggedIn.value = JSON.parse(localLoggedIn)
    }

    const localToken = localStorage.getItem(AUTH_TOKEN_KEY)
    if (localToken && localToken !== '') {
      token.value = localToken
    }

    const localLogoutBlocked = localStorage.getItem(LOGOUT_BLOCKED_KEY)
    if (localLogoutBlocked) {
      logoutBlocked.value = JSON.parse(localLogoutBlocked)
    }

    const localBlockedMode = localStorage.getItem(LOGOUT_BLOCKED_MODE_KEY)
    if (localBlockedMode === 'private' || localBlockedMode === 'device-reset') {
      logoutBlockedMode.value = localBlockedMode
    }

    // Fail closed when session age is missing/stale so users are only kept signed
    // in for a bounded period unless they re-authenticate.
    if (isLoggedIn.value && !hasFreshBrowserSession()) {
      applySignedOutState()
    }
  }
  /**
   * Trys to signIn the user with the given username and password and endpoint
   * @param username - username
   * @param password - password
   * @param providerEndpoint - endpoint
   */
  async function signin(username: string, password: string, providerEndpoint: ProviderEndpoints) {
    if (logoutBlocked.value) {
      setAuthError(t('errors.secureLogoutRetryRequired'))
      return
    }

    try {
      setAuthError('')
      const body: SignInBody = { username, password, providerEndpoint }
      const { data: response, status } = await client.signin.post(body)
      if (status === 200) {
        const signInResponse = response as SignInResponse

        setLoggedIn(true)
        setToken(signInResponse.token)
        setUser(signInResponse.user)
        markSessionStartedNow()
        router.push({ name: 'home' })
      }
    } catch (error) {
      console.error('error when trying to signIn: ', error)
      setAuthError(t('errors.unableToSignIn'))
    }
  }

  async function signinWithOidc(providerEndpoint: ProviderEndpoints = DEFAULT_PROVIDER_ENDPOINT as ProviderEndpoints) {
    if (logoutBlocked.value) {
      setAuthError(t('errors.secureLogoutRetryRequired'))
      return
    }

    setAuthError('')
    try {
      await beginOidcSignIn(providerEndpoint)
    } catch (error) {
      const message = error instanceof Error ? error.message : t('errors.unableToSignIn')
      console.error('error when trying to begin OIDC signIn: ', error)
      setAuthError(message)
    }
  }

  async function completeOidcSignin(search: string) {
    if (logoutBlocked.value) {
      const message = t('errors.secureLogoutRetryRequired')
      setAuthError(message)
      await router.replace({ name: 'signin' })
      throw new Error(message)
    }

    setAuthError('')

    try {
      const signInResponse = await finishOidcSignIn(search)
      setLoggedIn(true)
      setToken(signInResponse.token)
      setUser(signInResponse.user)
      markSessionStartedNow()
      await router.replace({ name: 'home' })
    } catch (error) {
      const message = error instanceof Error ? error.message : t('errors.unableToFinishSignIn')
      setAuthError(message)
      await router.replace({ name: 'signin' })
      throw error
    }
  }
  /**
   * Signup a new user
   * @param email - email
   * @param username - username
   * @param password - password
   * @param providerEndpoint - provider
   */
  async function signup(
    email: string,
    username: string,
    password: string,
    providerEndpoint: ProviderEndpoints
  ): Promise<void | ApiErrors> {
    if (logoutBlocked.value) {
      setAuthError(t('errors.secureLogoutRetryRequired'))
      return
    }

    const body: SignUpBody = { username, password, email, providerEndpoint }
    const { data: response, status } = await apiClient.signup(body)
    if (status === 200) {
      const signupResponse = response as SignInResponse
      setLoggedIn(true)
      setToken(signupResponse.token)
      setUser(signupResponse.user)
      markSessionStartedNow()
      router.push({ name: 'home' })
    } else {
      return response as ApiErrors
    }
  }

  /**
   * Checks if user is Currently logged in
   */
  function authenticateUser() {
    return isLoggedIn.value
  }

  /**
   * Logout
   *
   * @param mode  Controls how aggressively local data is cleared:
   *   - 'standard'     Keep PGlite cache; only clear tokens/session.
   *   - 'private'      Wipe PGlite tables (fail-closed before token clear).
   *   - 'device-reset' Drop IndexedDB entirely + clear all localStorage.
   */
  /**
   * Ends this session on the server (POST /logout), so the session token stops
   * working at once, also if a copy of it exists elsewhere. Best effort and
   * bounded: an unreachable server never keeps anyone signed in on the device.
   */
  async function endServerSession(): Promise<void> {
    const sessionToken = token.value
    if (!sessionToken) return
    try {
      await fetch(`${getApiBaseUrl()}/logout`, {
        method: 'POST',
        headers: buildApiHeaders({ authToken: sessionToken }),
        credentials: 'omit',
        signal: AbortSignal.timeout(LOGOUT_SERVER_TIMEOUT_MS),
      })
    } catch (err) {
      console.warn('[authStore] Could not end the session on the server:', err)
    }
  }

  async function logout(mode: LogoutMode = 'standard'): Promise<boolean> {
    setAuthError('')
    // First, while the token is still known: the server ends this session.
    await endServerSession()

    if (mode === 'private') {
      // Fail-closed: do not end the session until local data wipe succeeds.
      try {
        await withExponentialBackoff(() => clearLocalData(), 'clearLocalData')
      } catch (err) {
        console.warn('[authStore] clearLocalData failed on private logout:', err)
        setLogoutBlocked(true, 'private')
        setAuthError(t('errors.secureLogoutFailed'))
        await routeToSignIn()
        return false
      }
    }

    if (mode === 'device-reset') {
      // Fail-closed: block re-auth until full storage wipe succeeds.
      try {
        await withExponentialBackoff(() => clearAllAppStorage(), 'clearAllAppStorage')
      } catch (err) {
        console.warn('[authStore] clearAllAppStorage failed on device-reset:', err)
        setLogoutBlocked(true, 'device-reset')
        setAuthError(t('errors.deviceResetFailed'))
        await routeToSignIn()
        return false
      }

      clearMemoryScopedStorage()
      await clearBrowserCaches()
      applySignedOutState()
      await routeToSignIn()
      return true
    }

    // Standard and private (post-wipe) path.
    applySignedOutState()
    clearSessionStorage()
    await routeToSignIn()
    return true
  }

  async function retrySecureLogout(): Promise<boolean> {
    return logout(logoutBlockedMode.value ?? 'private')
  }

  initStore()
  return {
    user,
    isLoggedIn,
    token,
    authError,
    logoutBlocked,
    logoutBlockedMode,
    role,
    isAdmin,
    isStaff,
    // functions
    signin,
    signinWithOidc,
    completeOidcSignin,
    signup,
    logout,
    retrySecureLogout,
    deviceReset: () => logout('device-reset'),
    authenticateUser,
    hasFreshBrowserSession,
    setAuthError
  }
})
