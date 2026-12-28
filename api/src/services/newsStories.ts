/**
 * One entry for one event: articles of several sites that tell the same story, as the sidecar's own language model
 * and the words of their headlines say (SameStory there). It only joins pages it is nearly sure about, so some
 * articles about the same event still stand alone. The sidecar is sent addresses and headlines, never who reads them.
 */
import { discoveryRequest } from './Discovery'

const WAIT_MS = 3_000

/** What the sidecar takes for one page; it refuses the whole list over one that has more. */
const MAX_TITLE = 300
const MAX_SUBJECTS = 20

/** A page of another site about the same event. */
export interface Coverage {
  url: string
  title: string
  description: string | null
  image: string | null
  people: number
}

/** What a headline names, which joins headlines in different languages. */
export interface StorySubject { item: string, country: boolean }

type Page = Coverage & { coverage: Coverage[] }

const asCoverage = ({ url, title, description, image, people }: Coverage): Coverage => ({ url, title, description, image, people })

/** The list with each story in the place of its first page, the others in that one's coverage. As it was when the sidecar can't tell. */
export async function byStory<T extends Page>(pages: T[], about: readonly StorySubject[][] = []): Promise<T[]> {
  if (pages.length < 2) return pages
  const { stories } = await discoveryRequest<{ stories?: unknown }>('same-story', { pages: pages.map(({ url, title }, place) => ({ url, title: title.slice(0, MAX_TITLE), ...(about[place]?.length ? { about: about[place]!.slice(0, MAX_SUBJECTS) } : {}) })) }, WAIT_MS).catch((error) => {
    console.warn('[explore] stories unavailable:', error instanceof Error ? error.message : error)
    return { stories: [] }
  })
  const under = new Map<number, Coverage[]>()
  const taken = new Set<number>()
  for (const story of Array.isArray(stories) ? stories : []) {
    const places = [...new Set(Array.isArray(story) ? story : [])].filter((place): place is number => Number.isInteger(place) && place >= 0 && place < pages.length && !taken.has(place)).sort((a, b) => a - b)
    const [first, ...others] = places
    if (first === undefined || !others.length) continue
    for (const place of places) taken.add(place)
    under.set(first, others.map(place => asCoverage(pages[place]!)))
  }
  return pages.flatMap((page, place) => (under.has(place) ? [{ ...page, coverage: under.get(place)! }] : taken.has(place) ? [] : [page]))
}

/** The other pages of the story this one is in. */
export function coverageOf(url: string, pages: readonly Page[]): Coverage[] {
  const wanted = keyOf(url)
  for (const page of pages) {
    const story = [asCoverage(page), ...page.coverage]
    if (story.some(other => keyOf(other.url) === wanted)) return story.filter(other => keyOf(other.url) !== wanted)
  }
  return []
}

/** A page's address without what only says where its reader came from. */
function keyOf(address: string): string | null {
  try {
    const url = new URL(address)
    for (const name of [...url.searchParams.keys()]) if (/^(utm_\w+|fbclid|gclid)$/i.test(name)) url.searchParams.delete(name)
    return `${url.host.replace(/^www\./, '')}${url.pathname.replace(/\/+$/, '')}${url.search}`
  } catch {
    return null
  }
}
