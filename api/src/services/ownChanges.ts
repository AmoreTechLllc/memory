/**
 * Which requests change something the account's other open apps keep a copy of: what it hides or marks (keyword
 * filters, label settings, mutes, blocks, lists), whom it follows, and its bookmarks. Once one went through, the
 * account's stream says so (services/accountStream), and those apps read it again.
 *
 * Only changes made through Memory are known here. One made on the Pod's own pages or in another app is found when the
 * app next reads.
 */
import { noteAccountChanges, type AccountChange } from './accountStream'
import { forgetViewerReads } from './viewerReads'
import { API_PREFIX } from '../apiPrefix'

const SETTINGS = /^\/(at\/moderation\/|accounts\/(follow|unfollow)$|follows$|hashtags\/follows$)/

/** What a request that went through changed. Null: nothing the other apps keep. */
export function changedBy(method: string, path: string, body?: unknown): AccountChange | null {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null
  const route = path.startsWith(`${API_PREFIX}/`) ? path.slice(API_PREFIX.length) : path
  if (route === '/bookmarks') return 'bookmarks'
  if (SETTINGS.test(route)) return 'settings'
  // Keyword filters are kept encrypted in the vault. Its other items belong to encrypted chat, which has its own word.
  if (route === '/chat/e2ee/vault' && (body as { item?: { kind?: unknown } } | null)?.item?.kind === 'filters') return 'settings'
  return null
}

let failing = false

/** Signed-in requests under way that change something if they go through. */
const expected = new WeakMap<Request, { account: string, what: AccountChange }>()

/** Before a route runs, once its user is signed in. */
export function expectOwnChange({ request, path, body, user }: any): void {
  const what = user?.userId ? changedBy(request.method, path, body) : null
  // Without an address the account has no stream; its request goes on as always.
  const account = what && user.getWebId?.()
  if (account) expected.set(request, { account, what })
}

/**
 * Answers a request, and tells the account's open apps what it changed if it went through; without the word they find
 * out when they next read. Around the whole app, because Elysia runs an after-response hook of a nested app for none of
 * its routes when it is not compiled ahead of time.
 */
export async function handleNotingOwnChange(request: Request, handle: (request: Request) => Response | Promise<Response>): Promise<Response> {
  const response = await handle(request)
  const change = expected.get(request)
  // Also when it failed: part of it may have gone through.
  if (change) forgetViewerReads(change.account)
  if (change && response.ok) {
    noteAccountChanges([change]).then(() => { failing = false }, (error) => {
      if (!failing) console.warn('[ownChanges] Could not tell the account\'s open apps:', error instanceof Error ? error.message : error)
      failing = true
    })
  }
  return response
}
