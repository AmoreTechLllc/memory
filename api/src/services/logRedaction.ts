import { inspect } from 'node:util'

/**
 * Pod tokens and Memory session tokens are bearer JWTs. Error objects from ky
 * carry the whole request, Authorization header included, and logging one
 * printed the token. Every console line now goes through these patterns.
 */
const BEARER = /\b(Bearer|DPoP)\s+[A-Za-z0-9._~+/=-]+/gi
const JWT = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+/g

export function redactSecrets(text: string): string {
  return text.replace(BEARER, '$1 [redacted]').replace(JWT, '[redacted-jwt]')
}

function redactArgument(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value)
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value
  return redactSecrets(inspect(value, { depth: 6, breakLength: 120 }))
}

let installed = false

export function installConsoleRedaction(target: Console = console): void {
  if (installed && target === console) return
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = target[method].bind(target)
    target[method] = (...args: unknown[]) => original(...args.map(redactArgument))
  }
  if (target === console) installed = true
}
