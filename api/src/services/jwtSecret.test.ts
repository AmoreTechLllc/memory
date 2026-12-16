import { describe, expect, test } from 'bun:test'
import { assertJwtSecretReadyForProduction, getJwtSecret } from './jwtSecret'

const strong = 'x'.repeat(48)

describe('JWT secret', () => {
  test('refuses a missing secret in production', () => {
    expect(() => getJwtSecret({ NODE_ENV: 'production' })).toThrow('JWT_SECRET is required')
    expect(() => getJwtSecret({ NODE_ENV: 'production', JWT_SECRET: '   ' })).toThrow('JWT_SECRET is required')
  })

  test('refuses placeholder secrets in production', () => {
    for (const secret of ['secret', 'SuperSecretJWTSecret', 'local-dev-jwt-secret-change-in-prod', 'ci-jwt-secret']) {
      expect(() => assertJwtSecretReadyForProduction({ NODE_ENV: 'production', JWT_SECRET: secret })).toThrow()
    }
  })

  test('refuses a short secret in production', () => {
    expect(() => assertJwtSecretReadyForProduction({ NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(31) })).toThrow('at least 32')
  })

  test('accepts a strong secret in production', () => {
    expect(getJwtSecret({ NODE_ENV: 'production', JWT_SECRET: strong })).toBe(strong)
  })

  test('allows the development fallback outside production', () => {
    expect(getJwtSecret({})).toBe('secret')
    expect(getJwtSecret({ JWT_SECRET: 'short' })).toBe('short')
  })
})
