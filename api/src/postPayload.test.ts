import { describe, expect, it } from 'bun:test'
import { buildOutboxPost, publishedSensitive } from './postPayload'

const mockUser = {
  endpoint: 'https://pods.example',
  userName: 'alice',
} as any

describe('who may answer', () => {
  const webId = 'https://pods.example/alice'
  const post = (canReply?: 'everyone' | 'following' | 'mentioned' | 'nobody', postType: 'note' | 'article' = 'note') =>
    buildOutboxPost({ user: mockUser, content: 'Hello', isPublic: true, postType, canReply })

  it('says nothing when everyone may', () => {
    for (const limit of [undefined, 'everyone'] as const) {
      expect(post(limit)).not.toHaveProperty('canReply')
      expect(JSON.stringify(post(limit)['@context'])).not.toContain('canReply')
    }
  })

  it('names whom the Pod lets in, and the term it is said with', () => {
    for (const postType of ['note', 'article'] as const) {
      expect(post('following', postType).canReply).toEqual([webId, `${webId}/following`])
      expect(post('following', postType)['@context']).toContainEqual({ toot: 'http://joinmastodon.org/ns#', canReply: 'toot:canReply' })
    }
  })

  // An empty list is lost in the Pod's store, and the post would be open to everyone.
  it('never sends an empty list', () => {
    for (const limit of ['mentioned', 'nobody'] as const) expect(post(limit).canReply).toEqual([webId])
  })
})

describe('buildOutboxPost', () => {
  it('keeps note publishing compatible with existing MFM flow', () => {
    const result = buildOutboxPost({
      user: mockUser,
      content: '$[x2 hello]',
      isPublic: true,
      postType: 'note',
    })

    expect(result.type).toBe('https://www.w3.org/ns/activitystreams#Note')
    expect(result.htmlMfm).toBe(true)
    expect(result.source).toEqual({
      content: '$[x2 hello]',
      mediaType: 'text/x.misskeymarkdown',
    })
    expect(result.to).toContain('https://www.w3.org/ns/activitystreams#Public')
  })

  it('builds article posts with source markdown and sanitized summary html', () => {
    const result = buildOutboxPost({
      user: mockUser,
      content: '# Heading\n\nLong-form body',
      isPublic: false,
      postType: 'article',
      name: '  Article title  ',
      summary: 'Intro line\n\nSecond paragraph <script>alert(1)</script>',
    })

    expect(result.type).toBe('https://www.w3.org/ns/activitystreams#Article')
    expect(result.name).toBe('Article title')
    expect(result.htmlMfm).toBeUndefined()
    expect(result.source).toEqual({
      content: '# Heading\n\nLong-form body',
      mediaType: 'text/markdown',
    })
    expect(result.summary).toBe(
      '<p>Intro line</p><p>Second paragraph &lt;script&gt;alert(1)&lt;/script&gt;</p>',
    )
    expect(result.to).not.toContain('https://www.w3.org/ns/activitystreams#Public')
  })

  it('adds ActivityPub hashtag tags from content and out-of-band hashtags', () => {
    const result = buildOutboxPost({
      user: mockUser,
      content: 'Hello #Fediverse',
      hashtags: ['#Interop', 'activitypub', '#fediverse'],
      isPublic: true,
      postType: 'note',
    })

    expect(result.tag).toEqual([
      {
        type: 'Hashtag',
        name: '#fediverse',
        href: 'https://pods.example/tags/fediverse',
      },
      {
        type: 'Hashtag',
        name: '#interop',
        href: 'https://pods.example/tags/interop',
      },
      {
        type: 'Hashtag',
        name: '#activitypub',
        href: 'https://pods.example/tags/activitypub',
      },
    ])
  })

  it('adds uploaded media attachments to notes and removes duplicates', () => {
    const result = buildOutboxPost({
      user: mockUser,
      content: 'Uploaded media https://cdn.example/photo.jpg',
      isPublic: true,
      postType: 'note',
      attachments: [
        {
          type: 'Image',
          mediaType: 'image/png',
          url: 'https://pods.example/alice/data/semapps/file/uploaded.png',
          name: ' Uploaded image ',
        },
        {
          type: 'Image',
          mediaType: 'image/png',
          url: 'https://pods.example/alice/data/semapps/file/uploaded.png',
        },
      ],
    })

    expect(result.attachment).toEqual([
      {
        type: 'Image',
        mediaType: 'image/png',
        url: 'https://pods.example/alice/data/semapps/file/uploaded.png',
        name: 'Uploaded image',
      },
      {
        type: 'Image',
        mediaType: 'image/jpeg',
        url: 'https://cdn.example/photo.jpg',
      },
    ])
  })

  it('rejects unsupported explicit attachment media types', () => {
    const result = buildOutboxPost({
      user: mockUser,
      content: 'No supported uploads',
      isPublic: true,
      postType: 'note',
      attachments: [
        {
          type: 'Image',
          mediaType: 'image/svg+xml',
          url: 'https://pods.example/alice/data/semapps/file/vector.svg',
        },
      ],
    })

    expect(result.attachment).toBeUndefined()
  })

  it('sends a note\'s content warning as its summary and marks it sensitive, as Mastodon does', () => {
    const result = buildOutboxPost({
      user: mockUser,
      content: 'The ending is a twist',
      isPublic: true,
      postType: 'note',
      summary: '  Spoilers for <b>the</b>\nfinale ',
    })
    expect(result.summary).toBe('Spoilers for the finale')
    expect(result.sensitive).toBe(true)
    expect(result['@context']).toEqual(['https://www.w3.org/ns/activitystreams', { sensitive: 'as:sensitive' }])
  })

  it('marks a note sensitive without a warning, for its media, and leaves plain notes as they were', () => {
    const sensitive = buildOutboxPost({ user: mockUser, content: 'photo', isPublic: true, sensitive: true })
    expect(sensitive.sensitive).toBe(true)
    expect(sensitive.summary).toBeUndefined()
    const plain = buildOutboxPost({ user: mockUser, content: 'hello', isPublic: true })
    expect(plain.sensitive).toBeUndefined()
    expect(plain.summary).toBeUndefined()
    expect(plain['@context']).toBe('https://www.w3.org/ns/activitystreams')
  })

  it('keeps the MFM context alongside sensitive', () => {
    const result = buildOutboxPost({ user: mockUser, content: '$[x2 hi]', isPublic: true, sensitive: true })
    expect(result['@context']).toEqual(['https://www.w3.org/ns/activitystreams', { sensitive: 'as:sensitive' }, { htmlMfm: 'https://w3id.org/fep/c16b#htmlMfm' }])
  })

  it('keeps an article\'s summary as its teaser, sensitive only when asked', () => {
    const teaser = buildOutboxPost({ user: mockUser, content: 'Body', isPublic: true, postType: 'article', summary: 'Teaser' })
    expect(teaser.sensitive).toBeUndefined()
    const marked = buildOutboxPost({ user: mockUser, content: 'Body', isPublic: true, postType: 'article', summary: 'Graphic', sensitive: true })
    expect(marked.sensitive).toBe(true)
  })

  it('stores what it publishes: publishedSensitive matches the sensitive flag on the outbox post', () => {
    const media = [{ type: 'Image' as const, mediaType: 'image/jpeg', url: 'https://media.example/a.jpg' }]
    const cases = [
      { postType: 'note' as const, summary: 'Spoilers', sensitive: undefined, attachments: media },
      { postType: 'note' as const, summary: 'Spoilers', sensitive: false, attachments: media },
      { postType: 'note' as const, summary: null, sensitive: true, attachments: media },
      { postType: 'note' as const, summary: '  ', sensitive: undefined, attachments: media },
      { postType: 'note' as const, summary: '<>', sensitive: undefined, attachments: null },
      { postType: 'note' as const, summary: null, sensitive: undefined, attachments: null },
      { postType: 'article' as const, summary: 'Teaser', sensitive: undefined, attachments: null },
      { postType: 'article' as const, summary: 'Teaser', sensitive: true, attachments: null },
    ]
    for (const input of cases) {
      const post = buildOutboxPost({ user: mockUser, content: 'Body', isPublic: true, ...input })
      expect(publishedSensitive(input)).toBe(post.sensitive === true)
    }
    // A note with media and a warning but no sensitive flag is published, and so stored, as sensitive.
    expect(publishedSensitive({ postType: 'note', summary: 'Spoilers' })).toBe(true)
  })
})
