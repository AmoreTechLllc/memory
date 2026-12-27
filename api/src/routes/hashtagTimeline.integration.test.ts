import { afterAll, beforeAll, expect, test } from 'bun:test'
import { eq, inArray, like } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { db } from '../db/client'
import { apActorCache, apRemotePosts, atPosts } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import User from '../decorater/User'
import { cacheApActorIfStale, ingestApRemoteActivities, rereadApActor } from '../services/ApRemoteIngestionService'
import { hashtagActivity } from '../services/hashtagActivity'
import { getTokenObject } from '../services/jwt'
import atBridgePlugin, { queryFeedCandidates } from './atBridge'
import followedHashtagsPlugin from './followedHashtags'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
// Letters only, so that it is one word however it is cut.
const run = [...crypto.randomUUID().replace(/-/g, '').slice(0, 8)].map(digit => String.fromCharCode(97 + parseInt(digit, 16))).join('')
const word = `nfl${run}`
const capital = run[0]!.toUpperCase() + run.slice(1)
const host = `https://${run}.example`
const did = (name: string) => `did:plc:${run}${name}`
const at = (name: string) => `at://${did(name)}/app.bsky.feed.post/1`
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = run
    user.endpoint = host
    return jwt.sign(getTokenObject(user))
  })
  .use(followedHashtagsPlugin)
  .use(atBridgePlugin)

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000)
const remote = (id: string, author: string, content: string, more: object = {}) =>
  ({ objectUri: `${host}/${id}`, authorWebId: `${host}/${author}`, authorName: author, authorDomain: `${run}.example`, content, createdAt: ago(1), searchable: true, ...more })
const bluesky = (name: string, content: string, more: object = {}) =>
  ({ authorDid: did(name), rkey: '1', atUri: at(name), content, createdAt: ago(1), ...more })

const viewer = `${host}/viewer`
let viewerId = 0

beforeAll(async () => {
  if (!enabled) return
  const [me, other] = await db.insert(users).values(['viewer', 'local'].map(name => (
    { name, webId: `${host}/${name}`, email: `${name}@${run}.example`, providerEndpoint: host }))).returning({ id: users.id })
  viewerId = me!.id
  await db.insert(apActorCache).values([
    { actorUri: `${host}/open`, searchable: true }, { actorUri: `${host}/closed`, searchable: false }, { actorUri: `${host}/unread` },
    { actorUri: `${host}/long-ago`, searchable: true, cachedAt: ago(24 * 31) },
  ])
  await db.insert(apRemotePosts).values([
    remote('tagged', 'closed', '<p>Kickoff</p>', { hashtags: [word] }),
    remote('word', 'open', `<p>The ${word.toUpperCase()}, tonight</p>`, { createdAt: ago(30) }),
    remote('part', 'open', `<p>${word}fans only</p>`),
    remote('link', 'open', `<p><a href="https://x.example/${word}/a">a page</a></p>`),
    remote('closed-word', 'closed', `<p>${word}</p>`),
    remote('unread-word', 'unread', `<p>${word}</p>`),
    remote('refused-word', 'open', `<p>${word}</p>`, { searchable: false }),
    remote('long-ago-word', 'long-ago', `<p>${word}</p>`),
    remote('nobots-word', 'open', `<p>${word} #NoBots</p>`, { hashtags: ['nobots'] }),
    remote('private-word', 'open', `<p>${word}</p>`, { isPublic: false }),
    remote('old-word', 'open', `<p>${word}</p>`, { createdAt: ago(24 * 9) }),
    remote('us-tag', 'open', '<p>Hello</p>', { hashtags: ['us', run] }),
  ])
  await db.insert(atPosts).values([
    bluesky('fan', `Watching the ${word} with friends`),
    bluesky('title', 'Read on', { title: `${word} week nine` }),
    bluesky('caps', `Made in the US ${run}`),
    bluesky('lower', `They told us ${run}`),
    bluesky('joined', `Playing final${run} all night`),
    bluesky('apart', `Final ${run} is out`),
    bluesky('camel', `#Final${capital} at last`, { hashtags: [`#final${run}`] }),
    bluesky('swapped', `${run} final`),
    bluesky('three', `the king of ${run} returns`),
    ...['ada', 'bo'].map(name => bluesky(name, `#KingOf${capital}`, { hashtags: [`#kingof${run}`] })),
    bluesky('alone', `#AnKor${capital}`, { hashtags: [`#ankor${run}`] }),
    bluesky('alone-apart', `an kor ${run}`),
  ])
  await db.insert(posts).values([
    { authorId: me!.id, content: `<p>My ${word} pick</p>`, isPublic: true, objectUri: `${host}/mine` },
    { authorId: other!.id, content: `<p>${word}</p>`, isPublic: true, objectUri: `${host}/local-word` },
  ])
})

afterAll(async () => {
  if (!enabled) return
  await db.delete(posts).where(like(posts.objectUri, `${host}/%`))
  await db.delete(users).where(like(users.webId, `${host}/%`))
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `${host}/%`))
  await db.delete(atPosts).where(inArray(atPosts.atUri, ['fan', 'title', 'caps', 'lower', 'joined', 'apart', 'camel', 'swapped', 'three', 'ada', 'bo', 'alone', 'alone-apart'].map(at)))
  await db.delete(apActorCache).where(like(apActorCache.actorUri, `%${run}%`))
})

const found = async (hashtag: string, words?: string) => (await queryFeedCandidates({ fetchLimit: 100, hashtag, words, viewerIds: new Set([viewer]) }))
  .map(row => (row.objectUri ?? row.atUri)!).filter(uri => uri.includes(run)).sort()

integration('a hashtag\'s timeline has its posts and those that use it as a word, where their authors allow that', async () => {
  expect(await found(word)).toEqual([`${host}/tagged`])
  expect(await found(word, word.toUpperCase())).toEqual([at('fan'), at('title'), ...['mine', 'old-word', 'tagged', 'word'].map(id => `${host}/${id}`)].sort())
})

integration('a hashtag that is also an everyday word counts in capitals only', async () => {
  // Enough others could use "US": only this run's are looked at.
  const uris = await found('US', 'us')
  expect(uris).toContain(at('caps'))
  expect(uris).toContain(`${host}/us-tag`)
  expect(uris).not.toContain(at('lower'))
})

integration('several words count only one after the other', async () => {
  expect(await found(`week${run}`, `${word} Week  Nine`)).toEqual([at('title')])
  expect(await found(`week${run}`, `week ${word}`)).toEqual([])
  // Nothing that could be a word, or could break the query.
  for (const words of ['', '  ', '!!', "' | & :*"]) expect(await found(`week${run}`, words)).toEqual([])
})

integration('a phrase finds the same posts as a hashtag, joined, apart or capitalised', async () => {
  const same = ['joined', 'apart', 'camel'].map(at).sort()
  for (const words of [`#Final${capital}`, `Final${capital}`, `final${run}`, `final ${run}`, `FINAL ${run}`, `final-${run}`]) expect([words, await found(`final${run}`, words)]).toEqual([words, same])
  expect((await hashtagActivity(`#final${run}`, `final${run}`)).posts).toBe(3)
})

integration('a hashtag written small is taken apart as others capitalise it, when more than one does', async () => {
  expect(await found(`kingof${run}`, `kingof${run}`)).toEqual(['three', 'ada', 'bo'].map(at).sort())
  expect(await found(`ankor${run}`, `ankor${run}`)).toEqual([at('alone')])
})

integration('its activity counts the week\'s posts, people and those of today', async () => {
  // The viewer's own post isn't counted: their account doesn't ask to be searchable, and the numbers are for everyone.
  expect(await hashtagActivity(`#${word}`, word)).toEqual({ posts: 4, people: 4, today: 3, more: false })
  expect(await hashtagActivity(`#none${run}`, `none ${run}`)).toEqual({ posts: 0, people: 0, today: 0, more: false })
})

integration('both are served to signed-in accounts, by words only when asked', async () => {
  const token = await (await app.handle(new Request(`http://localhost/token?id=${viewerId}`))).text()
  const get = (path: string, signedIn = true) => app.handle(new Request(`http://localhost${path}`, signedIn ? { headers: { authorization: `Bearer ${token}` } } : {}))
  const uris = async (query: string) => ((await (await get(`/at/feed?cursor=start&limit=50&mode=chronological&hashtag=${word}${query}`)).json()) as any).items.map((item: any) => item.objectUri ?? item.atUri)
  expect(await uris('')).toEqual([`${host}/tagged`])
  expect((await uris(`&words=${word}`)).length).toBe(6)
  const activity = await get(`/hashtags/activity?words=${word}&tag=${encodeURIComponent(`#${word.toUpperCase()}`)}`)
  expect(await activity.json() as unknown).toEqual({ data: { posts: 4, people: 4, today: 3, more: false } })
  expect((await get('/hashtags/activity?tag=a%20b')).status).toBe(400)
  expect((await get(`/hashtags/activity?tag=${word}`, false)).status).toBe(401)
})

integration('a post that keeps the public from searching it is stored that way', async () => {
  const note = (id: string, more: object) => ({
    type: 'Create', actor: `${host}/open`, to: [PUBLIC],
    object: { type: 'Note', id: `${host}/${id}`, attributedTo: `${host}/open`, to: [PUBLIC], content: `<p>${id}</p>`, ...more },
  })
  await ingestApRemoteActivities([note('plain', {}), note('followers-search', { searchableBy: [`${host}/open/followers`] }), note('public-search', { searchableBy: PUBLIC })])
  const allowed = async (id: string) => (await db.select({ allowed: apRemotePosts.searchable }).from(apRemotePosts).where(eq(apRemotePosts.objectUri, `${host}/${id}`)))[0]?.allowed
  expect([await allowed('plain'), await allowed('followers-search'), await allowed('public-search')]).toEqual([true, false, true])
})

integration('a changed profile no longer lets posts be found by their words until it is read again', async () => {
  await rereadApActor(`${host}/open`)
  expect(await found(word, word)).not.toContain(`${host}/word`)
  expect(await found(word, word)).toContain(`${host}/tagged`)
})

integration('a profile changed while it is being read is read again, and a server that is down is not asked each time', async () => {
  const actor = `https://1.1.1.1/${run}`
  const real = globalThis.fetch
  // Other test files set a sidecar, which reads for Memory: here it reads itself.
  const sidecar = { FEDIFY_SIDECAR_URL: process.env.FEDIFY_SIDECAR_URL, ACTIVITYPODS_SIDECAR_URL: process.env.ACTIVITYPODS_SIDECAR_URL }
  for (const name of Object.keys(sidecar)) delete process.env[name]
  const waiting: ((answer: Response) => void)[] = []
  let asked = 0
  globalThis.fetch = ((input: string | URL | Request) => {
    // What another test file left running (an account's profile, tried again) is not one of the reads counted here.
    if (!(input instanceof Request ? input.url : String(input)).startsWith('https://1.1.1.1/')) return Promise.resolve(new Response(null, { status: 404 }))
    asked++
    return new Promise<Response>(resolve => { waiting.push(resolve) })
  }) as unknown as typeof fetch
  const profile = (indexable: boolean) => new Response(JSON.stringify({ id: actor, type: 'Person', preferredUsername: run, indexable }), { headers: { 'content-type': 'application/activity+json' } })
  const until = async (count: number) => { for (let i = 0; i < 100 && asked < count; i++) await Bun.sleep(10) }
  const searchable = async () => (await db.select({ searchable: apActorCache.searchable }).from(apActorCache).where(eq(apActorCache.actorUri, actor)))[0]?.searchable
  try {
    const first = cacheApActorIfStale(actor)
    await until(1)
    await rereadApActor(actor)
    waiting[0]!(profile(true))
    await first
    await until(2)
    expect([asked, await searchable() ?? null]).toEqual([2, null])
    waiting[1]!(profile(false))
    for (let i = 0; i < 100 && await searchable() === undefined; i++) await Bun.sleep(10)
    expect(await searchable()).toBe(false)

    const down = cacheApActorIfStale(`${actor}/down`)
    await until(3)
    waiting[2]!(new Response('', { status: 503 }))
    await down
    await cacheApActorIfStale(`${actor}/down`)
    expect(asked).toBe(3)
  } finally {
    globalThis.fetch = real
    for (const [name, url] of Object.entries(sidecar)) if (url !== undefined) process.env[name] = url
  }
})
