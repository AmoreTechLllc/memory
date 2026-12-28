/**
 * Durable Streams for apps (https://github.com/durable-streams/durable-streams/blob/main/PROTOCOL.md): the read side
 * of the protocol, for a signed-in account. Any Durable Streams client can read these. services/newPostsStream and
 * services/accountStream say what is in them.
 */
import Elysia, { t } from 'elysia'
import type User from '../decorater/User'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { followedHashtags } from '../services/followedHashtags'
import { headAccountStream, readAccountStream } from '../services/accountStream'
import { StreamReadError, type StreamRequest } from '../services/durableStreams'
import { headNewPosts, readNewPosts, type TimelineOf } from '../services/newPostsStream'
import { withOriginalAccounts } from '../services/bridgedCopies'
import { readThreadTree } from '../services/threadTree'
import { resolveFollowedAuthorIds } from './atBridge'
import { signedIn } from './elysiaCompat'
import setupPlugin from './setup'

/** Live reads open at once per account here (timelines, tabs and devices). */
const MAX_LIVE_PER_ACCOUNT = 16
const liveReads = new Map<number, number>()

/** What a browser app's client has to see of the answer. */
const EXPOSED = 'Stream-Next-Offset, Stream-Cursor, Stream-Up-To-Date, Stream-Closed, ETag, Retry-After'

async function timelineOf(query: Record<string, string | undefined>, user: User): Promise<TimelineOf> {
  const { feed, hashtag, threadUri, authorUri, authorDid } = query
  if ([feed, hashtag, threadUri, authorUri ?? authorDid].filter(Boolean).length !== 1) {
    throw new StreamReadError(400, 'Ask for one timeline: feed, hashtag, threadUri, or authorUri and/or authorDid.')
  }
  if (hashtag) return { hashtag }
  if (threadUri) {
    // The thread lists answers at any depth and from both networks, so news of any of them is news of it.
    const { roots, answers, shownAs } = await readThreadTree(threadUri).catch(() => ({ roots: [], answers: null, shownAs: new Map<string, string>() }))
    return { threadUri, known: new Set([...roots, ...(answers ?? []), ...shownAs.keys()]) }
  }
  if (feed !== 'following' && feed !== 'foryou') {
    return feed ? { feed: feed as 'everything' | 'fediverse' | 'bluesky' } : { authorIds: new Set([authorUri, authorDid].filter((id): id is string => !!id)) }
  }
  // Read again at each reconnect, about every minute, so a new follow counts from then on. One's own posts are in
  // Following too.
  const [followed, tags] = await Promise.all([resolveFollowedAuthorIds(user), feed === 'foryou' ? followedHashtags(user) : null])
  const authorIds = withOriginalAccounts(followed)
  for (const own of [user.getWebId(), user.atprotoDid]) if (own) authorIds.add(own)
  return tags ? { feed: 'foryou', authorIds, tags } : { feed: 'following', authorIds }
}

function refuse(set: any, headers: any, error: unknown) {
  const locale = localeFromHeaders(headers)
  const status = error instanceof StreamReadError ? error.status : 503
  set.status = status
  set.headers['access-control-expose-headers'] = EXPOSED
  set.headers['cache-control'] = 'no-store'
  if (status === 400) return apiError('INVALID_STREAM_READ', (error as Error).message)
  if (status === 410) return apiError('STREAM_OFFSET_GONE', (error as Error).message)
  set.headers['retry-after'] = '60'
  return apiError('STREAM_UNAVAILABLE', translate(locale, 'notifications.streamUnavailable'))
}

/** One read of a stream: counted against the account while it is live, and answered as the protocol says. */
async function answer({ user, set, headers, query, request }: any, name: string, read: (asked: StreamRequest) => Promise<Response>) {
  const account = Number(user.userId)
  let release = () => {}
  try {
    if (query.live) {
      const held = liveReads.get(account) ?? 0
      if (held >= MAX_LIVE_PER_ACCOUNT) {
        set.status = 429
        set.headers['retry-after'] = '60'
        set.headers['access-control-expose-headers'] = EXPOSED
        return apiError('TOO_MANY_STREAMS', translate(localeFromHeaders(headers), 'notifications.streamUnavailable'))
      }
      liveReads.set(account, held + 1)
      release = () => {
        release = () => {}
        const now = (liveReads.get(account) ?? 1) - 1
        if (now > 0) liveReads.set(account, now)
        else liveReads.delete(account)
      }
    }
    const response = await read({
      offset: query.offset,
      live: query.live,
      cursor: query.cursor,
      ifNoneMatch: headers['if-none-match'],
      signal: request.signal,
      onEnd: () => release(),
    })
    // An SSE answer is still being read: its end gives the place back.
    if (query.live !== 'sse') release()
    response.headers.set('Access-Control-Expose-Headers', EXPOSED)
    return response
  } catch (error) {
    release()
    if (!(error instanceof StreamReadError) || error.status === 503) {
      if (!request.signal.aborted) console.warn(`[streams] ${name} unavailable`, error instanceof Error ? error.message : error)
    }
    return refuse(set, headers, error)
  }
}

async function answerHead({ set, headers }: any, read: () => Promise<Response>) {
  try {
    const response = await read()
    response.headers.set('Access-Control-Expose-Headers', EXPOSED)
    return response
  } catch (error) {
    refuse(set, headers, error)
    return new Response(null, { status: set.status })
  }
}

const READ = {
  offset: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
  live: t.Optional(t.String({ maxLength: 16 })),
  cursor: t.Optional(t.String({ maxLength: 64 })),
}

const streamsPlugin = new Elysia({ name: 'streams' })
  .use(setupPlugin)
  .get('/streams/new-posts', (context: any) =>
    answer(context, 'new posts', async asked => readNewPosts({ ...asked, timeline: await timelineOf(context.query, context.user) })), {
    ...signedIn,
    query: t.Object({
      ...READ,
      feed: t.Optional(t.Union([t.Literal('foryou'), t.Literal('following'), t.Literal('everything'), t.Literal('fediverse'), t.Literal('bluesky')])),
      hashtag: t.Optional(t.String({ minLength: 1, maxLength: 65 })),
      threadUri: t.Optional(t.String({ minLength: 6, maxLength: 3072 })),
      authorUri: t.Optional(t.String({ minLength: 9, maxLength: 2048, pattern: '^https://' })),
      authorDid: t.Optional(t.String({ minLength: 8, maxLength: 512, pattern: '^did:(plc|web):[A-Za-z0-9.%:-]+$' })),
    }),
    detail: {
      description:
        'Live word of new posts in one timeline, as a Durable Stream (application/json; read it with any Durable Streams client, ' +
        'such as @durable-streams/client). Choose the timeline with `feed`, `hashtag`, `threadUri`, or `authorUri` and/or `authorDid`. ' +
        'Each message is `{ "new": true }`: the timeline may have a new post, so load its first page again with GET /at/feed or GET /at/thread. ' +
        '`offset` is `now`, `-1` (up to two hours back) or the last `Stream-Next-Offset`; `live` is `sse` or `long-poll`. ' +
        '410 STREAM_OFFSET_GONE: the offset is older than the stream keeps, so load the timeline and read from `now`. ' +
        '503 STREAM_UNAVAILABLE: no live stream now, keep checking on a timer.',
    },
  })
  .head('/streams/new-posts', (context: any) => answerHead(context, () => headNewPosts(context.request.signal)),
    { ...signedIn, detail: { description: 'The tail offset of the new posts stream (Stream-Next-Offset).' } })
  .get('/streams/account', (context: any) => answer(context, 'the account\'s own', asked => readAccountStream(context.user, asked)), {
    ...signedIn,
    query: t.Object(READ),
    detail: {
      description:
        'Live word that something of the signed-in account\'s own changed, as a Durable Stream (application/json; read it with any Durable Streams client). ' +
        '`{ "changed": "activity" }`: a notification came in or the read marker moved, so read GET /activity and GET /activity/unread again. ' +
        '`{ "changed": "chat" }`: an encrypted chat message came in or was sent from another device, so read GET /chat/e2ee/messages again. ' +
        '`{ "changed": "settings" }`: what the account hides or marks (filters, labels, mutes, blocks, lists) or whom it follows changed, on this device or another, so read those and the timelines again. ' +
        '`{ "changed": "bookmarks" }`: read GET /bookmarks again. ' +
        'Pass over any other value: more may be added. ' +
        '`offset` is `now`, `-1` (up to two days back) or the last `Stream-Next-Offset`; `live` is `sse` or `long-poll`. ' +
        '410 STREAM_OFFSET_GONE: the offset is older than the stream keeps, so read everything and go on from `now`. ' +
        '503 STREAM_UNAVAILABLE: no live stream now, keep reading on a timer.',
    },
  })
  .head('/streams/account', (context: any) => answerHead(context, () => headAccountStream(context.user, context.request.signal)),
    { ...signedIn, detail: { description: 'The tail offset of the account\'s own stream (Stream-Next-Offset).' } })

export default streamsPlugin
