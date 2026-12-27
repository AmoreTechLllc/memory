import Elysia, { t } from 'elysia'
import { signedIn } from './elysiaCompat'
import setupPlugin from './setup'
import { stripLocationInFile } from '../services/stripLocation'
import { UnreadableUploadError, UploadTooLargeError, withSpooledUpload } from '../services/spoolUpload'
import { maxUploadBytes } from '../services/uploadLimits'
import { SUPPORTED_ATTACHMENT_MEDIA_TYPES } from '../utils/mediaTypes'
import { convertHeicToJpeg } from '../services/heic'
import { findVideoProblem } from '../services/videoLimits'
import ActivityPod from '../services/ActivityPod'
import { attachKlipyGif } from '../services/klipy'
import { MAX_ALT_TEXT_LENGTH } from '../services/altText'
import { localeFromHeaders, translate } from '../i18n'
import {
  buildPrivateMediaSlug,
  chooseMediaType,
  cleanupExpiredMediaAttachments,
  createUploadingMediaAttachment,
  deleteOwnedUnattachedMediaAttachment,
  getOwnedMediaAttachment,
  isMediaAttachmentId,
  markMediaAttachmentFailed,
  markMediaAttachmentUploaded,
  normalizeMediaType,
  sanitizeAltText,
  sniffMediaType,
  toActivityPubMediaAttachment,
  toPublicMediaAttachment,
} from '../services/MediaAttachments'

/** Enough of a file's start to tell its type. */
const SNIFF_BYTES = 64

const mediaUploadsPlugin = new Elysia({ name: 'media-uploads' })
  .use(setupPlugin)
  .post(
    '/media/uploads',
    async ({ request, set, user, headers }) => {
      const locale = localeFromHeaders(headers)
      const contentType = request.headers.get('content-type') || ''
      if (!contentType.toLowerCase().includes('multipart/form-data')) {
        set.status = 415
        return { error: translate(locale, 'media.upload.multipartRequired') }
      }

      if (!user?.token) {
        set.status = 401
        return { error: translate(locale, 'common.mustBeSignedIn') }
      }

      const refuse = (status: number, message: Parameters<typeof translate>[1]) => {
        set.status = status
        return { error: translate(locale, message) }
      }

      try {
        return await withSpooledUpload(request, maxUploadBytes(), async ({ file: received, altText }) => {
          let file = received
          if (!file) return refuse(400, 'media.upload.fileRequired')
          if (file.size <= 0) return refuse(413, 'media.upload.tooLarge')

          const head = new Uint8Array(await Bun.file(file.path).slice(0, SNIFF_BYTES).arrayBuffer())
          let mediaType = chooseMediaType(normalizeMediaType(file.type), sniffMediaType(head))
          if (mediaType === 'image/heic') {
            if (file.size > maxUploadBytes(mediaType)) return refuse(413, 'media.upload.tooLarge')
            const path = `${file.path}.jpg`
            try {
              await convertHeicToJpeg(file.path, path)
            } catch (error) {
              console.error('[mediaUploads] could not read a HEIC photo:', error)
              return refuse(415, 'media.upload.unsupportedType')
            }
            mediaType = 'image/jpeg'
            file = { ...file, path, size: Bun.file(path).size }
          }
          if (!mediaType || !SUPPORTED_ATTACHMENT_MEDIA_TYPES.test(mediaType)) {
            return refuse(415, 'media.upload.unsupportedType')
          }
          if (file.size > maxUploadBytes(mediaType)) return refuse(413, 'media.upload.tooLarge')
          if (mediaType.startsWith('video/')) {
            const problem = await findVideoProblem(file.path)
            if (problem === 'dimensions') return refuse(422, 'media.upload.videoDimensions')
            if (problem === 'frameRate') return refuse(422, 'media.upload.videoFrameRate')
          }

          await cleanupExpiredMediaAttachments(user.userId)

          const attachmentRow = await createUploadingMediaAttachment({
            userId: user.userId,
            mediaType,
            size: file.size,
            originalFilename: file.name,
            altText: sanitizeAltText(altText),
          })

          let uploaded: Awaited<ReturnType<typeof ActivityPod.uploadMedia>>
          try {
            await stripLocationInFile(file.path, mediaType)
            uploaded = await ActivityPod.uploadMedia(user, Bun.file(file.path, { type: mediaType }), buildPrivateMediaSlug(mediaType))
          } catch (error) {
            const upstreamStatus = getUpstreamStatus(error)
            console.error('[mediaUploads] ActivityPods media upload failed:', error)
            await markMediaAttachmentFailed(attachmentRow.id, 'POD_UPLOAD_FAILED', 'Could not upload media to the user pod')
            return refuse(upstreamStatus === 401 || upstreamStatus === 403 ? 401 : 502, 'media.upload.failed')
          }

          const updatedAttachment = await markMediaAttachmentUploaded(attachmentRow.id, uploaded.url)
          const media = toPublicMediaAttachment(updatedAttachment)

          return {
            id: updatedAttachment.id,
            state: updatedAttachment.state,
            url: uploaded.url,
            mediaType: uploaded.mediaType,
            size: uploaded.size,
            media,
            attachment: {
              id: updatedAttachment.id,
              ...toActivityPubMediaAttachment(updatedAttachment),
              previewUrl: media.previewUrl || uploaded.url,
              state: updatedAttachment.state,
            },
          }
        })
      } catch (error) {
        if (error instanceof UploadTooLargeError) return refuse(413, 'media.upload.tooLarge')
        if (error instanceof UnreadableUploadError) return refuse(400, 'media.upload.invalidBody')
        throw error
      }
    },
    {
      // The handler reads the body itself, straight to disk; Elysia would hold all of it in memory.
      type: 'none',
      detail: { description: 'Uploads image, video or audio media into the signed-in user pod' },
      ...signedIn,
    }
  )
  .post(
    '/media/gifs',
    async ({ body, set, user, headers }) => {
      await cleanupExpiredMediaAttachments(user.userId)
      const attachment = await attachKlipyGif(user.userId, body)
      if (!attachment) {
        set.status = 422
        return { error: translate(localeFromHeaders(headers), 'media.upload.unsupportedType') }
      }
      return { id: attachment.id, media: toPublicMediaAttachment(attachment) }
    },
    {
      body: t.Object({
        url: t.String({ minLength: 1, maxLength: 2_048 }),
        still: t.Optional(t.String({ minLength: 1, maxLength: 2_048 })),
        alt: t.Optional(t.String({ maxLength: MAX_ALT_TEXT_LENGTH })),
        width: t.Optional(t.Integer({ minimum: 1, maximum: 10_000 })),
        height: t.Optional(t.Integer({ minimum: 1, maximum: 10_000 })),
      }),
      detail: { description: 'Attaches a GIF from Klipy by its address, for a post. The file stays on Klipy' },
      ...signedIn,
    }
  )
  .get(
    '/media/uploads/:id',
    async ({ params, set, user, headers }) => {
      const locale = localeFromHeaders(headers)
      if (!isMediaAttachmentId(params.id)) {
        set.status = 400
        return { error: translate(locale, 'media.attachments.invalid') }
      }
      await cleanupExpiredMediaAttachments(user.userId)
      const attachment = await getOwnedMediaAttachment(user.userId, params.id)
      if (!attachment) {
        set.status = 404
        return { error: translate(locale, 'media.attachments.notFound') }
      }
      return { media: toPublicMediaAttachment(attachment) }
    },
    {
      detail: { description: 'Returns upload lifecycle state for a media attachment' },
      ...signedIn,
    }
  )
  .delete(
    '/media/uploads/:id',
    async ({ params, set, user, headers }) => {
      const locale = localeFromHeaders(headers)
      if (!isMediaAttachmentId(params.id)) {
        set.status = 400
        return { error: translate(locale, 'media.attachments.invalid') }
      }
      const attachment = await deleteOwnedUnattachedMediaAttachment(user.userId, params.id)
      if (!attachment) {
        set.status = 404
        return { error: translate(locale, 'media.attachments.notFound') }
      }
      return { media: toPublicMediaAttachment(attachment) }
    },
    {
      detail: { description: 'Marks an unattached media upload deleted' },
      ...signedIn,
    }
  )

function getUpstreamStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const response = (error as { response?: { status?: unknown } }).response
  return typeof response?.status === 'number' ? response.status : null
}

export default mediaUploadsPlugin
