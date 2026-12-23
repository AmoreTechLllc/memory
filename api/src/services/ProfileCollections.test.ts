import { beforeEach, describe, expect, it } from 'bun:test'
import { forgetProfiles } from './AccountProfiles'
import {
  CollectionsUnavailable,
  forgetCollections,
  fromBluesky,
  fromFeaturedCollection,
  profileCollections,
  type CollectionSources,
} from './ProfileCollections'

const BOB = 'https://remote.example/users/bob'
const DID = 'did:plc:abcdefghijklmnopqrstuvwx'
const SOLO = 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz'
const PACKS = `${BOB}/featured`

function actor(extra: Record<string, unknown> = {}) {
  return { id: BOB, type: 'Person', preferredUsername: 'bob', name: 'Bob', ...extra }
}

function pack(uri: string, name: string, extra: Record<string, unknown> = {}) {
  return { id: uri, type: 'FeaturedCollection', name, summary: '<p>Shingle &amp; tide</p>', totalItems: 12, ...extra }
}

function sources(
  docs: Record<string, any>,
  bsky: Record<string, any> = {},
  collections: (kind: string, did: string, cursor?: string) => Promise<{ items: any[], cursor: string | null }> = async () => ({ items: [], cursor: null }),
): CollectionSources & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    fetchJson: async url => { asked.push(url); return docs[url] ?? null },
    blueskyProfile: async a => bsky[a] ?? null,
    bluesky: async (kind, did, cursor) => { asked.push(`bsky:${kind}:${did}:${cursor ?? ''}`); return collections(kind, did, cursor) },
  }
}

beforeEach(() => {
  forgetProfiles()
  forgetCollections()
})

describe('fromBluesky', () => {
  it('reads a feed, a starter pack and both kinds of list, and only the account\'s own', () => {
    expect(fromBluesky('feeds', { uri: `at://${DID}/app.bsky.feed.generator/tides`, displayName: ' Tides ', likeCount: 41, avatar: 'https://cdn.example/a.jpg' }, DID))
      .toMatchObject({ name: 'Tides', likes: 41, avatarUrl: 'https://cdn.example/a.jpg' })
    expect(fromBluesky('starter-packs', { uri: `at://${DID}/app.bsky.graph.starterpack/3k`, listItemCount: 24, record: { name: 'Regulars', feeds: [{}, {}] } }, DID))
      .toMatchObject({ name: 'Regulars', members: 24, feeds: 2 })
    expect(fromBluesky('lists', { uri: `at://${DID}/app.bsky.graph.list/a`, name: 'Swim', purpose: 'app.bsky.graph.defs#curatelist', listItemCount: 11 }, DID))
      .toMatchObject({ purpose: 'curation', members: 11 })
    expect(fromBluesky('lists', { uri: `at://${DID}/app.bsky.graph.list/b`, name: 'Spam', purpose: 'app.bsky.graph.defs#modlist' }, DID)?.purpose).toBe('moderation')
    // A starter pack's backing list is not a list of its own.
    expect(fromBluesky('lists', { uri: `at://${DID}/app.bsky.graph.list/c`, name: 'Pack', purpose: 'app.bsky.graph.defs#referencelist' }, DID)).toBeNull()
    // Someone else's record, a bad uri or a picture that isn't public https is left out.
    expect(fromBluesky('feeds', { uri: `at://${SOLO}/app.bsky.feed.generator/x`, displayName: 'X' }, DID)).toBeNull()
    expect(fromBluesky('feeds', { uri: 'https://evil.example/x', displayName: 'X' }, DID)).toBeNull()
    expect(fromBluesky('feeds', { uri: `at://${DID}/app.bsky.feed.generator/y`, displayName: 'Y', avatar: 'http://127.0.0.1/a.png' }, DID)?.avatarUrl).toBeNull()
  })
})

describe('fromFeaturedCollection', () => {
  it('takes only a FeaturedCollection on the actor\'s host, with plain text', () => {
    expect(fromFeaturedCollection(pack(`${BOB}/packs/1`, 'Coast'), 'remote.example'))
      .toMatchObject({ uri: `${BOB}/packs/1`, name: 'Coast', description: 'Shingle & tide', members: 12 })
    expect(fromFeaturedCollection(pack('https://other.example/packs/1', 'Coast'), 'remote.example')).toBeNull()
    expect(fromFeaturedCollection({ ...pack(`${BOB}/packs/2`, 'Note'), type: 'Note' }, 'remote.example')).toBeNull()
  })
})

describe('profileCollections', () => {
  it('reads a Bluesky-only account\'s tab from the AppView, with its cursor', async () => {
    const src = sources({}, { [SOLO]: { did: SOLO, handle: 'solo.bsky.social' } }, async () => ({
      items: [{ uri: `at://${SOLO}/app.bsky.feed.generator/f`, displayName: 'Quiet', likeCount: 3 }],
      cursor: 'next1',
    }))
    const page = await profileCollections(SOLO, 'feeds', undefined, src)
    expect(page).toEqual({ items: [expect.objectContaining({ name: 'Quiet', likes: 3 })], cursor: 'next1' })
  })

  it('reads an ActivityPub account\'s starter packs from featuredCollections, and no feeds or lists', async () => {
    const src = sources({
      [BOB]: actor({ featuredCollections: PACKS }),
      [PACKS]: { id: PACKS, type: 'OrderedCollection', orderedItems: [`${BOB}/packs/1`, pack(`${BOB}/packs/2`, 'Film'), 'https://other.example/p', 'https://'] },
      [`${BOB}/packs/1`]: pack(`${BOB}/packs/1`, 'Coast'),
    })
    const packs = await profileCollections(BOB, 'starter-packs', undefined, src)
    expect(packs.items.map(row => row.name)).toEqual(['Coast', 'Film'])
    expect(src.asked).not.toContain('https://other.example/p')
    expect((await profileCollections(BOB, 'feeds', undefined, src)).items).toEqual([])
  })

  it('lists a pack once for an account on both networks', async () => {
    const src = sources({
      [BOB]: actor({ alsoKnownAs: [`at://${DID}`], featuredCollections: { id: PACKS, orderedItems: [pack(`${BOB}/packs/1`, 'Coast'), pack(`${BOB}/packs/3`, 'Only here')] } }),
      [`https://plc.directory/${DID}`]: { id: DID, alsoKnownAs: [BOB] },
    }, { [DID]: { did: DID, handle: 'bob.example' } }, async () => ({
      items: [{ uri: `at://${DID}/app.bsky.graph.starterpack/1`, listItemCount: 12, record: { name: 'coast' } }],
      cursor: null,
    }))
    const page = await profileCollections(BOB, 'starter-packs', undefined, src)
    expect(page.items.map(row => row.uri)).toEqual([`at://${DID}/app.bsky.graph.starterpack/1`, `${BOB}/packs/3`])
  })

  it('says it could not read rather than "none" when the AppView fails and nothing else answers', async () => {
    const src = sources({}, { [SOLO]: { did: SOLO, handle: 'solo.bsky.social' } }, async () => { throw new Error('down') })
    await expect(profileCollections(SOLO, 'lists', undefined, src)).rejects.toBeInstanceOf(CollectionsUnavailable)
  })

  it('keeps a page for a while, but not a failed read', async () => {
    let n = 0
    const src = sources({}, { [SOLO]: { did: SOLO, handle: 'solo.bsky.social' } }, async () => {
      n += 1
      if (n === 1) throw new Error('down')
      return { items: [], cursor: null }
    })
    await expect(profileCollections(SOLO, 'feeds', undefined, src)).rejects.toBeInstanceOf(CollectionsUnavailable)
    await profileCollections(SOLO, 'feeds', undefined, src)
    await profileCollections(SOLO, 'feeds', undefined, src)
    expect(n).toBe(2)
  })
})
