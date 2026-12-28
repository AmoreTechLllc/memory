import { describe, expect, test } from 'bun:test'
import type { secureFetch } from '../utils/secureFetch'
import { fediversePlayer } from './fediversePlayers'
import { askOembed, oembedOf } from './oembed'

const answers = (pages: Record<string, () => Response>, asked: string[] = []) => (async (url: string) => {
  asked.push(url)
  const page = pages[url]
  if (!page) throw new Error('no such page')
  return { response: page(), finalUrl: url }
}) as typeof secureFetch

describe('oembedOf', () => {
  test('asks only the sites that need it, about pages they answer for', () => {
    expect(oembedOf('https://m.youtube.com/watch?v=a&t=1')).toEqual({ ask: 'https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fm.youtube.com%2Fwatch%3Fv%3Da%26t%3D1', kind: 'video' })
    expect(oembedOf('https://www.tiktok.com/@a/video/1')?.kind).toBe('video')
    expect(oembedOf('https://www.tiktok.com/@a/photo/1')?.kind).toBeUndefined()
    expect(oembedOf('https://old.reddit.com/r/aww/comments/1/x/')).not.toBeNull()
    for (const url of ['https://www.tiktok.com/@a', 'https://x.com/jack', 'https://www.reddit.com/r/aww/', 'https://notyoutube.com/watch?v=a', 'https://youtube.com.evil.example/watch']) expect(oembedOf(url)).toBeNull()
  })
})

describe('askOembed', () => {
  test('gives an object, and null for anything else', async () => {
    const read = answers({
      ok: () => Response.json({ title: 'T' }), list: () => Response.json([1]), html: () => new Response('<p>no</p>'),
      gone: () => Response.json({ title: 'T' }, { status: 404 }), long: () => Response.json({ title: 'x'.repeat(70_000) }),
    })
    expect(await askOembed('ok', read)).toEqual({ title: 'T' })
    for (const bad of ['list', 'html', 'gone', 'long', 'down']) expect(await askOembed(bad, read)).toBeNull()
  })
})

describe('fediversePlayer', () => {
  const POST = 'https://pix.example/p/ada/123'
  const ASK = `https://pix.example/api/oembed?url=${encodeURIComponent(POST)}`
  const framed = (body: string, policy = 'frame-ancestors *; default-src \'self\'') => new Response(body, { headers: { 'content-security-policy': policy } })

  test('gives the frame of a Pixelfed post whose server names it', async () => {
    expect(await fediversePlayer(`${POST}?utm=1`, answers({ [ASK]: () => Response.json({ html: `<iframe src="${POST}/embed"></iframe>`, width: 400, height: 542 }) })))
      .toEqual({ site: 'pixelfed', url: `${POST}/embed`, width: 400, height: 542 })
    expect(await fediversePlayer(POST, answers({ [ASK]: () => Response.json({ error: 'Not found' }, { status: 404 }) }))).toBeNull()
    expect(await fediversePlayer(POST, answers({ [ASK]: () => Response.json({ html: '<iframe src="https://evil.example/"></iframe>' }) }))).toBeNull()
  })

  test('gives the frame of a Loops video that may be shown elsewhere', async () => {
    const page = 'https://loops.example/v/jzK8Lap77-'
    const frame = 'https://loops.example/embed/jzK8Lap77-'
    expect(await fediversePlayer(page, answers({ [frame]: () => framed('<div data-shortcode="jzK8Lap77-">') }))).toEqual({ site: 'loops', url: frame })
    expect(await fediversePlayer(page, answers({ [frame]: () => framed('This video is unavailable') }))).toBeNull()
    expect(await fediversePlayer(page, answers({ [frame]: () => framed('jzK8Lap77-', 'frame-ancestors \'self\'') }))).toBeNull()
  })

  test('asks nobody about other pages', async () => {
    const asked: string[] = []
    for (const page of ['https://a.example/p/ada', 'https://a.example/v/', 'https://a.example/blog/p/ada/1', 'http://a.example/p/ada/1']) expect(await fediversePlayer(page, answers({}, asked))).toBeNull()
    expect(asked).toEqual([])
  })
})
