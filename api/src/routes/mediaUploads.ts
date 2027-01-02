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
import {
  captionsJob, CaptionsError, languageTag, makeCaptions, MAX_CUES, MAX_CUE_SECONDS, MAX_CUE_TEXT, readCaptionsFile, targetOf, webVtt,
} from '../services/captions'
import { localeFromHeaders, translate } from '../i18n'
import {
  buildPrivateMediaSlug,
  chooseMediaType,
  cleanupExpiredMediaAttachments,
  createUploadingMediaAttachment,
  deleteOwnedUnattachedMediaAttachment,
  describeUpload,
  getOwnedMediaAttachment,
  isMediaAttachmentId,
  markMediaAttachmentFailed,
  markMediaAttachmentUploaded,
  normalizeMediaType,
  savedCaptionsOf,
  saveCaptions,
  sanitizeAltText,
  sniffMediaType,
  toActivityPubMediaAttachment,
  toPublicMediaAttachment,
} from '../services/MediaAttachments'
import { AltTextError, altTextModel, writeAltText } from '../services/altTextWriter'
import { privateMedia } from '../services/privateMedia'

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
  .patch(
    '/media/uploads/:id',
    async ({ params, body, set, user, headers }) => {
      const attachment = isMediaAttachmentId(params.id) ? await describeUpload(user.userId, params.id, sanitizeAltText(body.altText)) : null
      return attachment ? { media: toPublicMediaAttachment(attachment) } : refusal(set, headers)(404, 'media.attachments.notFound')
    },
    {
      body: t.Object({ altText: t.String({ maxLength: MAX_ALT_TEXT_LENGTH }) }),
      detail: { description: 'Changes the description of an upload that no post has yet' },
      ...signedIn,
    }
  )
  .post(
    '/media/uploads/:id/captions/make',
    async ({ params, body, set, user, headers }) => {
      const refuse = refusal(set, headers)
      const attachment = isMediaAttachmentId(params.id) ? await getOwnedMediaAttachment(user.userId, params.id) : null
      if (!attachment?.sourceUrl || !canHaveCaptions(attachment)) return refuse(404, 'media.attachments.notFound')
      try {
        return await makeCaptions(user, attachment.sourceUrl, languageTag(body.language))
      } catch (error) {
        return captionsRefusal(refuse, error)
      }
    },
    {
      body: t.Object({ language: t.Optional(t.String({ maxLength: 35 })) }),
      detail: { description: 'Starts captions for a video or voice note, for its author to check. They are kept only once saved' },
      ...signedIn,
    }
  )
  .get(
    '/media/uploads/:id/captions/make/:job',
    async ({ params, set, user, headers }) => {
      const refuse = refusal(set, headers)
      const attachment = isMediaAttachmentId(params.id) ? await getOwnedMediaAttachment(user.userId, params.id) : null
      if (!attachment) return refuse(404, 'media.attachments.notFound')
      try {
        return await captionsJob(user, params.job)
      } catch (error) {
        return captionsRefusal(refuse, error)
      }
    },
    {
      params: t.Object({ id: t.String(), job: t.String({ minLength: 1, maxLength: 200, pattern: '^[A-Za-z0-9._-]+$' }) }),
      detail: { description: 'How far the captions are, and the finished WebVTT' },
      ...signedIn,
    }
  )
  .put(
    '/media/uploads/:id/captions',
    async ({ params, body, set, user, headers }) => {
      const refuse = refusal(set, headers)
      const language = languageTag(body.language)
      const vtt = webVtt(body.cues)
      if (!language || !vtt) return refuse(422, 'media.captions.invalid')
      const attachment = isMediaAttachmentId(params.id) ? await getOwnedMediaAttachment(user.userId, params.id) : null
      if (!attachment || !canHaveCaptions(attachment)) return refuse(404, 'media.attachments.notFound')
      const saved = await saveCaptions(user.userId, attachment.id, { language, vtt, ...(body.automatic ? { automatic: true } : {}) })
      return saved ? { language, vtt, automatic: body.automatic === true } : refuse(409, 'media.captions.posted')
    },
    {
      body: t.Object({
        language: t.String({ minLength: 2, maxLength: 35 }),
        automatic: t.Optional(t.Boolean()),
        cues: t.Array(t.Object({
          start: t.Number({ minimum: 0, maximum: MAX_CUE_SECONDS }),
          end: t.Number({ minimum: 0, maximum: MAX_CUE_SECONDS }),
          text: t.String({ maxLength: MAX_CUE_TEXT }),
        }), { minItems: 1, maxItems: MAX_CUES }),
      }),
      detail: { description: 'Keeps the captions as their author left them, for the post that takes this upload' },
      ...signedIn,
    }
  )
  .delete(
    '/media/uploads/:id/captions',
    async ({ params, set, user, headers }) => {
      const saved = isMediaAttachmentId(params.id) ? await saveCaptions(user.userId, params.id, null) : null
      return saved ? { ok: true } : refusal(set, headers)(404, 'media.attachments.notFound')
    },
    { detail: { description: 'Leaves the captions out of the post' }, ...signedIn }
  )
  .get(
    '/media/alt-text',
    async ({ user }) => ({ model: await altTextModel(user) }),
    {
      detail: { description: 'What would write alt text for this account, or null: { name, url, own }. `own` is false when the picture leaves the Pod\'s own servers' },
      ...signedIn,
    }
  )
  .post(
    '/media/alt-text',
    async ({ body, set, user, headers }) => {
      const refuse = refusal(set, headers)
      try {
        return { text: await writeAltText(user, { ...body, language: languageTag(body.language) ?? undefined }) }
      } catch (error) {
        if (!(error instanceof AltTextError)) throw error
        switch (error.reason) {
          case 'off': return refuse(503, 'media.altText.off')
          case 'busy': return refuse(503, 'media.altText.busy')
          case 'too-often': return refuse(429, 'media.altText.tooOften')
          case 'unavailable': return refuse(503, 'media.altText.unavailable')
        }
      }
    },
    {
      body: t.Object({
        kind: t.Union([t.Literal('picture'), t.Literal('gif'), t.Literal('video')]),
        // Small JPEG files: the Pod takes 600 KB each.
        pictures: t.Array(t.String({ minLength: 100, maxLength: 800_010, pattern: '^[A-Za-z0-9+/]+={0,2}$' }), { minItems: 1, maxItems: 4 }),
        language: t.Optional(t.String({ maxLength: 35 })),
      }),
      detail: { description: 'A first version of the alt text of a picture, or of a video by up to four of its moments, for its author to check. Nothing is kept' },
      ...signedIn,
    }
  )
  .get(
    '/media/captions/:token',
    async ({ params, set, headers }) => {
      const target = targetOf(params.token)
      const vtt = !target ? null : 'file' in target ? await readCaptionsFile(target.file) : await savedCaptionsOf(target.upload)
      if (!vtt) return refusal(set, headers)(404, 'media.captions.notFound')
      return new Response(vtt, {
        headers: { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' },
      })
    },
    {
      params: t.Object({ token: t.String({ minLength: 34, maxLength: 4_100 }) }),
      // As open as the media itself: whoever was shown the post has the link, and nobody can make one.
      detail: { description: 'The captions of a video or a sound in a post, by the link that came with the post' },
    }
  )
  .get(
    '/media/private/:token',
    async ({ params, set, headers, request }) =>
      await privateMedia(params.token, headers.range, request.signal) ?? refusal(set, headers)(404, 'media.attachments.notFound'),
    {
      params: t.Object({ token: t.String({ minLength: 70, maxLength: 80 }) }),
      // As the captions: whoever was shown the post has the link, for a day or two, and nobody can make one.
      detail: { description: 'A picture, video or sound of a post that is not public, by the link that came with the post' },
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

type Refuse = (status: number, message: Parameters<typeof translate>[1]) => { error: string }

const refusal = (set: { status?: number | string }, headers: Record<string, string | undefined>): Refuse => (status, message) => {
  set.status = status
  return { error: translate(localeFromHeaders(headers), message) }
}

/** GIFs have no sound, and one from Klipy stays there. */
const canHaveCaptions = (row: { kind: string, state: string }) =>
  (row.kind === 'video' || row.kind === 'audio') && ['uploaded', 'processing', 'ready'].includes(row.state)

function captionsRefusal(refuse: Refuse, error: unknown): { error: string } {
  if (!(error instanceof CaptionsError)) throw error
  switch (error.reason) {
    case 'no-sound': return refuse(422, 'media.captions.noSound')
    case 'too-long': return refuse(422, 'media.captions.tooLong')
    case 'unusable': return refuse(422, 'media.captions.unusable')
    case 'busy': return refuse(503, 'media.captions.busy')
    case 'too-often': return refuse(429, 'media.captions.tooOften')
    case 'gone': return refuse(404, 'media.captions.gone')
    case 'unavailable': return refuse(503, 'media.captions.unavailable')
  }
}

function getUpstreamStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const response = (error as { response?: { status?: unknown } }).response
  return typeof response?.status === 'number' ? response.status : null
}

export default mediaUploadsPlugin
