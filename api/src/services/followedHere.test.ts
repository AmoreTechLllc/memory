import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { readFollowedHere, readPodFollowedActors, type FollowedHereSources } from './followedHere'

const sources = (over: Partial<FollowedHereSources> = {}): FollowedHereSources => ({
  accounts: async () => [
    { webId: 'https://pods.example/ada', atprotoDid: 'did:plc:ada' },
    { webId: 'https://pods.example/bo', atprotoDid: null },
  ],
  pod: async () => ({ origin: 'https://pods.example', actors: ['https://a.example/1'] }),
  repo: async () => ['did:plc:x', 'did:plc:y'],
  gone: async () => false,
  ...over,
})

describe('readFollowedHere', () => {
  it('joins the follows of both networks', async () => {
    expect(await readFollowedHere(sources())).toEqual({ ids: ['https://a.example/1', 'did:plc:x', 'did:plc:y'], complete: true, missing: [] })
  })

  it('is not complete while either network, or an account of another provider, cannot be read', async () => {
    const noPod = await readFollowedHere(sources({ pod: async () => { throw new Error('the sidecar answered 503') } }))
    expect([noPod.complete, noPod.ids, noPod.missing]).toEqual([false, ['did:plc:x', 'did:plc:y'], ['fediverse follows: the sidecar answered 503']])
    const noRepo = await readFollowedHere(sources({ repo: async () => { throw new Error('HTTP 500') } }))
    expect([noRepo.complete, noRepo.ids]).toEqual([false, ['https://a.example/1']])
    expect((await readFollowedHere(sources({ repo: async () => null }))).complete).toBe(false)
    expect((await readFollowedHere(sources({ pod: async () => ({ origin: 'https://other.example', actors: [] }) }))).complete).toBe(false)
  })

  it('an account whose repository is gone follows nobody', async () => {
    const followed = await readFollowedHere(sources({ repo: async () => { throw new Error('gone') }, gone: async () => true }))
    expect(followed).toEqual({ ids: ['https://a.example/1'], complete: true, missing: [] })
  })
})

describe('readPodFollowedActors', () => {
  const saved = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
  const asked: (string | null)[] = []
  let answer: (after: string | null) => Response = () => new Response(null, { status: 503 })
  let server: ReturnType<typeof Bun.serve>
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(request) {
        if (request.headers.get('authorization') !== 'Bearer sidecar-token') return new Response(null, { status: 401 })
        const after = new URL(request.url).searchParams.get('after')
        asked.push(after)
        return answer(after)
      },
    })
    process.env.FEDIFY_SIDECAR_URL = `http://127.0.0.1:${server.port}`
    process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
  })
  afterAll(() => {
    server.stop(true)
    for (const [name, value] of [['FEDIFY_SIDECAR_URL', saved.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', saved.token]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('reads every page', async () => {
    answer = after => Response.json({ origin: 'https://pods.example', actors: [after ? 'https://b.example/2' : 'https://a.example/1'], next: after ? null : 'https://a.example/1' })
    expect(await readPodFollowedActors()).toEqual({ origin: 'https://pods.example', actors: ['https://a.example/1', 'https://b.example/2'] })
    expect(asked).toEqual([null, 'https://a.example/1'])
  })

  it('throws rather than give part of the list', async () => {
    answer = after => after ? new Response(null, { status: 503 }) : Response.json({ origin: 'https://pods.example', actors: [], next: 'https://a.example/1' })
    await expect(readPodFollowedActors()).rejects.toThrow('503')
    answer = () => Response.json({ actors: [] })
    await expect(readPodFollowedActors()).rejects.toThrow('no list')
    answer = () => Response.json({ origin: 'https://pods.example', actors: [], next: 'https://a.example/1' })
    await expect(readPodFollowedActors()).rejects.toThrow('no end')
  })
})
