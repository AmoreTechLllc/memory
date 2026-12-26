import { afterEach, beforeEach, expect, test } from 'bun:test'
import { logOutcomes, outcomeOf, outcomeOfStatus, recordRead } from './signedFetchOutcomes'

const realLog = console.log
let lines: string[] = []
beforeEach(() => {
  console.log = () => undefined
  logOutcomes()
  lines = []
  console.log = (line: string) => { lines.push(line) }
})
afterEach(() => { console.log = realLog })

const read = (line: string) => JSON.parse(line.slice(line.indexOf('{')))

test('the server\'s own answer is told apart from our own rules and limits', () => {
  expect(outcomeOf(403, 'remote-status')).toBe('refused')
  expect(outcomeOf(403, 'domain-blocked')).toBe('blocked_here')
  expect(outcomeOf(502, 'remote-status', 429)).toBe('limited')
  expect(outcomeOf(429, 'rate-limited')).toBe('limited_here')
  expect(outcomeOf(502, 'remote-status', 503)).toBe('error')
  expect(outcomeOf(502, 'remote-status')).toBe('error')
  expect(outcomeOf(504, 'timeout')).toBe('timeout')
  expect(outcomeOf(502, 'network')).toBe('unreachable')
  expect(outcomeOf(502, 'invalid-json')).toBe('unusable')
  expect(outcomeOf(502, 'signing-failed')).toBe('failed_here')
  expect(outcomeOf(410, 'remote-status')).toBe('gone')
  expect(outcomeOfStatus(200)).toBe('ok')
})

test('counts are logged per server, failing servers first, by host only, and then start again', () => {
  recordRead('https://fine.example/users/ann', 'ok')
  recordRead('https://fine.example/users/bob', 'ok')
  recordRead('https://slow.example/users/cat', 'timeout')
  recordRead('https://slow.example/users/cat', 'ok', false)
  logOutcomes()
  expect(lines).toHaveLength(2)
  expect(read(lines[0])).toEqual({ servers: 2, unsigned: 1, ok: 3, timeout: 1 })
  expect(Object.entries(read(lines[1]))).toEqual([['slow.example', { timeout: 1, ok: 1 }], ['fine.example', { ok: 2 }]])
  expect(lines.join()).not.toContain('users')
  logOutcomes()
  expect(lines).toHaveLength(2)
})

test('the number of servers kept is limited, and none of their reads are lost', () => {
  for (let i = 0; i < 2_010; i += 1) recordRead(`https://s${i}.example/a`, 'ok')
  logOutcomes()
  expect(read(lines[0])).toEqual({ servers: 2_001, unsigned: 0, ok: 2_010 })
  const servers = Object.assign({}, ...lines.slice(1).map(read))
  expect(servers['(others)']).toEqual({ ok: 10 })
  expect(lines.slice(1).every(line => Object.keys(read(line)).length <= 50 && !line.includes('\n'))).toBe(true)
})
