/**
 * "Followed by people you follow", and the order of suggested people. Off unless FRIEND_SUGGESTIONS_ENABLED is true.
 *
 * What stays private:
 *  - The account's follows are read from its Pod for this answer only. Neither they nor the result are stored or logged.
 *  - The sidecar is asked about one followed account at a time, in an order that has nothing to do with this account,
 *    and is never told who is asking.
 *  - Accounts that hide their follow list never count, and the answer gives a number, never which people.
 *
 * Open Interest Clusters (vendor/open-interest-clusters) puts these people and the interest matches in one order.
 */
import { createHash } from 'node:crypto'
import {
  createRecommendationCandidateId,
  createRecommendationFirstSessionOrchestrator,
  type RecommendationCandidate,
  type RecommendationCandidateSourceAdapter,
  type RecommendationColdStartCandidateSignals,
  type RecommendationProfileEntry,
} from '../../vendor/open-interest-clusters/index.js'
import { discoveryRequest, toSuggestion, type FollowSuggestion } from './Discovery'
import type { Viewer } from './Explore'

/** Follow lists read for one answer. The choice changes daily, so everyone followed counts in time. */
const MAX_LISTS = 40
const LIST_CONCURRENCY = 6
/** Lists not here by then don't count this time. The sidecar goes on reading them, so the next answer has them. */
const LISTS_WAIT_MS = 4000
/** One person in common says little, and would point at who it is. */
const MIN_SHARED = 2
const MAX_CHECKED = 40
const CHECK_BATCH = 10
const CHECK_TIMEOUT_MS = 6000
/** How sure a picked interest makes a match: two matched hashtags weigh a little more than two people in common. */
const INTEREST_CONFIDENCE = 0.5

export const friendSuggestionsEnabled = () => process.env.FRIEND_SUGGESTIONS_ENABLED === 'true'

export interface SharedFollow { account: FollowSuggestion, count: number }
export interface RankedSuggestion { account: FollowSuggestion, followedByCount: number }

const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/
const BRIDGED = 'https://bsky.brid.gy/ap/'
const accountId = (account: FollowSuggestion) => account.actorUri ?? account.did!
const askFor = (id: string) => (id.startsWith('did:') ? { did: id } : { actorUri: id })

/** A Bluesky account's own id in place of its bridged copy's, which is how the sidecar names it in a follow list. */
function ownId(id: string): string {
  if (!id.startsWith(BRIDGED)) return id
  try {
    const did = decodeURIComponent(id.slice(BRIDGED.length))
    return DID.test(did) ? did : id
  } catch {
    return id
  }
}

/** Followed accounts to read today, by a hash of the day and the account, so the order says nothing about who follows them. */
function listsToRead(viewer: Viewer, day: string): string[] {
  return [...new Set([...viewer.followed].map(ownId))]
    .filter(id => (DID.test(id) || id.startsWith('https://')) && !viewer.hidden.has(id.toLowerCase()))
    .map(id => ({ id, order: createHash('sha256').update(`${day}\n${id}`).digest('hex') }))
    .sort((a, b) => (a.order < b.order ? -1 : 1))
    .slice(0, MAX_LISTS)
    .map(({ id }) => id)
}

/** How many of the people the viewer follows follow each account the viewer doesn't, most first. */
async function sharedFollows(viewer: Viewer): Promise<[string, number][]> {
  const waiting = listsToRead(viewer, new Date().toISOString().slice(0, 10))
  const known = new Set([...viewer.followed].flatMap(id => [id, ownId(id)]).map(id => id.toLowerCase()))
  const hidden = new Set([...viewer.hidden].flatMap(id => [id, ownId(id)]).map(id => id.toLowerCase()))
  const counts = new Map<string, number>()
  const deadline = Date.now() + LISTS_WAIT_MS
  const worker = async () => {
    for (let id = waiting.shift(); id; id = waiting.shift()) {
      const left = deadline - Date.now()
      if (left <= 0) return
      const list = await discoveryRequest<{ ok?: unknown, follows?: unknown }>('follows', askFor(id), left).catch(() => null)
      if (list?.ok !== true || !Array.isArray(list.follows)) continue
      for (const followed of new Set(list.follows)) {
        if (typeof followed !== 'string') continue
        const key = followed.toLowerCase()
        if (!known.has(key) && !hidden.has(key)) counts.set(followed, (counts.get(followed) ?? 0) + 1)
      }
    }
  }
  await Promise.all(Array.from({ length: LIST_CONCURRENCY }, worker))
  return [...counts].filter(([, count]) => count >= MIN_SHARED).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
}

/** Accounts at least two people the viewer follows follow too, when those accounts asked to be found. */
export async function friendsOfFriends(viewer: Viewer): Promise<SharedFollow[]> {
  const shared = (await sharedFollows(viewer)).slice(0, MAX_CHECKED)
  const batches = Array.from({ length: Math.ceil(shared.length / CHECK_BATCH) }, (_, index) =>
    shared.slice(index * CHECK_BATCH, (index + 1) * CHECK_BATCH))
  const checked = await Promise.all(batches.map(async (batch) => {
    const body = await discoveryRequest<{ results?: unknown }>(
      'consent', { accounts: batch.map(([id]) => askFor(id)), show: true }, CHECK_TIMEOUT_MS,
    ).catch(() => null)
    const results = Array.isArray(body?.results) ? body.results : []
    return batch.flatMap(([id, count], index): SharedFollow[] => {
      const result = results[index]
      const account = result?.ok === true && (result.actorUri ?? result.did) === id ? toSuggestion(result.account) : null
      return account ? [{ account, count }] : []
    })
  }))
  return checked.flat()
}

function toCandidate(account: FollowSuggestion, observedAt: string): RecommendationCandidate {
  const identity = account.actorUri
    ? { kind: 'account' as const, protocol: 'activitypub' as const, nativeId: account.actorUri, provider: new URL(account.actorUri).hostname }
    : { kind: 'account' as const, protocol: 'atproto' as const, nativeId: account.did! }
  return {
    candidateId: createRecommendationCandidateId(identity),
    ...identity,
    // The sidecar read the account from its own server or the AppView.
    verification: { state: 'source_asserted' },
    availability: 'available',
    observedAt,
    metadata: { canonicalInterestIds: [], tags: account.tags, entityIds: [], languages: [] },
    provenance: [{ kind: 'provider_discovery', sourceId: 'paper-sidecar', observedAt, trustBoundary: 'same_provider' }],
  }
}

function toProfileEntry(tag: string, updatedAt: string): RecommendationProfileEntry {
  return {
    target: { kind: 'hashtag', key: tag },
    score: 1,
    confidence: INTEREST_CONFIDENCE,
    signalCount: 1,
    positiveSignalCount: 1,
    negativeSignalCount: 0,
    neutralSignalCount: 0,
    privacyBoundaries: ['local_only'],
    protocols: ['app_local'],
    sourceVisibilities: ['local_only'],
    updatedAt,
  }
}

/** Interest matches (in the sidecar's order) and shared follows as one list, best first. Accounts with neither reason are left out. */
export async function rankSuggestions(tags: string[], matches: FollowSuggestion[], shared: SharedFollow[], limit: number): Promise<RankedSuggestion[]> {
  const now = new Date().toISOString()
  const entries = new Map<string, { account: FollowSuggestion, candidate: RecommendationCandidate, signals: RecommendationColdStartCandidateSignals }>()
  matches.forEach((account, index) => {
    const candidate = toCandidate(account, now)
    if (!entries.has(candidate.candidateId)) entries.set(candidate.candidateId, { account, candidate, signals: { evidenceStrength: 1 - index / matches.length } })
  })
  for (const { account, count } of shared) {
    const candidate = toCandidate(account, now)
    const match = entries.get(candidate.candidateId)
    if (match) match.signals.followedByCount = count
    else entries.set(candidate.candidateId, { account, candidate, signals: { followedByCount: count } })
  }
  if (!entries.size) return []

  const source: RecommendationCandidateSourceAdapter = {
    id: 'paper-sidecar',
    protocols: ['activitypub', 'atproto'],
    candidateKinds: ['account'],
    authority: 'provider_native',
    transport: 'local',
    privacy: {
      sourceVisibility: 'public',
      accessBasis: 'public_web',
      containsPrivateData: false,
      containsThirdPartyData: false,
      serverSideProcessing: false,
      providerPolicyAllowsProcessing: true,
    },
    capabilities: ['discover', 'returns_public_metadata'],
    read: () => ({ candidates: [...entries.values()].map(({ candidate }) => candidate) }),
  }
  const { recommendations, sourceFailures } = await createRecommendationFirstSessionOrchestrator({
    engine: {
      readProfile: async () => ({
        schemaVersion: 'recommendation-profile.v1', updatedAt: now, signalCount: tags.length, entries: tags.map(tag => toProfileEntry(tag, now)),
      }),
    },
    sources: [source],
    candidateKinds: ['account'],
    // The sidecar checked that each account asked to be found, and the caller leaves out blocked and muted ones.
    evaluateEligibility: ({ candidate }) => ({ candidate: candidate.candidate, eligible: true, reasonCodes: ['eligible'], evaluatedAt: now }),
  }).execute({
    subjectId: 'viewer',
    requestId: 'explore-suggested',
    limit,
    candidateSignals: new Map([...entries].map(([id, { signals }]) => [id, signals])),
  })
  if (sourceFailures.length) throw new Error('The suggestions could not be ranked')
  return recommendations.flatMap(({ candidate }) => {
    const entry = entries.get(candidate.candidateId)
    return entry ? [{ account: entry.account, followedByCount: entry.signals.followedByCount ?? 0 }] : []
  })
}
