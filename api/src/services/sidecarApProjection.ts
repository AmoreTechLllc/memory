/**
 * Versioned public-feed projection emitted by the federation sidecar.
 * This is not an ActivityPub inbox: it must only be consumed after the
 * existing bridge authentication succeeds. No network hydration belongs here.
 */
type Doc = Record<string, unknown>
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
const SCHEMA = 'memory.ap.v1'

function document(value: unknown): Doc | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Doc : null
}
function uri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 3072) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch { return false }
}
function optionalDate(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)))
}
type Base = { actor: string; subject: string }
export type SidecarProjection = Base & (
  | { kind: 'Create' | 'Update'; post: Doc }
  | { kind: 'Delete' }
  | { kind: 'Withdraw'; published?: string; updated?: string }
  | { kind: 'Announce'; activityId: string; published?: string }
)

export function hasProjectionSchema(value: unknown): boolean {
  const doc = document(value)
  return doc !== null && Object.prototype.hasOwnProperty.call(doc, 'schema')
}

export function parseSidecarProjection(value: unknown): SidecarProjection | null {
  const doc = document(value)
  if (!doc || doc.schema !== SCHEMA || !uri(doc.actor) || !uri(doc.subject)) return null
  const actor = doc.actor
  const subject = doc.subject
  const base = { actor, subject }
  if (doc.kind === 'Announce') {
    if (!uri(doc.activityId) || !optionalDate(doc.published)) return null
    return { ...base, kind: 'Announce', activityId: doc.activityId, published: doc.published }
  }
  if (new URL(actor).origin !== new URL(subject).origin) return null
  if (doc.kind === 'Delete') {
    return doc.post === undefined ? { ...base, kind: 'Delete' } : null
  }
  if (doc.kind === 'Withdraw') {
    if (doc.post !== undefined || !optionalDate(doc.updated) || !optionalDate(doc.published)) return null
    return { ...base, kind: 'Withdraw', updated: doc.updated, published: doc.published }
  }
  if (doc.kind !== 'Create' && doc.kind !== 'Update') return null
  const post = document(doc.post)
  if (!post || post.id !== subject || post.attributedTo !== actor ||
    !Array.isArray(post.to) || post.to.length !== 1 || post.to[0] !== PUBLIC ||
    post.cc !== undefined || post.bto !== undefined || post.bcc !== undefined ||
    typeof post.type !== 'string' || !['Note', 'Article', 'Page'].includes(post.type)) return null
  return { ...base, kind: doc.kind, post }
}
