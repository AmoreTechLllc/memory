import ActivityPod from './ActivityPod'
import { buildPrivateMediaSlug, chooseMediaType, normalizeMediaType, sniffMediaType } from './MediaAttachments'
import { parseProfileImageLimit } from '../profileImages'

const MAX_IMAGE_BYTES = parseProfileImageLimit(process.env.MEMORY_PROFILE_IMAGE_MAX_BYTES)

/** Why a picture wasn't taken: the status and code to answer with, and the message's key in i18n. */
export type PodImageRefusal = { status: number, code: string, key: string }

/** Takes a multipart upload's `file`, a still image of one of the types, into the account's Pod. */
export async function uploadPodImage({ request, body, user, name, types }: {
  request: Request, body: unknown, user: any, name: string, types: RegExp,
}): Promise<{ url: string, mediaType: string } | PodImageRefusal> {
  if (!(request.headers.get('content-type') || '').toLowerCase().includes('multipart/form-data')) {
    return { status: 415, code: 'MULTIPART_REQUIRED', key: 'media.upload.multipartRequired' }
  }
  // Elysia parses a multipart body itself once a route reads it; the file is its `file` field.
  if (body === undefined || body === null) return { status: 400, code: 'INVALID_BODY', key: 'media.upload.invalidBody' }
  const file: unknown = typeof body === 'object' ? (body as Record<string, unknown>).file : null
  if (!(file instanceof File)) return { status: 400, code: 'FILE_REQUIRED', key: 'profile.imageRequired' }
  if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) return { status: 413, code: 'TOO_LARGE', key: 'profile.imageTooLarge' }

  const bytes = await file.arrayBuffer()
  // The bytes decide the type: only a recognised image is taken, and a declared type has to agree with it,
  // so a file labelled image/png that is really something else (an SVG, HTML) is refused.
  const sniffed = sniffMediaType(new Uint8Array(bytes))
  const mediaType = sniffed ? chooseMediaType(normalizeMediaType(file.type), sniffed) : null
  if (!mediaType || !types.test(mediaType)) return { status: 415, code: 'UNSUPPORTED_TYPE', key: 'profile.imageUnsupported' }

  try {
    return await ActivityPod.uploadMedia(user, new File([bytes], file.name || name, { type: mediaType }), buildPrivateMediaSlug(mediaType))
  } catch (error) {
    console.error('Error while uploading an image to the pod:', error)
    return { status: 502, code: 'POD_UPLOAD_FAILED', key: 'media.upload.failed' }
  }
}
