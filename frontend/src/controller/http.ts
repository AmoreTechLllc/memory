import { getLocale } from '../i18n'

export function getPodBaseUrl(): string {
  return '/social'
}

export function getSidecarBaseUrl(): string {
  return '/at'
}

export function getApiBaseUrl(): string {
  const configuredBaseUrl = (import.meta.env.VITE_API_URL || '/api').trim()
  if (/^https?:\/\//i.test(configuredBaseUrl)) {
    return configuredBaseUrl.replace(/\/$/, '')
  }

  const windowOrigin =
    typeof window !== 'undefined' && typeof window.location?.origin === 'string'
      ? window.location.origin
      : undefined

  if (windowOrigin) {
    return new URL(configuredBaseUrl, windowOrigin).toString().replace(/\/$/, '')
  }

  return configuredBaseUrl.replace(/\/$/, '')
}

export function buildApiHeaders(
  options: {
    authToken?: string
    includeJsonContentType?: boolean
    headers?: HeadersInit
  } = {}
): Record<string, string> {
  const merged = new Headers(options.headers)

  if (options.includeJsonContentType && !merged.has('Content-Type')) {
    merged.set('Content-Type', 'application/json')
  }

  merged.set('Accept-Language', getLocale())

  if (options.authToken) {
    if (options.authToken.startsWith('Bearer ')) {
      merged.set('Authorization', options.authToken)
    } else {
      merged.set('Authorization', `Bearer ${options.authToken}`)
      merged.set('auth', options.authToken)
    }
  }

  return Object.fromEntries(merged.entries())
}
