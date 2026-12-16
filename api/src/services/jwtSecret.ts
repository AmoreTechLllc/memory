const DEV_FALLBACK = 'secret'
const MIN_LENGTH = 32

// Example and local values from this repo's .env.example, compose files and CI; never valid in production.
const PLACEHOLDERS = new Set([
  DEV_FALLBACK,
  'SuperSecretJWTSecret',
  'local-dev-jwt-secret-change-in-prod',
  'ci-jwt-secret',
  'changeme',
  'change-me'
])

// Throws in production when JWT_SECRET is missing, a known placeholder, or shorter than 32 characters.
export function assertJwtSecretReadyForProduction(env: Record<string, string | undefined> = process.env): void {
  if (env.NODE_ENV !== 'production') return
  const secret = env.JWT_SECRET?.trim() ?? ''
  if (!secret) throw new Error('JWT_SECRET is required to run Memory API in production')
  if (PLACEHOLDERS.has(secret)) throw new Error('JWT_SECRET is a placeholder value; set a random secret in production')
  if (secret.length < MIN_LENGTH) throw new Error(`JWT_SECRET must be at least ${MIN_LENGTH} characters in production`)
}

// The secret that signs session tokens; the development fallback is refused in production.
export function getJwtSecret(env: Record<string, string | undefined> = process.env): string {
  assertJwtSecretReadyForProduction(env)
  const secret = env.JWT_SECRET?.trim()
  if (secret) return secret
  console.warn('[api] JWT_SECRET is not set; using an insecure development secret')
  return DEV_FALLBACK
}
