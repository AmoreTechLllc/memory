import Elysia, { t } from 'elysia'
import { signedIn } from './elysiaCompat'
import { fetchLinkPreview } from '../services/LinkPreviewService'
import { pageAuthorsFor } from '../services/pageAuthors'
import { sentFollowRequest } from '../services/AccountProfiles'
import { resolveFollowedAuthorIds } from './atBridge'
import setupPlugin from './setup'

const RELATIONSHIPS = { followed: (user: any) => resolveFollowedAuthorIds(user), requested: sentFollowRequest }

const linkPreviewPlugin = new Elysia({ name: 'link-preview' })
  .use(setupPlugin)
  .get(
    '/link-preview',
    async ({ query, set, user }: any) => {
      try {
        const { authors, ...preview } = await fetchLinkPreview(query.url)
        if (!authors?.length) return preview
        return { ...preview, authors: await pageAuthorsFor(authors, user, RELATIONSHIPS) }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to fetch link preview'
        const responseStatus = /url|http\(s\)|private|local|numeric|safe browsing|credentials|dns|redirect|too many/i.test(message)
          ? 400
          : 502
        set.status = responseStatus
        return message
      }
    },
    {
      query: t.Object({
        url: t.String({ minLength: 8, maxLength: 4096 })
      }),
      response: {
        200: t.Object({
          url: t.String(),
          title: t.String(),
          description: t.Optional(t.String()),
          image: t.Optional(t.String()),
          domain: t.String(),
          authorName: t.Optional(t.String()),
          authorUrl: t.Optional(t.String()),
          player: t.Optional(t.Object({
            site: t.Union([t.Literal('pixelfed'), t.Literal('loops')]),
            url: t.String(),
            width: t.Optional(t.Number()),
            height: t.Optional(t.Number()),
          })),
          authors: t.Optional(t.Array(t.Object({
            id: t.String(),
            ids: t.Array(t.String()),
            handle: t.String(),
            name: t.String(),
            avatarUrl: t.Union([t.String(), t.Null()]),
            locked: t.Boolean(),
            isSelf: t.Boolean(),
            following: t.Boolean(),
            requested: t.Boolean(),
          }))),
        }),
        400: t.String(),
        502: t.String(),
      },
      detail: { description: 'Fetches Open Graph metadata for a URL to power link previews. `authors` are the accounts the page names '
          + '(fediverse:creator, site.standard.document, its ActivityPub article or its site\'s Standard.site publication) and that '
          + 'confirm it from their side, with the reader\'s follow of each. `player` is the frame of a Pixelfed post or Loops video whose author allows it' },
      ...signedIn,
    },
  )

export default linkPreviewPlugin
