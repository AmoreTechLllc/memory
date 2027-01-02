import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { perMinute } from '../services/Explore'
import { forgetLists, foundLists, isSourceMissing } from '../services/feedSources'
import { asPublic, listToRead, peopleOn, viewList } from '../services/listView'
import {
  changeOwnListPeople, createOwnList, deleteOwnList, getOwnList, getOwnLists, type OwnList, ProviderAccountError, updateOwnList,
} from '../services/ProviderAccount'
import { keepOwnLists } from '../services/publicLists'
import { lookupActorNames } from './atBridge'
import { signedIn } from './elysiaCompat'
import setupPlugin from './setup'

const maySearch = perMinute(40)
const mayView = perMinute(90)
const PEOPLE_PAGE = 50

const KNOWN: Record<number, { code: string, key: string }> = {
  400: { code: 'INVALID_LIST', key: 'lists.invalid' },
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  403: { code: 'LISTS_ACCESS_REQUIRED', key: 'lists.accessRequired' },
  404: { code: 'LIST_NOT_FOUND', key: 'lists.notFound' },
  409: { code: 'TRY_AGAIN', key: 'lists.tryAgain' },
  422: { code: 'TOO_MANY_LISTS', key: 'lists.tooMany' },
  429: { code: 'RATE_LIMITED', key: 'feeds.rateLimited' },
  503: { code: 'TRY_AGAIN', key: 'lists.tryAgain' },
}

function failWith(set: any, headers: any, error: unknown, label: string) {
  const locale = localeFromHeaders(headers)
  if (isSourceMissing(error)) {
    set.status = 404
    return apiError('LIST_NOT_FOUND', translate(locale, 'lists.notFound'))
  }
  if (error instanceof ProviderAccountError && error.type === 'LIST_STILL_PUBLIC') {
    set.status = 503
    return apiError('LIST_STILL_PUBLIC', translate(locale, 'lists.stillPublic'))
  }
  const known = error instanceof ProviderAccountError ? KNOWN[error.status] : undefined
  if (!known) console.error(`[lists] ${label} failed:`, error instanceof ProviderAccountError ? error.type : error instanceof Error ? error.message : error)
  set.status = known ? (error as ProviderAccountError).status : 503
  return apiError(known?.code ?? 'TRY_AGAIN', translate(locale, known?.key ?? 'lists.tryAgain'))
}

const tooFast = (set: any, headers: any) => {
  set.status = 429
  set.headers['retry-after'] = '60'
  return apiError('RATE_LIMITED', translate(localeFromHeaders(headers), 'feeds.rateLimited'))
}

/** Names and pictures for people, in the order given. */
async function named(people: readonly { value: string, handle?: string }[]) {
  const names = await lookupActorNames(people.map(({ value }) => value)).catch(() => new Map<string, { name?: string | null, handle?: string | null, avatar?: string | null }>())
  return people.map(({ value, handle }) => {
    const known = names.get(value)
    return { id: value, name: known?.name ?? null, handle: known?.handle ?? handle ?? null, avatar: known?.avatar ?? null }
  })
}

const FACES = 5
async function shown(lists: readonly OwnList[]) {
  const people = new Map((await named(lists.flatMap(list => list.people.slice(0, FACES)))).map(person => [person.id, person]))
  return lists.map(({ people: first, ...list }) => ({ ...list, people: first.slice(0, FACES).flatMap(({ value }) => people.get(value) ?? []) }))
}

/** After a change to one of the account's lists: what others find is brought up to date. */
async function tell(user: any, uri: string, list: OwnList | null, copy?: string | null) {
  await keepOwnLists(user.webId, list?.isPublic ? [asPublic(user, list)] : [], uri, copy).then(forgetLists)
    .catch(error => console.warn('[lists] the search is brought up to date later:', error instanceof Error ? error.message : error))
}
/** `copy`: where it was on ATProto before. */
const changed = async (user: any, list: OwnList, copy?: string | null) => {
  await tell(user, list.uri, list, copy)
  return { data: (await shown([list]))[0]! }
}

const NAME = t.String({ minLength: 1, maxLength: 300 })
const DESCRIPTION = t.Union([t.String({ maxLength: 3000 }), t.Null()])
const PERSON = t.Object({ value: t.String({ minLength: 8, maxLength: 2048, pattern: '^(https?://|did:)' }), handle: t.Optional(t.String({ maxLength: 320 })) })
const PEOPLE = t.Array(PERSON, { maxItems: 100 })
const LIST_ID = t.Object({ id: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._~-]+$' }) })
const SHAPE = '{ id, uri, name, description, isPublic, atprotoUri, memberCount, people, createdAt, updatedAt }'
const ERRORS = 'Errors: 400 INVALID_LIST, 403 LISTS_ACCESS_REQUIRED, 404 LIST_NOT_FOUND, 422 TOO_MANY_LISTS, 429 RATE_LIMITED, 503 TRY_AGAIN.'
const PUBLIC = 'A private list is only the account\'s to see. A public one can be found and read by everyone, in Paper and in other ATProto apps (atprotoUri, a moment after a change).'

/** Lists of people: the account's own, kept in its Pod, and everyone's public ones. */
const listsPlugin = new Elysia({ name: 'lists' })
  .use(setupPlugin)
  .get('/lists/mine', async ({ user, query, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    try {
      const { max, lists } = await getOwnLists(user, query.member)
      void keepOwnLists(user.webId, lists.filter(({ isPublic }) => isPublic).map(list => asPublic(user, list))).then(forgetLists)
        .catch(error => console.warn('[lists] the search is brought up to date later:', error instanceof Error ? error.message : error))
      return { data: { max, lists: await shown(lists) } }
    } catch (error) {
      return failWith(set, headers, error, 'list')
    }
  }, {
    ...signedIn,
    query: t.Object({ member: t.Optional(t.String({ minLength: 8, maxLength: 2048 })) }),
    detail: { description: `The lists the account made, the last changed first: { data: { max, lists: [${SHAPE}] } }. people: the first ${FACES}, as { id, name, handle, avatar }. member: a DID or actor URI; each list then says hasMember. ${PUBLIC} ${ERRORS}` },
  })
  .post('/lists/mine', async ({ user, body, set, headers }: any) => {
    try {
      return await changed(user, await createOwnList(user, body))
    } catch (error) {
      return failWith(set, headers, error, 'create')
    }
  }, {
    ...signedIn,
    body: t.Object({ name: NAME, description: t.Optional(DESCRIPTION), isPublic: t.Optional(t.Boolean()), members: t.Optional(PEOPLE) }),
    detail: { description: `Makes a list, private unless isPublic: { data: ${SHAPE} }. members: { value, handle? }, value a DID or actor URI. The name has up to 64 characters, the description up to 300. ${ERRORS}` },
  })
  .patch('/lists/mine/:id', async ({ user, params, body, set, headers }: any) => {
    try {
      // Once private it no longer says where its copy was.
      const before = body.isPublic === false ? await getOwnList(user, params.id) : null
      return await changed(user, await updateOwnList(user, params.id, body), before?.atprotoUri)
    } catch (error) {
      return failWith(set, headers, error, 'change')
    }
  }, {
    ...signedIn,
    params: LIST_ID,
    body: t.Object({ name: t.Optional(NAME), description: t.Optional(DESCRIPTION), isPublic: t.Optional(t.Boolean()) }),
    detail: { description: `Changes what is given of a list. Made private, it is taken off ATProto first; when that can't be done, nothing changes: 503 LIST_STILL_PUBLIC. ${ERRORS}` },
  })
  .post('/lists/mine/:id/people', async ({ user, params, body, set, headers }: any) => {
    try {
      return await changed(user, await changeOwnListPeople(user, params.id, body))
    } catch (error) {
      return failWith(set, headers, error, 'people')
    }
  }, {
    ...signedIn,
    params: LIST_ID,
    body: t.Object({ add: t.Optional(PEOPLE), remove: t.Optional(PEOPLE) }),
    detail: { description: `Adds people to a list and takes others off it, up to 100 each; a list has up to 1,000. ${ERRORS}` },
  })
  .delete('/lists/mine/:id', async ({ user, params, set, headers }: any) => {
    try {
      const { lists } = await getOwnLists(user)
      await deleteOwnList(user, params.id)
      const list = lists.find(({ id }) => id === params.id)
      if (list) await tell(user, list.uri, null, list.atprotoUri)
      return { data: { deleted: true } }
    } catch (error) {
      return failWith(set, headers, error, 'delete')
    }
  }, {
    ...signedIn,
    params: LIST_ID,
    detail: { description: `Deletes a list, off ATProto too; when that can't be done, 503 LIST_STILL_PUBLIC. ${ERRORS}` },
  })
  .get('/lists/search', async ({ user, query, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    if (!maySearch(user.userId)) return tooFast(set, headers)
    try {
      return { data: (await foundLists(user, query.q)).map(({ value, name, description, by, avatar, members }) => ({ uri: value, name, description, by, avatar, members })) }
    } catch (error) {
      return failWith(set, headers, error, 'search')
    }
  }, {
    ...signedIn,
    query: t.Object({ q: t.String({ minLength: 1, maxLength: 200 }) }),
    detail: { description: 'Public lists with all these words in their name or description, of ATProto and Paper: { data: [{ uri, name, description, by, avatar, members }] }, up to 25. Left out: moderation lists and those that say they are for keeping people away, those with fewer than 5 people, and those of accounts that are hidden or that the account blocked. An ATProto list that was renamed or deleted can keep its old name here for up to two weeks.' },
  })
  .get('/lists/view', async ({ user, query, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    if (!mayView(user.userId)) return tooFast(set, headers)
    try {
      const from = query.from ?? 0
      const uri = await listToRead(user, query.uri)
      const [list, members] = await Promise.all([viewList(user, uri), peopleOn(user, uri)])
      return { data: { ...list, people: await named(members.slice(from, from + PEOPLE_PAGE).map(value => ({ value }))) }, next: from + PEOPLE_PAGE < members.length ? from + PEOPLE_PAGE : null }
    } catch (error) {
      return failWith(set, headers, error, 'view')
    }
  }, {
    ...signedIn,
    query: t.Object({ uri: t.String({ minLength: 8, maxLength: 2048, pattern: '^(https?|at)://' }), from: t.Optional(t.Numeric({ minimum: 0, maximum: 1000 })) }),
    detail: { description: `One list, by its uri: { data: { uri, atprotoUri, id, name, description, isPublic, isMine, creator, avatar, members, people }, next }. id: for changes, only for the account's own made in Paper. people: ${PEOPLE_PAGE} at a time; next: from for the next ones, or null. The at:// copy of a list made in Paper answers as that list. Its posts: POST /feeds/mine/posts with { type: "list", value: uri }. Errors: 404 LIST_NOT_FOUND, 429 RATE_LIMITED, 503 TRY_AGAIN.` },
  })

export default listsPlugin
