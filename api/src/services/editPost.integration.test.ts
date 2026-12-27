import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { eq, like } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atPosts, atRecords, postPairs } from '../db/atBridgeSchema'
import { mediaAttachments, posts, users } from '../db/schema'
import User from '../decorater/User'
import { AtprotoRepoError } from './AtprotoRepoReader'
import { editOwnPost, postSource } from './editPost'
import { PostEditError } from './postEdit'
import { PublishError } from './publishPost'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'

const outbox: any[] = []
const stored = new Map<string, any>()
const refused: { value: Response | null } = { value: null }
let server: ReturnType<typeof Bun.serve>
let user: User

// A Pod: its stored notes, the outbox, and the route that changes a post in the account's ATProto repository.
beforeAll(async () => {
  if (!enabled) return
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === 'POST' && (path === '/api/atproto/records/update' || path.endsWith('/outbox'))) {
        if (refused.value) return refused.value
        const body = await request.json() as any
        outbox.push(body)
        return path.endsWith('/outbox') ? new Response(null, { status: 201 }) : Response.json({ uri: `at://${user.atprotoDid}/${body.collection}/${body.rkey}`, cid: 'bafyedited' })
      }
      const object = stored.get(request.url)
      return object ? Response.json(object) : new Response(null, { status: 404 })
    },
  })
  user = new User()
  user.userName = `edit${crypto.randomUUID().slice(0, 8)}`
  user.endpoint = server.url.origin
  user.webId = `${user.endpoint}/${user.userName}`
  user.token = 'fixture'
  user.atprotoDid = `did:plc:${crypto.randomUUID().replace(/-/g, '').slice(0, 24).replace(/[0189]/g, 'z')}`
  const [row] = await db.insert(users).values({ name: user.userName, webId: user.webId, email: `${user.userName}@example.org`, providerEndpoint: user.endpoint, atprotoDid: user.atprotoDid }).returning()
  user.userId = row!.id
})
beforeEach(() => {
  outbox.length = 0
  refused.value = null
})
afterAll(async () => {
  if (!enabled) return
  server.stop(true)
  await db.delete(mediaAttachments).where(eq(mediaAttachments.userId, user.userId))
  await db.delete(posts).where(eq(posts.authorId, user.userId))
  await db.delete(apRemotePosts).where(eq(apRemotePosts.authorWebId, user.webId!))
  await db.delete(postPairs).where(like(postPairs.firstUri, `%${user.atprotoDid}%`))
  await db.delete(postPairs).where(like(postPairs.firstUri, `${user.webId}/%`))
  await db.delete(atPosts).where(eq(atPosts.authorDid, user.atprotoDid!))
  await db.delete(atRecords).where(eq(atRecords.authorDid, user.atprotoDid!))
  await db.delete(users).where(eq(users.id, user.userId))
})

const note = (id: string, more: Record<string, unknown> = {}) => {
  const uri = `${user.webId}/data/${id}`
  stored.set(uri, { '@context': 'https://www.w3.org/ns/activitystreams', id: uri, type: 'Note', attributedTo: user.webId, content: '<p>First <strong>words</strong></p>', to: [`${user.webId}/followers`, PUBLIC], published: '2026-12-26T01:00:00Z', ...more })
  return uri
}
const atPost = async (rkey: string, record: Record<string, unknown>) => {
  const uri = `at://${user.atprotoDid}/app.bsky.feed.post/${rkey}`
  const shared = { authorDid: user.atprotoDid!, rkey, atUri: uri, cid: 'bafyold', createdAt: new Date() }
  await db.insert(atPosts).values({ ...shared, content: String(record.text), isPublic: true })
  await db.insert(atRecords).values({ ...shared, collection: 'app.bsky.feed.post', record })
  return uri
}
const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(() => null, caught => caught)
  expect(error instanceof PublishError || error instanceof PostEditError).toBe(true)
  return [error.status, error.translationKey]
}

integration('a note reads back as it was written, and its edit reaches the Pod and every row Memory has of it', async () => {
  const uri = note('one', { summary: 'spiders', sensitive: true, contentMap: { es: '<p>First <strong>words</strong></p>' } })
  await db.insert(posts).values({ authorId: user.userId, objectUri: uri, content: 'x', isPublic: true, summary: 'spiders', sensitive: true })
  await db.insert(apRemotePosts).values({ objectUri: uri, authorWebId: user.webId!, authorName: 'x', content: 'x', createdAt: new Date() })
  expect(await postSource(user, uri)).toEqual({
    uri, network: 'activitypods', postType: 'note', content: 'First words', formats: [{ start: 6, end: 11, style: 'bold' }],
    name: null, summary: 'spiders', sensitive: true, language: 'es', audience: 'public', hasMedia: false, media: [],
  })
  await editOwnPost(user, uri, { content: 'Second #words', formats: [{ start: 0, end: 6, style: 'italic' }], summary: null, sensitive: false })
  const html = outbox[0].object.content
  expect(html).toContain('<em>Second</em>')
  expect(outbox[0]).toMatchObject({ type: 'Update', actor: user.webId, object: { id: uri, published: '2026-12-26T01:00:00Z' } })
  expect(outbox[0].object).not.toHaveProperty('summary')
  // Under the language it had, with the new words: other servers show what is under it.
  expect(outbox[0].object.contentMap).toEqual({ es: html })
  for (const table of [posts, apRemotePosts]) {
    const [row] = await db.select().from(table).where(eq(table.objectUri, uri))
    expect(row).toMatchObject({ content: html, summary: null, sensitive: false, hashtags: ['#words'], language: 'es' })
  }
})

integration('an edit can change the language or take it off, on both networks', async () => {
  const uri = note('lang', { contentMap: { es: '<p>First <strong>words</strong></p>' } })
  await editOwnPost(user, uri, { content: 'Olá', language: 'pt-br' })
  expect(outbox[0].object.contentMap).toEqual({ 'pt-BR': outbox[0].object.content })
  await editOwnPost(user, uri, { content: 'Olá', language: null })
  expect(outbox[1].object).not.toHaveProperty('contentMap')
  expect(await refusal(editOwnPost(user, uri, { content: 'Olá', language: 'not a language' }))).toEqual([400, 'posts.languageInvalid'])
})

integration('what the edit leaves out stays, and only a post with media can lose its words', async () => {
  const uri = note('two', { summary: 'spiders', sensitive: true, attachment: [{ type: 'Image', mediaType: 'image/png', url: 'https://x.example/1.png' }] })
  await editOwnPost(user, uri, { content: '' })
  expect(outbox[0].object).toMatchObject({ summary: 'spiders', sensitive: true, attachment: [{ url: 'https://x.example/1.png' }] })
  expect(await refusal(editOwnPost(user, note('three'), { content: ' ' }))).toEqual([400, 'posts.editEmpty'])
  expect((await postSource(user, note('four', { to: [`${user.webId}/followers`] }))).audience).toBe('followers')
  expect((await postSource(user, note('five', { to: ['https://bob.example/bob'] }))).audience).toBe('mentioned')
})

integration('an article is read as the Markdown that its Pod has', async () => {
  const source = await postSource(user, note('article', { type: 'Article', name: 'Title', content: '<p>New <b>text</b></p>', source: { content: 'New **text**', mediaType: 'text/markdown' } }))
  expect(source).toMatchObject({ postType: 'article', content: 'New **text**', formats: [], name: 'Title' })
})

integration('a note that another app wrote in Markdown keeps its styles', async () => {
  const uri = note('markdown', { content: '<p>New <b>text</b></p>', source: { content: 'New **text**', mediaType: 'text/markdown' } })
  const { content, formats } = await postSource(user, uri)
  expect({ content, formats }).toEqual({ content: 'New text', formats: [{ start: 4, end: 8, style: 'bold' }] })
  await editOwnPost(user, uri, { content: 'New text!', formats })
  expect(outbox[0].object.content).toBe('<p>New <strong>text</strong>!</p>')
  expect(outbox[0].object.source).toBeUndefined()
  const animated = note('mfm', { content: '<p>big</p>', source: { content: '$[tada big]', mediaType: 'text/x.misskeymarkdown' } })
  expect((await postSource(user, animated)).content).toBe('$[tada big]')
})

integration('an edit of the words keeps a teaser and links that another app wrote', async () => {
  const teaser = note('teaser', { type: 'Article', name: 'Title', summary: '<p>First &amp; last</p>', content: '<p>x</p>' })
  await editOwnPost(user, teaser, { content: 'y' })
  expect(JSON.stringify(outbox[0])).toContain('First &amp; last')
  expect(JSON.stringify(outbox[0])).not.toContain('&lt;p&gt;')
  await editOwnPost(user, note('linked', { content: '<p>See <a href="https://example.org/r">the report</a></p>' }), { content: 'Do see the report' })
  expect(outbox[1].object.content).toContain('<a href="https://example.org/r" rel="nofollow noopener noreferrer" target="_blank">the report</a>')
})

integration('a post under a Bluesky post is changed in the account\'s repository', async () => {
  const reply = { root: { uri: 'at://did:plc:x/app.bsky.feed.post/1', cid: 'c' }, parent: { uri: 'at://did:plc:x/app.bsky.feed.post/1', cid: 'c' } }
  const uri = await atPost('edit1', { $type: 'app.bsky.feed.post', text: 'CW: spiders\n\nOld', activitypodsContentWarning: 'spiders', reply, createdAt: '2026-12-26T01:00:00.000Z' })
  expect(await postSource(user, uri)).toMatchObject({ uri, network: 'atproto', content: 'Old', summary: 'spiders', audience: 'public', hasMedia: false })
  await editOwnPost(user, uri, { content: 'New #cats', summary: null })
  expect(outbox[0]).toMatchObject({ collection: 'app.bsky.feed.post', rkey: 'edit1', record: { text: 'New #cats', reply, createdAt: '2026-12-26T01:00:00.000Z' } })
  const [row] = await db.select().from(atPosts).where(eq(atPosts.atUri, uri))
  expect(row).toMatchObject({ content: 'New #cats', cid: 'bafyedited', hashtags: ['#cats'], contentWarning: null, sensitive: false })
  expect((await postSource(user, uri)).content).toBe('New #cats')
  expect(await refusal(editOwnPost(user, uri, { content: 'a'.repeat(301) }))).toEqual([400, 'reply.atTooLong'])
  expect(await refusal(editOwnPost(user, uri, { content: '' }))).toEqual([400, 'posts.editEmpty'])
})

integration('hashtags kept beside a Bluesky post\'s text still count after an edit', async () => {
  const uri = await atPost('edit3', { $type: 'app.bsky.feed.post', text: 'Low tide', tags: ['Kent'], createdAt: '2026-12-26T01:00:00.000Z' })
  await editOwnPost(user, uri, { content: 'Low tide #sea' })
  const [row] = await db.select().from(atPosts).where(eq(atPosts.atUri, uri))
  expect(row.hashtags?.toSorted()).toEqual(['#kent', '#sea'])
})

integration('a warning and a sensitive mark on a Bluesky post show at once', async () => {
  const uri = await atPost('edit2', { $type: 'app.bsky.feed.post', text: 'Pic', embed: { $type: 'app.bsky.embed.images', images: [] }, createdAt: '2026-12-26T01:00:00.000Z' })
  expect(await postSource(user, uri)).toMatchObject({ hasMedia: true, sensitive: false })
  await editOwnPost(user, uri, { content: 'Pic', summary: 'blood', sensitive: true })
  const [row] = await db.select().from(atPosts).where(eq(atPosts.atUri, uri))
  expect(row).toMatchObject({ contentWarning: 'blood', sensitive: true, selfLabels: ['graphic-media'] })
  expect(await postSource(user, uri)).toMatchObject({ content: 'Pic', summary: 'blood', sensitive: true })
})

integration('the edit goes to the post that was written, whichever version is named', async () => {
  const written = note('six')
  const version = `at://${user.atprotoDid}/app.bsky.feed.post/sixth`
  const app = await atPost('seven', { $type: 'app.bsky.feed.post', text: 'From the Bluesky app', createdAt: '2026-12-26T01:00:00.000Z' })
  const copy = note('seven')
  await db.insert(postPairs).values([{ firstUri: written, secondUri: version }, { firstUri: app, secondUri: copy }])
  expect((await editOwnPost(user, version, { content: 'x' })).uri).toBe(written)
  expect(outbox[0].type).toBe('Update')
  expect((await editOwnPost(user, copy, { content: 'y' })).uri).toBe(app)
  expect(outbox[1].rkey).toBe('seven')
})

integration('a post that is already deleted leaves the feeds when its author tries to edit it', async () => {
  const app = await atPost('gone1', { $type: 'app.bsky.feed.post', text: 'Deleted in the Bluesky app', createdAt: '2026-12-26T01:00:00.000Z' })
  const version = note('gone1')
  await db.insert(postPairs).values({ firstUri: app, secondUri: version })
  await db.insert(apRemotePosts).values({ objectUri: version, authorWebId: user.webId!, authorName: 'x', content: 'x', createdAt: new Date() })
  const shown = async () => [
    (await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, version)))[0]?.isPublic,
    (await db.select().from(atPosts).where(eq(atPosts.atUri, app)))[0]?.isPublic,
  ]
  // A server that can't be reached says nothing about the post.
  const failing = (code: 'UPSTREAM' | 'RECORD_NOT_FOUND') => async () => { throw new AtprotoRepoError(code, 'HTTP 404') }
  expect((await postSource(user, version, failing('UPSTREAM'))).content).toBe('Deleted in the Bluesky app')
  expect(await shown()).toEqual([true, true])
  expect(await refusal(postSource(user, version, failing('RECORD_NOT_FOUND')))).toEqual([404, 'posts.editNotFound'])
  expect(await shown()).toEqual([false, false])

  const uri = note('gone2', { type: 'Tombstone' })
  await db.insert(posts).values({ authorId: user.userId, objectUri: uri, content: 'x', isPublic: true })
  expect(await refusal(postSource(user, uri))).toEqual([404, 'posts.editNotFound'])
  expect(await db.select().from(posts).where(eq(posts.objectUri, uri))).toEqual([])
})

integration('nobody else\'s post can be read or edited, and refusals say why', async () => {
  for (const uri of ['https://bob.example/notes/1', `${user.webId}2/data/x`, 'at://did:plc:bob/app.bsky.feed.post/1', `at://${user.atprotoDid}/app.bsky.feed.like/1`]) {
    expect(await refusal(postSource(user, uri))).toEqual([403, 'posts.editForbidden'])
    expect(await refusal(editOwnPost(user, uri, { content: 'x' }))).toEqual([403, 'posts.editForbidden'])
  }
  expect(await refusal(postSource(user, note('bobs', { attributedTo: 'https://bob.example/bob' })))).toEqual([403, 'posts.editForbidden'])
  expect(await refusal(postSource(user, note('gone', { type: 'Tombstone' })))).toEqual([404, 'posts.editNotFound'])
  expect(await refusal(editOwnPost(user, `${user.webId}/data/never`, { content: 'x' }))).toEqual([404, 'posts.editNotFound'])
  const uri = note('eight')
  await db.insert(posts).values({ authorId: user.userId, objectUri: uri, content: 'as it was', isPublic: true })
  refused.value = new Response(null, { status: 401 })
  expect(await refusal(editOwnPost(user, uri, { content: 'x' }))).toEqual([403, 'posts.podSignInEnded'])
  refused.value = new Response(null, { status: 500 })
  expect(await refusal(editOwnPost(user, uri, { content: 'x' }))).toEqual([502, 'posts.editFailed'])
  const [row] = await db.select().from(posts).where(eq(posts.objectUri, uri))
  expect(row!.content).toBe('as it was')
  expect(outbox).toEqual([])
})

integration('the descriptions of a note\'s files are read and changed after posting, in every row Memory has', async () => {
  const [a, b] = ['a', 'b'].map(name => `https://files.example/${user.userName}/${name}.jpg`)
  const uri = note('pictures', { attachment: [{ type: 'Image', mediaType: 'image/jpeg', url: a, name: 'A cat', blurhash: 'x' }, { type: 'Image', mediaType: 'image/jpeg', url: b }] })
  const [row] = await db.insert(posts).values({ authorId: user.userId, objectUri: uri, content: '<p>First words</p>', isPublic: true }).returning()
  await db.insert(mediaAttachments).values([{ url: a, altText: 'A cat' }, { url: b, altText: null }].map(({ url, altText }) => (
    { userId: user.userId, postId: row!.id, state: 'ready' as const, kind: 'image' as const, sourceUrl: url, sourceMediaType: 'image/jpeg', sourceSize: 1, altText })) as never)
  await db.insert(apRemotePosts).values({ objectUri: uri, authorWebId: user.webId!, authorName: 'me', content: 'First words', createdAt: new Date() })

  const source = await postSource(user, uri)
  expect(source.media).toEqual([
    { id: a, type: 'image', alt: 'A cat', media: { type: 'image', url: a, alt: 'A cat' } },
    { id: b, type: 'image', alt: '', media: { type: 'image', url: b } },
  ] as never)
  await editOwnPost(user, uri, { content: 'First words', alts: [{ id: a, alt: ' ' }, { id: b, alt: 'A dog ' }, { id: 'https://a.example/other.jpg', alt: 'No' }] })
  expect(outbox[0].object.attachment).toEqual([{ type: 'Image', mediaType: 'image/jpeg', url: a, blurhash: 'x' }, { type: 'Image', mediaType: 'image/jpeg', url: b, name: 'A dog' }])
  const files = await db.select().from(mediaAttachments).where(eq(mediaAttachments.postId, row!.id))
  expect(new Map(files.map(file => [file.sourceUrl, file.altText]))).toEqual(new Map([[a, null], [b, 'A dog']]) as never)
  const [copy] = await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, uri))
  expect(copy!.attachments?.map(file => file.alt)).toEqual([undefined, 'A dog'])

  // An edit of the words alone leaves the descriptions.
  outbox.length = 0
  await editOwnPost(user, uri, { content: 'Other words' })
  expect(outbox[0].object.attachment[0].name).toBe('A cat')
})

integration('the descriptions of a Bluesky post\'s pictures change in the account\'s repository, beside a quote too', async () => {
  const blob = (cid: string) => ({ $type: 'blob', ref: { $link: cid }, mimeType: 'image/jpeg', size: 1 })
  const [a, b] = ['a', 'b'].map(letter => `bafkrei${letter.repeat(52)}`)
  const pictures = { $type: 'app.bsky.embed.images', images: [{ alt: 'A cat', image: blob(a) }, { alt: '', image: blob(b) }] }
  const quote = { $type: 'app.bsky.embed.record', record: { uri: 'at://did:plc:x/app.bsky.feed.post/1', cid: 'y' } }
  const uri = await atPost('pictures', { $type: 'app.bsky.feed.post', text: 'Look', createdAt: '2026-12-26T01:00:00Z', embed: { $type: 'app.bsky.embed.recordWithMedia', record: quote, media: pictures } })
  const read = async () => { throw new Error('offline') }
  expect((await postSource(user, uri, read)).media.map(({ id, alt }) => [id, alt])).toEqual([[a, 'A cat'], [b, '']])
  await editOwnPost(user, uri, { content: 'Look', alts: [{ id: a, alt: '' }, { id: b, alt: 'A dog' }] })
  expect(outbox[0].record.embed).toEqual({ $type: 'app.bsky.embed.recordWithMedia', record: quote, media: { ...pictures, images: [{ alt: '', image: blob(a) }, { alt: 'A dog', image: blob(b) }] } })
  const [row] = await db.select().from(atPosts).where(eq(atPosts.atUri, uri))
  expect((row!.embeds as any).media.images[1].alt).toBe('A dog')
})
