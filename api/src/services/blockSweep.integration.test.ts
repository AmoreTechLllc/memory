import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

// Needs a database with the migrations applied: MEMORY_REPOST_DB_TEST=true.
const run = process.env.MEMORY_REPOST_DB_TEST === 'true' ? describe : describe.skip

run('block sweep', () => {
  const names = ['sweep-a', 'sweep-b', 'sweep-none']
  let remove: () => Promise<unknown>

  beforeAll(async () => {
    const { db } = await import('../db/client')
    const { users } = await import('../db/schema')
    const { inArray } = await import('drizzle-orm')
    const { encryptToken } = await import('./TokenVault')
    remove = () => db.delete(users).where(inArray(users.name, names))
    await remove()
    for (const name of names) {
      await db.insert(users).values({
        name, webId: `https://pod.example/${name}`, email: `${name}@sweep.test`, providerEndpoint: 'https://pod.example',
        podToken: name === 'sweep-none' ? null : encryptToken(`token-${name}`),
      })
    }
  })
  afterAll(() => remove?.())

  test('reads each account that has a Pod session, and one that fails does not stop the rest', async () => {
    const { sweepBlocks } = await import('./blockSweep')
    const asked: string[] = []
    const result = await sweepBlocks(async user => {
      asked.push(String(user.webId))
      if (user.webId === 'https://pod.example/sweep-a') throw new Error('Pod away')
      if (user.webId === 'https://pod.example/sweep-b') expect(user.token).toBe('token-sweep-b')
    })
    expect(asked).toContain('https://pod.example/sweep-a')
    expect(asked).toContain('https://pod.example/sweep-b')
    expect(asked).not.toContain('https://pod.example/sweep-none')
    expect(result.failed).toBeGreaterThanOrEqual(1)
  })
})
