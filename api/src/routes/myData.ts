import Elysia, { t } from 'elysia'
import { and, desc, eq, lt, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { posts } from '../db/schema'
import { atRecords } from '../db/atBridgeSchema'
import { apiError } from '../errors'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const PREVIEW_CHARS = 280
const EXPORT_TIMEOUT_MS = 60_000

const pageQuery = t.Object({
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_LIMIT })),
  before: t.Optional(t.Numeric({ minimum: 1, description: 'Return items older than this id (from nextBefore)' })),
})

/** The Pod's username: the last path segment of its WebID (https://provider/alice). */
export function podUsername(webId: string): string | null {
  try {
    const url = new URL(webId)
    const segments = url.pathname.split('/').filter(Boolean)
    return segments.length === 1 ? decodeURIComponent(segments[0]) : null
  } catch {
    return null
  }
}

/** The Pod provider's export address for this WebID: POST <provider>/.account/<username>/export. */
export function podExportUrl(webId: string): string | null {
  const username = podUsername(webId)
  if (!username) return null
  const url = new URL(webId)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  return `${url.origin}/.account/${encodeURIComponent(username)}/export`
}

export function preview(text: string | null | undefined, length = PREVIEW_CHARS): string {
  const value = (text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > length ? `${value.slice(0, length - 1)}…` : value
}

// The signed-in account's own data: what it posted from Memory, its ATProto records, and
// a copy of its whole Pod. Every query is limited to that account.
const myDataPlugin = new Elysia({ name: 'my-data' })
  .use(setupPlugin)
  .get('/me/data/posts', async ({ user, query }: any) => {
    const limit = query.limit ?? DEFAULT_LIMIT
    const rows = await db.select({
      id: posts.id,
      objectUri: posts.objectUri,
      canonicalUrl: posts.canonicalUrl,
      postType: posts.postType,
      name: posts.name,
      summary: posts.summary,
      content: posts.content,
      isPublic: posts.isPublic,
      hashtags: posts.hashtags,
      createdAt: posts.createdAt,
      // Written out in full: drizzle leaves column names unqualified in a one-table select.
      mediaCount: sql<number>`(select count(*)::int from media_attachments m where m.post_id = "posts"."id")`,
    }).from(posts)
      .where(and(eq(posts.authorId, user.userId), query.before ? lt(posts.id, query.before) : undefined))
      .orderBy(desc(posts.id))
      .limit(limit + 1)
    const page = rows.slice(0, limit)
    return {
      items: page.map(({ content, ...row }) => ({ ...row, contentPreview: preview(content) })),
      nextBefore: rows.length > limit ? page[page.length - 1].id : null,
    }
  }, {
    ...signedIn,
    query: pageQuery,
    detail: { description: 'Your own posts, newest first, with a short preview of each.' },
  })
  .get('/me/data/at-records', async ({ user, query }: any) => {
    const limit = query.limit ?? DEFAULT_LIMIT
    const did: string | null = user.atprotoDid
    if (!did) return { did: null, items: [], nextBefore: null }
    const rows = await db.select({
      id: atRecords.id,
      atUri: atRecords.atUri,
      collection: atRecords.collection,
      rkey: atRecords.rkey,
      cid: atRecords.cid,
      record: atRecords.record,
      createdAt: atRecords.createdAt,
      ingestedAt: atRecords.ingestedAt,
    }).from(atRecords)
      .where(and(
        eq(atRecords.authorDid, did),
        eq(atRecords.isActive, true),
        query.collection ? eq(atRecords.collection, query.collection) : undefined,
        query.before ? lt(atRecords.id, query.before) : undefined,
      ))
      .orderBy(desc(atRecords.id))
      .limit(limit + 1)
    const page = rows.slice(0, limit)
    return { did, items: page, nextBefore: rows.length > limit ? page[page.length - 1].id : null }
  }, {
    ...signedIn,
    query: t.Composite([pageQuery, t.Object({ collection: t.Optional(t.String({ maxLength: 512 })) })]),
    detail: { description: "Your ATProto records held by Memory (posts, likes, reposts and others), newest first." },
  })
  .get('/me/data/export', async ({ user, set }: any) => {
    if (!user.token) {
      set.status = 409
      return apiError('CONFLICT', 'Sign in again so Memory can reach your Pod')
    }
    // The Pod provider's own export (management.exportAccount in our ActivityPods fork): everything the Pod
    // holds, its files included, and never private keys or other secrets. It needs the owner's own sign-in,
    // which Memory keeps on the server; the browser never sees it.
    const url = podExportUrl(user.getWebId())
    if (!url) {
      set.status = 409
      return apiError('CONFLICT', 'Memory could not work out where your Pod is')
    }
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}`, Accept: 'application/zip' },
      redirect: 'error',
      signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    }).catch(() => null)
    if (response && (response.status === 401 || response.status === 403)) {
      set.status = 409
      return apiError('CONFLICT', 'Sign in again so Memory can reach your Pod')
    }
    if (!response?.ok || !response.body) {
      set.status = 502
      return apiError('BAD_GATEWAY', 'Your Pod did not return its data')
    }
    const name = podUsername(user.getWebId())?.replace(/[^A-Za-z0-9._-]/g, '_') || 'pod'
    return new Response(response.body, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${name}-pod-export.zip"`,
        'Cache-Control': 'no-store',
      },
    })
  }, {
    ...signedIn,
    detail: { description: "Your whole Pod as the Pod provider's own export (a zip of rdf.nq and your files, no private keys), fetched with your stored Pod sign-in." },
  })

export default myDataPlugin
