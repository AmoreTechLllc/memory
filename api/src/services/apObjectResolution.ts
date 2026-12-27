import { createHash, randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { apObjectResolution as jobs, apRemotePosts } from '../db/atBridgeSchema'
import { signedFetch } from './signedFetch'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
type Document = Record<string, unknown>
type Job = typeof jobs.$inferSelect
type Persist = (activity: Document, relay?: string) => Promise<boolean | 'queued'>

export async function queueReference(
  activity: Document, actor: string, object: string, relay?: string,
): Promise<boolean> {
  if (!object.startsWith('https://') || !isPublicHttpUrl(object) || new URL(object).hash) return false
  if (!isPublicHttpUrl(actor) || actor.length > 2048) return false
  const type = activity['type']
  const refresh = type === 'Update' || type === 'Delete'
  if (refresh && new URL(actor).origin !== new URL(object).origin) return false
  const id = activity['id']
  if (!isPublicHttpUrl(id) || id.length > 3072) return false
  const published = activity['published']
  const jobKey = createHash('sha256').update(JSON.stringify([type, actor, object, id])).digest('hex')
  await db.insert(jobs).values({
    jobKey, objectUri: object, sourceRelay: relay?.slice(0, 512),
    // Never carry an unverified edit body or audience into the worker.
    activity: { type, actor, id, to: refresh ? undefined : [PUBLIC],
      published: typeof published === 'string' && published.length <= 64 ? published : undefined },
  }).onConflictDoNothing()
  return true
}

/** Who made a post: the first it names, by address or as an object (PeerTube names the account, then its channel). */
export function authorOf(post: Document): unknown {
  const attribution = post['attributedTo']
  const first = Array.isArray(attribution) ? attribution[0] : attribution
  return first && typeof first === 'object' ? (first as Document)['id'] : first
}

async function loadSubject(uri: string, fetcher: typeof signedFetch, refresh: boolean): Promise<Document | null> {
  const [cached] = await db.select({ visible: apRemotePosts.isPublic, deleted: apRemotePosts.deletedAt }).from(apRemotePosts)
    .where(eq(apRemotePosts.objectUri, uri)).limit(1)
  if (cached?.deleted) return null
  if (cached && !refresh) return cached.visible ? { cached: true } : null
  return readSubject(uri, fetcher, refresh)
}

/** The post at `uri` as its own server gives it now: `{ object }`, `{ gone }`, or null when it can't be used. Throws to be asked again later. */
async function readSubject(uri: string, fetcher: typeof signedFetch, refresh: boolean): Promise<Document | null> {
  const signal = AbortSignal.timeout(6000)
  const { response, finalUrl } = await fetcher(uri, {
    // The sidecar keeps an answer for a minute, by address and Accept: an edit or delete must not be given the
    // copy read when the post first came in, so it asks in its own words.
    headers: { Accept: `application/activity+json, application/ld+json${refresh ? ';q=0.9' : ''}` },
    timeoutMs: 5000, maxRedirects: 0, signal,
  })
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (response.status !== 200 || finalUrl !== new URL(uri).href ||
      !['application/activity+json', 'application/ld+json', 'application/json'].includes(mime ?? '')) {
    await response.body?.cancel().catch(() => {})
    if (refresh && finalUrl === new URL(uri).href && response.status === 410) return { gone: true }
    if ((refresh && response.status === 404) || response.status === 429 || response.status === 408 || response.status >= 500) throw new Error('retry')
    return null
  }
  const doc = await readJsonBodyCapped(response, 512_000)
  if (!doc || doc['id'] !== uri) return null
  if (refresh && doc['type'] === 'Tombstone') return { gone: true }
  const author = authorOf(doc)
  if (!isPublicHttpUrl(author) || author.length > 2048 || new URL(author).origin !== new URL(uri).origin) return null
  // Pass through the ordinary type, visibility and content checks before storage.
  return { object: doc }
}

/**
 * A post Memory already has, read again from its own server: null when it is gone, isn't `author`'s or isn't public
 * any more. Throws when its server can't answer just now.
 */
export async function readPublicPost(uri: string, author: string, fetcher: typeof signedFetch): Promise<Document | null> {
  if (!isPublicHttpUrl(uri)) return null
  const post = (await readSubject(uri, fetcher, true))?.['object'] as Document | undefined
  if (!post) return null
  if (authorOf(post) !== author) return null
  return [post['to'], post['cc']].flat().includes(PUBLIC) ? post : null
}

const BATCH_SIZE = 8

async function claimBatch() {
  return db.transaction(async tx => {
    const due = await tx.select({ key: jobs.jobKey }).from(jobs)
      .where(sql`${jobs.dueAt} <= now()`).orderBy(jobs.dueAt).limit(BATCH_SIZE)
      .for('update', { skipLocked: true })
    if (!due.length) return []
    return tx.update(jobs).set({
      lease: randomUUID(), dueAt: sql`now() + interval '60 seconds'`,
      attempts: sql`${jobs.attempts} + 1`,
    }).where(inArray(jobs.jobKey, due.map(row => row.key))).returning()
  })
}

async function finish(job: Job, retry: boolean) {
  const owned = and(eq(jobs.jobKey, job.jobKey), eq(jobs.lease, job.lease!))
  if (!retry || job.attempts >= 5) {
    await db.delete(jobs).where(owned)
    if (retry) console.warn('[AP resolution] exhausted attempts')
    return
  }
  const delay = 15 * 2 ** (job.attempts - 1) + Math.floor(Math.random() * 10)
  await db.update(jobs).set({ lease: null, dueAt: sql`now() + ${delay} * interval '1 second'` }).where(owned)
}

// Claims expire after a crash. Concurrent workers skip each other's rows.
// Reuse one subject read for different announcers in the same batch.
export async function resolveBatch(persist: Persist, fetcher = signedFetch) {
  const batch = await claimBatch()
  const full = batch.length === BATCH_SIZE
  const reads = new Map<string, ReturnType<typeof loadSubject>>()
  async function worker() {
    for (;;) {
      const job = batch.shift()
      if (!job) return
      let retry = false
      try {
        const uri = job.objectUri
        const refresh = job.activity['type'] !== 'Announce'
        const key = refresh ? 'refresh:' + uri : uri
        const read = reads.get(key) ?? loadSubject(uri, fetcher, refresh)
        reads.set(key, read)
        const result = await read
        if (result) {
          const relay = job.sourceRelay ?? undefined
          if (result['gone']) {
            await persist({ ...job.activity, type: 'Delete', object: uri }, relay)
          } else if (refresh) {
            // Give a Delete time to propagate if the origin still serves the post.
            if (job.activity['type'] === 'Delete') retry = true
            else await persist({ ...job.activity, object: result['object'] }, relay)
          } else {
            await persist({ ...job.activity, object: result['cached'] ? uri : result['object'] }, relay)
          }
        }
      } catch {
        retry = true
      }
      await finish(job, retry)
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(batch.length, 4) }, () => worker()))
  if (workers.some(worker => worker.status === 'rejected')) throw new Error('Failed to finalize AP resolution')
  return full
}
