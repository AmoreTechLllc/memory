import { describe, expect, it } from 'bun:test'
import { createProfileDirectory, withAuthorProfiles, type KnownProfile, type ProfileDirectorySources } from './profileDirectory'
import { peopleFor } from './PodNotifications'
import { atHandleOf } from '../utils/atHandles'
import { actorImageUrl } from '../utils/actorImages'

const ADA = 'did:plc:adaadaadaadaadaadaadaada'
const BOB = 'did:plc:bobbobbobbobbobbobbobbob'
const CAROL = 'https://social.example/users/carol'
const ada: KnownProfile = { name: 'Ada', handle: '@ada.bsky.social', avatar: 'https://cdn.example/ada.jpg' }
const carol: KnownProfile = { name: 'Carol', handle: '@carol@social.example', avatar: 'https://social.example/carol.png' }

function fake(over: Partial<ProfileDirectorySources> = {}, kept = new Map<string, KnownProfile>()) {
  const asked: string[][] = []
  const actors: string[] = []
  const sources: ProfileDirectorySources = {
    stored: async (dids, uris) => new Map([...dids, ...uris].flatMap((id): Array<[string, KnownProfile]> => (kept.has(id) ? [[id, kept.get(id)!]] : []))),
    readBluesky: async dids => { asked.push(dids); return new Map(dids.includes(ADA) ? [[ADA, ada]] : []) },
    readActor: async uri => { actors.push(uri); if (uri === CAROL) kept.set(CAROL, carol) },
    ...over,
  }
  return { sources, asked, actors, kept }
}

describe('handles on a page of posts', () => {
  const bridged = `https://bsky.brid.gy/ap/${ADA}`
  const profiles = async () => new Map([[bridged, { name: 'Ada', handle: '@ada.bsky.social@bsky.brid.gy', avatar: null }]])

  it('are the account server\'s own for authors and reposters, never made from the address', async () => {
    const post = (authorWebId: string) => ({ source: 'activitypub', authorWebId, authorName: 'Ada', repostGroup: { actors: [{ actorId: bridged, displayName: 'Ada' }] } })
    const [known, unknown] = await withAuthorProfiles([post(bridged), post(CAROL)] as never[], profiles as never) as unknown as Array<{ authorHandle: string | null, repostGroup: { actors: Array<{ handle: string | null }> } }>
    expect(known.authorHandle).toBe('@ada.bsky.social@bsky.brid.gy')
    expect(known.repostGroup.actors[0].handle).toBe('@ada.bsky.social@bsky.brid.gy')
    expect(unknown).toMatchObject({ authorHandle: null, authorDisplayName: null })
  })
})

describe('profile directory', () => {
  it('reads what Memory lacks on both networks', async () => {
    const { sources, asked, actors } = fake()
    const found = await createProfileDirectory(sources)([ADA, CAROL, 'not an account'])
    expect(found.get(ADA)).toEqual(ada)
    expect(found.get(CAROL)).toEqual(carol)
    expect([asked, actors]).toEqual([[[ADA]], [CAROL]])
  })

  it('reads an account that is stored without a handle or a picture', async () => {
    const { sources } = fake({}, new Map([[ADA, { name: null, handle: null, avatar: null }]]))
    expect((await createProfileDirectory(sources)([ADA])).get(ADA)).toEqual(ada)
  })

  it('asks once: for people asking at the same time, and for an account nobody knows', async () => {
    const { sources, asked } = fake()
    const profilesOf = createProfileDirectory(sources)
    await Promise.all([profilesOf([BOB]), profilesOf([BOB])])
    expect((await profilesOf([BOB])).has(BOB)).toBe(false)
    expect(asked).toEqual([[BOB]])
  })

  it('waits only a moment for a slow server, and has the answer the next time', async () => {
    let answer = () => {}
    const slow = new Promise<void>(resolve => { answer = resolve })
    const { sources } = fake({ readActor: async () => { await slow; kept.set(CAROL, carol) } })
    const kept = new Map<string, KnownProfile>()
    sources.stored = async (_dids, uris) => new Map(uris.filter(uri => kept.has(uri)).map(uri => [uri, kept.get(uri)!]))
    const profilesOf = createProfileDirectory(sources, 20)
    expect((await profilesOf([CAROL])).size).toBe(0)
    answer()
    await Bun.sleep(5)
    expect((await profilesOf([CAROL])).get(CAROL)).toEqual(carol)
  })

  it('waits longer for a name than for a picture', async () => {
    const readActor = async () => { await Bun.sleep(80) }
    const took = async (known: KnownProfile[]) => {
      const { sources } = fake({ readActor }, new Map(known.map((profile): [string, KnownProfile] => [CAROL, profile])))
      const started = Date.now()
      await createProfileDirectory(sources, 1000, 10)([CAROL])
      return Date.now() - started
    }
    expect(await took([{ ...carol, avatar: null }])).toBeLessThan(60)
    expect(await took([])).toBeGreaterThanOrEqual(75)
  })

  it('a network that fails costs only what it would have added', async () => {
    const { sources } = fake({ readBluesky: async () => { throw new Error('down') } })
    const found = await createProfileDirectory(sources)([ADA, CAROL])
    expect([...found.keys()]).toEqual([CAROL])
  })
})

describe('posts and people shown', () => {
  const post = { authorWebId: ADA, authorName: ADA, authorAvatar: null, source: 'atproto' }

  it('gives posts the handle and picture they lack, and leaves alone what they have', async () => {
    const lookup = createProfileDirectory(fake().sources)
    const [plain, own] = await withAuthorProfiles([post, { ...post, authorName: 'x.example', authorAvatar: 'https://a.example/x.png' }], lookup)
    expect(plain).toMatchObject({ authorName: 'ada.bsky.social', authorDisplayName: 'Ada', authorAvatar: ada.avatar })
    expect(own).toMatchObject({ authorName: 'x.example', authorAvatar: 'https://a.example/x.png' })
  })

  it('names reposters, and shows the page when the lookup fails', async () => {
    const reposted = { ...post, repostGroup: { actors: [{ actorId: CAROL, displayName: CAROL }] } }
    const [item] = await withAuthorProfiles([reposted], createProfileDirectory(fake().sources))
    expect(item.repostGroup.actors[0] as object).toMatchObject({ displayName: 'Carol', avatar: carol.avatar })
    expect(await withAuthorProfiles([post], async () => { throw new Error('no database') })).toEqual([post])
  })

  it('gives someone only on Bluesky their DID, also when the Pod names them by their profile page', async () => {
    const page = `https://bsky.app/profile/${encodeURIComponent(ADA)}`
    for (const did of [ADA, null]) {
      const people = await peopleFor([{ uri: page, did, handle: 'ada.example' }], async () => new Map())
      expect(people.get(page)).toMatchObject({ id: ADA, name: 'ada.example', handle: '@ada.example', protocol: 'atproto' })
    }
  })

  it('Activity never shows a DID as a name or a handle', async () => {
    const lookup = createProfileDirectory(fake().sources)
    const people = await peopleFor([{ did: ADA, handle: ADA }, { did: BOB, handle: null }], lookup)
    expect(people.get(ADA)).toMatchObject({ name: 'Ada', handle: '@ada.bsky.social', avatarUrl: ada.avatar })
    expect(people.get(BOB)).toMatchObject({ id: BOB, name: 'Bluesky account', handle: null, avatarUrl: null })
  })
})

describe('what counts as a handle or a picture', () => {
  it('handles', () => {
    expect(['@ada.bsky.social', 'example.com'].map(atHandleOf)).toEqual(['ada.bsky.social', 'example.com'])
    expect([ADA, CAROL, 'handle.invalid', 'ada', '', null].map(atHandleOf)).toEqual([null, null, null, null, null, null])
  })

  it('pictures: an address, an image, a link or a list of them, public ones only', () => {
    const url = 'https://social.example/a.png'
    expect([url, { type: 'Image', url }, [{ type: 'Image', url }], { url: [{ type: 'Link', href: url }] }].map(v => actorImageUrl(v))).toEqual([url, url, url, url])
    expect([null, {}, [], 'javascript:alert(1)', { url: 'http://127.0.0.1/a.png' }].map(v => actorImageUrl(v))).toEqual([null, null, null, null, null])
  })
})
