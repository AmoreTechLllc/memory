import { createHash, randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { apObjectResolution as jobs, apRemotePosts } from '../db/atBridgeSchema'
import { secureFetch } from '../utils/secureFetch'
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
  const id = activity['id']
  if (!isPublicHttpUrl(id) || id.length > 3072) return false
  const published = activity['published']
  const jobKey = createHash('sha256').update(JSON.stringify([actor, object, id])).digest('hex')
  await db.insert(jobs).values({
    jobKey, objectUri: object, sourceRelay: relay?.slice(0, 512),
    // The caller verifies the public wrapper before enqueueing. Retain
    // only the fields we need to reconstruct it, never an arbitrary payload.
    activity: { type: 'Announce', actor, id, to: [PUBLIC],
      published: typeof published === 'string' && published.length <= 64 ? published : undefined },
  }).onConflictDoNothing()
  return true
}

async function loadSubject(uri: string, fetcher: typeof secureFetch): Promise<Document | null> {
  const [cached] = await db.select({ visible: apRemotePosts.isPublic }).from(apRemotePosts)
    .where(eq(apRemotePosts.objectUri, uri)).limit(1)
  if (cached) return cached.visible ? { cached: true } : null

  const signal = AbortSignal.timeout(6000)
  const { response, finalUrl } = await fetcher(uri, {
    headers: { Accept: 'application/activity+json, application/ld+json' },
    timeoutMs: 5000, maxRedirects: 0, signal,
  })
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (response.status !== 200 || finalUrl !== new URL(uri).href ||
      !['application/activity+json', 'application/ld+json', 'application/json'].includes(mime ?? '')) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 429 || response.status === 408 || response.status >= 500) throw new Error('retry')
    return null
  }
  const doc = await readJsonBodyCapped(response, 512_000)
  if (!doc || doc['id'] !== uri) return null
  const attribution = doc['attributedTo']
  const author = Array.isArray(attribution) ? attribution[0] : attribution
  if (!isPublicHttpUrl(author) || author.length > 2048 || new URL(author).origin !== new URL(uri).origin) return null
  // Pass through the ordinary type, visibility and content checks before storage.
  return { object: doc }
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
export async function resolveBatch(persist: Persist, fetcher = secureFetch) {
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
        const read = reads.get(uri) ?? loadSubject(uri, fetcher)
        reads.set(uri, read)
        const result = await read
        if (result) {
          const object = result['cached'] ? uri : result['object']
          await persist({ ...job.activity, object }, job.sourceRelay ?? undefined)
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
