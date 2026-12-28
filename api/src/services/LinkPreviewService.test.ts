import { describe, expect, test } from 'bun:test'
import { bestYouTubeStill, fetchLinkPreview, previewOfOembed, readMetaTags, sanitizeHttpUrl, withoutSiteName } from './LinkPreviewService'

describe('sanitizeHttpUrl', () => {
  test('accepts ordinary http(s) URLs', () => {
    expect(sanitizeHttpUrl('https://example.com/page')).toBe('https://example.com/page')
    expect(sanitizeHttpUrl('http://example.com/')).toBe('http://example.com/')
  })

  test('rejects empty / non-string / malformed input', () => {
    expect(() => sanitizeHttpUrl('')).toThrow()
    expect(() => sanitizeHttpUrl('   ')).toThrow()
    expect(() => sanitizeHttpUrl('not-a-url')).toThrow()
    // @ts-expect-error invalid type
    expect(() => sanitizeHttpUrl(undefined)).toThrow()
  })

  test('rejects non-http(s) schemes', () => {
    expect(() => sanitizeHttpUrl('javascript:alert(1)')).toThrow(/http\(s\)/)
    expect(() => sanitizeHttpUrl('file:///etc/passwd')).toThrow(/http\(s\)/)
    expect(() => sanitizeHttpUrl('ftp://example.com/')).toThrow(/http\(s\)/)
    expect(() => sanitizeHttpUrl('data:text/html,<script>')).toThrow(/http\(s\)/)
  })

  test('rejects URLs that contain credentials (userinfo phishing guard)', () => {
    expect(() => sanitizeHttpUrl('https://user:pass@example.com/')).toThrow(/credentials/)
    expect(() => sanitizeHttpUrl('https://attacker@example.com/')).toThrow(/credentials/)
  })

  test('rejects loopback / unspecified addresses', () => {
    expect(() => sanitizeHttpUrl('http://localhost/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://127.0.0.1/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://0.0.0.0/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://[::1]/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://[::]/')).toThrow(/private|local/)
  })

  test('rejects RFC 1918 private IPv4 ranges', () => {
    expect(() => sanitizeHttpUrl('http://10.0.0.1/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://172.16.0.1/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://172.31.255.255/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://192.168.1.1/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://169.254.169.254/')).toThrow(/private|local/) // AWS IMDS
  })

  test('rejects 0.0.0.0/8 and CGNAT 100.64/10', () => {
    expect(() => sanitizeHttpUrl('http://0.1.2.3/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://100.64.0.1/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://100.127.255.255/')).toThrow(/private|local/)
  })

  test('rejects IPv6 link-local / ULA / multicast', () => {
    expect(() => sanitizeHttpUrl('http://[fe80::1]/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://[fc00::1]/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://[fd12:3456::1]/')).toThrow(/private|local/)
    expect(() => sanitizeHttpUrl('http://[ff02::1]/')).toThrow(/private|local/)
  })

  test('rejects IPv4-mapped IPv6 addresses', () => {
    expect(() => sanitizeHttpUrl('http://[::ffff:127.0.0.1]/')).toThrow(/private|local/)
  })

  test('rejects decimal-encoded IP hostnames (numeric host bypass)', () => {
    // 2130706433 = 127.0.0.1, but the URL parser keeps it as the literal hostname.
    expect(() => sanitizeHttpUrl('http://2130706433/')).toThrow(/numeric|private|local/)
    expect(() => sanitizeHttpUrl('http://3232235521/')).toThrow(/numeric|private|local/) // 192.168.0.1
  })

  test('accepts public IPs and uncommon-but-public hostnames', () => {
    expect(sanitizeHttpUrl('https://8.8.8.8/')).toBe('https://8.8.8.8/')
    expect(sanitizeHttpUrl('https://203.0.114.1/')).toBe('https://203.0.114.1/') // 203.0.114 is public (113 is doc range, blocked)
  })
})

describe('readMetaTags', () => {
  test('reads tags in either order of attributes, by property or name', () => {
    const tags = readMetaTags(`<meta property="og:title" content="Don't stop"><META content='A "b" > c' name='description'/><meta name=twitter:image content=https://a.example/i.png>`)
    expect(tags.get('og:title')).toBe("Don't stop")
    expect(tags.get('description')).toBe('A "b" > c')
    expect(tags.get('twitter:image')).toBe('https://a.example/i.png')
  })

  test('decodes entities once, and keeps the first of two', () => {
    const tags = readMetaTags('<meta property="og:title" content="Caf&#xe9; &amp;amp; &#8217;s"><meta property="og:title" content="Second">')
    expect(tags.get('og:title')).toBe('Café &amp; ’s')
  })
})

describe('bestYouTubeStill', () => {
  const still = (name: string) => `https://i.ytimg.com/vi/dQw4w9WgXcQ/${name}.jpg`

  test('takes the largest still a video has, and asks nothing about other pictures', async () => {
    const having = (...names: string[]) => async (url: string) => names.some(name => url === still(name))
    expect(await bestYouTubeStill(still('hqdefault'), having('maxresdefault', 'sddefault'))).toBe(still('maxresdefault'))
    expect(await bestYouTubeStill(still('hqdefault'), having('sddefault'))).toBe(still('sddefault'))
    expect(await bestYouTubeStill(still('hqdefault'), having())).toBe(still('hqdefault'))
    const other = 'https://a.example/vi/x/hqdefault.jpg'
    expect(await bestYouTubeStill(other, async () => true)).toBe(other)
  })
})

describe('fetchLinkPreview', () => {
  test('reads a page once for readers who ask at the same time, and again after a failure', async () => {
    let reads = 0
    const read = async (url: string) => {
      reads += 1
      await Bun.sleep(5)
      if (reads === 1) throw new Error('upstream returned status 503')
      return { url, title: 'T', domain: 'a.example' }
    }
    const both = await Promise.allSettled([fetchLinkPreview('https://a.example/x', read), fetchLinkPreview('https://a.example/x', read)])
    expect(both.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    expect(reads).toBe(1)
    expect((await fetchLinkPreview('https://a.example/x', read)).title).toBe('T')
  })
})

describe('previewOfOembed', () => {
  test('reads a video', () => {
    expect(previewOfOembed('https://www.dailymotion.com/video/x2jvvep', {
      provider_name: 'Dailymotion', title: 'Ping &amp; pong', author_name: 'BuzzVid', author_url: 'https://www.dailymotion.com/BuzzVid', thumbnail_url: 'https://s1.dmcdn.net/a.jpg',
    }, 'video')).toEqual({
      url: 'https://www.dailymotion.com/video/x2jvvep', domain: 'www.dailymotion.com', title: 'Ping & pong', authorName: 'BuzzVid',
      authorUrl: 'https://www.dailymotion.com/BuzzVid', image: 'https://s1.dmcdn.net/a.jpg', facts: { kind: 'video' },
    })
  })

  test('takes the words of a post on X from its HTML, without tags', () => {
    expect(previewOfOembed('https://x.com/jack/status/20', {
      provider_name: 'X', author_name: 'jack', html: '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">just <a href="https://t.co/x">setting</a> up<br>my &lt;twttr&gt;</p>&mdash; jack</blockquote>',
    })).toMatchObject({ title: 'jack on X', description: 'just setting up my <twttr>' })
  })

  test('names the account of a TikTok without a title, and the community of a Reddit post', () => {
    expect(previewOfOembed('https://www.tiktok.com/@scout2015/video/6718335390845095173', { provider_name: 'TikTok' }, 'video')).toMatchObject({ title: '@scout2015 on TikTok', authorName: '@scout2015' })
    expect(previewOfOembed('https://www.reddit.com/r/aww/comments/4lwccv/x/', { provider_name: 'reddit', title: 'Someone came to visit.' })).toMatchObject({ title: 'Someone came to visit.', description: 'r/aww' })
  })

  test('is null without a title, and drops an address that is not a web one', () => {
    expect(previewOfOembed('https://a.example/', {})).toBeNull()
    expect(previewOfOembed('https://a.example/', { title: 'T', thumbnail_url: 'javascript:alert(1)' })).toEqual({ url: 'https://a.example/', domain: 'a.example', title: 'T' })
  })
})

test('withoutSiteName drops only the site itself from the end of a title', () => {
  expect(withoutSiteName('Watch Stranger Things | Netflix Official Site', 'https://www.netflix.com/title/1')).toBe('Watch Stranger Things')
  expect(withoutSiteName('The Mandalorian | Watch Full Episodes | Disney+', 'https://www.disneyplus.com/x')).toBe('The Mandalorian | Watch Full Episodes')
  expect(withoutSiteName('Budget passes | The Paper', 'https://news.example.org/1', 'The Paper')).toBe('Budget passes')
  expect(withoutSiteName('Budget passes | Politics', 'https://news.example.org/1', 'The Paper')).toBe('Budget passes | Politics')
  expect(withoutSiteName('Compare models | Apple Watch', 'https://www.apple.com/watch/')).toBe('Compare models | Apple Watch')
  expect(withoutSiteName('Matches | Paper', 'https://news.example.org/1', 'Paper Weekly')).toBe('Matches | Paper')
  expect(withoutSiteName('Netflix', 'https://www.netflix.com/')).toBe('Netflix')
})
