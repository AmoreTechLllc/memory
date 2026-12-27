import { expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { apActorCache, apObjectResolution as jobs, apRemotePosts } from '../db/atBridgeSchema'
import { ingestApRemoteActivities, resolvePendingSubjects } from './ApRemoteIngestionService'
import { forgetRemoteMediaForTests, readMissingAttachments } from './remotePostMedia'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const to = ['https://www.w3.org/ns/activitystreams#Public']
const picture = (name: string) => ({ type: 'Document', mediaType: 'image/jpeg', url: `https://files.example/${name}.jpg`, name })
const answer = (document: unknown) => async (uri: string) => ({ finalUrl: uri, response: Response.json(document) })

async function withAuthor(run: (author: string, rowOf: (uri: string) => Promise<typeof apRemotePosts.$inferSelect>, uriOf: (name: string) => string) => Promise<void>) {
  const author = `https://social.example/${crypto.randomUUID()}`
  const uris: string[] = []
  forgetRemoteMediaForTests()
  try {
    await db.insert(apActorCache).values({ actorUri: author })
    await run(
      author,
      async uri => (await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, uri)))[0],
      name => { uris.push(`${author}/${name}`); return `${author}/${name}` },
    )
  } finally {
    if (uris.length) {
      await db.delete(jobs).where(inArray(jobs.objectUri, uris))
      await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, uris))
    }
    await db.delete(apActorCache).where(eq(apActorCache.actorUri, author))
  }
}

integration('attachments are kept with a post, follow its edits and go when it is deleted', () => withAuthor(async (actor, rowOf, uriOf) => {
  const id = uriOf('note')
  const published = new Date(Date.now() - 60_000).toISOString()
  const note = { id, type: 'Note', attributedTo: actor, to, published, content: 'with a picture', attachment: [picture('a')] }
  const signal = (type: string) => ({ id: `${id}#${crypto.randomUUID()}`, type, actor, to, object: id })
  expect((await ingestApRemoteActivities({ id: `${id}/create`, type: 'Create', actor, to, object: note })).ingested).toBe(1)
  expect((await rowOf(id)).attachments).toEqual([{ type: 'image', url: 'https://files.example/a.jpg', alt: 'a' }])

  await ingestApRemoteActivities(signal('Update'))
  await resolvePendingSubjects(answer({ ...note, updated: new Date().toISOString(), attachment: [picture('b'), picture('c')] }))
  expect((await rowOf(id)).attachments?.map(entry => entry.alt)).toEqual(['b', 'c'])

  await ingestApRemoteActivities(signal('Delete'))
  await resolvePendingSubjects(answer({ type: 'Tombstone', id }))
  const removed = await rowOf(id)
  expect(removed.deletedAt).toBeTruthy()
  expect([removed.attachments, removed.hasMedia]).toEqual([null, false])
}))

integration('a picture without words is a post; a post with neither is not', () => withAuthor(async (actor, rowOf, uriOf) => {
  const create = (id: string, extra: object) => ({ id: `${id}/create`, type: 'Create', actor, to, object: { id, type: 'Note', attributedTo: actor, to, content: '', ...extra } })
  const [alone, empty, page] = ['alone', 'empty', 'page'].map(uriOf)
  await ingestApRemoteActivities([
    create(alone, { attachment: [picture('a')] }), create(empty, {}),
    create(page, { attachment: [{ type: 'Link', mediaType: 'text/html', href: 'https://news.example/' }] }),
  ])
  expect((await rowOf(alone)).attachments).toHaveLength(1)
  expect([await rowOf(empty), await rowOf(page)]).toEqual([undefined, undefined] as never)
}))

integration('posts from before are read again from their server, and only what is still public and theirs is kept', () => withAuthor(async (actor, rowOf, uriOf) => {
  const [open, closed, foreign, busy] = ['open', 'closed', 'foreign', 'busy'].map(uriOf)
  const all = [open, closed, foreign, busy]
  await db.insert(apRemotePosts).values(all.map(objectUri => ({
    objectUri, authorWebId: actor, authorName: 'ana', content: 'older', hasMedia: true, createdAt: new Date(),
  })))
  const posts = all.map(objectUri => ({ objectUri, author: actor }))
  let asked = 0
  const fetcher = async (uri: string) => {
    asked++
    if (uri === busy) return { finalUrl: uri, response: new Response(null, { status: 503 }) }
    const note = { id: uri, type: 'Note', attributedTo: actor, to, content: 'older', sensitive: true, summary: 'Spiders', attachment: [picture('a')] }
    return { finalUrl: uri, response: Response.json(uri === closed ? { ...note, to: [actor] } : uri === foreign ? { ...note, attributedTo: `${actor}-other` } : note) }
  }
  await readMissingAttachments(posts, fetcher)
  const read = await rowOf(open)
  expect(read.attachments).toHaveLength(1)
  // The warning the author added since comes with the picture it is about.
  expect([read.sensitive, read.summary]).toEqual([true, 'Spiders'])
  expect((await rowOf(closed)).attachments).toEqual([])
  expect((await rowOf(foreign)).attachments).toEqual([])
  expect((await rowOf(busy)).attachments).toBeNull()
  // Its server is busy: not asked again on the next page.
  await readMissingAttachments(posts.filter(entry => entry.objectUri === busy), fetcher)
  expect(asked).toBe(4)
}))

integration('a PeerTube video and a Funkwhale track come in as posts of their account', () => withAuthor(async (actor, rowOf, uriOf) => {
  const [video, track] = ['video', 'track'].map(uriOf)
  const page = (href: string) => ({ type: 'Link', mediaType: 'text/html', href })
  const create = (object: { id: string }) => ({ id: `${object.id}/create`, type: 'Create', actor, to, object: { to, published: new Date().toISOString(), ...object } })
  const words = 'word '.repeat(300)
  await ingestApRemoteActivities([
    create({ id: video, type: 'Video', name: 'A film', mediaType: 'text/markdown', content: words, duration: 'PT90S',
      attributedTo: [{ type: 'Person', id: actor }, { type: 'Group', id: `${actor}/channel` }],
      url: [page(`${actor}/w/1`), { type: 'Link', mediaType: 'video/mp4', href: 'https://files.example/v.mp4', height: 720, width: 1280, size: 1000 }] } as never),
    create({ id: track, type: 'Audio', name: 'A song', attributedTo: actor, url: [page(`${actor}/t/1`), { type: 'Link', mediaType: 'audio/mpeg', href: 'https://files.example/a.mp3' }] } as never),
  ])
  const film = await rowOf(video)
  expect(film).toMatchObject({ authorWebId: actor, postType: 'article', title: 'A film', canonicalUrl: `${actor}/w/1`, hasMedia: true, attachments: [{ type: 'video', url: 'https://files.example/v.mp4', width: 1280, height: 720 }] })
  expect(film.content.length).toBeLessThanOrEqual(501)
  expect(film.content.endsWith('word…')).toBe(true)
  expect(await rowOf(track)).toMatchObject({ title: 'A song', canonicalUrl: `${actor}/t/1`, attachments: [{ type: 'audio', url: 'https://files.example/a.mp3', alt: 'A song' }] })
}))
