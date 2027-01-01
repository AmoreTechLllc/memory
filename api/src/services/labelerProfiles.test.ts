import { describe, expect, it } from 'bun:test'
import { createLabelerProfiles, findLabeler, handleOf, withLabelerProfiles } from './labelerProfiles'

const A = 'did:plc:aaa'
const B = 'did:plc:bbb'
const view = { did: A, handle: 'yardcrow.example', displayName: 'The Yard Crow', avatar: 'https://cdn.example/a.jpg', description: 'Handcrafted labels' }
const shown = { name: 'The Yard Crow', handle: '@yardcrow.example', avatar: 'https://cdn.example/a.jpg', description: 'Handcrafted labels' }

describe('labeler profiles', () => {
  it('adds each known profile to its labeler, reads it once an hour, and leaves the rest as it was', async () => {
    let time = 0
    const reads: string[][] = []
    const profiles = createLabelerProfiles(async dids => { reads.push(dids); return [view] }, () => time)
    const body = { labelers: [{ did: A, status: 'ok' }, { did: B, status: 'not_found' }, null], globalLabels: [1] }
    const answer = { labelers: [{ did: A, status: 'ok', profile: shown }, { did: B, status: 'not_found' }, null], globalLabels: [1] }
    expect(await withLabelerProfiles(body, profiles)).toEqual(answer)
    expect(await withLabelerProfiles(body, profiles)).toEqual(answer)
    expect(reads).toEqual([[A, B]])
    time = 6 * 60_000
    await profiles([A, B])
    expect(reads.at(-1)).toEqual([B])
  })

  it('never fails or waits long because Bluesky does, and keeps what it knew', async () => {
    let time = 0
    let fail = false
    const profiles = createLabelerProfiles(async () => { if (fail) throw new Error('down'); return [view] }, () => time)
    await profiles([A])
    fail = true
    time = 2 * 60 * 60_000
    expect((await profiles([A])).get(A)).toEqual(shown)
    await Bun.sleep(1)
    expect((await profiles([A])).get(A)).toEqual(shown)
    expect((await createLabelerProfiles(() => new Promise(() => {}))([A], 5)).size).toBe(0)
  })

  it('finds a labeler by its handle, and tells an ordinary account from no account', async () => {
    expect(handleOf(' @YardCrow.Example ')).toBe('yardcrow.example')
    for (const wrong of ['yardcrow', 'a..b', 'x.example/evil', 'did:plc:aaa', 'a b.example', '']) expect(handleOf(wrong)).toBe(null)
    expect(await findLabeler('yardcrow.example', async () => ({ ...view, associated: { labeler: true } }))).toEqual({ did: A, profile: shown })
    expect(await findLabeler('yardcrow.example', async () => view)).toBe('no-labeler')
    expect(await findLabeler('yardcrow.example', async () => null)).toBe('nobody')
    await expect(findLabeler('yardcrow.example', async () => { throw new Error('down') })).rejects.toThrow('down')
  })

  it('takes only https pictures and no invalid handle, and passes an odd answer through', async () => {
    const profiles = createLabelerProfiles(async () => [{ did: A, handle: 'handle.invalid', avatar: 'javascript:alert(1)' }])
    expect((await profiles([A])).get(A)).toEqual({ name: null, handle: null, avatar: null, description: null })
    expect(await withLabelerProfiles(null, profiles)).toBe(null)
    expect(await withLabelerProfiles({ labelers: 'x' }, profiles)).toEqual({ labelers: 'x' })
  })
})
