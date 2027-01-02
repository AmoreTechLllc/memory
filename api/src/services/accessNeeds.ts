import { createHash } from 'node:crypto'

/**
 * What Memory asks for on a user's Pod when they register it.
 *
 * ActivityPods only lets a registered app post to the outbox when it holds the
 * apods:PostOutbox special right, and only for object types it has write access
 * to through an access need (a shape tree plus access modes). Memory reads the
 * inbox and outbox, posts notes and long-form articles, and uploads media, so
 * it needs those. This mirrors the upstream Mastopod app, plus write access to
 * articles, which Memory can publish.
 *
 * The Pod hands an app only the types it may read when it reads other servers through the Pod's proxy, so Memory
 * also asks to read audio posts (Funkwhale and the like), which it shows in feeds and threads. Reading only.
 */

export type AccessNeedSpec = {
  slug: string
  shapeTree: string
  accessModes: Array<'acl:Read' | 'acl:Write'>
}

export const MEMORY_ACCESS_NEEDS: readonly AccessNeedSpec[] = [
  { slug: 'notes', shapeTree: 'shapetrees/as/Note', accessModes: ['acl:Read', 'acl:Write'] },
  { slug: 'articles', shapeTree: 'shapetrees/as/Article', accessModes: ['acl:Read', 'acl:Write'] },
  { slug: 'videos', shapeTree: 'shapetrees/as/Video', accessModes: ['acl:Read'] },
  { slug: 'audio', shapeTree: 'shapetrees/as/Audio', accessModes: ['acl:Read'] },
  { slug: 'events', shapeTree: 'shapetrees/as/Event', accessModes: ['acl:Read'] },
  { slug: 'profiles', shapeTree: 'shapetrees/as/Profile', accessModes: ['acl:Read'] },
  { slug: 'files', shapeTree: 'shapetrees/File', accessModes: ['acl:Read', 'acl:Write'] },
]

// Moderation works both ways, as it does for a Mastodon client: Memory reads the account's moderation and acts on it.
// apods:WriteModeration: the account's filters, mutes, blocks, preferences and trusted moderation sources, which
// Memory applies to every feed and which onboarding's safety choices write. It includes reading them.
// apods:WriteBlocks / apods:WriteMutes: a block or mute made in Memory is the owner's own, on every protocol, as if
// made in the Pod's Settings, and Memory can remove one (an unblock or unmute), whichever app made it.
// apods:Follow: follow and unfollow people, and answer follow requests, as the owner.
// apods:Interact: like, boost and react to posts as the owner, and take those back. Both are apart from
// apods:PostOutbox, which is posting, so the owner sees and grants each on its own.
// apods:UpdateWebId: the account's public profile. The Pod refuses every change to it without this right: the name,
// bio, photo, banner, sites that may credit the account, and whether its posts can be found.
export const MEMORY_SPECIAL_RIGHTS = [
  'apods:ReadInbox',
  'apods:ReadOutbox',
  'apods:PostOutbox',
  'apods:Follow',
  'apods:Interact',
  'apods:WriteModeration',
  'apods:WriteBlocks',
  'apods:WriteMutes',
  'apods:UpdateWebId',
] as const

export function getShapeRepositoryUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.SHAPE_REPOSITORY_URL || 'https://shapes.activitypods.org').trim().replace(/\/$/, '')
}

export function findAccessNeed(slug: string): AccessNeedSpec | undefined {
  return MEMORY_ACCESS_NEEDS.find(need => need.slug === slug)
}

/**
 * Bump when the way these documents are written changes (their JSON-LD
 * context, for instance), so Pods holding the old copies fetch new ones.
 */
export const ACCESS_NEEDS_DOCUMENT_REVISION = 2

/**
 * Pods keep the copy of an access need group or access need they fetched at
 * registration and never fetch the same URI again, so a changed set must get
 * new URIs. The version is a hash of the whole set: any change makes new URIs,
 * and the unchanged set keeps its URIs from one deploy to the next.
 */
export const ACCESS_NEEDS_VERSION = createHash('sha256')
  .update(JSON.stringify({ revision: ACCESS_NEEDS_DOCUMENT_REVISION, needs: MEMORY_ACCESS_NEEDS, rights: MEMORY_SPECIAL_RIGHTS }))
  .digest('hex')
  .slice(0, 12)
