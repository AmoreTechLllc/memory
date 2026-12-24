import { blockedBetween, blockOwnerOf } from '../services/blockMarks'
import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import {
  BlueskyChatRefusal,
  blueskyChat,
  chatConversationItems,
  chatMessages,
  chatOwnKeyPackages,
  chatSend,
  chatStartConversation,
  ProviderAccountError,
  vaultDelete,
  vaultGet,
  vaultList,
  vaultPut,
} from '../services/ProviderAccount'
import { remoteKeyPackages } from '../services/EncryptedChat'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

/**
 * Encrypted Chat (the "Encrypted Chat in Paper" design): Memory relays what the account's devices encrypt to and
 * from the account's Pod (/api/chat), and reads other people's KeyPackages from their servers. Memory never holds a
 * key: messages, KeyPackages and vault items pass through as the devices made them.
 */

// The provider's answers an app can act on; anything else is the provider being unavailable (502).
const KNOWN: Record<number, { code: string, key: string }> = {
  400: { code: 'CHAT_INVALID', key: 'chat.invalid' },
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  // The account has not approved Memory's Chat permission on the Pod (not an ended session).
  403: { code: 'CHAT_ACCESS_REQUIRED', key: 'chat.accessRequired' },
  404: { code: 'NOT_FOUND', key: 'chat.notFound' },
  409: { code: 'VAULT_VERSION_CONFLICT', key: 'chat.versionConflict' },
  413: { code: 'VAULT_FULL', key: 'chat.vaultFull' },
  503: { code: 'TRY_AGAIN', key: 'chat.tryAgain' },
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  // The chat service said no (the person doesn't take messages, say): passed on with its error name.
  if (error instanceof BlueskyChatRefusal) {
    set.status = 400
    return apiError('BSKY_CHAT_REFUSED', translate(locale, 'chat.blueskyRefused'), { upstream: error.error })
  }
  if (error instanceof ProviderAccountError && error.type === 'NO_BLUESKY_ACCOUNT') {
    set.status = 404
    return apiError('NO_BLUESKY_ACCOUNT', translate(locale, 'chat.noBlueskyAccount'))
  }
  const known = error instanceof ProviderAccountError ? KNOWN[error.status] : undefined
  if (!known) {
    console.error(`[encrypted-chat] ${label} failed`, error instanceof ProviderAccountError ? error.type : error)
    set.status = 502
    return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
  }
  set.status = (error as ProviderAccountError).status
  return apiError(known.code, translate(locale, known.key))
}

const CURSOR = t.Optional(t.String({ maxLength: 2048 }))
const LIMIT = t.Optional(t.Numeric({ minimum: 1, maximum: 100 }))
const ACTOR = t.String({ minLength: 8, maxLength: 2048, pattern: '^https?://' })
const ITEM_KEY = t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' })
const BSKY_NSID = t.String({ maxLength: 60, pattern: '^chat\\.bsky\\.(convo\\.[a-zA-Z]{1,40}|group\\.[a-zA-Z]{1,40}|actor\\.getStatus)$' })
const KIND = t.Union([t.Literal('history'), t.Literal('recovery'), t.Literal('filters'), t.Literal('settings')])

async function relay<T>(set: any, headers: any, label: string, task: () => Promise<T>) {
  try {
    return await task()
  } catch (error) {
    return failWith(set, localeFromHeaders(headers), error, label)
  }
}

const encryptedChatPlugin = new Elysia({ name: 'encryptedChat' })
  .use(setupPlugin)
  .get('/chat/e2ee/messages', ({ user, query, set, headers }: any) =>
    relay(set, headers, 'messages', () => chatMessages(user, { cursor: query.cursor, limit: query.limit })), {
    ...signedIn,
    query: t.Object({ cursor: CURSOR, limit: LIMIT }),
    detail: { description: 'The account\'s MLS activities (messages, Welcomes, group info), newest first, as its devices and other members sent them: ciphertext only. { items, next }' },
  })
  .get('/chat/e2ee/key-packages', ({ user, query, set, headers }: any) =>
    relay(set, headers, 'own key packages', () => chatOwnKeyPackages(user, { cursor: query.cursor, limit: query.limit })), {
    ...signedIn,
    query: t.Object({ cursor: CURSOR, limit: LIMIT }),
    detail: { description: 'The KeyPackages the account\'s devices published, newest first. { items, next }' },
  })
  .get('/chat/e2ee/key-packages/of', async ({ query }: any) => ({ items: await remoteKeyPackages(query.actor) }), {
    ...signedIn,
    query: t.Object({ actor: ACTOR }),
    detail: { description: 'Up to 10 of another actor\'s KeyPackages, read from their own server (public). Only well-formed KeyPackages of that actor are returned; the device checks each one before using it. { items: [{ id, content, ciphersuite, published }] }' },
  })
  .post('/chat/e2ee/outbox', ({ user, body, set, headers }: any) =>
    relay(set, headers, 'send', () => chatSend(user, body.activity)), {
    ...signedIn,
    body: t.Object({ activity: t.Record(t.String(), t.Unknown()) }),
    detail: { description: 'Send one MLS activity as the account: a Create of an MLS message, Welcome or GroupInfo, or adding, removing or deleting one of its KeyPackages. Anything else is refused by the Pod. { id }' },
  })
  .post('/chat/e2ee/conversations', async ({ user, body, set, headers }: any) => {
    if ((await blockedBetween(blockOwnerOf(user), body.members)).size) {
      set.status = 403
      return 'You can\'t message this account'
    }
    return relay(set, headers, 'start conversation', () => chatStartConversation(user, body.members))
  }, {
    ...signedIn,
    body: t.Object({ members: t.Array(ACTOR, { minItems: 1, maxItems: 256 }) }),
    detail: { description: 'Start a conversation\'s order on the account\'s Pod (the spec\'s conversation collection), readable by its members. Name the returned URI in every message\'s conversation. { conversation, members }' },
  })
  .get('/chat/e2ee/conversations/items', ({ user, query, set, headers }: any) =>
    relay(set, headers, 'conversation items', () => chatConversationItems(user, query.conversation, { after: query.after, limit: query.limit })), {
    ...signedIn,
    query: t.Object({ conversation: ACTOR, after: t.Optional(t.Numeric({ minimum: 0 })), limit: LIMIT }),
    detail: { description: 'A conversation kept on the account\'s Pod, in its order: the messages numbered after `after`, oldest first. { items: [{ id, sequence }], next }' },
  })
  .get('/chat/e2ee/vault', ({ user, query, set, headers }: any) =>
    relay(set, headers, 'vault list', () => vaultList(user, {
      kind: query.kind,
      cursor: query.cursor,
      limit: query.limit,
      withCiphertext: query.withCiphertext === 'true',
    })), {
    ...signedIn,
    query: t.Object({ kind: t.Optional(KIND), cursor: CURSOR, limit: LIMIT, withCiphertext: t.Optional(t.Union([t.Literal('true'), t.Literal('false')])) }),
    detail: { description: 'The chat vault\'s items, newest change first: locked history, recovery copies, keyword filters and settings. Without ciphertext unless withCiphertext=true (then 20 per page at most). { items, next }' },
  })
  .get('/chat/e2ee/vault/item', ({ user, query, set, headers }: any) =>
    relay(set, headers, 'vault get', () => vaultGet(user, query.itemKey)), {
    ...signedIn,
    query: t.Object({ itemKey: ITEM_KEY }),
    detail: { description: 'One vault item with its ciphertext. { itemKey, kind, keyId, version, modified, ciphertext }' },
  })
  .put('/chat/e2ee/vault', ({ user, body, set, headers }: any) =>
    relay(set, headers, 'vault put', () => vaultPut(user, body.item)), {
    ...signedIn,
    body: t.Object({
      item: t.Object({
        itemKey: ITEM_KEY,
        kind: KIND,
        ciphertext: t.String({ minLength: 4, maxLength: 256 * 1024 }),
        keyId: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' }),
        ifVersion: t.Optional(t.Integer({ minimum: 0 })),
      }),
    }),
    detail: { description: 'Store or replace one vault item. ifVersion is the version it was read at (0: must not exist yet); a stale one gets 409 VAULT_VERSION_CONFLICT. { itemKey, kind, keyId, version, modified }' },
  })
  .get('/chat/bsky/:nsid', ({ user, params, query, set, headers }: any) =>
    relay(set, headers, 'bluesky chat read', () => blueskyChat(user, 'GET', params.nsid, query)), {
    ...signedIn,
    params: t.Object({ nsid: BSKY_NSID }),
    detail: { description: 'A Bluesky chat read (chat.bsky.convo.*: listConvos, listConvoRequests, getConvo, getConvoMembers, getConvoForMembers, getConvoAvailability, getMessages, getLog; chat.bsky.group.listJoinRequests, getJoinLinkPreviews; chat.bsky.actor.getStatus), for people on Bluesky only. Not encrypted. Answers as Bluesky\'s chat service does.' },
  })
  .post('/chat/bsky/:nsid', ({ user, params, body, set, headers }: any) =>
    relay(set, headers, 'bluesky chat write', () => blueskyChat(user, 'POST', params.nsid, body ?? {})), {
    ...signedIn,
    params: t.Object({ nsid: BSKY_NSID }),
    body: t.Record(t.String(), t.Unknown()),
    detail: { description: 'A Bluesky chat write (sendMessage, sendMessageBatch, updateRead, updateAllRead, acceptConvo, leaveConvo, muteConvo, unmuteConvo, deleteMessageForSelf, addReaction, removeReaction, lockConvo, unlockConvo; chat.bsky.group.* to make and manage group chats, their join links and join requests). 400 BSKY_CHAT_REFUSED with details.upstream when the chat service refuses it.' },
  })
  .delete('/chat/e2ee/vault', ({ user, query, set, headers }: any) =>
    relay(set, headers, 'vault delete', () => vaultDelete(user, query.itemKey, query.ifVersion)), {
    ...signedIn,
    query: t.Object({ itemKey: ITEM_KEY, ifVersion: t.Optional(t.Numeric({ minimum: 1 })) }),
    detail: { description: 'Remove one vault item. { deleted }' },
  })

export default encryptedChatPlugin
