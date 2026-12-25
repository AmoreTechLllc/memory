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
      return true
    })
    expect(asked).toContain('https://pod.example/sweep-a')
    expect(asked).toContain('https://pod.example/sweep-b')
    expect(asked).not.toContain('https://pod.example/sweep-none')
    expect(result.failed).toBeGreaterThanOrEqual(1)
  })

  test('a change is read at once and once more, and on while a list is still being read', async () => {
    const { followBlocks } = await import('./blockSweep')
    const reads: Array<[string, boolean]> = []
    const answers = [true, false, false, true, true]
    await followBlocks(['HTTPS://pod.example/sweep-b', 'https://pod.example/nobody', 'https://pod.example/sweep-none'], {
      delays: [0, 1, 2, 3, 4],
      refresh: async (user, _known, options) => {
        reads.push([String(user.webId), options?.relist === true])
        return answers[reads.length - 1]
      },
    })
    expect(reads).toEqual([true, false, false, false].map(first => ['https://pod.example/sweep-b', first]))
  })

  test('a Pod that does not answer is asked again, and a newer change takes over from an older one', async () => {
    const { followBlocks } = await import('./blockSweep')
    let older = 0, newer = 0
    const first = followBlocks(['https://pod.example/sweep-b'], { delays: [0, 300], refresh: async () => { older += 1; return true } })
    await new Promise(resolve => setTimeout(resolve, 100))
    await Promise.all([first, followBlocks(['https://pod.example/sweep-b'], {
      delays: [0, 1, 2],
      refresh: async () => { newer += 1; if (newer === 1) throw new Error('Pod away'); return true },
    })])
    expect([older, newer]).toEqual([1, 2])
  })

  test('the notice needs the bridge secret and 1 to 100 accounts', async () => {
    const { default: atBridgeWebhookPlugin } = await import('../routes/atBridgeWebhook')
    const before = process.env.FIREHOSE_BRIDGE_SECRET
    process.env.FIREHOSE_BRIDGE_SECRET = 'sweep-secret'
    const send = async (accounts: string[], given = 'sweep-secret') => (await atBridgeWebhookPlugin.handle(new Request('http://localhost/at/webhook/blocks-changed', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-secret': given }, body: JSON.stringify({ accounts }),
    }))).status
    try {
      expect(await send(['https://pod.example/nobody'])).toBe(200)
      expect(await send(['https://pod.example/nobody'], 'wrong')).toBe(401)
      expect(await send([])).toBe(422)
    } finally {
      if (before === undefined) delete process.env.FIREHOSE_BRIDGE_SECRET
      else process.env.FIREHOSE_BRIDGE_SECRET = before
    }
  })
})
