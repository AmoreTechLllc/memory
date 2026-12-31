import { describe, expect, it } from 'bun:test'
import { BlueskyAppViewClient } from './BlueskyAppViewClient'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('BlueskyAppViewClient', () => {
  it('rejects unsafe AppView origins', () => {
    expect(() => new BlueskyAppViewClient({ publicOrigin: 'http://public.api.bsky.app' })).toThrow(/https/)
    expect(() => new BlueskyAppViewClient({ publicOrigin: 'https://example.com' })).toThrow(/not allowed/)
    expect(() => new BlueskyAppViewClient({ publicOrigin: 'https://user:pass@public.api.bsky.app' })).toThrow(/credentials/)
    expect(() => new BlueskyAppViewClient({ publicOrigin: 'https://public.api.bsky.app/xrpc' })).toThrow(/path/)
  })

  it('deduplicates DIDs, batches profile requests, and returns profile views', async () => {
    const requestedUrls: string[] = []
    const client = new BlueskyAppViewClient({
      batchSize: 1,
      fetchImpl: (async (url: string | URL | Request) => {
        requestedUrls.push(String(url))
        return jsonResponse({
          profiles: [{ did: requestedUrls.length === 1 ? 'did:plc:one' : 'did:plc:two', handle: `h${requestedUrls.length}.bsky.social` }],
        })
      }) as typeof fetch,
    })

    const profiles = await client.getProfiles(['did:plc:one', 'did:plc:one', 'did:plc:two'])

    expect(requestedUrls).toHaveLength(2)
    expect(profiles.map(profile => profile.did)).toEqual(['did:plc:one', 'did:plc:two'])
  })

  it('retries transient AppView failures with bounded attempts', async () => {
    let calls = 0
    const client = new BlueskyAppViewClient({
      maxRetries: 1,
      fetchImpl: (async () => {
        calls += 1
        if (calls === 1) return jsonResponse({ error: 'busy' }, 503)
        return jsonResponse({ profiles: [{ did: 'did:plc:one', handle: 'one.bsky.social' }] })
      }) as typeof fetch,
    })

    const profiles = await client.getProfiles(['did:plc:one'])

    expect(calls).toBe(2)
    expect(profiles[0]?.handle).toBe('one.bsky.social')
  })

  it('reads a list with its members, and says when there is none', async () => {
    const uri = 'at://did:plc:maker/app.bsky.graph.list/1'
    const client = (body: unknown, status = 200) => new BlueskyAppViewClient({ maxRetries: 0, fetchImpl: (async () => jsonResponse(body, status)) as unknown as typeof fetch })
    const list = { uri, name: ' Game  composers ', purpose: 'app.bsky.graph.defs#curatelist', listItemCount: 2, creator: { did: 'did:plc:maker', handle: 'maker.example' } }
    expect(await client({ list, items: [{ subject: { did: 'did:plc:ann' } }, { subject: null }], cursor: 'next' }).getList(uri)).toEqual({
      list: { uri, name: 'Game composers', description: null, purpose: 'curation', avatar: null, members: 2, creator: 'did:plc:maker', creatorHandle: 'maker.example' },
      members: ['did:plc:ann'], cursor: 'next',
    })
    expect(await client({ error: 'InvalidRequest' }, 400).getList(uri)).toBeNull()
    await expect(client({ error: 'Down' }, 502).getList(uri)).rejects.toThrow()
    await expect(client({ list: { ...list, creator: { did: 'did:plc:other' } }, items: [] }).getList(uri)).rejects.toThrow()
  })
})
