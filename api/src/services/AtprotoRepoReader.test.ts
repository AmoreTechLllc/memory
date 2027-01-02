import { describe, expect, test } from 'bun:test'
import { didDocumentUrl, isNsid, listOwnRecords, ownRecordsOfSubject, pdsFromDidDocument, repoRefusal, resolvePds } from './AtprotoRepoReader'

const did = 'did:plc:abcdefghijklmnopqrstuvwx'
const doc = (endpoint: string, id = '#atproto_pds') => ({ service: [{ id, type: 'AtprotoPersonalDataServer', serviceEndpoint: endpoint }] })
const noCache = async () => null

describe('AtprotoRepoReader', () => {
  test('takes the PDS from the DID document, https origins only', () => {
    expect(pdsFromDidDocument(doc('https://pds.example/'), did)).toBe('https://pds.example')
    expect(pdsFromDidDocument(doc('https://pds.example', `${did}#atproto_pds`), did)).toBe('https://pds.example')
    expect(pdsFromDidDocument(doc('http://pds.example'), did)).toBeNull()
    expect(pdsFromDidDocument(doc('https://u:p@pds.example'), did)).toBeNull()
    expect(pdsFromDidDocument(doc('https://pds.example', '#other'), did)).toBeNull()
    expect(pdsFromDidDocument(null, did)).toBeNull()
  })

  test('knows where did:plc and did:web documents live, and nothing else', () => {
    expect(didDocumentUrl(did)).toBe(`https://plc.directory/${did}`)
    expect(didDocumentUrl('did:web:pods.example')).toBe('https://pods.example/.well-known/did.json')
    expect(didDocumentUrl('did:plc:short')).toBeNull()
    expect(didDocumentUrl('did:web:evil.example/path')).toBeNull()
    expect(didDocumentUrl('did:key:z6Mk')).toBeNull()
  })

  test('uses the stored DID document first, then the directory', async () => {
    const calls: string[] = []
    const fetchJson = async (url: string) => { calls.push(url); return doc('https://fresh.example') }
    expect(await resolvePds(did, fetchJson, async () => doc('https://cached.example'))).toBe('https://cached.example')
    expect(calls).toEqual([])
    expect(await resolvePds(did, fetchJson, noCache)).toBe('https://fresh.example')
    expect(calls).toEqual([`https://plc.directory/${did}`])
    await expect(resolvePds(did, async () => ({ service: [] }), noCache)).rejects.toMatchObject({ code: 'NO_PDS' })
  })

  test('lists one collection from the repository, posts first, and keeps only this account\'s records', async () => {
    const calls: string[] = []
    const fetchJson = async (url: string) => {
      calls.push(url)
      if (url.startsWith('https://plc.directory/')) return doc('https://pds.example')
      if (url.includes('describeRepo')) return { collections: ['app.bsky.feed.like', 'app.bsky.feed.post', 'not an nsid'] }
      return {
        cursor: 'next-1',
        records: [
          { uri: `at://${did}/app.bsky.feed.post/3k1`, cid: 'bafy1', value: { text: 'hi' } },
          { uri: 'at://did:plc:someoneelsexxxxxxxxxxxxx/app.bsky.feed.post/3k2', cid: 'bafy2', value: {} },
          { uri: `at://${did}/app.bsky.feed.post/3k3` },
        ],
      }
    }
    const page = await listOwnRecords(did, { limit: 2 }, fetchJson, noCache)
    expect(page).toEqual({
      pds: 'https://pds.example',
      collections: ['app.bsky.feed.like', 'app.bsky.feed.post'],
      collection: 'app.bsky.feed.post',
      items: [{ uri: `at://${did}/app.bsky.feed.post/3k1`, cid: 'bafy1', collection: 'app.bsky.feed.post', rkey: '3k1', value: { text: 'hi' } }],
      cursor: 'next-1',
    })
    expect(calls[2]).toBe(`https://pds.example/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(did)}&collection=app.bsky.feed.post&limit=2`)

    await listOwnRecords(did, { collection: 'app.bsky.feed.like', cursor: 'next-1', limit: 50 }, fetchJson, noCache)
    expect(calls.at(-1)).toContain('collection=app.bsky.feed.like&limit=50&cursor=next-1')
  })

  test('an empty repository has no page to list, and a failing PDS is an upstream error', async () => {
    const empty = async (url: string) => url.includes('plc.directory') ? doc('https://pds.example') : { collections: [] }
    expect((await listOwnRecords(did, { limit: 10 }, empty, noCache)).items).toEqual([])
    const failing = async (url: string) => { if (url.includes('plc.directory')) return doc('https://pds.example'); throw new Error('down') }
    await expect(listOwnRecords(did, { limit: 10 }, failing, noCache)).rejects.toMatchObject({ code: 'UPSTREAM' })
  })

  test('a record is gone only when the server says so itself', async () => {
    const code = async (response: Response) => (await repoRefusal(response)).code
    expect(await code(Response.json({ error: 'RecordNotFound' }, { status: 404 }))).toBe('RECORD_NOT_FOUND')
    expect(await code(Response.json({ error: 'RecordNotFound' }, { status: 400 }))).toBe('RECORD_NOT_FOUND')
    expect(await code(Response.json({ error: 'RepoNotFound' }, { status: 400 }))).toBe('REPO_GONE')
    expect(await code(new Response('Not found', { status: 404 }))).toBe('UPSTREAM')
    expect(await code(new Response(null, { status: 502 }))).toBe('UPSTREAM')
  })

  test('accepts NSIDs and refuses anything else as a collection', () => {
    expect(isNsid('app.bsky.feed.post')).toBe(true)
    expect(isNsid('app.bsky')).toBe(false)
    expect(isNsid('app.bsky.feed.post/../x')).toBe(false)
  })

  test('finds every record of one post across pages, and only in the account\'s own collection', async () => {
    const like = 'app.bsky.feed.like'
    const post = 'at://did:plc:other/app.bsky.feed.post/3k1'
    const record = (uri: string, subject: string) => ({ uri, cid: 'c', value: { subject: { uri: subject } } })
    const fetchJson = async (url: string) => {
      if (url.includes('plc.directory')) return doc('https://pds.example')
      return url.includes('cursor=p2')
        ? { records: [record(`at://${did}/${like}/b`, post)] }
        : { records: [record(`at://${did}/${like}/a`, post), record(`at://${did}/${like}/x`, `${post}0`), record(`at://did:plc:evil/${like}/y`, post),
            { uri: `at://${did}/${like}/against`, cid: 'c', value: { subject: { uri: post }, direction: 'down' } }], cursor: 'p2' }
    }
    expect(await ownRecordsOfSubject(did, like, post, fetchJson, noCache)).toEqual([`at://${did}/${like}/a`, `at://${did}/${like}/b`])
    await expect(ownRecordsOfSubject(did, like, post, async url => url.includes('plc.directory') ? doc('https://pds.example') : {}, noCache))
      .rejects.toMatchObject({ code: 'UPSTREAM' })
  })
})
