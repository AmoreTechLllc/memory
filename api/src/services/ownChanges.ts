/**
 * Which requests change something the account's other open apps keep a copy of: what it hides or marks (keyword
 * filters, label settings, mutes, blocks, lists), whom it follows, and its bookmarks. Once one went through, the
 * account's stream says so (services/accountStream), and those apps read it again.
 *
 * Only changes made through Memory are known here. One made on the Pod's own pages or in another app is found when the
 * app next reads.
 */
import { noteAccountChanges, type AccountChange } from './accountStream'
import { API_PREFIX } from '../apiPrefix'

const SETTINGS = /^\/(at\/moderation\/|accounts\/(follow|unfollow)$|follows$)/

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

/** After a response: tells the account's open apps what it changed. Without the word they find out when they next read. */
export function noteOwnChange({ request, path, body, set, user }: any): void {
  const what = changedBy(request.method, path, body)
  if (!what || !user?.userId || Number(set.status ?? 200) >= 400) return
  noteAccountChanges([{ account: user.getWebId(), what }]).then(() => { failing = false }, (error) => {
    if (!failing) console.warn('[ownChanges] Could not tell the account\'s open apps:', error instanceof Error ? error.message : error)
    failing = true
  })
}
