/**
 * The address of the account's own Pod Settings page for content labels and adult content
 * (/settings/moderation/rules on the Pod's website), for an app to send the person there: adult content is turned
 * on only there, by the account owner.
 *
 * The Pod's website is where its authorization agent sends people to approve apps (its
 * interop:hasAuthorizationRedirectEndpoint), so the page is on that origin. Read with the account's own session,
 * only from its own provider, and kept per provider for an hour. null when it can't be found.
 */
import { readAsAccount } from './podRead'

export const POD_LABEL_SETTINGS_PATH = '/settings/moderation/rules'
const TTL_MS = 60 * 60_000
const TIMEOUT_MS = 2500
const cache = new Map<string, { url: string | null, at: number }>()

type Account = { webId: string, token: string, endpoint: string }

function originOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

export async function podLabelSettingsUrl(
  account: Account,
  read: (url: string) => Promise<Record<string, unknown>> = async url =>
    (await readAsAccount({ token: account.token, webId: account.webId }, url, {
      accept: 'application/ld+json, application/json;q=0.9',
      timeout: TIMEOUT_MS,
      retry: 0,
    })).json() as Promise<Record<string, unknown>>,
  now = Date.now(),
): Promise<string | null> {
  const provider = originOf(account.endpoint)
  if (!provider || !account.webId || !account.token) return null
  const cached = cache.get(provider)
  if (cached && now - cached.at < TTL_MS) return cached.url
  let url: string | null = null
  try {
    const actor = await read(account.webId)
    const agentUri = actor['interop:hasAuthorizationAgent']
    // The account's session goes only to its own provider.
    if (typeof agentUri === 'string' && originOf(agentUri) === provider) {
      const agent = await read(agentUri)
      const website = originOf(agent['interop:hasAuthorizationRedirectEndpoint'])
      if (website) url = `${website}${POD_LABEL_SETTINGS_PATH}`
    }
  } catch {
    url = null
  }
  cache.set(provider, { url, at: now })
  if (cache.size > 500) cache.delete(cache.keys().next().value as string)
  return url
}

/** For tests. */
export function clearPodSettingsUrlCache() {
  cache.clear()
}
