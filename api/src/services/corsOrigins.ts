let warned = false

/**
 * Browser origins allowed to call the API, from CORS_ORIGINS (comma-separated, e.g. https://app.example.com).
 * Unset means any origin, which is fine for local development; production logs a warning.
 */
export function corsOrigins(env: Record<string, string | undefined> = process.env): string[] | true {
  const origins = (env.CORS_ORIGINS ?? '')
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean)
  if (origins.length > 0) return origins
  if (env.NODE_ENV === 'production' && !warned) {
    warned = true
    console.warn('[cors] CORS_ORIGINS is not set: any website can call this API. Set it to the frontend origin(s).')
  }
  return true
}
