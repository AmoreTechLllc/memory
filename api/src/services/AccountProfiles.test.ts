import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import User from '../decorater/User'
import { ACTOR_ACCEPT, accountRelationships, AccountNotFound, accountProfile, follow, FollowBlocked, FollowSelf, forgetProfiles, NoAtprotoIdentity, plainText, publicProfile, requireOpenTo, SOURCES, unfollow, type ProfileSources } from './AccountProfiles'

const BOB = 'https://remote.example/users/bob'
const DID = 'did:plc:abcdefghijklmnopqrstuvwx'
const SOLO = 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz'
const calls: Array<{ method: string, path: string, body: any }> = []

const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null)
    calls.push({ method: request.method, path: url.pathname, body })
    if (url.pathname === '/api/notifications/alerts/subject') return Response.json({ posts: true, replies: false })
    if (url.pathname === '/api/atproto/records') return Response.json({ uri: `at://did:plc:aliceaaaaaaaaaaaaaaaaaaa/app.bsky.graph.follow/${body.rkey}`, cid: 'bafy' })
    return Response.json({})
  },
})
afterAll(() => pod.stop(true))

function account() {
  const user = new User()
  user.userId = 1
  user.endpoint = pod.url.origin
  user.userName = 'alice'
  user.token = 'pod-token'
  user.atprotoDid = 'did:plc:aliceaaaaaaaaaaaaaaaaaaa'
  return user
}

function bobActor(extra: Record<string, unknown> = {}) {
  return {
    id: BOB,
    type: 'Person',
    preferredUsername: 'bob',
    name: 'Bob',
    summary: '<p>Tide &amp; weather</p><p>Line two<br>three</p>',
    icon: { type: 'Image', url: 'https://remote.example/a.png' },
    image: { type: 'Image', url: 'http://127.0.0.1/banner.png' },
    manuallyApprovesFollowers: true,
    followers: `${BOB}/followers`,
    following: { totalItems: 7 },
    outbox: `${BOB}/outbox`,
    ...extra,
  }
}

function sources(docs: Record<string, any>, bsky: Record<string, any> = {}): ProfileSources {
  return {
    fetchJson: async url => docs[url] ?? null,
    blueskyProfile: async actor => bsky[actor] ?? null,
  }
}

beforeEach(() => {
  calls.length = 0
  forgetProfiles()
})

describe('profiles read from where the account lives', () => {
  it('takes the address of a Bluesky profile page, as the Pod names a Bluesky follower, for the account it shows', async () => {
    const read = sources({}, { [SOLO]: { did: SOLO, handle: 'solo.example' }, 'solo.example': { did: SOLO, handle: 'solo.example' } })
    for (const id of [`https://bsky.app/profile/${encodeURIComponent(SOLO)}`, `https://bsky.app/profile/${SOLO}`, 'https://bsky.app/profile/solo.example']) {
      forgetProfiles()
      expect(await publicProfile(id, read)).toMatchObject({ id: SOLO, protocol: 'atproto', uri: null, did: SOLO })
    }
    for (const id of ['https://bsky.app/profile/%E0%A4%A', `https://bsky.app/profile/${SOLO}/post/3k`, `https://bsky.app.evil.example/profile/${SOLO}`]) {
      await expect(publicProfile(id, read)).rejects.toBeInstanceOf(AccountNotFound)
    }
  })

  it('follows such a follower back with a Bluesky follow of their DID, and then says it does', async () => {
    const page = `https://bsky.app/profile/${encodeURIComponent(SOLO)}`
    const read = sources({}, { [SOLO]: { did: SOLO, handle: 'solo.example' } })
    expect(await follow(account(), page, async () => new Set(), read, async () => [])).toEqual({ following: true, requested: false })
    expect(calls.find(c => c.path === '/api/atproto/records')?.body).toMatchObject({ collection: 'app.bsky.graph.follow', record: { subject: SOLO } })
    expect(await accountRelationships(account(), [page], { followed: async () => new Set([SOLO]), requested: async () => false }, read))
      .toEqual([{ id: page, isSelf: false, following: true, requested: false }])
  })

  it('reads a fediverse actor, its counts and its bio as text, and drops a private picture', async () => {
    const p = await publicProfile(BOB, sources({
      [BOB]: bobActor(),
      [`${BOB}/followers`]: { totalItems: 42 },
      [`${BOB}/outbox`]: { totalItems: 9 },
    }))
    expect(p).toMatchObject({
      id: BOB, protocol: 'activitypub', uri: BOB, did: null, handle: '@bob@remote.example', name: 'Bob',
      avatarUrl: 'https://remote.example/a.png', bannerUrl: null, bio: 'Tide & weather\n\nLine two\nthree',
      counts: { posts: 9, followers: 42, following: 7 }, locked: true, alertsAllow: 'followers', verifiedBy: null,
    })
  })

  it('finds @user@host through WebFinger', async () => {
    const p = await publicProfile('@bob@remote.example', sources({
      'https://remote.example/.well-known/webfinger?resource=acct%3Abob%40remote.example': { links: [{ rel: 'self', type: 'application/activity+json', href: BOB }] },
      [BOB]: bobActor(),
    }))
    expect(p.id).toBe(BOB)
  })

  it('refuses an actor whose id is not the address it was read at', async () => {
    await expect(publicProfile(BOB, sources({ [BOB]: bobActor({ id: 'https://elsewhere.example/bob' }) }))).rejects.toBeInstanceOf(AccountNotFound)
  })

  it('treats an account as one on both networks only when both sides point at each other', async () => {
    const linked = sources(
      { [BOB]: bobActor({ alsoKnownAs: [`at://${DID}`] }), [`https://plc.directory/${DID}`]: { id: DID, alsoKnownAs: ['at://bob.example', BOB] } },
      { [DID]: { did: DID, handle: 'bob.example', associated: { activitySubscription: { allowSubscriptions: 'mutuals' } } } },
    )
    expect(await publicProfile(BOB, linked)).toMatchObject({ protocol: 'both', uri: BOB, did: DID, alertsAllow: 'mutuals' })
    forgetProfiles()
    expect(await publicProfile(DID, linked)).toMatchObject({ protocol: 'both', id: BOB, did: DID })

    forgetProfiles()
    const oneSided = sources(
      { [BOB]: bobActor({ alsoKnownAs: [`at://${DID}`] }), [`https://plc.directory/${DID}`]: { id: DID, alsoKnownAs: ['at://bob.example'] } },
    )
    expect(await publicProfile(BOB, oneSided)).toMatchObject({ protocol: 'activitypub', did: null })
  })

  it('reads a Bluesky-only account from the AppView', async () => {
    const p = await publicProfile('solo.bsky.social', sources({}, {
      'solo.bsky.social': { did: SOLO, handle: 'solo.bsky.social', displayName: 'Solo', description: 'a < b', postsCount: 3, followersCount: 4, followsCount: 5,
        associated: { activitySubscription: { allowSubscriptions: 'none' } },
        verification: { verifiedStatus: 'valid', trustedVerifierStatus: 'none', verifications: [{ issuer: 'did:plc:z72i7hdynmk6r22z27h6tvur', isValid: true, createdAt: '2026-02-03T00:00:00Z' }] } },
    }))
    expect(p.verifiedBy).toMatchObject([{ name: 'Bluesky', trusted: false }])
    expect(p).toMatchObject({ id: SOLO, protocol: 'atproto', handle: '@solo.bsky.social', bio: 'a < b', counts: { posts: 3, followers: 4, following: 5 }, alertsAllow: 'none' })
  })

  it('keeps the HTML of a bio with links, and only of one', async () => {
    const summary = '<p>Tides on <a href="https://bob.example/tides">my site</a></p>'
    const linked = await publicProfile(BOB, sources({ [BOB]: bobActor({ summary }) }))
    expect(linked).toMatchObject({ bio: 'Tides on my site', bioHtml: summary })
    forgetProfiles()
    expect((await publicProfile(BOB, sources({ [BOB]: bobActor() }))).bioHtml).toBeUndefined()
    forgetProfiles()
    expect((await publicProfile(BOB, sources({ [BOB]: bobActor({ summary: summary + 'x'.repeat(20_000) }) }))).bioHtml).toBeUndefined()
  })

  it('reads a Bridgy Fed copy as the fediverse account it stands for', async () => {
    const COPY = 'did:plc:bridgedcopyaaaaaaaaaaaaa'.slice(0, 32)
    const ORIGINAL = 'https://fedizen.example/pub/person/01ABC'
    const view = { did: COPY, handle: 'damon.fedizen.example.ap.brid.gy', displayName: 'Damon' }
    const doc = (extra: Record<string, unknown> = {}) => ({
      id: COPY,
      alsoKnownAs: ['at://damon.fedizen.example.ap.brid.gy', ORIGINAL],
      service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://atproto.brid.gy' }],
      ...extra,
    })
    const actor = { id: ORIGINAL, type: 'Person', preferredUsername: 'damon', name: 'Damon Outlaw' }
    const p = await publicProfile(COPY, sources({ [`https://plc.directory/${COPY}`]: doc(), [ORIGINAL]: actor }, { [COPY]: view }))
    expect(p).toMatchObject({ id: ORIGINAL, uri: ORIGINAL, did: null, protocol: 'activitypub', handle: '@damon@fedizen.example', name: 'Damon Outlaw' })

    // Not the bridge's PDS, a link to another host, or an actor that isn't at its address: the copy stays a copy.
    for (const [docs, why] of [
      [{ [`https://plc.directory/${COPY}`]: doc({ service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.example' }] }), [ORIGINAL]: actor }, 'pds'],
      [{ [`https://plc.directory/${COPY}`]: doc({ alsoKnownAs: ['https://elsewhere.example/u/damon'] }), 'https://elsewhere.example/u/damon': { ...actor, id: 'https://elsewhere.example/u/damon' } }, 'host'],
      [{ [`https://plc.directory/${COPY}`]: doc(), [ORIGINAL]: { ...actor, id: 'https://fedizen.example/other' } }, 'id'],
    ] as const) {
      forgetProfiles()
      const kept = await publicProfile(COPY, sources(docs as Record<string, any>, { [COPY]: view }))
      expect({ why, protocol: kept.protocol, did: kept.did }).toEqual({ why, protocol: 'atproto', did: COPY })
    }
  })

  it('finds the account behind a copy whose DID document names none, or that has a handle of its own', async () => {
    const COPY = 'did:plc:bridgedcopyaaaaaaaaaaaaa'.slice(0, 32)
    const ORIGINAL = 'https://fedizen.example/pub/person/01ABC'
    const doc = { id: COPY, alsoKnownAs: ['at://x'], service: [{ id: '#atproto_pds', serviceEndpoint: 'https://atproto.brid.gy' }] }
    const actor = { id: ORIGINAL, type: 'Person', preferredUsername: 'damon', name: 'Damon' }
    const labels = [{ src: COPY, val: 'bridged-from-bridgy-fed-activitypub' }]
    const read = (view: Record<string, unknown>, keeps: string | null, website = ORIGINAL) => {
      forgetProfiles()
      return publicProfile(COPY, {
        ...sources({ [`https://plc.directory/${COPY}`]: doc, [website]: actor }, { [COPY]: { did: COPY, website, ...view } }),
        bridgedDid: async uri => (uri === ORIGINAL ? keeps : null),
      })
    }
    expect(await read({ handle: 'damon.fedizen.example.ap.brid.gy' }, COPY)).toMatchObject({ id: ORIGINAL, did: null })
    expect(await read({ handle: 'damon.example', labels }, COPY, 'https://fedizen.example/@damon')).toMatchObject({ id: ORIGINAL, did: null })
    // The bridge keeps another account for that actor, or none; or nothing says that this is a copy.
    expect(await read({ handle: 'damon.fedizen.example.ap.brid.gy' }, SOLO)).toMatchObject({ id: COPY, protocol: 'atproto' })
    expect(await read({ handle: 'damon.fedizen.example.ap.brid.gy' }, null)).toMatchObject({ id: COPY, protocol: 'atproto' })
    expect(await read({ handle: 'damon.example' }, COPY)).toMatchObject({ id: COPY, protocol: 'atproto' })
  })

  it('adds this account\'s follow and bell, and knows its own profile', async () => {
    const src = sources({ [BOB]: bobActor() })
    const followed = { followed: async () => new Set([BOB]) }
    expect(await accountProfile(account(), BOB, followed, src)).toMatchObject({ following: true, requested: false, isSelf: false, alerts: { posts: true, replies: false } })
    const waiting = { followed: async () => new Set<string>(), requested: async (_u: unknown, uri: string) => uri === BOB }
    expect(await accountProfile(account(), BOB, waiting, src)).toMatchObject({ following: false, requested: true })
    const self = await accountProfile(account(), 'did:plc:aliceaaaaaaaaaaaaaaaaaaa', followed, sources({}, {
      'did:plc:aliceaaaaaaaaaaaaaaaaaaa': { did: 'did:plc:aliceaaaaaaaaaaaaaaaaaaa', handle: 'alice.example' },
    }))
    expect(self).toMatchObject({ isSelf: true, following: false })
  })

  it('keeps tags out of a bio and caps it', () => {
    expect(plainText('<script>x</script><b>hi</b> &#x1F30A; &lt;3')).toBe('xhi 🌊 <3')
    expect(plainText('a'.repeat(3000)).length).toBe(2000)
  })
})

const unblocked = async () => new Set<string>()

describe('the profile of someone who blocks the reader', () => {
  it('reads as no account at all, asked for by any of their ids, and others open', async () => {
    const src = sources({ [BOB]: bobActor() }, { 'solo.bsky.social': { did: SOLO, handle: 'solo.bsky.social' }, [SOLO]: { did: SOLO, handle: 'solo.bsky.social' } })
    const blocks = async (ids: Array<string | null>) => ids.includes(SOLO)
    for (const id of [SOLO, '@solo.bsky.social']) await expect(requireOpenTo(account(), id, blocks, src)).rejects.toBeInstanceOf(AccountNotFound)
    await requireOpenTo(account(), BOB, blocks, src)
  })
})

describe('follow and unfollow by one path', () => {
  it('follows nobody across a block, whichever of their ids it names', async () => {
    const src = sources({}, { [SOLO]: { did: SOLO, handle: 'solo.bsky.social' } })
    await expect(follow(account(), SOLO, async ids => new Set(ids), src, async () => [])).rejects.toBeInstanceOf(FollowBlocked)
    expect(calls.some(c => c.path === '/api/atproto/records')).toBe(false)
  })

  it('follows a fediverse account through the Pod and says a locked one is a request', async () => {
    expect(await follow(account(), BOB, unblocked, sources({ [BOB]: bobActor() }))).toEqual({ following: false, requested: true })
    expect(calls).toContainEqual(expect.objectContaining({ path: '/api/followable/follow', body: expect.objectContaining({ objectUri: BOB }) }))
    expect(calls.some(c => c.path === '/api/atproto/records')).toBe(false)
  })

  it('follows a Bluesky-only account with a follow record', async () => {
    const src = sources({}, { [SOLO]: { did: SOLO, handle: 'solo.bsky.social' } })
    expect(await follow(account(), SOLO, unblocked, src, async () => [])).toEqual({ following: true, requested: false })
    const write = calls.find(c => c.path === '/api/atproto/records')!
    expect(write.body).toMatchObject({ collection: 'app.bsky.graph.follow', record: { $type: 'app.bsky.graph.follow', subject: SOLO } })
  })

  it('writes no second follow record, and says when the account has no Bluesky identity', async () => {
    const src = sources({}, { [SOLO]: { did: SOLO, handle: 'solo.bsky.social' } })
    expect(await follow(account(), SOLO, unblocked, src, async () => ['3laaaaaaaaaaa'])).toEqual({ following: true, requested: false })
    expect(calls.some(c => c.path === '/api/atproto/records')).toBe(false)
    const user = account()
    user.atprotoDid = null as any
    await expect(follow(user, SOLO, unblocked, src, async () => [])).rejects.toBeInstanceOf(NoAtprotoIdentity)
  })

  it('unfollows on both networks and refuses the account itself', async () => {
    const src = sources(
      { [BOB]: bobActor({ alsoKnownAs: [`at://${DID}`] }), [`https://plc.directory/${DID}`]: { id: DID, alsoKnownAs: [BOB] } },
      { [DID]: { did: DID, handle: 'bob.example' } },
    )
    await unfollow(account(), BOB, src, async () => ['3laaaaaaaaaaa'])
    const undo = calls.find(c => c.path === '/alice/outbox')!
    expect(undo.body).toMatchObject({ type: 'Undo', object: { type: 'Follow', object: BOB } })
    expect(calls).toContainEqual(expect.objectContaining({ path: '/api/atproto/records/delete', body: { collection: 'app.bsky.graph.follow', rkey: '3laaaaaaaaaaa' } }))

    await expect(follow(account(), 'did:plc:aliceaaaaaaaaaaaaaaaaaaa', unblocked, sources({}, {
      'did:plc:aliceaaaaaaaaaaaaaaaaaaa': { did: 'did:plc:aliceaaaaaaaaaaaaaaaaaaa', handle: 'alice.example' },
    }))).rejects.toBeInstanceOf(FollowSelf)
  })
})

it('a list of people is checked at once, and only open fediverse follows are asked about', async () => {
  const me: any = { atprotoDid: 'did:plc:me', getWebId: () => 'https://pod.example/me' }
  const asked: string[] = []
  const answers = await accountRelationships(me, ['https://a.example/ann', 'did:plc:bob', 'https://c.example/cat', 'did:plc:dee', 'https://pod.example/me', 'https://a.example/ann', 'https://bsky.brid.gy/ap/did:plc:bob'], {
    followed: async () => new Set(['https://a.example/ann', 'did:plc:bob']),
    requested: async (_user, id) => { asked.push(id); return true },
  }, sources({}))
  expect(answers).toEqual([
    { id: 'https://a.example/ann', following: true, requested: false, isSelf: false },
    { id: 'did:plc:bob', following: true, requested: false, isSelf: false },
    { id: 'https://c.example/cat', following: false, requested: true, isSelf: false },
    { id: 'did:plc:dee', following: false, requested: false, isSelf: false },
    { id: 'https://pod.example/me', following: false, requested: false, isSelf: true },
    { id: 'https://bsky.brid.gy/ap/did:plc:bob', following: true, requested: false, isSelf: false },
  ])
  expect(asked).toEqual(['https://c.example/cat'])
})

it('someone on both networks is followed by either address, and a slow server holds nobody up', async () => {
  const me: any = { atprotoDid: 'did:plc:me', getWebId: () => 'https://pod.example/me' }
  const linked = sources({
    [BOB]: bobActor({ alsoKnownAs: [`at://${DID}`] }),
    [`https://plc.directory/${DID}`]: { id: DID, alsoKnownAs: ['at://bob.example', BOB] },
  }, { [DID]: { did: DID, handle: 'bob.example' } })
  const by = (followed: string[], from = linked, wait?: number) =>
    accountRelationships(me, [BOB, DID], { followed: async () => new Set(followed), requested: async () => false }, from, wait)
  expect((await by([DID])).map(({ following }) => following)).toEqual([true, true])
  expect((await by([BOB])).map(({ following }) => following)).toEqual([true, true])
  expect((await by([])).map(({ following }) => following)).toEqual([false, false])
  forgetProfiles()
  const slow = { fetchJson: () => new Promise<null>(() => {}), blueskyProfile: () => new Promise<null>(() => {}) }
  expect((await by([DID], slow, 20)).map(({ following }) => following)).toEqual([false, true])
})

describe('reading an actor from its server', () => {
  // Addresses of public hosts by number: no name has to be resolved, and `fetch` never leaves this test.
  const ACTOR = 'https://8.8.8.8/users/ana'
  const answers = (target: string) => (async (url: any) => String(url) === ACTOR
    ? new Response(null, { status: 302, headers: { location: target } })
    : Response.json({ id: ACTOR, preferredUsername: 'ana' }, { headers: { 'content-type': 'application/activity+json' } })) as unknown as typeof fetch
  const sidecar = ['FEDIFY_SIDECAR_URL', 'ACTIVITYPODS_SIDECAR_URL', 'GOOGLE_SAFE_BROWSING_API_KEY'] as const

  it('takes no other server\'s word for it after a redirect', async () => {
    const real = globalThis.fetch
    const env = sidecar.map(name => [name, process.env[name]] as const)
    for (const name of sidecar) delete process.env[name]
    try {
      globalThis.fetch = answers('https://1.1.1.1/fake')
      expect(await SOURCES.fetchJson(ACTOR, ACTOR_ACCEPT)).toBeNull()
      globalThis.fetch = answers('https://8.8.8.8/@ana.json')
      expect((await SOURCES.fetchJson(ACTOR, ACTOR_ACCEPT))?.id).toBe(ACTOR)
    } finally {
      globalThis.fetch = real
      for (const [name, value] of env) if (value !== undefined) process.env[name] = value
    }
  })
})
