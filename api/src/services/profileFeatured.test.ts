import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import User from '../decorater/User'
import { forgetProfiles } from './AccountProfiles'
import { accountFeatured, FeaturedUnavailable, pinnedPosts, toFeatured, type FeaturedSources } from './profileFeatured'
import ActivityPod from './ActivityPod'

const BOB = 'https://remote.example/users/bob'
const SOLO = 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz'

let stored: Record<string, unknown> = {}
const sent: any[] = []
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    if (request.method === 'POST') {
      sent.push(await request.json())
      return new Response(null, { status: 201 })
    }
    return Response.json(stored)
  },
})
afterAll(() => pod.stop(true))
beforeEach(() => { forgetProfiles(); sent.length = 0 })

function me() {
  const user = new User(undefined, 'ada')
  user.endpoint = pod.url.origin
  user.userName = 'ada'
  user.token = 'session'
  user.getWebId = () => `${pod.url.origin}/ada`
  return user
}

function sources(answer: (account: any) => unknown, own: Partial<FeaturedSources> = {}): FeaturedSources & { asked: unknown[] } {
  const asked: unknown[] = []
  return {
    asked,
    ask: async (account) => { asked.push(account); return answer(account) },
    ownPinned: async () => { throw new Error('not own') },
    ownTags: async () => { throw new Error('not own') },
    ...own,
    profiles: {
      fetchJson: async (url: string) => url === BOB ? { id: BOB, type: 'Person', preferredUsername: 'bob' } : null,
      blueskyProfile: async (actor: string) => actor === SOLO ? { did: SOLO, handle: 'solo.example' } : null,
    } as unknown as FeaturedSources['profiles'],
  }
}

describe('what an account features', () => {
  it('takes only addresses and hashtags it can show', () => {
    expect(toFeatured({
      read: true,
      pinned: [`${BOB}/1`, `${BOB}/1`, 'javascript:alert(1)', 5, `at://${SOLO}/app.bsky.feed.post/1`],
      tags: [{ name: 'StreetPhoto', posts: 42 }, { name: 'two words', posts: 1 }, { name: 'हिन्दी', posts: -1 }, null],
    })).toEqual({
      pinned: [`${BOB}/1`, `at://${SOLO}/app.bsky.feed.post/1`],
      tags: [{ name: 'StreetPhoto', posts: 42 }, { name: 'हिन्दी', posts: null }],
      arriving: true,
    })
    expect(toFeatured({ read: false, pinned: [`${BOB}/1`] })).toBeNull()
    expect(toFeatured(null)).toBeNull()
  })

  it('asks by the address of the network the account is on, and says when nothing could be read', async () => {
    const live = sources(() => ({ read: true, pinned: [], tags: [] }))
    await accountFeatured(me(), BOB, live)
    await accountFeatured(me(), SOLO, live)
    expect(live.asked).toEqual([{ actorUri: BOB }, { did: SOLO }])
    await expect(accountFeatured(me(), BOB, sources(() => { throw new Error('down') }))).rejects.toBeInstanceOf(FeaturedUnavailable)
  })

  it('reads the account\'s own from its Pod, and shows the pins when the hashtags are not allowed', async () => {
    const user = me()
    const pin = `${user.getWebId()}/data/1`
    const own = sources(() => null, { ownPinned: async () => [pin], ownTags: async () => { throw new Error('403') } })
    const actor = { id: user.getWebId(), type: 'Person', preferredUsername: 'ada' }
    own.profiles.fetchJson = async () => actor as any
    // Only an https address resolves to a profile, so the stand-in account gets one.
    user.getWebId = () => 'https://pod.example/ada'
    actor.id = user.getWebId()
    expect(await accountFeatured(user, user.getWebId(), own)).toMatchObject({ pinned: [pin], tags: [], arriving: false })
    expect(own.asked).toEqual([])
  })

  it('waits for posts on their way, then gives what there is', async () => {
    let reads = 0
    const arriving = { pinned: ['a', 'b'], tags: [], arriving: true }
    expect(await pinnedPosts(arriving, async () => (++reads < 2 ? ['a'] : ['a', 'b']), 2_000)).toEqual(['a', 'b'])
    expect(await pinnedPosts(arriving, async () => ['a'], 0)).toEqual(['a'])
    expect(await pinnedPosts({ ...arriving, pinned: [] }, async () => { throw new Error('not asked') })).toEqual([])
  })

  it('has your own older pins taken in, only when Memory lacks one', async () => {
    let asked = 0
    const own = { pinned: ['a', 'b'], tags: [], arriving: false, takeIn: async () => { asked++ } }
    expect(await pinnedPosts(own, async () => ['a', 'b'], 0)).toEqual(['a', 'b'])
    expect(asked).toBe(0)
    expect(await pinnedPosts(own, async () => (asked ? ['a', 'b'] : ['a']), 0)).toEqual(['a', 'b'])
    expect(asked).toBe(1)
    expect(await pinnedPosts({ ...own, takeIn: async () => { throw new Error('down') } }, async () => ['a'], 0)).toEqual(['a'])
  })
})

describe('pinning', () => {
  it('tells everyone about a public post, and only followers about one for followers', async () => {
    const user = me()
    const post = `${user.getWebId()}/data/1`
    stored = { id: post, type: 'Note', to: 'as:Public' }
    await ActivityPod.publishPin(user, post, true)
    expect(sent[0]).toMatchObject({ type: 'Add', object: post, target: `${user.getWebId()}/featured`, to: `${user.getWebId()}/followers` })
    expect(sent[0].cc).toContain('Public')
    stored = { id: post, type: 'Note', to: `${user.getWebId()}/followers` }
    await ActivityPod.publishPin(user, post, false)
    expect(sent[1]).toMatchObject({ type: 'Remove', object: post })
    expect(sent[1].cc).toBeUndefined()
  })
})
