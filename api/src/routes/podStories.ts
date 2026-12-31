import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { getOwnedMediaAttachment, markMediaAttachmentAttachedToStory } from '../services/MediaAttachments'
import { deleteStory, listPostedStories, pastStories, postStory, STORY_ID, storiesOf, storiesSeen, storyMedia } from '../services/PodStories'
import { APP_CONSENT_REQUIRED, ProviderAccountError } from '../services/ProviderAccount'
import { signedIn } from './elysiaCompat'
import setupPlugin from './setup'

// What the Pod answered that an app can act on; anything else is the provider being unavailable (502).
const KNOWN: Record<number, { code: string, key: string }> = {
  400: { code: 'STORY_INVALID', key: 'stories.invalid' },
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  404: { code: 'STORY_NOT_FOUND', key: 'stories.notFound' },
  409: { code: 'STORY_NOT_POSSIBLE', key: 'stories.noIdentity' },
  422: { code: 'STORY_REFUSED', key: 'stories.refused' },
  429: { code: 'STORY_TOO_MANY', key: 'stories.tooMany' },
  503: { code: 'STORIES_UNAVAILABLE', key: 'stories.unavailable' },
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  if (error instanceof ProviderAccountError && error.type === APP_CONSENT_REQUIRED) {
    set.status = 403
    return apiError(APP_CONSENT_REQUIRED, translate(locale, 'app.rightMissing'))
  }
  const known = error instanceof ProviderAccountError ? KNOWN[error.status] : undefined
  if (!known) console.error(`[stories] ${label} failed`, error instanceof ProviderAccountError ? error.type : error)
  set.status = known ? (error as ProviderAccountError).status : 502
  return known ? apiError(known.code, translate(locale, known.key)) : apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
}

const DATE = t.String({ format: 'date-time', maxLength: 40 })
const STORY = t.Object({ id: t.String({ pattern: STORY_ID.source }) })

/** Stories people post. Elysia reads `/stories/media/…` ahead of `/stories/:id`. */
const podStoriesPlugin = new Elysia({ name: 'pod-stories' })
  .use(setupPlugin)
  .get('/stories', async ({ user, set, headers, query }: any) => {
    try {
      return { data: await listPostedStories(user, query.people) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'list')
    }
  }, {
    ...signedIn,
    query: t.Object({ people: t.Optional(t.Union([t.Literal('close'), t.Literal('following')])) }),
    detail: { description: 'Stories that are up now, the account\'s own and those of people it follows: with people=close, the default, those whose bell it turned on or whom it interacts with most; with people=following, all of them. { own: [story], people: [{ uri, person, unseen, items: [story and unseen] }] }, newest person first, each person\'s oldest story first. They can come from other apps and servers too; uri is the person\'s address, or their DID when they are known only on ATProto. A story is { id, type: image | video, url, alt, text, warning, seconds, width, height, createdAt, expiresAt }; url is a full address, or a path on this API. text is what the picture says and what can be tapped in it; it is drawn on the picture already. Posts from people whose bell is on come from GET /activity/stories, anyone else\'s stories from GET /stories/account. 503 STORIES_UNAVAILABLE: the Pod provider has none.' },
  })
  .post('/stories', async ({ user, set, headers, body }: any) => {
    const locale = localeFromHeaders(headers)
    try {
      const upload = await getOwnedMediaAttachment(user.userId, body.mediaAttachmentId)
      if (!upload?.sourceUrl || upload.postId !== null || !['uploaded', 'processing', 'ready'].includes(upload.state) || !['image', 'video'].includes(upload.kind)) {
        set.status = 404
        return apiError('STORY_FILE_NOT_FOUND', translate(locale, 'media.attachments.notFound'))
      }
      const { uri, story } = await postStory(user, {
        media: upload.sourceUrl,
        type: upload.kind as 'image' | 'video',
        alt: body.alt,
        ...(body.text ? { text: body.text } : {}),
        ...(body.warning ? { warning: body.warning } : {}),
        ...(upload.kind === 'video' ? { seconds: body.seconds, width: body.width, height: body.height } : {}),
      })
      // The story is up whatever becomes of this note, which only keeps the upload out of posts.
      await markMediaAttachmentAttachedToStory(user.userId, upload.id, uri, new Date(story.expiresAt))
        .catch(error => console.error('[stories] could not note the upload of a story', error))
      set.status = 201
      return { data: story }
    } catch (error) {
      return failWith(set, locale, error, 'post')
    }
  }, {
    ...signedIn,
    body: t.Object({
      mediaAttachmentId: t.String({ format: 'uuid' }),
      alt: t.String({ minLength: 1, maxLength: 2_000 }),
      text: t.Optional(t.String({ maxLength: 1_000 })),
      warning: t.Optional(t.Union([t.Literal('nudity'), t.Literal('sexual'), t.Literal('graphic-media')])),
      seconds: t.Optional(t.Number({ exclusiveMinimum: 0, maximum: 60 })),
      width: t.Optional(t.Integer({ minimum: 1, maximum: 10_000 })),
      height: t.Optional(t.Integer({ minimum: 1, maximum: 10_000 })),
    }),
    detail: { description: 'Posts a story on both networks for 24 hours, from an upload (POST /media/uploads). A picture must be a JPEG of 1080 by 1920 under 1 MB with any words already drawn on it; a video, up to 60 seconds, needs seconds, width and height. The answer is the story, 201. Safe to repeat with the same upload. 422 STORY_REFUSED: it has a word or hashtag the server doesn\'t allow, or a file it can\'t use.' },
  })
  .post('/stories/seen', async ({ user, set, headers, body }: any) => {
    try {
      await storiesSeen(user, body.author, body.to)
      return { data: { seen: true } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'seen')
    }
  }, {
    ...signedIn,
    body: t.Object({ author: t.String({ minLength: 1, maxLength: 2_048 }), to: DATE }),
    detail: { description: 'Marks a person\'s stories seen up to the one posted at `to`, on every device of the account. Nobody else is told.' },
  })
  .get('/stories/account', async ({ user, set, headers, query }: any) => {
    const who = { ...(query.uri ? { uri: query.uri } : {}), ...(query.did ? { did: query.did } : {}) }
    try {
      return { data: await storiesOf(user, who) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'account')
    }
  }, {
    ...signedIn,
    query: t.Object({ uri: t.Optional(t.String({ minLength: 1, maxLength: 2_048 })), did: t.Optional(t.String({ minLength: 1, maxLength: 512 })) }),
    detail: { description: 'One person\'s stories that are up now, for their profile: { uri, unseen, items: [story and unseen] }, oldest first; uri (or, on ATProto only, their DID) is null and items empty when there are none to show. Give uri, did or both. Pass uri back as author to POST /stories/seen.' },
  })
  .get('/stories/past', async ({ user, set, headers, query }: any) => {
    try {
      return { data: await pastStories(user, query.before) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'past')
    }
  }, {
    ...signedIn,
    query: t.Object({ before: t.Optional(DATE) }),
    detail: { description: 'The account\'s own stories that are over, newest first, which only it can see: { items: [story], next }; pass next back as before.' },
  })
  .get('/stories/media/:token', async ({ params, set, headers, request }: any) => {
    const media = await storyMedia(params.token, headers.range, request.signal)
    if (media) return media
    set.status = 404
    return apiError('STORY_NOT_FOUND', translate(localeFromHeaders(headers), 'stories.notFound'))
  }, {
    params: t.Object({ token: t.String({ minLength: 48, maxLength: 80 }) }),
    // No sign-in: the link itself, which only Memory can make, stands for the account it was given to.
    detail: { description: 'A story\'s picture or video that only the Pod has, by the link that came with the story' },
  })
  .delete('/stories/:id', async ({ user, set, headers, params }: any) => {
    try {
      await deleteStory(user, params.id)
      return { data: { deleted: true } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'delete')
    }
  }, {
    ...signedIn,
    params: STORY,
    detail: { description: 'Takes one of the account\'s stories down on both networks, and deletes its own copy and file for good. Works for past ones too.' },
  })

export default podStoriesPlugin
