import Elysia, { t } from 'elysia'
import { signedInGuard } from './elysiaCompat'
import ActivityPod, { ProfileWriteRefusedError } from '../services/ActivityPod'
import setupPlugin from './setup'
import { applyLocaleHeaders, localeFromHeaders, translate } from '../i18n'
import { podFollowCounts } from '../services/podFollowing'
import { normalizeProfileActorUpdate, ProfileStatusValidationError } from '../profileStatus'
import { attributionDomainsOf, normalizeProfileAuthorAttribution, ProfileAuthorAttributionValidationError } from '../profileAuthorAttribution'
import { normalizeProfileDiscovery, ProfileDiscoveryValidationError } from '../profileDiscovery'
import { profileLanguage, withProfileLanguage } from '../profileLanguage'
import { languageTag, MAX_LANGUAGE_TAG } from '../utils/postLanguage'
import { apiError } from '../errors'
import { getFeaturedHashtags, ProviderAccountError, putFeaturedHashtags } from '../services/ProviderAccount'
import { normalizeHashtag } from '../utils/hashtags'
import { fediHandle, forgetProfile } from '../services/AccountProfiles'
import { actorDetails, MAX_LINKS, ProfileLinkInvalid, withLinks } from '../services/profileLinks'
import { buildPrivateMediaSlug, chooseMediaType, normalizeMediaType, sniffMediaType } from '../services/MediaAttachments'
import { isProfileImageKind, parseProfileImageLimit, PROFILE_IMAGE_MEDIA_TYPES, withProfileImage } from '../profileImages'

const MAX_PROFILE_IMAGE_BYTES = parseProfileImageLimit(process.env.MEMORY_PROFILE_IMAGE_MAX_BYTES)

const PERMISSION_NEEDED_NOTE = '403 PROFILE_PERMISSION_NEEDED while the person has not let Memory change their profile on their Pod.'

/** The person has to allow this on their Pod; `GET /activitypods/notifications/status` gives the page for it. */
function profilePermissionNeeded(set: { status?: number | string }, locale: ReturnType<typeof localeFromHeaders>) {
  set.status = 403
  return apiError('PROFILE_PERMISSION_NEEDED', translate(locale, 'profile.permissionNeeded'))
}

function featuredHashtagsRefusal(set: { status?: number | string }, locale: ReturnType<typeof localeFromHeaders>, error: unknown) {
  const status = error instanceof ProviderAccountError ? error.status : 502
  if (status === 400) {
    set.status = 400
    return apiError('INVALID_HASHTAG', translate(locale, 'featuredHashtags.invalid'))
  }
  if (status === 401) {
    set.status = 401
    return apiError('POD_SESSION_EXPIRED', translate(locale, 'onboarding.podSessionExpired'))
  }
  if (status === 403) {
    set.status = 403
    return apiError('HASHTAGS_ACCESS_REQUIRED', translate(locale, 'followedHashtags.accessRequired'))
  }
  console.error('[profile] featured hashtags failed', error instanceof ProviderAccountError ? error.type : error)
  set.status = 502
  return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
}

const profilePlugin = new Elysia({ name: 'profile' })
  .use(setupPlugin)
  .guard(signedInGuard)
  .get(
    '/profile/counts',
    async ({ set, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      try {
        return await podFollowCounts(user)
      } catch (e) {
        console.error('Error while reading follow counts:', e)
        set.status = 502
        return translate(locale, 'profile.fetchFailed')
      }
    },
    {
      response: {
        200: t.Object({ posts: t.Nullable(t.Number()), followers: t.Nullable(t.Number()), following: t.Nullable(t.Number()) }),
        401: t.String(),
        502: t.String()
      },
      detail: { description: 'Return how many posts the current user has, how many accounts follow them and how many they follow, from their Pod. A number the Pod does not give is null.' }
    }
  )
  .get(
    '/profile',
    async ({ set, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      if (!user?.endpoint || !user?.userName) {
        set.status = 401
        return translate(locale, 'common.mustBeSignedIn')
      }
      try {
        return await ActivityPod.getProfile(user)
      } catch (e) {
        console.error('Error while fetching profile:', e)
        set.status = 502
        return translate(locale, 'profile.fetchFailed')
      }
    },
    {
      response: {
        200: t.Any(),
        401: t.String(),
        502: t.String()
      },
      detail: { description: 'Fetch the authenticated ActivityPub actor profile' }
    }
  )
  .put(
    '/profile',
    async ({ set, body, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      if (!user?.endpoint || !user?.userName) {
        set.status = 401
        return translate(locale, 'common.mustBeSignedIn')
      }
      if (!body.actor || typeof body.actor !== 'object' || Array.isArray(body.actor)) {
        set.status = 400
        return translate(locale, 'profile.actorMustBeObject')
      }

      let currentProfile: Record<string, unknown>
      try {
        currentProfile = await ActivityPod.getProfile(user, { fresh: true })
      } catch (e) {
        console.error('Error while fetching current profile for update:', e)
        set.status = 502
        return translate(locale, 'profile.currentFetchFailed')
      }

      let actor: Record<string, unknown>
      try {
        actor = normalizeProfileActorUpdate(body.actor, {
          actorId: user.getWebId(),
          existingActor: currentProfile
        })
        actor = normalizeProfileDiscovery(actor, {
          existingActor: currentProfile
        })
        actor = normalizeProfileAuthorAttribution(actor, {
          existingActor: currentProfile
        })
      } catch (error) {
        if (
          error instanceof ProfileStatusValidationError ||
          error instanceof ProfileAuthorAttributionValidationError ||
          error instanceof ProfileDiscoveryValidationError
        ) {
          set.status = 400
          return translate(locale, error.translationKey)
        }

        console.error('Error while normalizing profile status:', error)
        set.status = 400
        return translate(locale, 'profile.updateFailed')
      }

      try {
        await ActivityPod.updateProfile(user, actor)
        return await ActivityPod.getProfile(user)
      } catch (e) {
        if (e instanceof ProfileWriteRefusedError) return profilePermissionNeeded(set, locale)
        console.error('Error while updating profile:', e)
        set.status = 502
        return translate(locale, 'profile.updateFailed')
      }
    },
    {
      body: t.Object({
        actor: t.Any()
      }),
      response: {
        200: t.Any(),
        400: t.String(),
        401: t.String(),
        403: t.Any(),
        502: t.String()
      },
      detail: { description: `Update the authenticated ActivityPub actor profile. ${PERMISSION_NEEDED_NOTE}` }
    }
  )
  .get(
    '/profile/attribution-domains',
    async ({ set, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      try {
        const actor = await ActivityPod.getProfile(user, { fresh: true })
        return { data: { handle: fediHandle(actor, user.getWebId()), domains: attributionDomainsOf(actor) } }
      } catch (error) {
        console.error('Error while reading attribution domains:', error)
        set.status = 502
        return apiError('PROFILE_UNAVAILABLE', translate(locale, 'profile.fetchFailed'))
      }
    },
    { detail: { description: 'The sites whose pages may credit this account as their author (`attributionDomains`), and the handle a page names it by' } }
  )
  .put(
    '/profile/attribution-domains',
    async ({ set, body, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      try {
        // The Pod takes a whole profile, so the change is made to what it has now.
        const current = await ActivityPod.getProfile(user, { fresh: true })
        const actor = normalizeProfileAuthorAttribution({ ...current, attributionDomains: body.domains })
        await ActivityPod.updateProfile(user, actor)
        return { data: { handle: fediHandle(actor, user.getWebId()), domains: attributionDomainsOf(actor) } }
      } catch (error) {
        if (error instanceof ProfileAuthorAttributionValidationError) {
          set.status = 400
          return apiError('INVALID_DOMAINS', translate(locale, error.translationKey))
        }
        if (error instanceof ProfileWriteRefusedError) return profilePermissionNeeded(set, locale)
        console.error('Error while saving attribution domains:', error)
        set.status = 502
        return apiError('PROFILE_UPDATE_FAILED', translate(locale, 'profile.updateFailed'))
      }
    },
    {
      body: t.Object({ domains: t.Array(t.String({ maxLength: 2048 }), { maxItems: 50 }) }),
      detail: { description: 'Replaces the sites whose pages may credit this account; the rest of the profile stays as it is. 400 INVALID_DOMAINS. ' + PERMISSION_NEEDED_NOTE }
    }
  )
  .get(
    '/profile/language',
    async ({ set, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      try {
        return { data: { language: profileLanguage(await ActivityPod.getProfile(user)) } }
      } catch (error) {
        console.error('Error while reading the account language:', error)
        set.status = 502
        return apiError('PROFILE_UNAVAILABLE', translate(locale, 'profile.fetchFailed'))
      }
    },
    { detail: { description: 'The language this account uses its Pod and apps in (a BCP 47 tag, or null when none is set), as its Pod has it.' } }
  )
  .put(
    '/profile/language',
    async ({ set, body, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      const language = languageTag(body.language)
      if (!language) {
        set.status = 400
        return apiError('INVALID_LANGUAGE', translate(locale, 'posts.languageInvalid'))
      }
      try {
        // The Pod takes a whole profile, so the change is made to what it has now.
        const current = await ActivityPod.getProfile(user, { fresh: true })
        if (profileLanguage(current) !== language) await ActivityPod.updateProfile(user, withProfileLanguage(current, language))
        return { data: { language } }
      } catch (error) {
        if (error instanceof ProfileWriteRefusedError) return profilePermissionNeeded(set, locale)
        console.error('Error while saving the account language:', error)
        set.status = 502
        return apiError('PROFILE_UPDATE_FAILED', translate(locale, 'profile.updateFailed'))
      }
    },
    {
      body: t.Object({ language: t.String({ minLength: 2, maxLength: MAX_LANGUAGE_TAG }) }),
      detail: { description: 'Sets the language this account uses its Pod and apps in: the Pod\'s pages and mails follow it. The rest of the profile stays. 400 INVALID_LANGUAGE. ' + PERMISSION_NEEDED_NOTE }
    }
  )
  .get(
    '/profile/links',
    async ({ set, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      try {
        return { data: actorDetails(await ActivityPod.getProfile(user)) }
      } catch (error) {
        console.error('Error while reading profile links:', error)
        set.status = 502
        return apiError('PROFILE_UNAVAILABLE', translate(locale, 'profile.fetchFailed'))
      }
    },
    { detail: { description: 'The links and other fields (facts) on this account\'s own profile, as its Pod has them.' } }
  )
  .put(
    '/profile/links',
    async ({ set, body, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      try {
        // The Pod takes a whole profile, so the change is made to what it has now.
        const actor = withLinks(await ActivityPod.getProfile(user, { fresh: true }), body.links)
        await ActivityPod.updateProfile(user, actor)
        forgetProfile(user.getWebId())
        return { data: actorDetails(actor) }
      } catch (error) {
        if (error instanceof ProfileLinkInvalid) {
          set.status = 400
          return apiError('INVALID_LINK', translate(locale, 'profile.linkInvalid'))
        }
        if (error instanceof ProfileWriteRefusedError) return profilePermissionNeeded(set, locale)
        console.error('Error while saving profile links:', error)
        set.status = 502
        return apiError('PROFILE_UPDATE_FAILED', translate(locale, 'profile.updateFailed'))
      }
    },
    {
      body: t.Object({
        links: t.Array(t.Object({ title: t.String({ maxLength: 255 }), url: t.String({ minLength: 1, maxLength: 2048 }) }), { maxItems: MAX_LINKS }),
      }),
      detail: { description: 'Replaces the links on this account\'s profile, in this order; its other fields and the rest of the profile stay. An empty title becomes the site\'s name. 400 INVALID_LINK. ' + PERMISSION_NEEDED_NOTE }
    }
  )
  .get(
    '/profile/featured-hashtags',
    async ({ set, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      try {
        return { data: { hashtags: await getFeaturedHashtags(user) } }
      } catch (error) {
        return featuredHashtagsRefusal(set, locale, error)
      }
    },
    { detail: { description: 'The hashtags this account shows on its profile, in its order and spelling, without the #. 403 HASHTAGS_ACCESS_REQUIRED.' } }
  )
  .put(
    '/profile/featured-hashtags',
    async ({ set, body, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      try {
        if (!body.hashtags.every((tag: string) => normalizeHashtag(tag))) throw new ProviderAccountError(400, 'INVALID_HASHTAG')
        return { data: { hashtags: await putFeaturedHashtags(user, body.hashtags) } }
      } catch (error) {
        return featuredHashtagsRefusal(set, locale, error)
      }
    },
    {
      body: t.Object({ hashtags: t.Array(t.String({ minLength: 1, maxLength: 65 }), { maxItems: 10 }) }),
      detail: { description: 'Replaces the hashtags this account shows on its profile, in this order. The Pod tells other servers. 400 INVALID_HASHTAG, 403 HASHTAGS_ACCESS_REQUIRED.' }
    }
  )
  .post(
    '/profile/images/:kind',
    async ({ params, request, body, set, user, headers }: any) => {
      const locale = localeFromHeaders(headers)
      applyLocaleHeaders(set, locale)
      const fail = (status: number, code: string, key: string) => {
        set.status = status
        return apiError(code, translate(locale, key))
      }
      if (!isProfileImageKind(params.kind)) return fail(404, 'NOT_FOUND', 'profile.imageKindUnknown')
      if (!user?.token || !user?.endpoint || !user?.userName) return fail(401, 'UNAUTHORIZED', 'common.mustBeSignedIn')
      if (!(request.headers.get('content-type') || '').toLowerCase().includes('multipart/form-data')) {
        return fail(415, 'MULTIPART_REQUIRED', 'media.upload.multipartRequired')
      }
      // Elysia parses a multipart body itself once a route reads it; the file is its `file` field.
      const file: unknown = body && typeof body === 'object' ? (body as Record<string, unknown>).file : null
      if (body === undefined || body === null) return fail(400, 'INVALID_BODY', 'media.upload.invalidBody')
      if (!(file instanceof File)) return fail(400, 'FILE_REQUIRED', 'profile.imageRequired')
      if (file.size <= 0 || file.size > MAX_PROFILE_IMAGE_BYTES) return fail(413, 'TOO_LARGE', 'profile.imageTooLarge')

      const bytes = await file.arrayBuffer()
      // The bytes decide the type: only a recognised image is taken, and a declared type has to agree with it,
      // so a file labelled image/png that is really something else (an SVG, HTML) is refused.
      const sniffed = sniffMediaType(new Uint8Array(bytes))
      const mediaType = sniffed ? chooseMediaType(normalizeMediaType(file.type), sniffed) : null
      if (!mediaType || !PROFILE_IMAGE_MEDIA_TYPES.test(mediaType)) return fail(415, 'UNSUPPORTED_TYPE', 'profile.imageUnsupported')

      let uploaded: { url: string, mediaType: string }
      try {
        uploaded = await ActivityPod.uploadMedia(user, new File([bytes], file.name || params.kind, { type: mediaType }), buildPrivateMediaSlug(mediaType))
      } catch (error) {
        console.error('Error while uploading a profile image to the pod:', error)
        return fail(502, 'POD_UPLOAD_FAILED', 'media.upload.failed')
      }

      try {
        // The Pod takes a whole profile, so the change is made to what it has now.
        const current = await ActivityPod.getProfile(user, { fresh: true })
        await ActivityPod.updateProfile(user, withProfileImage(current, params.kind, uploaded.url, uploaded.mediaType))
        return await ActivityPod.getProfile(user)
      } catch (error) {
        if (error instanceof ProfileWriteRefusedError) {
          // The profile doesn't point to the picture, so it would stay in the Pod unused.
          await ActivityPod.deleteMedia(user, uploaded.url).catch(() => {
            console.warn('Could not remove an unused profile image from the pod')
          })
          return profilePermissionNeeded(set, locale)
        }
        console.error('Error while setting a profile image:', error)
        return fail(502, 'PROFILE_UPDATE_FAILED', 'profile.updateFailed')
      }
    },
    {
      detail: {
        description: 'Sets the profile photo (`icon`) or header (`image`): the image is uploaded into the account\'s Pod, ' +
          'which processes it through the media pipeline, and the public actor points to it. Multipart field `file`; ' +
          'AVIF, GIF, JPEG, PNG or WebP, up to MEMORY_PROFILE_IMAGE_MAX_BYTES (10 MB). Returns the updated actor. ' + PERMISSION_NEEDED_NOTE
      }
    }
  )

export default profilePlugin
