import { describe, expect, test } from 'bun:test'
import User from '../decorater/User'
import { assertEditable, buildPostEditUpdate, PostEditError } from './postEdit'
import { publishedSensitive } from '../postPayload'

const ENDPOINT = 'https://pod.example'
const WEB_ID = `${ENDPOINT}/alice`
const NOTE_URI = `${ENDPOINT}/alice/data/as/note/abc`
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'

function alice(): User {
  const user = new User()
  user.userId = 1
  user.userName = 'alice'
  user.endpoint = ENDPOINT
  user.token = 'token'
  return user
}

function storedNote(overrides: Record<string, unknown> = {}) {
  return {
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: NOTE_URI,
    type: 'Note',
    attributedTo: WEB_ID,
    content: 'Old text #old',
    published: '2026-12-19T11:00:00.000Z',
    updated: '2026-12-19T11:00:00.000Z',
    to: [`${WEB_ID}/followers`, PUBLIC],
    attachment: [{ type: 'Image', mediaType: 'image/png', url: 'https://pod.example/alice/data/file/1.png' }],
    tag: [
      { type: 'Mention', href: 'https://elsewhere.example/bob', name: '@bob@elsewhere.example' },
      { type: 'Hashtag', name: '#old', href: `${ENDPOINT}/tags/old` },
    ],
    'apods:editHistory': '[]',
    ...overrides,
  }
}

describe('assertEditable', () => {
  test('accepts the user\'s own note', () => {
    expect(assertEditable(alice(), NOTE_URI, storedNote())).toBe('note')
  })

  test('refuses a post attributed to someone else', () => {
    expect(() => assertEditable(alice(), NOTE_URI, storedNote({ attributedTo: 'https://pod.example/bob' })))
      .toThrow(PostEditError)
  })

  test('refuses an object whose id is not the post', () => {
    expect(() => assertEditable(alice(), NOTE_URI, storedNote({ id: `${ENDPOINT}/alice/data/as/note/other` })))
      .toThrow(PostEditError)
  })

  test('refuses objects that are not notes or articles', () => {
    expect(() => assertEditable(alice(), NOTE_URI, storedNote({ type: 'Question' }))).toThrow(PostEditError)
  })
})

describe('buildPostEditUpdate', () => {
  test('keeps who may answer, however the Pod names the term', () => {
    for (const term of ['canReply', 'http://joinmastodon.org/ns#canReply']) {
      const update = buildPostEditUpdate(alice(), storedNote({ [term]: WEB_ID }), { content: 'New text' } as Parameters<typeof buildPostEditUpdate>[2], 'note')
      expect((update.object as Record<string, unknown>)[term]).toBe(WEB_ID)
    }
  })

  const update = buildPostEditUpdate(alice(), storedNote(), { content: 'New text #fresh', hashtags: ['#fresh'] }, 'note')
  const object = update.object as Record<string, unknown>

  test('is an Update by the author with the post\'s audience', () => {
    expect(update.type).toBe('Update')
    expect(update.actor).toBe(WEB_ID)
    expect(update.to).toEqual([`${WEB_ID}/followers`, PUBLIC])
  })

  test('changes the text and keeps everything else as stored', () => {
    expect(object.id).toBe(NOTE_URI)
    expect(object.content).toMatch(/^<p>New text <a href="[^"]+\/tags\/fresh" class="mention hashtag" rel="tag">#fresh<\/a><\/p>$/)
    expect(object.published).toBe('2026-12-19T11:00:00.000Z')
    expect(object.attachment).toEqual(storedNote().attachment)
    expect(object.to).toEqual(storedNote().to)
  })

  test('keeps mentions and replaces hashtags', () => {
    const tags = object.tag as Array<Record<string, unknown>>
    expect(tags.find(tag => tag.type === 'Mention')?.href).toBe('https://elsewhere.example/bob')
    expect(tags.filter(tag => tag.type === 'Hashtag').map(tag => tag.name)).toEqual(['#fresh'])
  })

  test('links and tells someone the edit mentions for the first time, once', () => {
    const mentions = [
      { name: '@bob@elsewhere.example', uri: 'https://elsewhere.example/bob', href: 'https://elsewhere.example/bob' },
      { name: '@carol@remote.example', uri: 'https://remote.example/carol', href: 'https://remote.example/carol' },
    ]
    const update = buildPostEditUpdate(alice(), storedNote(), { content: 'Hi @bob@elsewhere.example and @carol@remote.example', mentions }, 'note')
    const { tag, cc } = update.object as { tag: Array<Record<string, unknown>>, cc: string[] }
    expect(tag.filter(entry => entry.type === 'Mention').map(entry => entry.href)).toEqual(['https://elsewhere.example/bob', 'https://remote.example/carol'])
    expect(cc.filter(uri => uri === 'https://remote.example/carol')).toHaveLength(1)
    expect(update.cc).toEqual(cc)
  })

  test('leaves updated and the edit history to the Pod', () => {
    expect(object.updated).toBeUndefined()
    expect(object['apods:editHistory']).toBeUndefined()
  })
})

describe('buildPostEditUpdate: content warnings and sensitive', () => {
  test('adds a note\'s warning and the sensitive flag, keeping the stored context with the term added', () => {
    const update = buildPostEditUpdate(alice(), storedNote(), { content: 'New text', summary: 'Spoilers', sensitive: false }, 'note')
    const object = update.object as Record<string, unknown>
    expect(object.summary).toBe('Spoilers')
    expect(object.sensitive).toBe(true)
    expect(object['@context']).toEqual(['https://www.w3.org/ns/activitystreams', { sensitive: 'as:sensitive' }])
  })

  test('removes the warning and the flag when the edit drops them, whatever the stored spelling', () => {
    const update = buildPostEditUpdate(alice(), storedNote({ summary: 'Old', 'as:sensitive': true }), { content: 'New text', summary: null, sensitive: false }, 'note')
    const object = update.object as Record<string, unknown>
    expect(object.summary).toBeUndefined()
    expect(object.sensitive).toBeUndefined()
    expect(object['as:sensitive']).toBeUndefined()
    expect(object['@context']).toBe('https://www.w3.org/ns/activitystreams')
  })

  test('publishes the same flag Memory stores for the edit (publishedSensitive)', () => {
    const edits = [
      { summary: 'Spoilers', sensitive: false },
      { summary: 'Spoilers', sensitive: null },
      { summary: null, sensitive: true },
      { summary: null, sensitive: false },
    ]
    for (const edit of edits) {
      const stored = publishedSensitive({ postType: 'note', ...edit })
      const update = buildPostEditUpdate(alice(), storedNote(), { content: 'New text', ...edit, sensitive: stored }, 'note')
      expect((update.object as Record<string, unknown>).sensitive === true).toBe(stored)
      expect(publishedSensitive({ postType: 'note', ...edit })).toBe(publishedSensitive({ postType: 'note', ...edit, sensitive: stored }))
    }
  })
})
