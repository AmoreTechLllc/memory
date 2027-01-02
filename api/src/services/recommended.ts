/**
 * What may be recommended to someone. Posts pass the viewer's whole moderation in feedPostsByUri; this does the same
 * for people, and for the feeds and starter packs people make, which have no post to judge.
 *
 * An account's labels come from the viewer's own labelers and count as the viewer set them, adult content off unless
 * they turned it on. The sidecar is sent the accounts' public DIDs and the labelers, never who is asking. Only
 * ATProto accounts have labels. Labels that can't be read in time hide nobody, as in the feeds.
 */
import { labelerDefinitionsCache, queryLabels } from './labelLookup'
import { labelersToQuery, viewerLabelSettings, type PodSession } from './labelPreferences'
import type { TasteChoice } from './ProviderAccount'
import { DEFAULT_LABEL_SETTINGS, decideAccount, type ModerationAction } from './moderationDecision'

type Ids = ReadonlyArray<string | null | undefined>

const LIVE = { settings: viewerLabelSettings, labels: queryLabels, definitions: (labelers: readonly string[] | null) => labelerDefinitionsCache.get(labelers) }
export type LabelSources = typeof LIVE

/** What the viewer's label settings do to each of these accounts, by DID; those nothing is done to are left out. Never throws. */
export async function labelledAccounts(user: PodSession, ids: Ids, sources: LabelSources = LIVE): Promise<Map<string, ModerationAction>> {
  const dids = [...new Set(ids.filter((id): id is string => !!id?.startsWith('did:')))]
  if (!dids.length) return new Map()
  try {
    const settings = await sources.settings(user).catch(() => null)
    const labelers = labelersToQuery(settings)
    const [index, known] = await Promise.all([
      sources.labels(dids.map(uri => ({ uri })), labelers),
      labelers?.length === 0 ? null : sources.definitions(labelers).catch(() => null),
    ])
    return new Map(dids.flatMap((did): [string, ModerationAction][] => {
      const { action } = decideAccount(index.bySubject.get(did) ?? [], settings ?? DEFAULT_LABEL_SETTINGS, known?.definitions ?? null)
      return action === 'none' || action === 'inform' ? [] : [[did, action]]
    }))
  } catch (error) {
    console.warn('[recommended] labels unavailable:', error instanceof Error ? error.message : error)
    return new Map()
  }
}

/** A list without what is by an account the viewer's labels hide, cover or blur: a recommendation has no room for a warning. */
export async function withoutLabelled<T>(user: PodSession, items: T[], idsOf: (item: T) => Ids, sources?: LabelSources): Promise<T[]> {
  const labelled = await labelledAccounts(user, items.flatMap(item => [...idsOf(item)]), sources)
  return labelled.size ? items.filter(item => !idsOf(item).some(id => !!id && labelled.has(id))) : items
}

const handleOf = (text: string) => text.trim().replace(/^@/, '').toLowerCase()

/**
 * People somebody searched for. Those the viewer's labels hide are left out, unless the search is their whole handle
 * or DID, as on Bluesky. One whose picture or profile is behind a warning is listed without the picture and bio.
 */
export async function searchedPeople<T extends { did: string | null, handle: string | null, avatarUrl: string | null, note: string | null }>(
  user: PodSession, q: string, people: T[], sources?: LabelSources,
): Promise<T[]> {
  const labelled = await labelledAccounts(user, people.map(({ did }) => did), sources)
  const asked = handleOf(q)
  return people.flatMap((person) => {
    const action = person.did ? labelled.get(person.did) : undefined
    if (!action) return [person]
    if (action === 'hide' && handleOf(person.handle ?? '') !== asked && person.did!.toLowerCase() !== asked) return []
    return [{ ...person, avatarUrl: null, note: action === 'blur-media' ? person.note : null }]
  })
}

/** The posts whose authors the person wants less of: "Less like this" because of who wrote it, and nothing newer that asks for more of that post. */
export const postsOfUnwanted = (choices: readonly TasteChoice[]): string[] =>
  choices.filter(({ event, reason }) => event === 'less' && reason === 'person').map(({ post }) => post)
