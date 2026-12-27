import Elysia, { t } from 'elysia'
import { and, desc, eq, lt, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { posts } from '../db/schema'
import { AtprotoRepoError, listOwnRecords } from '../services/AtprotoRepoReader'
import { podRequest } from '../services/podRequest'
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

/**
 * The Pod provider's export address for this WebID: POST <provider>/.account/<username>/export.
 * Only on the provider the account signed in with: the Pod sign-in is that provider's, so it is never
 * sent to any other origin, whatever the WebID says.
 */
export function podExportUrl(webId: string, providerEndpoint: string): string | null {
  const username = podUsername(webId)
  if (!username) return null
  let url: URL, provider: URL
  try {
    url = new URL(webId)
    provider = new URL(providerEndpoint)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.origin !== provider.origin || url.username || url.password) return null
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
  .get('/me/data/at-records', async ({ user, query, set }: any) => {
    const did: string | null = user.atprotoDid
    if (!did) return { did: null, pds: null, collections: [], collection: null, items: [], cursor: null }
    try {
      // Read from the account's own repository, the origin, not Memory's firehose copy.
      const page = await listOwnRecords(did, { collection: query.collection, cursor: query.cursor, limit: query.limit ?? DEFAULT_LIMIT })
      return { did, ...page }
    } catch (error) {
      set.status = 502
      return apiError('BAD_GATEWAY', error instanceof AtprotoRepoError && error.code === 'NO_PDS'
        ? 'Your DID document does not name a PDS yet'
        : 'Your PDS did not answer')
    }
  }, {
    ...signedIn,
    query: t.Object({
      limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_LIMIT })),
      cursor: t.Optional(t.String({ maxLength: 512, description: 'From the previous page' })),
      collection: t.Optional(t.String({ maxLength: 317, pattern: '^[a-zA-Z][a-zA-Z0-9-]{0,62}(\\.[a-zA-Z0-9-]{1,63}){2,}$' })),
    }),
    detail: { description: "Your ATProto records, read from your own repository on your PDS (describeRepo and listRecords), one collection a page." },
  })
  .get('/me/data/export', async ({ user, set }: any) => {
    if (!user.token) {
      set.status = 409
      return apiError('CONFLICT', 'Sign in again so Memory can reach your Pod')
    }
    // The Pod provider's own export (management.exportAccount in our ActivityPods fork): everything the Pod
    // holds, its files included, and never private keys or other secrets. It needs the owner's own sign-in,
    // which Memory keeps on the server; the browser never sees it.
    const url = podExportUrl(user.getWebId(), user.endpoint)
    if (!url) {
      set.status = 409
      return apiError('CONFLICT', 'Memory could not work out where your Pod is')
    }
    const response = await podRequest(url, {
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
