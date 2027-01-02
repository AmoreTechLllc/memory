import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { changeLike } from '../routes/atBridge'
import { db } from '../db/client'
import { atIdentities, atPosts, atRecords } from '../db/atBridgeSchema'
import { users } from '../db/schema'
import User from '../decorater/User'
import * as reader from './AtprotoRepoReader'
import { commentRecord, editedComment, requestComments, resetCommentReads, takeInComments } from './covesComments'
import { asPostRecord, COVES_COMMENT, COVES_POST, COVES_VOTE } from './covesCommunities'
import { editOwnPost, postSource } from './editPost'
import { deleteOwnPost, publishPost } from './publishPost'
import { readThreadTree } from './threadTree'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const did = (letter: string) => `did:plc:${letter.repeat(8)}${crypto.randomUUID().replace(/[^a-f]/g, '').padEnd(16, letter).slice(0, 16)}`
const [me, bob, cy] = [did('m'), did('b'), did('c')]
const post = `at://${bob}/${COVES_POST}/3p`
const ref = { uri: post, cid: 'bafypost' }
const blob = (name: string) => ({ $type: 'blob', ref: { $link: name }, mimeType: 'image/webp', size: 9 })

describe('a comment as Coves has it', () => {
  const link = { index: { byteStart: 4, byteEnd: 24 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com/' }] }
  const tag = { index: { byteStart: 25, byteEnd: 27 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'a' }] }
  const reply = { root: ref, parent: ref }
  const createdAt = '2027-01-02T11:20:00.000Z'

  test('carries the words, links and pictures, and reads back the same', () => {
    const images = [{ image: blob('one'), alt: 'A cat', aspectRatio: { width: 4, height: 3 } }, { image: blob('two'), alt: '' }]
    const comment = commentRecord({ text: 'see https://example.com/ #a', reply, facets: [link, tag], createdAt, langs: ['en'], embed: { $type: 'app.bsky.embed.images', images } })
    expect(comment).toEqual({
      $type: COVES_COMMENT, reply, content: 'see https://example.com/ #a', createdAt, langs: ['en'],
      facets: [{ ...link, features: [{ $type: 'social.coves.richtext.facet#link', uri: 'https://example.com/' }] }],
      embed: { $type: 'social.coves.embed.images', images: [images[0], { image: blob('two') }] },
    })
    expect(asPostRecord(me, '3c', comment)).toMatchObject({ text: comment.content, reply, facets: [link], langs: ['en'], embed: { $type: 'app.bsky.embed.images', images } })
    expect(asPostRecord(me, '3c', comment)).not.toHaveProperty('url')
  })

  test('keeps what an edit does not change, such as what another app attached', () => {
    const attachment = { $type: 'social.coves.embed.post', post: ref }
    const before = { $type: COVES_COMMENT, reply, content: 'old', createdAt, langs: ['en'], other: 1,
      embed: { $type: 'social.coves.embed.imagesWithAttachment', images: { images: [{ image: blob('one') }, { image: blob('two'), alt: 'B' }] }, attachment } }
    const edited = asPostRecord(me, '3c', before)
    edited.embed!.media.images[0].alt = 'A'
    edited.embed!.media.images[1].alt = ''
    const { langs: _, ...rest } = before
    expect(editedComment(before, { ...edited, text: 'new', langs: undefined })).toEqual({
      ...rest, content: 'new', embed: { ...before.embed, images: { images: [{ alt: 'A', image: blob('one') }, { image: blob('two') }] } },
    })
  })
})

test('comments are asked for once a minute for a post, and no more often than Coves allows', () => {
  resetCommentReads()
  const read = { count: 0 }
  const ask = (uri: string, now: number) => requestComments(uri, now, async () => { read.count++ })
  expect(ask(`at://${bob}/app.bsky.feed.post/3p`, 0)).toBe(false)
  expect([ask(post, 0), ask(post, 1000), read.count]).toEqual([true, true, 1])
  ask(post, 61_000)
  expect(read.count).toBe(2)
  for (let n = 0; n < 30; n++) ask(`at://${cy}/${COVES_COMMENT}/3${n}`, 62_000)
  expect(read.count).toBe(16)
  resetCommentReads()
})

const writes: { path: string, body: any }[] = []
const held = new Map<string, any>()
let server: ReturnType<typeof Bun.serve>
let user: User
beforeAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const body = await request.json() as any
      const path = pathname.replace('/api/atproto/records', '') || '/create'
      writes.push({ path, body })
      const uri = `at://${me}/${body.collection}/${body.rkey}`
      if (path === '/delete') held.delete(uri)
      else held.set(uri, body.record)
      return Response.json({ uri, cid: `bafy${writes.length}` })
    },
  })
  user = new User()
  user.userName = `coves${crypto.randomUUID().slice(0, 8)}`
  user.endpoint = server.url.origin
  user.webId = `${user.endpoint}/${user.userName}`
  user.token = 'fixture'
  user.atprotoDid = me
  const [row] = await db.insert(users).values({ name: user.userName, webId: user.webId, email: `${user.userName}@example.org`, providerEndpoint: user.endpoint }).returning()
  user.userId = row!.id
})
beforeEach(async () => {
  if (!server) return
  await db.insert(atPosts).values({ authorDid: bob, rkey: '3p', atUri: post, cid: 'bafypost', content: 'Title', isPublic: true, createdAt: new Date(), sourceRelay: 'coves' }).onConflictDoNothing()
})
afterAll(async () => {
  if (!server) return
  server.stop(true)
  await db.delete(atPosts).where(inArray(atPosts.authorDid, [me, bob, cy]))
  await db.delete(atRecords).where(inArray(atRecords.authorDid, [me, bob, cy]))
  await db.delete(atIdentities).where(inArray(atIdentities.did, [bob, cy]))
  await db.delete(users).where(eq(users.id, user.userId))
})
const say = (content: string, replyTo = post, more = {}) => publishPost(user, { content, replyTo, audience: 'public', ...more }) as Promise<{ atUri: string, replyRootUri: string, replyParentUri: string }>

integration('a like is a vote up in the account\'s own repository, and undone there', async () => {
  const liked = await changeLike(user, post, true)
  expect(liked).toMatchObject({ result: { liked: true, nativeDelivered: true } })
  const { path, body } = writes.at(-1)!
  expect([path, body.collection]).toEqual(['/create', COVES_VOTE])
  expect(body.record).toEqual({ $type: COVES_VOTE, subject: ref, direction: 'up', createdAt: expect.any(String) })
  expect(await changeLike(user, post, false)).toMatchObject({ result: { liked: false } })
  expect(writes.at(-1)).toEqual({ path: '/delete', body: { collection: COVES_VOTE, rkey: body.rkey } })
})

integration('with communities off, nothing is sent there, and what was sent can be taken back', async () => {
  await changeLike(user, post, true)
  const sent = writes.length
  process.env.COVES_COMMUNITIES = 'false'
  try {
    expect(await changeLike(user, post, false)).toMatchObject({ result: { liked: false } })
    expect(writes.slice(sent).map(({ path }) => path)).toEqual(['/delete'])
    expect(await changeLike(user, post, true)).toMatchObject({ result: { liked: true, nativeDelivered: false } })
    await expect(say('Anyone?')).rejects.toMatchObject({ translationKey: 'reply.atParentUnknown' })
    expect(writes.length).toBe(sent + 1)
  } finally {
    delete process.env.COVES_COMMUNITIES
  }
  await changeLike(user, post, false)
})

integration('a reply is a comment under the post, longer than Bluesky takes, and can be answered, edited and deleted', async () => {
  const long = 'word '.repeat(200).trim()
  const first = await say(long)
  expect(first).toMatchObject({ replyParentUri: post, replyRootUri: post })
  expect(writes.at(-1)!.body).toMatchObject({ collection: COVES_COMMENT, record: { content: long, reply: { root: ref, parent: ref } } })
  const answer = await say('And https://example.com/', first.atUri)
  expect(answer).toMatchObject({ replyParentUri: first.atUri, replyRootUri: post })
  const { record } = writes.at(-1)!.body
  expect(record.reply).toMatchObject({ root: ref, parent: { uri: first.atUri } })
  expect(record.facets[0].features[0].$type).toBe('social.coves.richtext.facet#link')
  expect((await readThreadTree(post)).answers).toEqual(expect.arrayContaining([first.atUri, answer.atUri]))

  const read = async (_: string, collection: string, rkey: string) => held.get(`at://${me}/${collection}/${rkey}`)
  expect(await postSource(user, answer.atUri, read)).toMatchObject({ network: 'atproto', content: 'And https://example.com/' })
  const repository = spyOn(reader, 'ownRecord').mockImplementation(read as any)
  try {
    await editOwnPost(user, answer.atUri, { content: 'Changed' })
  } finally {
    repository.mockRestore()
  }
  expect(writes.at(-1)).toMatchObject({ path: '/update', body: { collection: COVES_COMMENT, record: { $type: COVES_COMMENT, content: 'Changed', reply: record.reply } } })
  expect(writes.at(-1)!.body.record).not.toHaveProperty('text')
  expect((await db.select({ content: atPosts.content }).from(atPosts).where(eq(atPosts.atUri, answer.atUri)))[0]!.content).toBe('Changed')
  await deleteOwnPost(user, answer.atUri)
  expect(writes.at(-1)).toMatchObject({ path: '/delete', body: { collection: COVES_COMMENT } })
  expect((await readThreadTree(post)).answers).not.toContain(answer.atUri)
  await expect(say('a'.repeat(10_001))).rejects.toMatchObject({ translationKey: 'reply.communityTooLong' })
})

integration('the comments of others are read from Coves, as their authors have them', async () => {
  const mine = await say('Not seen by Coves yet')
  const uri = (rkey: string) => `at://${cy}/${COVES_COMMENT}/${rkey}`
  const comment = (rkey: string, parent = post, more = {}) => ({
    uri: uri(rkey), cid: `bafy${rkey}`, author: { did: cy, handle: 'cy.example' }, stats: { upvotes: 4, downvotes: 1, replyCount: 1 },
    record: { $type: COVES_COMMENT, content: `Says ${rkey}`, reply: { root: ref, parent: { uri: parent, cid: 'bafy' } }, createdAt: '2027-01-02T10:00:00Z' }, ...more,
  })
  let answer: any = { post: { uri: post, stats: { upvotes: 12, downvotes: 2, commentCount: 5 } }, comments: [
    { comment: comment('one'), replies: [{ comment: comment('two', uri('one')) }, { uri: uri('x'), notFound: true }] },
    // Said of someone who didn't write it, and of another post.
    { comment: comment('forged') },
    { comment: { ...comment('moved'), record: { ...comment('moved').record, reply: { root: { uri: `${post}x`, cid: 'bafy' } } } } },
  ] }
  const written = spyOn(reader, 'publicJson').mockImplementation(async (url: string) => {
    if (url.startsWith('https://plc.directory/')) return { alsoKnownAs: ['at://cy.example'], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] }
    const rkey = new URL(url).searchParams.get('rkey')!
    expect(new URL(url).searchParams.get('collection')).toBe(COVES_COMMENT)
    return rkey === 'forged' ? {} : { cid: `bafy${rkey}`, value: comment(rkey, rkey === 'two' ? uri('one') : post).record }
  })
  const real = globalThis.fetch
  const asked: string[] = []
  const coves = spyOn(globalThis, 'fetch').mockImplementation(((input: any, init: any) => {
    if (!String(input).startsWith('https://coves.social/')) return real(input, init)
    asked.push(String(input))
    return Promise.resolve(Response.json(answer))
  }) as typeof fetch)
  const shown = async () => (await readThreadTree(post)).answers!.filter(address => address.includes(cy)).sort()
  try {
    await takeInComments(post)
    expect(new URL(asked[0]!).searchParams.get('post')).toBe(post)
    expect(await shown()).toEqual([uri('one'), uri('two')])
    const [row] = await db.select({ content: atPosts.content, likes: atPosts.originLikeCount }).from(atPosts).where(eq(atPosts.atUri, uri('two')))
    expect(row).toEqual({ content: 'Says two', likes: 4 })
    expect((await db.select({ likes: atPosts.originLikeCount, replies: atPosts.originReplyCount }).from(atPosts).where(eq(atPosts.atUri, post)))[0]).toEqual({ likes: 12, replies: 5 })

    // One that wasn't found is left alone for an hour, and only so many are fetched at once, the newest first.
    const fetched = () => written.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('rkey')).filter(Boolean)
    const before = fetched().length
    const first = answer
    answer = { ...answer, comments: [...answer.comments, ...Array.from({ length: 310 }, (_, n) => {
      const many = comment(`many${n}`)
      return { comment: { ...many, record: { ...many.record, createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString() } } }
    })] }
    await takeInComments(post)
    const now = fetched().slice(before)
    expect(now.length).toBe(300)
    expect(now).not.toContain('forged')
    expect(now).toContain('many309')
    expect(now).not.toContain('many0')
    answer = first
    asked.length = 1

    // Opened at a comment, the whole conversation is read. One was deleted, and one is no longer there.
    answer = { ...answer, comments: [{ comment: { ...comment('one'), record: null, isDeleted: true } }] }
    await takeInComments(uri('two'))
    expect(new URL(asked[1]!).searchParams.get('post')).toBe(post)
    expect(await shown()).toEqual([])
    expect((await db.select({ content: atPosts.content }).from(atPosts).where(eq(atPosts.atUri, uri('one'))))[0]!.content).toBe('')
    expect((await db.select({ record: atRecords.record }).from(atRecords).where(eq(atRecords.atUri, uri('two'))))[0]!.record).toBeNull()
    expect((await readThreadTree(post)).answers).toContain(mine.atUri)
  } finally {
    coves.mockRestore()
    written.mockRestore()
  }
})
