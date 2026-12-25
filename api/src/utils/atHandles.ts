const HANDLE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/i

/**
 * A Bluesky handle a person can be shown by, without its @; null for a DID, a web address, the network's
 * placeholder for a broken handle (handle.invalid) or anything else that isn't a handle.
 */
export function atHandleOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const handle = value.trim().replace(/^@/, '')
  return HANDLE.test(handle) && handle.toLowerCase() !== 'handle.invalid' ? handle : null
}
