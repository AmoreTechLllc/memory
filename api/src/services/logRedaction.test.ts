import { describe, expect, it } from 'bun:test'
import { installConsoleRedaction, redactSecrets } from './logRedaction'

const JWT = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJlLXZhbHVl'

describe('log redaction', () => {
  it('redacts bearer tokens and bare JWTs', () => {
    expect(redactSecrets(`authorization: Bearer ${JWT}`)).toBe('authorization: Bearer [redacted]')
    expect(redactSecrets(`token=${JWT} rest`)).toBe('token=[redacted-jwt] rest')
    expect(redactSecrets('nothing secret here')).toBe('nothing secret here')
  })

  it('redacts secrets inside logged objects and errors', () => {
    const lines: unknown[][] = []
    const fake = {
      log: (...a: unknown[]) => lines.push(a),
      info: (...a: unknown[]) => lines.push(a),
      warn: (...a: unknown[]) => lines.push(a),
      error: (...a: unknown[]) => lines.push(a),
      debug: (...a: unknown[]) => lines.push(a),
    } as unknown as Console
    installConsoleRedaction(fake)

    const error = Object.assign(new Error('Request failed'), {
      request: { headers: { authorization: `Bearer ${JWT}` } },
    })
    fake.error('Error while bootstrapping:', error, { auth: JWT }, 42)

    const printed = lines[0]!.map(String).join(' ')
    expect(printed).toContain('Request failed')
    expect(printed).not.toContain(JWT)
    expect(lines[0]![3]).toBe(42)
  })
})
