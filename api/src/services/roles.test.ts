import { describe, expect, test } from 'bun:test'
import { adminWebIds, effectiveRole, hasRole, isRole } from './roles'

describe('roles', () => {
  test('an account with no role or an unknown one is a plain user', () => {
    const none = new Set<string>()
    expect(effectiveRole({ webId: 'https://pod.example/alice' }, none)).toBe('user')
    expect(effectiveRole({ webId: 'https://pod.example/alice', role: null }, none)).toBe('user')
    expect(effectiveRole({ webId: 'https://pod.example/alice', role: 'root' }, none)).toBe('user')
  })

  test('the stored role counts, and a listed WebID is always admin', () => {
    const admins = adminWebIds({ MEMORY_ADMIN_WEBIDS: ' https://pod.example/bob ,https://pod.example/carol' })
    expect(effectiveRole({ webId: 'https://pod.example/alice', role: 'moderator' }, admins)).toBe('moderator')
    expect(effectiveRole({ webId: 'https://pod.example/bob', role: 'user' }, admins)).toBe('admin')
    expect(effectiveRole({ webId: 'https://pod.example/carol' }, admins)).toBe('admin')
  })

  test('no admins are configured by default', () => {
    expect(adminWebIds({}).size).toBe(0)
    expect(adminWebIds({ MEMORY_ADMIN_WEBIDS: ' , ' }).size).toBe(0)
  })

  test('roles rank user < moderator < admin', () => {
    expect(hasRole('admin', 'moderator')).toBe(true)
    expect(hasRole('moderator', 'moderator')).toBe(true)
    expect(hasRole('moderator', 'admin')).toBe(false)
    expect(hasRole('user', 'moderator')).toBe(false)
    expect(isRole('admin')).toBe(true)
    expect(isRole('Admin')).toBe(false)
  })
})
