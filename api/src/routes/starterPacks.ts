import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import {
  addMembers,
  answerRequest,
  createPack,
  featuringMe,
  getApproval,
  getMine,
  listMine,
  listRequests,
  MAX_PROFILE_ACCOUNTS,
  packPeople,
  ProfilesUnavailableError,
  removeMe,
  removeMembers,
  removePack,
  setApproval,
  StarterPacksError,
  updatePack,
  viewPack,
} from '../services/StarterPacks'
import { AppRightMissingError, appRightMissing } from '../services/appRights'
import { blockedAmong } from '../services/blockMarks'
import { DiscoveryUnavailableError, type PackSuggestion, popularKits, searchPacks } from '../services/Discovery'
import { wantsAdultContent } from '../services/labelPreferences'
import { type PodImageRefusal, uploadPodImage } from '../services/podImages'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

// The provider's error types, as the app reports them. Anything else is the provider being unavailable (502).
const KNOWN: Record<number, { code: string, key: string }> = {
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  404: { code: 'NOT_FOUND', key: 'starterPacks.notFound' },
  409: { code: 'CONFLICT', key: 'starterPacks.busy' },
  413: { code: 'TOO_LARGE', key: 'starterPacks.invalid' },
  429: { code: 'RATE_LIMITED', key: 'starterPacks.rateLimited' },
  503: { code: 'TRY_AGAIN', key: 'starterPacks.tryAgain' },
}
// Provider error types that name what went wrong more precisely than the status.
const TYPES: Record<string, { code: string, key: string }> = {
  STARTER_PACK_BLOCK_CHECK: { code: 'BLOCK_CHECK_UNAVAILABLE', key: 'starterPacks.tryAgain' },
  STARTER_PACK_NO_ATPROTO: { code: 'NOT_ON_BLUESKY', key: 'starterPacks.notOnBluesky' },
  STARTER_PACK_UNAVAILABLE: { code: 'PACK_UNAVAILABLE', key: 'starterPacks.tryAgain' },
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  if (error instanceof AppRightMissingError) return appRightMissing(set, locale, error.right)
  if (!(error instanceof StarterPacksError)) {
    console.error(`[starter-packs] ${label} failed`, error)
    set.status = 502
    return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
  }
  if (error.retryAfterSec) set.headers['retry-after'] = String(error.retryAfterSec)
  if (error.status === 400) {
    set.status = 400
    return apiError('INVALID_PACK', translate(locale, 'starterPacks.invalid'), error.field ? [{ path: error.field }] : undefined)
  }
  const known = TYPES[error.type] ?? KNOWN[error.status]
  if (!known) {
    console.error(`[starter-packs] ${label}: Pod provider failed`, error.type)
    set.status = 502
    return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
  }
  set.status = error.status
  return apiError(known.code, translate(locale, known.key))
}

/** A list of packs from discovery, without those of people the account blocks or who block it. */
async function found(user: any, set: any, headers: any, label: string, list: () => Promise<{ packs: PackSuggestion[], adultLeftOut?: boolean }>) {
  try {
    const { packs, ...rest } = await list()
    const blocked = await blockedAmong(user, packs.map(pack => pack.curator))
    return { packs: packs.filter(pack => !blocked.has(pack.curator)), ...rest }
  } catch (error) {
    if (!(error instanceof DiscoveryUnavailableError)) throw error
    console.error(`[starter-packs] ${label} unavailable:`, error.message)
    set.status = 503
    return apiError('TRY_AGAIN', translate(localeFromHeaders(headers), 'starterPacks.tryAgain'))
  }
}

/** A pack without the people who block the account, which the provider can't know of everyone; not found when its curator does. */
async function openPack(user: any, uri: string) {
  const answer = await viewPack(user, uri) as { data?: { curator?: string; members?: { id: string }[] } } | null
  const pack = answer?.data
  if (!pack) return answer
  const blocked = await blockedAmong(user, [pack.curator, ...(pack.members ?? []).map(member => member.id)])
  if (pack.curator && blocked.has(pack.curator)) throw new StarterPacksError(404, 'NOT_FOUND')
  return { ...answer, data: { ...pack, ...(pack.members ? { members: pack.members.filter(member => !blocked.has(member.id)) } : {}) } }
}

type MemberResult = { actorUri: string, result: string, reason?: string }

/**
 * Puts people in a pack, without those the account has a block with. The provider checks the blocks it knows; a block
 * made elsewhere against the account is only known here.
 */
async function withoutBlocks(user: any, ids: string[], put: (allowed: string[]) => Promise<unknown>) {
  const blocked = await blockedAmong(user, ids)
  const answer = await put(ids.filter(id => !blocked.has(id))) as { members?: MemberResult[] } | null
  if (!blocked.size) return answer
  const refused = ids.filter(id => blocked.has(id)).map(actorUri => ({ actorUri, result: 'refused', reason: 'blocked' }))
  return { ...answer, members: [...answer?.members ?? [], ...refused] }
}

/** Runs a call to the provider, answering its data as { data }, with what became of each person and any warning. */
async function relay(set: any, headers: any, label: string, run: () => Promise<unknown>) {
  const locale = localeFromHeaders(headers)
  try {
    const answer = await run() as { data?: unknown, members?: unknown, warning?: unknown } | null
    if (!answer || typeof answer !== 'object') return { data: null }
    const { data = null, members, warning } = answer
    return { data, ...(Array.isArray(members) ? { members } : {}), ...(warning ? { warning } : {}) }
  } catch (error) {
    return failWith(set, locale, error, label)
  }
}

const ACTOR = t.String({ minLength: 7, maxLength: 2048 })
const PACK_URI = t.String({ minLength: 7, maxLength: 2048 })
const ACTORS = t.Array(ACTOR, { minItems: 1, maxItems: 50 })
const MAX_POPULAR_KITS = 12
const MAX_FOUND_PACKS = 30
// What the Pod provider takes for a pack.
const PACK_IMAGE_TYPES = /^image\/(png|jpeg|webp)$/
const ID = t.String({ minLength: 1, maxLength: 200 })

// The fields a pack takes; the provider checks each one again.
const packFields = {
  name: t.Optional(t.String({ minLength: 1, maxLength: 300 })),
  description: t.Optional(t.Union([t.String({ maxLength: 3000 }), t.Null()])),
  avatar: t.Optional(t.Union([t.String({ maxLength: 2048 }), t.Null()])),
  banner: t.Optional(t.Union([t.String({ maxLength: 2048 }), t.Null()])),
  topic: t.Optional(t.Union([t.String({ maxLength: 100 }), t.Null()])),
  language: t.Optional(t.Union([t.String({ maxLength: 35 }), t.Null()])),
  sensitive: t.Optional(t.Boolean()),
  discoverable: t.Optional(t.Boolean()),
  feeds: t.Optional(t.Array(t.String({ maxLength: 2048 }), { maxItems: 3 })),
}

const pick = (body: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(keys.filter(key => body[key] !== undefined).map(key => [key, body[key]]))
const PACK_KEYS = Object.keys(packFields)

const starterPacksPlugin = new Elysia({ name: 'starterPacks' })
  .use(setupPlugin)
  .get('/starter-packs', ({ user, set, headers }: any) => relay(set, headers, 'list', () => listMine(user)), {
    ...signedIn,
    detail: { description: 'The account\'s own starter packs, newest first, each with its members and their state (accepted, pending, declined, revoked).' },
  })
  .post('/starter-packs', ({ user, body, set, headers }: any) =>
    relay(set, headers, 'create', () => withoutBlocks(user, body.members ?? [], members =>
      createPack(user, { ...pick(body, PACK_KEYS), ...(members.length ? { members } : {}) }))), {
    ...signedIn,
    body: t.Object({ ...packFields, name: t.String({ minLength: 1, maxLength: 300 }), members: t.Optional(ACTORS) }),
    detail: { description: 'Creates a starter pack in the account\'s Pod. members: ActivityPub actor URIs or DIDs. Accounts here join (or are asked, if they approve by hand); accounts elsewhere are asked. Errors: 400 INVALID_PACK, 409 CONFLICT, 429 RATE_LIMITED.' },
  })
  .post('/starter-packs/images', async ({ user, request, body, set, headers }: any) => {
    const refuse = ({ status, code, key }: PodImageRefusal) => {
      set.status = status
      return apiError(code, translate(localeFromHeaders(headers), key))
    }
    if (!user?.token || !user?.endpoint || !user?.userName) return refuse({ status: 401, code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' })
    const uploaded = await uploadPodImage({ request, body, user, name: 'pack', types: PACK_IMAGE_TYPES })
    return 'code' in uploaded ? refuse(uploaded) : { url: uploaded.url }
  }, {
    ...signedIn,
    detail: { description: 'Puts a picture for a pack into the account\'s Pod: { url }, to send as the pack\'s avatar or banner. Multipart field file; JPEG, PNG or WebP, up to MEMORY_PROFILE_IMAGE_MAX_BYTES (10 MB). Errors: 400 FILE_REQUIRED, 413 TOO_LARGE, 415 UNSUPPORTED_TYPE, 502 POD_UPLOAD_FAILED.' },
  })
  .get('/starter-packs/featuring-me', ({ user, set, headers }: any) => relay(set, headers, 'featuring-me', () => featuringMe(user)), {
    ...signedIn,
    detail: { description: 'The packs the account is in.' },
  })
  .get('/starter-packs/requests', ({ user, set, headers }: any) => relay(set, headers, 'requests', () => listRequests(user)), {
    ...signedIn,
    detail: { description: 'Requests to be in a pack that wait for the account\'s answer.' },
  })
  .post('/starter-packs/requests/:answer', ({ user, params, body, set, headers }: any) =>
    relay(set, headers, 'answer', () => answerRequest(user, params.answer, body.packUri)), {
    ...signedIn,
    params: t.Object({ answer: t.Union([t.Literal('accept'), t.Literal('decline')]) }),
    body: t.Object({ packUri: PACK_URI }),
    detail: { description: 'Accepts or declines being in a pack.' },
  })
  .post('/starter-packs/remove-me', ({ user, body, set, headers }: any) => relay(set, headers, 'remove-me', () => removeMe(user, body.packUri, body.undo)), {
    ...signedIn,
    body: t.Object({ packUri: PACK_URI, undo: t.Optional(t.Boolean()) }),
    detail: { description: 'Takes the account out of a pack (here or elsewhere); the curator is told. Out of a Bluesky pack (at://) by a public record in the account\'s repo, which Bluesky honors; undo: true takes that away again. Errors: 404 NOT_FOUND, 409 NOT_ON_BLUESKY (the account isn\'t on Bluesky), 503 TRY_AGAIN.' },
  })
  .get('/starter-packs/settings', ({ user, set, headers }: any) => relay(set, headers, 'settings', () => getApproval(user)), {
    ...signedIn,
    detail: { description: 'Whether the account joins packs automatically or is asked first.' },
  })
  .put('/starter-packs/settings', ({ user, body, set, headers }: any) => relay(set, headers, 'settings', () => setApproval(user, body)), {
    ...signedIn,
    body: t.Object({ approval: t.Union([t.Literal('automatic'), t.Literal('manual')]) }),
    detail: { description: 'Sets whether the account joins packs automatically or is asked first (manual): a request then waits for their answer.' },
  })
  .get('/starter-packs/search', ({ user, query, set, headers }: any) =>
    found(user, set, headers, 'search', () => (query.q.trim() ? wantsAdultContent(user).then(adult => searchPacks(query.q.trim(), MAX_FOUND_PACKS, adult)) : Promise.resolve({ packs: [], adultLeftOut: false }))), {
    ...signedIn,
    query: t.Object({ q: t.String({ minLength: 1, maxLength: 200 }) }),
    detail: { description: 'Public starter packs, starter kits and collections of every network that have all the words of q, best match first, from curators who consented to being found, without those of people the account blocks or who block it, and with packs for adults only when the account turned adult content on: { packs, adultLeftOut }, adultLeftOut saying that packs for adults matched and were left out, each as in GET /onboarding/pack-suggestions. Open one with GET /starter-packs/view?uri=. Errors: 503 TRY_AGAIN.' },
  })
  .get('/starter-packs/popular', ({ user, set, headers }: any) => found(user, set, headers, 'popular kits', async () => ({ packs: await popularKits(MAX_POPULAR_KITS) })), {
    ...signedIn,
    detail: { description: 'Popular starter kits on Loops, most used first, without those of people the account blocks or who block it: { packs }, each as in GET /onboarding/pack-suggestions. Open one with GET /starter-packs/view?uri=. Errors: 503 TRY_AGAIN.' },
  })
  .get('/starter-packs/view', ({ user, query, set, headers }: any) => relay(set, headers, 'view', () => openPack(user, query.uri)), {
    ...signedIn,
    query: t.Object({ uri: PACK_URI }),
    detail: { description: 'Any pack the account may see: one here, or one elsewhere read from its origin (an https collection or an at:// Bluesky starter pack, or the web page of either). uri in the answer is the pack\'s own address; viewer says whether the account made it or is in it. The account\'s blocks apply: a curator who stands blocked is 404, blocked members are left out. members are ids; ask POST /starter-packs/people for what to show. Errors: 400 INVALID_PACK, 404 NOT_FOUND, 429 RATE_LIMITED, 503 TRY_AGAIN.' },
  })
  .post('/starter-packs/people', async ({ body, set, headers }: any) => {
    const locale = localeFromHeaders(headers)
    try {
      return { data: await packPeople(body.accounts) }
    } catch (error) {
      if (!(error instanceof ProfilesUnavailableError)) throw error
      set.status = 503
      return apiError('TRY_AGAIN', translate(locale, 'starterPacks.tryAgain'))
    }
  }, {
    ...signedIn,
    body: t.Object({ accounts: t.Array(ACTOR, { minItems: 1, maxItems: MAX_PROFILE_ACCOUNTS }) }),
    detail: { description: `What to show for up to ${MAX_PROFILE_ACCOUNTS} people in a pack (ids from GET /starter-packs/view): handle, name, avatar and bio. Accounts that could not be read are left out. Errors: 503 TRY_AGAIN.` },
  })
  .get('/starter-packs/:id', ({ user, params, set, headers }: any) => relay(set, headers, 'get', () => getMine(user, params.id)), {
    ...signedIn,
    params: t.Object({ id: ID }),
    detail: { description: 'One of the account\'s own packs, with every member and their state.' },
  })
  .patch('/starter-packs/:id', ({ user, params, body, set, headers }: any) =>
    relay(set, headers, 'update', () => updatePack(user, params.id, pick(body, PACK_KEYS))), {
    ...signedIn,
    params: t.Object({ id: ID }),
    body: t.Object(packFields),
    detail: { description: 'Changes a pack\'s details. Making it not discoverable takes it out of the fediverse and Bluesky.' },
  })
  .delete('/starter-packs/:id', ({ user, params, set, headers }: any) => relay(set, headers, 'delete', () => removePack(user, params.id)), {
    ...signedIn,
    params: t.Object({ id: ID }),
    detail: { description: 'Deletes a pack, here and wherever it was published.' },
  })
  .post('/starter-packs/:id/members', ({ user, params, body, set, headers }: any) =>
    relay(set, headers, 'add members', () => withoutBlocks(user, body.actorUris, actorUris =>
      actorUris.length ? addMembers(user, params.id, actorUris) : getMine(user, params.id))), {
    ...signedIn,
    params: t.Object({ id: ID }),
    body: t.Object({ actorUris: ACTORS }),
    detail: { description: 'Adds people to a pack (actor URIs or DIDs). Each answer says whether they joined, were asked, or were refused (blocked, declined before, not discoverable).' },
  })
  .delete('/starter-packs/:id/members', ({ user, params, body, set, headers }: any) =>
    relay(set, headers, 'remove members', () => removeMembers(user, params.id, body.actorUris)), {
    ...signedIn,
    params: t.Object({ id: ID }),
    body: t.Object({ actorUris: ACTORS }),
    detail: { description: 'Takes people out of a pack.' },
  })

export default starterPacksPlugin
