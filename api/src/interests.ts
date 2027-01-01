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
  /** What the interest is about, as Wikidata items: the same whatever word or language a post uses for it. */
  items: readonly string[]
  /**
   * The Wikidata item of each hashtag that clearly stands for one. #football is two sports, so it has none: a wrong
   * item is worse than no item.
   */
  tagItems: Readonly<Record<string, string>>
}

export const INTERESTS: readonly Interest[] = [
  { id: 'photography', label: 'Photography', tags: ['photography', 'photo', 'photos', 'photographer', 'streetphotography', 'filmphotography'],
    items: ['Q11633'], tagItems: { photography: 'Q11633', streetphotography: 'Q1851397' } },
  { id: 'science', label: 'Science', tags: ['science', 'sciencemastodon', 'physics', 'biology', 'chemistry', 'astronomy'],
    items: ['Q336'], tagItems: { science: 'Q336', physics: 'Q413', biology: 'Q420', chemistry: 'Q2329', astronomy: 'Q333' } },
  { id: 'books', label: 'Books & Literature', tags: ['books', 'reading', 'literature', 'bookstodon', 'booksky', 'amreading'],
    items: ['Q571', 'Q8242'], tagItems: { books: 'Q571', literature: 'Q8242' } },
  { id: 'tv-film', label: 'TV & Film', tags: ['film', 'movies', 'tv', 'television', 'cinema', 'filmsky'],
    items: ['Q289', 'Q11424'], tagItems: { film: 'Q11424', movies: 'Q11424', tv: 'Q289', television: 'Q289' } },
  { id: 'music', label: 'Music', tags: ['music', 'nowplaying', 'newmusic', 'musician', 'musicsky'],
    items: ['Q638'], tagItems: { music: 'Q638' } },
  { id: 'sports', label: 'Sports', tags: ['sports', 'sport', 'football', 'soccer', 'baseball', 'basketball'],
    items: ['Q349'], tagItems: { sports: 'Q349', sport: 'Q349', soccer: 'Q2736', baseball: 'Q5369', basketball: 'Q5372' } },
  { id: 'food', label: 'Food', tags: ['food', 'cooking', 'recipes', 'foodie', 'baking'],
    items: ['Q2095'], tagItems: { food: 'Q2095', cooking: 'Q38695', recipes: 'Q219239', baking: 'Q720398' } },
  { id: 'climate', label: 'Climate', tags: ['climate', 'climatechange', 'climatecrisis', 'climateaction', 'sustainability'],
    items: ['Q7937', 'Q125928'], tagItems: { climate: 'Q7937', climatechange: 'Q125928', climatecrisis: 'Q60933643', sustainability: 'Q219416' } },
  { id: 'design', label: 'Design', tags: ['design', 'graphicdesign', 'uxdesign', 'typography', 'webdesign'],
    items: ['Q82604'], tagItems: { design: 'Q82604', graphicdesign: 'Q185925', uxdesign: 'Q11248500', typography: 'Q159964', webdesign: 'Q190637' } },
  { id: 'politics', label: 'Politics', tags: ['politics', 'uspolitics', 'policy', 'elections'],
    items: ['Q7163'], tagItems: { politics: 'Q7163' } },
  { id: 'art', label: 'Art', tags: ['art', 'mastoart', 'artsky', 'illustration', 'painting', 'digitalart'],
    items: ['Q735'], tagItems: { art: 'Q735', painting: 'Q11629', digitalart: 'Q860372' } },
  { id: 'tech', label: 'Tech', tags: ['tech', 'technology', 'programming', 'softwaredevelopment', 'webdev'],
    items: ['Q11016'], tagItems: { tech: 'Q11016', technology: 'Q11016', programming: 'Q80006', softwaredevelopment: 'Q638608', webdev: 'Q386275' } },
  { id: 'nba', label: 'NBA', tags: ['nba', 'nbatwitter', 'nbasky'],
    items: ['Q155223'], tagItems: { nba: 'Q155223' } },
  { id: 'nfl', label: 'NFL', tags: ['nfl', 'nflsky'],
    items: ['Q1215884'], tagItems: { nfl: 'Q1215884' } },
  { id: 'parenting', label: 'Parenting', tags: ['parenting', 'parents', 'motherhood', 'fatherhood'],
    items: ['Q1217379'], tagItems: { parenting: 'Q1217379', motherhood: 'Q1956046', fatherhood: 'Q17996406' } },
  { id: 'anime', label: 'Anime', tags: ['anime', 'manga', 'animesky'],
    items: ['Q1107', 'Q8274'], tagItems: { anime: 'Q1107', manga: 'Q8274' } },
  { id: 'ai', label: 'AI', tags: ['ai', 'artificialintelligence', 'machinelearning', 'llm', 'genai'],
    items: ['Q11660'], tagItems: { ai: 'Q11660', artificialintelligence: 'Q11660', machinelearning: 'Q2539', llm: 'Q115305900', genai: 'Q117246174' } },
  { id: 'world-news', label: 'World News', tags: ['news', 'worldnews', 'breakingnews', 'international'],
    items: ['Q38926'], tagItems: { news: 'Q38926', breakingnews: 'Q1304122' } },
  { id: 'apple', label: 'Apple', tags: ['apple', 'ios', 'macos', 'iphone', 'ipad'],
    items: ['Q312'], tagItems: { apple: 'Q312', ios: 'Q48493', macos: 'Q14116', iphone: 'Q2766', ipad: 'Q2796' } },
  { id: 'console-gaming', label: 'Console Gaming', tags: ['playstation', 'xbox', 'nintendo', 'nintendoswitch', 'consolegaming'],
    items: ['Q6561427'], tagItems: { xbox: 'Q15281614', nintendo: 'Q8093', nintendoswitch: 'Q19610114', consolegaming: 'Q6561427' } },
  { id: 'pc-gaming', label: 'PC Gaming', tags: ['pcgaming', 'steamdeck', 'pcgamer'],
    items: ['Q4485157'], tagItems: { pcgaming: 'Q4485157', steamdeck: 'Q107542665' } },
  { id: 'open-source', label: 'Open Source', tags: ['opensource', 'foss', 'freesoftware', 'linux', 'oss'],
    items: ['Q1130645', 'Q341'], tagItems: { opensource: 'Q1130645', freesoftware: 'Q341', linux: 'Q388', oss: 'Q1130645' } },
  { id: 'k-pop', label: 'K-Pop', tags: ['kpop', 'kpopsky'],
    items: ['Q213665'], tagItems: { kpop: 'Q213665' } },
  { id: 'entertainment', label: 'Entertainment', tags: ['entertainment', 'celebrity', 'popculture'],
    items: ['Q173799'], tagItems: { entertainment: 'Q173799', celebrity: 'Q211236', popculture: 'Q131265' } },
  { id: 'fashion', label: 'Fashion', tags: ['fashion', 'ootd', 'streetwear'],
    items: ['Q12684'], tagItems: { fashion: 'Q12684', streetwear: 'Q2072372' } },
  { id: 'travel', label: 'Leisure & Travel', tags: ['travel', 'travelphotography', 'traveling', 'vacation'],
    items: ['Q61509', 'Q49389'], tagItems: { travel: 'Q61509', travelphotography: 'Q138679', traveling: 'Q61509' } },
  { id: 'fitness', label: 'Fitness', tags: ['fitness', 'workout', 'running', 'gym', 'cycling'],
    items: ['Q309252'], tagItems: { fitness: 'Q309252', running: 'Q105674' } },
  { id: 'mental-health', label: 'Mental Health', tags: ['mentalhealth', 'mentalhealthawareness', 'selfcare', 'wellbeing'],
    items: ['Q317309'], tagItems: { mentalhealth: 'Q317309', selfcare: 'Q4519653' } },
  { id: 'pets-wildlife', label: 'Pets & Wildlife', tags: ['pets', 'catsofmastodon', 'dogsofmastodon', 'wildlife', 'birds', 'nature'],
    items: ['Q39201', 'Q241741'], tagItems: { pets: 'Q39201', wildlife: 'Q241741', birds: 'Q5113', nature: 'Q7860' } },
  { id: 'academia', label: 'Academia', tags: ['academia', 'academicchatter', 'phdlife', 'research', 'highered'],
    items: ['Q1211427'], tagItems: { academia: 'Q1211427', research: 'Q42240', highered: 'Q136822' } },
  { id: 'business-finance', label: 'Business & Finance', tags: ['business', 'finance', 'economics', 'investing', 'startups'],
    items: ['Q4830453', 'Q43015'], tagItems: { business: 'Q4830453', finance: 'Q43015', economics: 'Q8134', startups: 'Q129238' } },
  { id: 'cars-evs', label: 'Cars & EVs', tags: ['cars', 'electricvehicles', 'carsofmastodon', 'automotive'],
    items: ['Q1420', 'Q13629441'], tagItems: { cars: 'Q1420', electricvehicles: 'Q13629441' } },
  { id: 'crafts-diy', label: 'Crafts & DIY', tags: ['crafts', 'diy', 'knitting', 'crochet', 'sewing', 'woodworking'],
    items: ['Q26384'], tagItems: { diy: 'Q26384', knitting: 'Q193188', crochet: 'Q208386', sewing: 'Q652122', woodworking: 'Q816871' } },
  { id: 'history', label: 'History', tags: ['history', 'histodons', 'historysky', 'archaeology'],
    items: ['Q309'], tagItems: { history: 'Q309', archaeology: 'Q23498' } },
  { id: 'beauty', label: 'Beauty', tags: ['beauty', 'makeup', 'skincare'],
    items: ['Q131207'], tagItems: { makeup: 'Q131207' } },
  { id: 'social-media', label: 'Social Media', tags: ['socialmedia', 'twittermigration', 'bluesky'],
    items: ['Q202833'], tagItems: { socialmedia: 'Q202833', bluesky: 'Q78194383' } },
  { id: 'open-social-web', label: 'Open Social Web', tags: ['fediverse', 'opensocialweb', 'activitypub', 'atproto', 'mastodon', 'decentralization'],
    items: ['Q30325419'], tagItems: { fediverse: 'Q30325419', activitypub: 'Q40463886' } },
  { id: 'wwe', label: 'WWE', tags: ['wwe', 'wrestling', 'prowrestling', 'aew'],
    items: ['Q35339'], tagItems: { wwe: 'Q35339', wrestling: 'Q131359', prowrestling: 'Q131359', aew: 'Q60324825' } },
]

const BY_ID = new Map(INTERESTS.map((interest) => [interest.id, interest]))
const TAG_PATTERN = /^[a-z0-9_]{1,100}$/
const ITEM_PATTERN = /^Q[1-9]\d*$/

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

/** The Wikidata items an interest is about, its own first and then those of its hashtags, without repeats. */
export function itemsForInterest(id: string): string[] {
  const interest = BY_ID.get(id)
  return interest ? [...new Set([...interest.items, ...Object.values(interest.tagItems)])] : []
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
  const itemOf = new Map<string, string>()
  for (const interest of INTERESTS) {
    if (ids.has(interest.id)) throw new Error(`Interest id ${interest.id} is listed twice`)
    ids.add(interest.id)
    if (interest.tags.length === 0) throw new Error(`Interest ${interest.id} has no hashtags`)
    for (const tag of interest.tags) {
      if (!TAG_PATTERN.test(tag)) throw new Error(`Interest ${interest.id} has an invalid hashtag: ${tag}`)
    }
    if (interest.items.length === 0) throw new Error(`Interest ${interest.id} has no Wikidata item`)
    for (const item of itemsForInterest(interest.id)) {
      if (!ITEM_PATTERN.test(item)) throw new Error(`Interest ${interest.id} has an invalid Wikidata item: ${item}`)
    }
    for (const [tag, item] of Object.entries(interest.tagItems)) {
      if (!interest.tags.includes(tag)) throw new Error(`Interest ${interest.id} has an item for #${tag}, which isn't one of its hashtags`)
      // One word, one meaning, in whichever interest it is.
      if ((itemOf.get(tag) ?? item) !== item) throw new Error(`#${tag} has two Wikidata items`)
      itemOf.set(tag, item)
    }
  }
}
assertCatalog()
