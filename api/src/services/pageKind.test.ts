import { expect, test } from 'bun:test'
import { readMetaTags } from './LinkPreviewService'
import { kindOfAddress, readPageFacts, secondsOf } from './pageKind'

const facts = (html: string, url = 'https://a.example/page') => readPageFacts(html, url, readMetaTags(html))
const ld = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`

test('podcast and video sites are known by their address, and only their podcasts and videos', () => {
  for (const url of [
    'https://podcasts.apple.com/us/podcast/the-daily/id1200361736?i=1', 'https://open.spotify.com/episode/abc', 'https://open.spotify.com/intl-de/show/abc',
    'https://pca.st/episode/1', 'https://share.transistor.fm/s/1', 'https://www.buzzsprout.com/1/2',
  ]) expect([url, kindOfAddress(url)]).toEqual([url, 'podcast'])
  for (const url of ['https://www.youtube.com/watch?v=abc', 'https://youtu.be/dQw4w9WgXcQ', 'https://vimeo.com/123']) expect(kindOfAddress(url)).toBe('video')
  for (const url of ['https://open.spotify.com/track/abc', 'https://www.youtube.com/@someone', 'https://notpodcasts.apple.com.example/x', 'nonsense']) expect(kindOfAddress(url)).toBeUndefined()
})

test('an episode page gives its show, length and sound file', () => {
  expect(facts(`<html lang="en-US">${ld({
    '@type': 'PodcastEpisode', duration: 'PT30M15S', partOfSeries: { '@type': 'CreativeWorkSeries', name: 'The  Daily' },
    associatedMedia: { '@type': 'MediaObject', contentUrl: 'https://a.example/1.mp3' },
  })}`)).toEqual({ kind: 'podcast', show: 'The Daily', durationSeconds: 1815, audio: 'https://a.example/1.mp3', language: 'en' })
  // As changelog.com writes it: no JSON-LD, a sound file and a feed.
  const sound = '<meta name="og:audio" content="https://a.example/600.mp3"><meta property="og:type" content="website">'
  expect(facts(`${sound}<link href="/feed" rel="alternate" type="application/rss+xml">`)).toEqual({ kind: 'podcast', audio: 'https://a.example/600.mp3' })
  expect(facts(sound)).toEqual({})
})

test('a sound file is only given when it is a public https address', () => {
  for (const contentUrl of ['http://a.example/1.mp3', 'https://127.0.0.1/1.mp3', 'javascript:alert(1)']) {
    expect(facts(ld({ '@type': 'PodcastEpisode', associatedMedia: { contentUrl } }))).toEqual({ kind: 'podcast' })
  }
})

test('an article with a video in it stays an article, and a video page is a video', () => {
  expect(facts(ld({ '@graph': [{ '@type': 'NewsArticle', video: { '@type': 'VideoObject', duration: 'PT5M' } }] }))).toEqual({ kind: 'article' })
  expect(facts(`<meta property="og:type" content="video">${ld({ '@type': 'VideoObject', duration: 'PT113S' })}`)).toEqual({ kind: 'video', durationSeconds: 113 })
  expect(facts('<meta property="og:type" content="article"><script type="application/ld+json">{broken</script>')).toEqual({ kind: 'article' })
  // A video page that says so only in its JSON-LD; a front page or a product with a video is neither.
  const clip = { '@type': 'VideoObject', duration: 'PT60S' }
  expect(facts(`<meta property="og:type" content="website">${ld({ '@graph': [{ '@type': 'WebPage' }, clip] })}`)).toEqual({ kind: 'video', durationSeconds: 60 })
  expect(facts(ld(clip), 'https://a.example/')).toEqual({})
  expect(facts(ld([{ '@type': 'Product' }, clip]))).toEqual({})
})

test('pages for adults say so', () => {
  expect(facts('<meta name="rating" content="RTA-5042-1996-1400-1577-RTA">').adult).toBe(true)
  expect(facts('<meta name="rating" content="general">').adult).toBeUndefined()
})

test('durations', () => {
  expect(['PT1H2M3S', 'PT90.5S', 'PT0S', 'P1M', '30:15', null].map(secondsOf)).toEqual([3723, 90, undefined, undefined, undefined, undefined])
})

test('what a video is about, by its page', () => {
  const clip = ld({ '@type': 'VideoObject', keywords: ['Tides', ' Sea '] })
  expect(facts(`${clip}<meta name="keywords" content="sea, Tides, , moon">`).keywords).toEqual(['Tides', 'Sea', 'sea', 'moon'])
  expect(facts('<meta property="og:type" content="article"><meta name="keywords" content="a, b">').keywords).toBeUndefined()
})
