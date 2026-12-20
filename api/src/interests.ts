/**
 * The interests a person can pick in onboarding, and the hashtags each one stands for.
 *
 * An interest is followed as its hashtags, so "AI" brings in posts tagged #AI and
 * #ArtificialIntelligence alike, and the same tags decide which people, collections and
 * starter packs are suggested for it. Tags are kept the way the Pod stores a followed
 * hashtag: lower case, without the #, letters, digits and underscores only. Hashtags are
 * matched without regard to case on both protocols, so #AI and #ai are the same tag.
 *
 * Keep each list to tags people really use for that subject and close variants of them.
 * A tag that also means something unrelated pulls in posts nobody asked for.
 */

export type Interest = {
  /** Stable id stored in a person's choices. Never rename one; add a new id instead. */
  id: string
  /** The English label Paper shows. */
  label: string
  /** The hashtags this interest follows, the first being the main one. */
  tags: string[]
}

export const INTERESTS: readonly Interest[] = [
  { id: 'photography', label: 'Photography', tags: ['photography', 'photo', 'photos', 'photographer', 'streetphotography', 'filmphotography'] },
  { id: 'science', label: 'Science', tags: ['science', 'sciencemastodon', 'physics', 'biology', 'chemistry', 'astronomy'] },
  { id: 'books', label: 'Books & Literature', tags: ['books', 'reading', 'literature', 'bookstodon', 'booksky', 'amreading'] },
  { id: 'tv-film', label: 'TV & Film', tags: ['film', 'movies', 'tv', 'television', 'cinema', 'filmsky'] },
  { id: 'music', label: 'Music', tags: ['music', 'nowplaying', 'newmusic', 'musician', 'musicsky'] },
  { id: 'sports', label: 'Sports', tags: ['sports', 'sport', 'football', 'soccer', 'baseball', 'basketball'] },
  { id: 'food', label: 'Food', tags: ['food', 'cooking', 'recipes', 'foodie', 'baking'] },
  { id: 'climate', label: 'Climate', tags: ['climate', 'climatechange', 'climatecrisis', 'climateaction', 'sustainability'] },
  { id: 'design', label: 'Design', tags: ['design', 'graphicdesign', 'uxdesign', 'typography', 'webdesign'] },
  { id: 'politics', label: 'Politics', tags: ['politics', 'uspolitics', 'policy', 'elections'] },
  { id: 'art', label: 'Art', tags: ['art', 'mastoart', 'artsky', 'illustration', 'painting', 'digitalart'] },
  { id: 'tech', label: 'Tech', tags: ['tech', 'technology', 'programming', 'softwaredevelopment', 'webdev'] },
  { id: 'nba', label: 'NBA', tags: ['nba', 'nbatwitter', 'nbasky'] },
  { id: 'nfl', label: 'NFL', tags: ['nfl', 'nflsky'] },
  { id: 'parenting', label: 'Parenting', tags: ['parenting', 'parents', 'motherhood', 'fatherhood'] },
  { id: 'anime', label: 'Anime', tags: ['anime', 'manga', 'animesky'] },
  { id: 'ai', label: 'AI', tags: ['ai', 'artificialintelligence', 'machinelearning', 'llm', 'genai'] },
  { id: 'world-news', label: 'World News', tags: ['news', 'worldnews', 'breakingnews', 'international'] },
  { id: 'apple', label: 'Apple', tags: ['apple', 'ios', 'macos', 'iphone', 'ipad'] },
  { id: 'console-gaming', label: 'Console Gaming', tags: ['playstation', 'xbox', 'nintendo', 'nintendoswitch', 'consolegaming'] },
  { id: 'pc-gaming', label: 'PC Gaming', tags: ['pcgaming', 'steamdeck', 'pcgamer'] },
  { id: 'open-source', label: 'Open Source', tags: ['opensource', 'foss', 'freesoftware', 'linux', 'oss'] },
  { id: 'k-pop', label: 'K-Pop', tags: ['kpop', 'kpopsky'] },
  { id: 'entertainment', label: 'Entertainment', tags: ['entertainment', 'celebrity', 'popculture'] },
  { id: 'fashion', label: 'Fashion', tags: ['fashion', 'ootd', 'streetwear'] },
  { id: 'travel', label: 'Leisure & Travel', tags: ['travel', 'travelphotography', 'traveling', 'vacation'] },
  { id: 'fitness', label: 'Fitness', tags: ['fitness', 'workout', 'running', 'gym', 'cycling'] },
  { id: 'mental-health', label: 'Mental Health', tags: ['mentalhealth', 'mentalhealthawareness', 'selfcare', 'wellbeing'] },
  { id: 'pets-wildlife', label: 'Pets & Wildlife', tags: ['pets', 'catsofmastodon', 'dogsofmastodon', 'wildlife', 'birds', 'nature'] },
  { id: 'academia', label: 'Academia', tags: ['academia', 'academicchatter', 'phdlife', 'research', 'highered'] },
  { id: 'business-finance', label: 'Business & Finance', tags: ['business', 'finance', 'economics', 'investing', 'startups'] },
  { id: 'cars-evs', label: 'Cars & EVs', tags: ['cars', 'electricvehicles', 'carsofmastodon', 'automotive'] },
  { id: 'crafts-diy', label: 'Crafts & DIY', tags: ['crafts', 'diy', 'knitting', 'crochet', 'sewing', 'woodworking'] },
  { id: 'history', label: 'History', tags: ['history', 'histodons', 'historysky', 'archaeology'] },
  { id: 'beauty', label: 'Beauty', tags: ['beauty', 'makeup', 'skincare'] },
  { id: 'social-media', label: 'Social Media', tags: ['socialmedia', 'twittermigration', 'bluesky'] },
  { id: 'open-social-web', label: 'Open Social Web', tags: ['fediverse', 'opensocialweb', 'activitypub', 'atproto', 'mastodon', 'decentralization'] },
  { id: 'wwe', label: 'WWE', tags: ['wwe', 'wrestling', 'prowrestling', 'aew'] },
]

const BY_ID = new Map(INTERESTS.map((interest) => [interest.id, interest]))
const TAG_PATTERN = /^[a-z0-9_]{1,100}$/

/** The interest for an id, or undefined for an id that isn't in the list. */
export function interestById(id: string): Interest | undefined {
  return BY_ID.get(id)
}

/** Every hashtag the given interests stand for, without repeats, in the order the interests are given. */
export function tagsForInterests(ids: readonly string[]): string[] {
  const tags = new Set<string>()
  for (const id of ids) {
    for (const tag of BY_ID.get(id)?.tags ?? []) tags.add(tag)
  }
  return [...tags]
}

/** A hashtag the way the catalog keeps it: no #, lower case, or null when it can't be a tag. */
export function normalizeTag(value: string): string | null {
  const tag = value.trim().replace(/^#+/, '').normalize('NFKC').toLowerCase()
  return TAG_PATTERN.test(tag) ? tag : null
}

/** The interests whose tags include any of these hashtags, case ignored. */
export function interestsForTags(values: readonly string[]): string[] {
  const wanted = new Set(values.map(normalizeTag).filter((tag): tag is string => tag !== null))
  return INTERESTS.filter((interest) => interest.tags.some((tag) => wanted.has(tag))).map((interest) => interest.id)
}

/** Checks the catalog when this module loads, so a bad entry fails the build and tests rather than a sign-up. */
function assertCatalog() {
  const ids = new Set<string>()
  for (const interest of INTERESTS) {
    if (ids.has(interest.id)) throw new Error(`Interest id ${interest.id} is listed twice`)
    ids.add(interest.id)
    if (interest.tags.length === 0) throw new Error(`Interest ${interest.id} has no hashtags`)
    for (const tag of interest.tags) {
      if (!TAG_PATTERN.test(tag)) throw new Error(`Interest ${interest.id} has an invalid hashtag: ${tag}`)
    }
  }
}
assertCatalog()
