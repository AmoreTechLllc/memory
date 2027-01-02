const DEFAULT_PUBLIC_APPVIEW_ORIGIN = 'https://public.api.bsky.app'
const DEFAULT_PRIVATE_APPVIEW_ORIGIN = 'https://api.bsky.app'
const DEFAULT_REQUEST_TIMEOUT_MS = 4000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_BATCH_SIZE = 25

const ALLOWED_PUBLIC_HOSTS = new Set(['public.api.bsky.app', 'api.bsky.app'])

export interface BlueskyProfileView {
  did: string
  handle: string
  displayName?: string
  description?: string
  avatar?: string
  banner?: string
  followersCount?: number
  followsCount?: number
  postsCount?: number
  /** labeler: whether the account runs a labeler. */
  associated?: { labeler?: boolean }
}

/** What the whole network has for a post; null for a count the AppView didn't give. */
export interface BlueskyPostCounts { like: number | null, repost: number | null, reply: number | null, quote: number | null }

/** A list, and who made it. */
export interface BlueskyListView {
  uri: string
  name: string
  purpose: 'curation' | 'moderation' | 'reference'
  description?: string | null
  avatar: string | null
  members: number | null
  creator: string
  creatorHandle: string | null
}
/** `adult`: labelled for adults, its maker too, or saying so itself. */
export interface BlueskyPackView { uri: string, name: string, creator: string, creatorHandle: string | null, members: number | null, adult: boolean }

// The same as in the sidecar's own pack search (PackSuggestions.ts, FeedDirectory.ts).
/** Labels that keep a pack, or its maker, from everyone. */
const HIDDEN_LABELS: ReadonlySet<unknown> = new Set(['!hide', '!takedown', '!warn', 'graphic-media', 'gore', 'spam'])
const ADULT_LABELS: ReadonlySet<unknown> = new Set(['porn', 'sexual', 'nudity'])
/** Packs for adults are often not labelled, but say so. */
const ADULT_WORDS = /(?:^|[^\p{L}\p{N}])(?:nsfw|18\+|porn\p{L}*|boob\p{L}*|nudes?|nudity|hentai|onlyfans|xxx|lewds?|smut|bdsm|fetish\p{L}*|kink\p{L}*|erotic\p{L}*)(?:$|[^\p{L}\p{N}])/iu
/** "No NSFW please" says the opposite. */
const ADULT_DENIED = /(?:^|[^\p{L}\p{N}])(?:no|not|non|never|without|zero|free of)[\s-]+(?:nsfw|porn\p{L}*|nudes?|nudity)(?![\p{L}\p{N}])/giu
const saysAdult = (words: string) => words.includes('🔞') || ADULT_WORDS.test(words.replace(ADULT_DENIED, ' '))
const labelsOf = ({ labels }: Json): unknown[] => (Array.isArray(labels) ? labels : []).map(objectOf).filter(({ neg }) => neg !== true).map(({ val }) => val)

type Json = Record<string, unknown>
const objectOf = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const lineOf = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
const countOf = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

/** Who may answer a thread: the rules its threadgate names, null for anyone, and the people its first post mentions. */
export interface ThreadLimits { author: string, allow: string[] | null, mentions: string[] }

export interface BlueskyAppViewClientOptions {
  publicOrigin?: string
  requestTimeoutMs?: number
  maxRetries?: number
  batchSize?: number
  fetchImpl?: typeof fetch
}

export interface BlueskyAppViewClientLogger {
  warn(message: string, meta?: Record<string, unknown>): void
}

const NOOP_LOGGER: BlueskyAppViewClientLogger = {
  warn: () => undefined,
}

function validateAllowedOrigin(raw: string | undefined, fallback: string): string {
  const value = raw?.trim() || fallback
  let url: URL
  try {
    url = new URL(value)
  } catch (err) {
    throw new Error(`Invalid Bluesky AppView origin: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (url.protocol !== 'https:') throw new Error('Bluesky AppView origin must use https://')
  if (url.username || url.password) throw new Error('Bluesky AppView origin must not include credentials')
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Bluesky AppView origin must not include path, query, or fragment')
  }
  if (!ALLOWED_PUBLIC_HOSTS.has(url.hostname)) {
    throw new Error(`Bluesky AppView host is not allowed: ${url.hostname}`)
  }

  return url.origin
}

function parsePositiveInteger(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function uniqueDids(dids: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const did of dids) {
    const trimmed = did.trim()
    if (!trimmed.startsWith('did:') || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function backoffDelayMs(attempt: number): number {
  return Math.min(1500, 200 * (2 ** attempt) + Math.floor(Math.random() * 75))
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
}

export class BlueskyAppViewClient {
  private readonly publicXrpcBase: string
  private readonly requestTimeoutMs: number
  private readonly maxRetries: number
  private readonly batchSize: number
  private readonly fetchImpl: typeof fetch

  constructor(
    options: BlueskyAppViewClientOptions = {},
    private readonly logger: BlueskyAppViewClientLogger = NOOP_LOGGER,
  ) {
    const origin = validateAllowedOrigin(options.publicOrigin, DEFAULT_PUBLIC_APPVIEW_ORIGIN)
    this.publicXrpcBase = `${origin}/xrpc`
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env, logger?: BlueskyAppViewClientLogger): BlueskyAppViewClient {
    return new BlueskyAppViewClient({
      publicOrigin: env.BSKY_PUBLIC_APPVIEW_ORIGIN || env.BSKY_APPVIEW_ORIGIN || DEFAULT_PUBLIC_APPVIEW_ORIGIN,
      requestTimeoutMs: parsePositiveInteger(env.BSKY_APPVIEW_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, 500, 15000),
      maxRetries: parsePositiveInteger(env.BSKY_APPVIEW_MAX_RETRIES, DEFAULT_MAX_RETRIES, 0, 5),
      batchSize: parsePositiveInteger(env.BSKY_APPVIEW_PROFILE_BATCH_SIZE, DEFAULT_BATCH_SIZE, 1, 25),
    }, logger)
  }

  static defaultPrivateOrigin(): string {
    return DEFAULT_PRIVATE_APPVIEW_ORIGIN
  }

  async getProfiles(dids: string[]): Promise<BlueskyProfileView[]> {
    const actors = uniqueDids(dids)
    if (actors.length === 0) return []

    const profiles: BlueskyProfileView[] = []
    for (let i = 0; i < actors.length; i += this.batchSize) {
      const batch = actors.slice(i, i + this.batchSize)
      const params = batch.map(did => `actors[]=${encodeURIComponent(did)}`).join('&')
      const data = await this.getJson<{ profiles?: BlueskyProfileView[] }>(`/app.bsky.actor.getProfiles?${params}`)
      for (const profile of data.profiles ?? []) {
        if (profile?.did && profile.handle) profiles.push(profile)
      }
    }
    return profiles
  }

  /** One account's detailed profile (description, counts, associated), by DID or handle; null when unknown. */
  async getProfile(actor: string): Promise<(BlueskyProfileView & Record<string, unknown>) | null> {
    if (!/^(did:(plc|web):[a-zA-Z0-9._:%-]{1,256}|[a-zA-Z0-9.-]{3,253})$/.test(actor)) return null
    try {
      const data = await this.getJson<BlueskyProfileView & Record<string, unknown>>(`/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor)}`)
      return data?.did && data.handle ? data : null
    } catch {
      return null
    }
  }

  /** Accounts found by name, with their descriptions and verification. Throws when the AppView fails. */
  async searchActors(name: string, limit = 25): Promise<Record<string, unknown>[]> {
    const data = await this.getJson<{ actors?: unknown }>(`/app.bsky.actor.searchActors?${new URLSearchParams({ q: name, limit: String(limit) })}`)
    return Array.isArray(data.actors) ? data.actors.filter((actor): actor is Record<string, unknown> => !!actor && typeof actor === 'object') : []
  }

  /** The account with this handle; null when nobody has it. Throws when the AppView fails, unlike getProfile. */
  async getAccountByHandle(handle: string): Promise<BlueskyProfileView | null> {
    const data = await this.getJson<{ profiles?: BlueskyProfileView[] }>(`/app.bsky.actor.getProfiles?actors=${encodeURIComponent(handle)}`)
    if (!Array.isArray(data?.profiles)) throw new Error('Bluesky AppView gave no profiles')
    return data.profiles.find(profile => profile?.did && profile.handle?.toLowerCase() === handle.toLowerCase()) ?? null
  }

  /** What these accounts' labelers (20 at most) say about themselves, labels included. Throws when the AppView fails. */
  async getLabelers(dids: readonly string[]): Promise<unknown[]> {
    const asked = uniqueDids([...dids]).slice(0, 20)
    if (!asked.length) return []
    const data = await this.getJson<{ views?: unknown }>(`/app.bsky.labeler.getServices?detailed=true&${asked.map(did => `dids=${encodeURIComponent(did)}`).join('&')}`)
    if (!Array.isArray(data?.views)) throw new Error('Bluesky AppView gave no labelers')
    return data.views
  }

  /** Which of these handles (25 at most) belong to an account, in lower case. Throws when the AppView fails. */
  async getKnownHandles(handles: readonly string[]): Promise<Set<string>> {
    const asked = [...new Set(handles)].slice(0, 25)
    if (!asked.length) return new Set()
    const data = await this.getJson<{ profiles?: Array<{ handle?: unknown } | null> }>(
      `/app.bsky.actor.getProfiles?${asked.map(handle => `actors=${encodeURIComponent(handle)}`).join('&')}`)
    return new Set((Array.isArray(data?.profiles) ? data.profiles : []).flatMap(profile => (typeof profile?.handle === 'string' ? [profile.handle.toLowerCase()] : [])))
  }

  /** Which of these accounts (30 at most) block this one, on their own or through a list. Throws when the AppView fails. */
  async getBlockersAmong(actor: string, others: readonly string[]): Promise<Set<string>> {
    const asked = uniqueDids([...others]).slice(0, 30)
    if (!asked.length) return new Set()
    const data = await this.getJson<{ relationships?: Array<{ did?: unknown, blockedBy?: unknown, blockedByList?: unknown } | null> }>(
      `/app.bsky.graph.getRelationships?actor=${encodeURIComponent(actor)}&${asked.map(did => `others=${encodeURIComponent(did)}`).join('&')}`)
    if (!Array.isArray(data?.relationships)) throw new Error('Bluesky AppView gave no relationships')
    return new Set(data.relationships
      .flatMap(found => (typeof found?.did === 'string' && (found.blockedBy || found.blockedByList) ? [found.did] : [])))
  }

  /** Which of these accounts (30 at most) follow this one. Throws when the AppView fails. */
  async getFollowersAmong(actor: string, others: readonly string[]): Promise<Set<string>> {
    const asked = uniqueDids([...others]).slice(0, 30)
    if (!asked.length) return new Set()
    const data = await this.getJson<{ relationships?: Array<{ did?: unknown, followedBy?: unknown } | null> }>(
      `/app.bsky.graph.getRelationships?actor=${encodeURIComponent(actor)}&${asked.map(did => `others=${encodeURIComponent(did)}`).join('&')}`)
    if (!Array.isArray(data?.relationships)) throw new Error('Bluesky AppView gave no relationships')
    return new Set(data.relationships.flatMap(found => (typeof found?.did === 'string' && found.followedBy ? [found.did] : [])))
  }

  /** A post as the network has it now (its CID, and the thread it belongs to); null when it isn't there. */
  async getPost(atUri: string): Promise<{ uri: string, cid: string, replyRootUri: string | null } | null> {
    try {
      const data = await this.getJson<{ posts?: Array<{ uri?: unknown, cid?: unknown, record?: { reply?: { root?: { uri?: unknown } } } }> }>(
        `/app.bsky.feed.getPosts?uris=${encodeURIComponent(atUri)}`)
      const post = data.posts?.find(({ uri }) => uri === atUri)
      const root = post?.record?.reply?.root?.uri
      return typeof post?.cid === 'string' ? { uri: atUri, cid: post.cid, replyRootUri: typeof root === 'string' ? root : null } : null
    } catch {
      return null
    }
  }

  /** A thread's limits, by its first post; null when the post isn't there. Throws when the AppView fails. */
  async getThreadLimits(atUri: string): Promise<ThreadLimits | null> {
    const data = await this.getJson<{ posts?: Array<{ uri?: unknown, author?: { did?: unknown }, record?: { facets?: unknown }, threadgate?: { record?: { allow?: unknown } } } | null> }>(
      `/app.bsky.feed.getPosts?uris=${encodeURIComponent(atUri)}`)
    if (!Array.isArray(data?.posts)) throw new Error('Bluesky AppView gave no posts')
    const post = data.posts.find(found => found?.uri === atUri)
    if (typeof post?.author?.did !== 'string') return null
    const list = (value: unknown) => (Array.isArray(value) ? value : []) as Array<Record<string, unknown> | null>
    const allow = post.threadgate?.record?.allow
    return {
      author: post.author.did,
      // No list means anyone; an empty one means nobody.
      allow: Array.isArray(allow) ? list(allow).map(rule => String(rule?.$type)) : null,
      mentions: list(post.record?.facets).flatMap(facet => list(facet?.features)
        .flatMap(feature => (feature?.$type === 'app.bsky.richtext.facet#mention' && typeof feature.did === 'string' ? [feature.did] : []))),
    }
  }

  /** How an account stands to others: whether it follows each, and is followed by them. Throws when the AppView fails. */
  async getRelations(actor: string, others: readonly string[]): Promise<Map<string, { following: boolean, followedBy: boolean }>> {
    const asked = uniqueDids([...others])
    const parts = Array.from({ length: Math.ceil(asked.length / 30) }, (_, i) => asked.slice(i * 30, (i + 1) * 30))
    const answers = await Promise.all(parts.map(async part => {
      const data = await this.getJson<{ relationships?: Array<{ $type?: unknown, did?: unknown, following?: unknown, followedBy?: unknown } | null> }>(
        `/app.bsky.graph.getRelationships?actor=${encodeURIComponent(actor)}&${part.map(did => `others=${encodeURIComponent(did)}`).join('&')}`)
      if (!Array.isArray(data?.relationships)) throw new Error('Bluesky AppView gave no relationships')
      return data.relationships
    }))
    return new Map(answers.flat().flatMap(found => (typeof found?.did === 'string'
      ? [[found.did, { following: Boolean(found.following), followedBy: Boolean(found.followedBy) }] as const] : [])))
  }

  /** The posts Bluesky shows in a thread; it leaves out answers the thread's limits don't allow. Throws when it fails. */
  async getThreadUris(atUri: string): Promise<Set<string>> {
    const data = await this.getJson<{ thread?: unknown }>(`/app.bsky.feed.getPostThread?uri=${encodeURIComponent(atUri)}&depth=1000&parentHeight=0`)
    const uris = new Set<string>()
    const left = [data?.thread]
    while (left.length) {
      const node = left.pop() as { post?: { uri?: unknown }, replies?: unknown } | null | undefined
      if (typeof node?.post?.uri !== 'string') continue
      uris.add(node.post.uri)
      if (Array.isArray(node.replies)) for (const reply of node.replies) left.push(reply)
    }
    if (!uris.size) throw new Error('Bluesky AppView gave no thread')
    return uris
  }

  /** What a post says: its record; null when it is gone or the AppView fails. */
  async getPostRecord(atUri: string): Promise<Record<string, unknown> | null> {
    try {
      const data = await this.getJson<{ posts?: Array<{ uri?: unknown, record?: unknown } | null> }>(`/app.bsky.feed.getPosts?uris=${encodeURIComponent(atUri)}`)
      const record = (Array.isArray(data?.posts) ? data.posts : []).find(post => post?.uri === atUri)?.record
      return record && typeof record === 'object' && !Array.isArray(record) ? record as Record<string, unknown> : null
    } catch {
      return null
    }
  }

  /** The counts of up to 25 posts, by address. A deleted or hidden post is missing. Throws when the AppView fails. */
  async getPostCounts(atUris: readonly string[]): Promise<Map<string, BlueskyPostCounts>> {
    const uris = [...new Set(atUris)].slice(0, 25)
    if (!uris.length) return new Map()
    const data = await this.getJson<{ posts?: Array<Record<string, unknown> | null> }>(
      `/app.bsky.feed.getPosts?${uris.map(uri => `uris=${encodeURIComponent(uri)}`).join('&')}`)
    const count = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 1_000_000_000 ? value : null)
    return new Map((Array.isArray(data?.posts) ? data.posts : []).flatMap((post): [string, BlueskyPostCounts][] =>
      typeof post?.uri === 'string' && uris.includes(post.uri)
        ? [[post.uri, { like: count(post.likeCount), repost: count(post.repostCount), reply: count(post.replyCount), quote: count(post.quoteCount) }]]
        : []))
  }

  /**
   * One page of what an account made, for its profile tabs: feed generators (getActorFeeds), starter packs
   * (getActorStarterPacks) or lists (getLists, curation and moderation lists). Throws when the AppView fails, so a
   * caller can tell "none" from "could not read".
   */
  async getActorCollection(
    kind: 'feeds' | 'starter-packs' | 'lists',
    actor: string,
    options: { limit?: number, cursor?: string } = {},
  ): Promise<{ items: Record<string, unknown>[], cursor: string | null }> {
    const method = kind === 'feeds' ? 'app.bsky.feed.getActorFeeds'
      : kind === 'starter-packs' ? 'app.bsky.graph.getActorStarterPacks'
        : 'app.bsky.graph.getLists'
    const key = kind === 'feeds' ? 'feeds' : kind === 'starter-packs' ? 'starterPacks' : 'lists'
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50)))
    const params = new URLSearchParams({ actor, limit: String(limit) })
    if (options.cursor) params.set('cursor', options.cursor)
    if (kind === 'lists') {
      params.append('purposes', 'curatelist')
      params.append('purposes', 'modlist')
    }
    const data = await this.getJson<Record<string, unknown>>(`/${method}?${params.toString()}`)
    const raw = data?.[key]
    const items = Array.isArray(raw) ? raw.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)) : []
    const cursor = typeof data?.cursor === 'string' && data.cursor.length <= 512 ? data.cursor : null
    return { items, cursor }
  }

  /** A list with up to 100 of its members (DIDs); null when there is no such list. Throws when the AppView fails. */
  async getList(uri: string, cursor?: string): Promise<{ list: BlueskyListView, members: string[], cursor: string | null } | null> {
    let data: Json
    try {
      data = await this.getJson<Json>(`/app.bsky.graph.getList?${new URLSearchParams({ list: uri, limit: '100', ...(cursor ? { cursor } : {}) })}`)
    } catch (error) {
      // What the AppView says of a list that is gone, or of an address without one.
      if (error instanceof Error && /HTTP 40[04]$/.test(error.message)) return null
      throw error
    }
    const raw = objectOf(data?.list)
    const creator = objectOf(raw.creator)
    const name = lineOf(raw.name)
    if (raw.uri !== uri || typeof creator.did !== 'string' || !uri.startsWith(`at://${creator.did}/`) || !name) throw new Error('Bluesky AppView gave no list')
    return {
      list: {
        uri,
        name,
        description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 3000) || null : null,
        purpose: raw.purpose === 'app.bsky.graph.defs#modlist' ? 'moderation' : raw.purpose === 'app.bsky.graph.defs#curatelist' ? 'curation' : 'reference',
        avatar: typeof raw.avatar === 'string' && raw.avatar.startsWith('https://') ? raw.avatar : null,
        members: countOf(raw.listItemCount),
        creator: creator.did,
        creatorHandle: lineOf(creator.handle) || null,
      },
      members: (Array.isArray(data.items) ? data.items : []).flatMap((item) => {
        const { did } = objectOf(objectOf(item).subject)
        return typeof did === 'string' && did.startsWith('did:') ? [did] : []
      }),
      cursor: typeof data.cursor === 'string' && data.cursor && data.cursor !== cursor ? data.cursor : null,
    }
  }

  /** Starter packs found by name, without those hidden from everyone. Throws when the AppView fails. */
  async searchStarterPacks(name: string, limit = 25): Promise<BlueskyPackView[]> {
    const data = await this.getJson<{ starterPacks?: unknown }>(`/app.bsky.graph.searchStarterPacks?${new URLSearchParams({ q: name, limit: String(limit) })}`)
    return (Array.isArray(data?.starterPacks) ? data.starterPacks : []).flatMap((found): BlueskyPackView[] => {
      const pack = objectOf(found)
      const creator = objectOf(pack.creator)
      const { name: given, description } = objectOf(pack.record)
      const called = lineOf(given)
      const labels = [...labelsOf(pack), ...labelsOf(creator)]
      if (labels.some(label => HIDDEN_LABELS.has(label))) return []
      const adult = labels.some(label => ADULT_LABELS.has(label)) || saysAdult(`${called}\n${typeof description === 'string' ? description : ''}`)
      return typeof pack.uri === 'string' && typeof creator.did === 'string' && pack.uri.startsWith(`at://${creator.did}/app.bsky.graph.starterpack/`) && called
        ? [{ uri: pack.uri, name: called, creator: creator.did, creatorHandle: lineOf(creator.handle) || null, members: countOf(pack.listItemCount), adult }]
        : []
    })
  }

  private async getJson<T>(pathAndQuery: string): Promise<T> {
    const url = `${this.publicXrpcBase}${pathAndQuery}`
    let lastError: unknown = null

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs)
      try {
        const response = await this.fetchImpl(url, {
          method: 'GET',
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        })
        clearTimeout(timeout)

        if (!response.ok) {
          if (attempt < this.maxRetries && isRetryableStatus(response.status)) {
            await delay(backoffDelayMs(attempt))
            continue
          }
          throw new Error(`Bluesky AppView request failed with HTTP ${response.status}`)
        }

        return await response.json() as T
      } catch (err) {
        clearTimeout(timeout)
        lastError = err
        if (attempt >= this.maxRetries) break
        await delay(backoffDelayMs(attempt))
      }
    }

    this.logger.warn('Bluesky AppView request exhausted retries', {
      path: pathAndQuery.split('?')[0],
      error: lastError instanceof Error ? lastError.message : String(lastError),
    })
    throw lastError instanceof Error ? lastError : new Error('Bluesky AppView request failed')
  }
}
