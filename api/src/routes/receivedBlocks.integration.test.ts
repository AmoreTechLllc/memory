import { expect, test } from 'bun:test'
import Elysia from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { atPosts, atRecords, receivedBlocks } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import User from '../decorater/User'
import { subjectHashOf } from '../services/blockMarks'
import { getTokenObject } from '../services/jwt'
import { noteReceivedBlock } from '../services/receivedBlocks'
import { encryptToken } from '../services/TokenVault'
import atBridgePlugin from './atBridge'
import setupPlugin from './setup'
import starterPacksPlugin from './starterPacks'
import storiesPlugin from './stories'
import wallPlugin from './wall'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')

integration('someone whose server says they block the account is out of packs, walls, stories and post lists', async () => {
  const name = `rbr${Date.now()}${Math.floor(Math.random() * 1000)}`
  const actor = `https://social.example/users/${name}`
  const [blockerDid, otherDid] = ['blocker', 'other'].map(kind => `did:plc:${kind}${name}`)
  const packs: Record<string, object> = {
    mine: { curator: 'https://b.example/bo', members: [{ id: actor }, { id: otherDid }] },
    theirs: { curator: actor, members: [{ id: otherDid }] },
  }
  const pod = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname.endsWith('/members')) {
        const { actorUris } = await request.json() as { actorUris: string[] }
        return Response.json({ data: { id: 'p' }, members: actorUris.map(actorUri => ({ actorUri, result: 'accepted' })) })
      }
      if (url.pathname.endsWith('/p')) return Response.json({ data: { id: 'p' } })
      const pack = url.pathname.endsWith('/view') ? packs[url.searchParams.get('uri')!.split('/').at(-1)!] : null
      return pack ? Response.json({ data: pack }) : Response.json({}, { status: 404 })
    },
  })
  const account = (kind: string, webId: string, extra: object = {}) => ({ name: `${name}${kind}`, email: `${name}${kind}@example.com`, webId, providerEndpoint: pod.url.origin, ...extra })
  const me = `${pod.url.origin}/${name}`
  const [mine, wallOwner] = await db.insert(users).values([
    account('', me, { podToken: encryptToken('pod-token') }), account('w', actor, { atprotoDid: blockerDid }),
  ]).returning()
  const app = new Elysia({ aot: false }).use(setupPlugin).get('/token', ({ jwt }: any) => {
    const user = new User()
    Object.assign(user, { userId: mine.id, userName: name, endpoint: pod.url.origin })
    return jwt.sign(getTokenObject(user))
  }).use(starterPacksPlugin).use(wallPlugin).use(storiesPlugin).use(atBridgePlugin)
  const token = await (await app.handle(new Request('http://localhost/token'))).text()
  const ask = async (path: string, body?: object) => {
    const response = await app.handle(new Request(`http://localhost${path}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    }))
    const text = await response.text()
    return { status: response.status, body: (() => { try { return JSON.parse(text) } catch { return text } })() as any }
  }
  const pack = (id: string) => ask(`/starter-packs/view?uri=${encodeURIComponent(`https://b.example/${id}`)}`)
  try {
    const at = new Date(Date.now() + 60_000)
    await db.insert(atPosts).values([blockerDid, otherDid].map(did => ({ authorDid: did, rkey: name, atUri: `at://${did}/app.bsky.feed.post/${name}`, content: 'first', isPublic: true, createdAt: at })))
    await db.insert(atRecords).values([blockerDid, otherDid].map(did => ({ authorDid: did, collection: 'org.activitypods.story.slide', rkey: name, atUri: `at://${did}/org.activitypods.story.slide/${name}`, operation: 'create', isActive: true, createdAt: at, record: {
      $type: 'org.activitypods.story.slide', kind: 'image', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), visibility: 'public', text: 'hello', links: [], media: { kind: 'image', mimeType: 'image/png', alt: 'x' },
    } })) as never)
    const authors = async (path: string) => (await ask(path)).body.map((row: any) => row.authorDid).filter((did: string) => did.endsWith(name))
    const lists = ['/at/posts?limit=20&offset=0', `/at/records?limit=20&offset=0&collection=org.activitypods.story.slide`]

    expect((await pack('mine')).body.data.members).toHaveLength(2)
    expect((await pack('theirs')).status).toBe(200)
    for (const list of lists) expect((await authors(list)).sort()).toEqual([blockerDid, otherDid].sort())

    await noteReceivedBlock(me, { type: 'Block', id: `${actor}#block`, actor, object: me })
    expect((await pack('mine')).body.data.members).toEqual([{ id: otherDid }])
    expect((await pack('theirs')).status).toBe(404)
    // Nor are they put in a pack of the account's; what became of each person reaches the app.
    const refused = { actorUri: actor, result: 'refused', reason: 'blocked' }
    expect((await ask('/starter-packs/p/members', { actorUris: [actor, otherDid] })).body)
      .toEqual({ data: { id: 'p' }, members: [{ actorUri: otherDid, result: 'accepted' }, refused] })
    expect((await ask('/starter-packs/p/members', { actorUris: [actor] })).body).toEqual({ data: { id: 'p' }, members: [refused] })
    for (const list of lists) expect(await authors(list)).toEqual([otherDid])
    const stories = (await ask('/at/stories?mode=all')).body.groups.map((group: any) => group.actor.did)
    expect(stories).not.toContain(blockerDid)
    expect((await ask(`/wall/${encodeURIComponent(actor)}`, { content: 'hello' })).status).toBe(404)
    expect(await db.select().from(posts).where(eq(posts.wallTargetUserId, wallOwner.id))).toEqual([])
  } finally {
    pod.stop(true)
    await db.delete(receivedBlocks).where(eq(receivedBlocks.subjectHash, subjectHashOf(me)))
    await db.delete(atPosts).where(eq(atPosts.rkey, name))
    await db.delete(atRecords).where(eq(atRecords.rkey, name))
    await db.delete(users).where(inArray(users.id, [mine.id, wallOwner.id]))
  }
}, 30_000)
