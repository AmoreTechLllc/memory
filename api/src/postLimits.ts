/**
 * Who may reply to a post and quote it, as its author chooses, in the words each network has for it:
 * GoToSocial's `interactionPolicy` (https://docs.gotosocial.org/en/latest/federation/interaction_controls/), which
 * Mastodon reads for quotes too, and Bluesky's threadgate and postgate records.
 *
 * A limit is only stated when there is one: a post that says nothing may be answered by anyone, and the account's
 * server gives it the usual quote policy. The people a post mentions may always answer it.
 */
export const REPLY_LIMITS = ['anyone', 'followers', 'following', 'mentioned', 'nobody'] as const
export const QUOTE_LIMITS = ['anyone', 'followers', 'nobody'] as const
export type ReplyLimit = typeof REPLY_LIMITS[number]
export type QuoteLimit = typeof QUOTE_LIMITS[number]
export interface PostLimits { canReply?: ReplyLimit | null, canQuote?: QuoteLimit | null }

const limits = (value: string | null | undefined): value is Exclude<ReplyLimit, 'anyone'> => Boolean(value) && value !== 'anyone'

/** The JSON-LD terms of an interaction policy; the ActivityStreams context does not define them. */
export const LIMITS_CONTEXT = {
  gts: 'https://gotosocial.org/ns#',
  interactionPolicy: { '@id': 'gts:interactionPolicy', '@type': '@id' },
  canReply: { '@id': 'gts:canReply', '@type': '@id' },
  canQuote: { '@id': 'gts:canQuote', '@type': '@id' },
  automaticApproval: { '@id': 'gts:automaticApproval', '@type': '@id' },
} as const

export interface InteractionPolicy {
  canReply?: { automaticApproval: string[] }
  canQuote?: { automaticApproval: string[] }
}

/** The post's limits for the fediverse, or null without any. Its author is always named: an empty list means anyone. */
export function interactionPolicyOf(author: string, { canReply, canQuote }: PostLimits, mentioned: readonly string[] = []): InteractionPolicy | null {
  if (!limits(canReply) && !limits(canQuote)) return null
  const list = (limit: string) => limit === 'followers' || limit === 'following' ? [`${author}/${limit}`] : []
  return {
    ...(limits(canReply) ? { canReply: { automaticApproval: [...new Set([author, ...list(canReply), ...mentioned])] } } : {}),
    ...(limits(canQuote) ? { canQuote: { automaticApproval: [author, ...list(canQuote)] } } : {}),
  }
}

const rule = (name: string) => ({ $type: `app.bsky.feed.threadgate#${name}` })
const REPLY_RULES: Record<Exclude<ReplyLimit, 'anyone'>, string[]> = {
  followers: ['followerRule', 'mentionRule'],
  following: ['followingRule', 'mentionRule'],
  mentioned: ['mentionRule'],
  nobody: [],
}

/**
 * The records that hold a Bluesky post's limits; each goes under the post's own key. Whoever the post mentions may
 * answer it whatever the limit, as on the fediverse.
 */
export function gateRecords(post: string, { canReply, canQuote }: PostLimits, createdAt: Date, mentions = false): { collection: string, record: Record<string, unknown> }[] {
  const common = { post, createdAt: createdAt.toISOString() }
  const rules = (limit: keyof typeof REPLY_RULES) => limit === 'nobody' && mentions ? REPLY_RULES.mentioned : REPLY_RULES[limit]
  return [
    ...(limits(canReply) ? [{ collection: 'app.bsky.feed.threadgate', record: { ...common, allow: rules(canReply).map(rule) } }] : []),
    // Bluesky has no rule for followers here, so it is nobody there: never more people than asked.
    ...(limits(canQuote) ? [{ collection: 'app.bsky.feed.postgate', record: { ...common, embeddingRules: [{ $type: 'app.bsky.feed.postgate#disableRule' }] } }] : []),
  ]
}
