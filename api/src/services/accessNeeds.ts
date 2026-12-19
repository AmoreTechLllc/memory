/**
 * What Memory asks for on a user's Pod when they register it.
 *
 * ActivityPods only lets a registered app post to the outbox when it holds the
 * apods:PostOutbox special right, and only for object types it has write access
 * to through an access need (a shape tree plus access modes). Memory reads the
 * inbox and outbox, posts notes and long-form articles, and uploads media, so
 * it needs those. This mirrors the upstream Mastopod app, plus write access to
 * articles, which Memory can publish.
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
  { slug: 'events', shapeTree: 'shapetrees/as/Event', accessModes: ['acl:Read'] },
  { slug: 'profiles', shapeTree: 'shapetrees/as/Profile', accessModes: ['acl:Read'] },
  { slug: 'files', shapeTree: 'shapetrees/File', accessModes: ['acl:Read', 'acl:Write'] },
]

export const MEMORY_SPECIAL_RIGHTS = ['apods:ReadInbox', 'apods:ReadOutbox', 'apods:PostOutbox'] as const

export function getShapeRepositoryUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.SHAPE_REPOSITORY_URL || 'https://shapes.activitypods.org').trim().replace(/\/$/, '')
}

export function findAccessNeed(slug: string): AccessNeedSpec | undefined {
  return MEMORY_ACCESS_NEEDS.find(need => need.slug === slug)
}
