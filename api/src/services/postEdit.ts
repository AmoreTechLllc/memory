import type User from '../decorater/User'
import { buildOutboxPost, type MemoryPostType, type PostMention } from '../postPayload'
import type { TextFormat, TextLink } from '../utils/noteHtml'

/**
 * Editing a post that Memory published on the user's Pod.
 *
 * The Pod stores an Update from the outbox by replacing the whole object, so
 * the Update has to carry the post as stored, with only the edited fields
 * changed. Everything else (id, published, audience, attachments, mentions,
 * reply target, collections) stays as the Pod has it. The Pod itself sets
 * `updated`, keeps `published` and records the earlier version in the post's
 * edit history, so Memory sends neither.
 */

type JsonRecord = Record<string, unknown>

export interface PostEditInput {
  content: string
  hashtags?: string[] | null
  name?: string | null
  summary?: string | null
  sensitive?: boolean | null
  /** The language of the new text. */
  language?: string | null
  /** The accounts the new text mentions: each is linked, told, and added to who the post reaches. */
  mentions?: readonly PostMention[]
  formats?: readonly TextFormat[]
  /** Words of the earlier text that lead somewhere and are still there. */
  links?: readonly TextLink[]
}

export class PostEditError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly translationKey: string, message: string) {
    super(message)
  }
}

/** Fields Memory rewrites on an edit. Any of them missing from the new text is removed. */
const REWRITTEN_FIELDS = ['content', 'contentMap', 'source', 'htmlMfm', 'name', 'summary', 'sensitive'] as const
/** Other spellings of rewritten fields a stored object may carry (compacted with another context). */
const REWRITTEN_ALIASES = ['as:sensitive', `https://www.w3.org/ns/activitystreams#sensitive`]

/** Fields the Pod manages itself and Memory never sends back. */
const POD_MANAGED_FIELDS = ['updated', 'apods:editHistory', 'editHistory', 'http://activitypods.org/ns/core#editHistory']

const AS = 'https://www.w3.org/ns/activitystreams#'

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const record = value as JsonRecord
    const id = record.id ?? record['@id']
    return typeof id === 'string' ? id : null
  }
  return null
}

function typesOf(value: unknown): string[] {
  if (!value || typeof value !== 'object') return []
  const record = value as JsonRecord
  return asArray(record.type ?? record['@type'])
    .filter((type): type is string => typeof type === 'string')
    .map(type => type.replace(AS, '').replace(/^as:/, ''))
}

function isHashtag(tag: unknown): boolean {
  return typesOf(tag).includes('Hashtag')
}

/** The kind of post the stored object is, or null for anything Memory does not edit. */
export function editablePostType(stored: JsonRecord): MemoryPostType | null {
  const types = typesOf(stored)
  if (types.includes('Note')) return 'note'
  if (types.includes('Article')) return 'article'
  return null
}

/**
 * Checks that the stored object is the user's own Note or Article at the
 * expected URI, so an edit can never touch someone else's post.
 */
export function assertEditable(user: User, objectUri: string, stored: JsonRecord): MemoryPostType {
  if (idOf(stored) !== objectUri) {
    throw new PostEditError(409, 'posts.editFailed', 'The Pod returned a different object than the post')
  }
  const webId = user.getWebId()
  const authors = asArray(stored.attributedTo ?? stored['as:attributedTo']).map(idOf)
  if (!authors.includes(webId)) {
    throw new PostEditError(403, 'posts.editForbidden', 'The post is not attributed to this user')
  }
  const postType = editablePostType(stored)
  if (!postType) {
    throw new PostEditError(400, 'posts.editUnsupported', 'Only notes and articles can be edited')
  }
  return postType
}

/** The stored context with the rendered one's extra term definitions added, each once. */
function mergeContexts(stored: unknown, rendered: unknown): unknown {
  if (stored === undefined) return rendered
  const extras = asArray(rendered).filter(entry => entry && typeof entry === 'object')
  if (extras.length === 0) return stored
  const merged = asArray(stored)
  const has = (entry: unknown) => merged.some(existing => JSON.stringify(existing) === JSON.stringify(entry))
  for (const extra of extras) if (!has(extra)) merged.push(extra)
  if (!merged.some(entry => typeof entry === 'string')) merged.unshift('https://www.w3.org/ns/activitystreams')
  return merged
}

/** Builds the Update activity for an edit of the stored post. */
export function buildPostEditUpdate(user: User, stored: JsonRecord, edit: PostEditInput, postType: MemoryPostType) {
  const audience = [...asArray(stored.to), ...asArray(stored.cc)]
  const isPublic = audience.some(entry => {
    const id = idOf(entry)
    return id === `${AS}Public` || id === 'as:Public' || id === 'Public'
  })

  // The new text, rendered exactly as a new post with it would be.
  const rendered = buildOutboxPost({
    user,
    content: edit.content,
    hashtags: edit.hashtags,
    isPublic,
    postType,
    name: edit.name,
    summary: edit.summary,
    sensitive: edit.sensitive,
    language: edit.language,
    mentions: edit.mentions,
    formats: edit.formats,
    links: edit.links,
    attachments: null,
  }) as unknown as JsonRecord

  const object: JsonRecord = { ...stored }
  for (const field of [...REWRITTEN_FIELDS, ...REWRITTEN_ALIASES, ...POD_MANAGED_FIELDS]) delete object[field]
  for (const field of REWRITTEN_FIELDS) {
    if (rendered[field] !== undefined) object[field] = rendered[field]
  }

  // Hashtags follow the new text; mentions and any other tags stay as stored, and new mentions are added.
  const hrefOf = (tag: unknown) => idOf((tag as JsonRecord | null)?.href)
  const keptTags = asArray(stored.tag).filter(tag => !isHashtag(tag))
  const kept = new Set(keptTags.map(hrefOf))
  const newTags = asArray(rendered.tag).filter(tag => isHashtag(tag) || !kept.has(hrefOf(tag)))
  const tags = [...keptTags, ...newTags]
  if (tags.length > 0) object.tag = tags
  else delete object.tag

  // The stored context stays, with the terms the new text needs (MFM, sensitive) added to it.
  object['@context'] = mergeContexts(object['@context'], rendered['@context'])

  const webId = user.getWebId()
  const reached = new Set(audience.map(idOf))
  const newPeople = (edit.mentions ?? []).flatMap(({ uri }) => uri && uri !== webId && !reached.has(uri) ? [uri] : [])
  if (newPeople.length > 0) object.cc = [...asArray(stored.cc), ...new Set(newPeople)]
  return {
    '@context': object['@context'],
    type: 'Update',
    actor: webId,
    object,
    ...(object.to !== undefined ? { to: object.to } : {}),
    ...(object.cc !== undefined ? { cc: object.cc } : {}),
  }
}
