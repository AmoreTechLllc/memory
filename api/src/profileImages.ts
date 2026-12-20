/**
 * Profile photo (`icon`) and header (`image`) for the account's actor.
 *
 * The file goes into the account's own Pod, in the same file container the Pod provider's own profile page
 * uploads to; the actor is public, so the picture is too, and the Pod's media pipeline processes the file
 * from its LDP event as it does any other upload. Memory keeps no copy.
 */

export const PROFILE_IMAGE_KINDS = ['icon', 'image'] as const
export type ProfileImageKind = (typeof PROFILE_IMAGE_KINDS)[number]

export const PROFILE_IMAGE_MEDIA_TYPES = /^image\/(avif|gif|jpeg|png|webp)$/
export const DEFAULT_MAX_PROFILE_IMAGE_BYTES = 10 * 1024 * 1024

export function isProfileImageKind(value: unknown): value is ProfileImageKind {
  return typeof value === 'string' && (PROFILE_IMAGE_KINDS as readonly string[]).includes(value)
}

export function parseProfileImageLimit(value: string | undefined): number {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PROFILE_IMAGE_BYTES
}

/** The ActivityStreams Image for the actor, as the provider's own profile page writes it. */
export function profileImageObject(url: string, mediaType: string) {
  return { type: 'Image', mediaType, url }
}

/** The actor with only the one picture replaced; every other field is kept as the Pod has it. */
export function withProfileImage(actor: Record<string, unknown>, kind: ProfileImageKind, url: string, mediaType: string) {
  return { ...actor, [kind]: profileImageObject(url, mediaType) }
}
