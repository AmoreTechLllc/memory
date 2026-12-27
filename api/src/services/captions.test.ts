import { describe, expect, test } from 'bun:test'
import { HTTPError } from 'ky'
import type User from '../decorater/User'
import { captionsJob, CaptionsError, languageTag, makeCaptions, namedCaptions, readCaptionsFile, shownNamed, shownSaved, subtitleLanguage, targetOf, webVtt } from './captions'

const link = (href: string) => ({ type: 'Link', mediaType: 'text/vtt', href })

describe('the author’s lines as a file', () => {
  test('are put in order, and can’t add cues or markup', () => {
    expect(webVtt([
      { start: 3, end: 4.5, text: 'a < b & c' },
      { start: 0, end: 1, text: ' Hello\n\n00:00:09.000 --> 00:00:10.000\nthere ' },
      { start: 5, end: 5, text: 'no time' },
      { start: 6, end: 7, text: ' \n ' },
    ])).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n00:00:09.000 --&gt; 00:00:10.000\nthere\n\n00:00:03.000 --> 00:00:04.500\na &lt; b &amp; c\n')
    expect(webVtt([{ start: 0, end: 1, text: ' ' }])).toBeNull()
  })

  test('go out in PeerTube’s shape and are read back from it', () => {
    const named = { language: 'pt-BR', url: 'https://pod.example/alice/clip.vtt', automatic: true }
    const sent = subtitleLanguage(named)
    expect(sent).toMatchObject({ identifier: 'pt-BR', automaticallyGenerated: true, url: link(named.url) })
    expect(namedCaptions([sent])).toEqual([named])
  })
})

test('reads PeerTube’s captions, one file for each language', () => {
  expect(namedCaptions([
    { identifier: 'en', url: [{ type: 'Link', mediaType: 'application/x-mpegURL', href: 'https://tube.example/en.m3u8' }, link('https://tube.example/en.vtt')] },
    { identifier: 'en', url: link('https://tube.example/other.vtt') },
    { identifier: 'zh_Hant', url: 'https://tube.example/zh.vtt' },
    { identifier: 'fr', url: link('http://127.0.0.1/fr.vtt') },
    { identifier: 'nonsense tag', url: link('https://tube.example/x.vtt') },
    'text', null,
  ])).toEqual([{ language: 'en', url: 'https://tube.example/en.vtt' }, { language: 'zh-Hant', url: 'https://tube.example/zh.vtt' }])
  expect(languageTag('x'.repeat(40))).toBeNull()
})

describe('a reader’s link', () => {
  test('leads only where Memory signed it to', () => {
    const [file] = shownNamed([{ language: 'en', url: 'https://tube.example/en.vtt' }])
    const [saved] = shownSaved('5f0c2a52-6c1c-4d7e-9a43-0f6f3e1c2b7a', { language: 'en', vtt: 'WEBVTT\n', automatic: true })
    const token = file!.url.replace('/media/captions/', '')
    expect(targetOf(token)).toEqual({ file: 'https://tube.example/en.vtt' })
    expect(targetOf(saved!.url.replace('/media/captions/', ''))).toEqual({ upload: '5f0c2a52-6c1c-4d7e-9a43-0f6f3e1c2b7a' })
    expect(saved).toMatchObject({ language: 'en', automatic: true })
    const other = Buffer.from('fhttps://evil.example/en.vtt').toString('base64url')
    expect(targetOf(`${other}.${token.split('.')[1]}`)).toBeNull()
    expect(targetOf('nothing')).toBeNull()
  })

  test('gives WebVTT and nothing else', async () => {
    const answer = (body: string, status = 200) => (async () => ({ response: new Response(body, { status }), finalUrl: 'x' })) as never
    expect(await readCaptionsFile('https://tube.example/en.vtt', answer('\uFEFFWEBVTT\n\n'))).toBe('WEBVTT\n\n')
    expect(await readCaptionsFile('https://tube.example/en.vtt', answer('<html>'))).toBeNull()
    expect(await readCaptionsFile('https://tube.example/en.vtt', answer('WEBVTT\n', 404))).toBeNull()
    expect(await readCaptionsFile('https://tube.example/en.vtt', (async () => { throw new Error('refused') }) as never)).toBeNull()
  })

  test('gives up on a server that starts the file and never ends it', async () => {
    const slow = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ start: controller => controller.enqueue('WEBVTT\n') })) })
    try {
      const plain = async (_: string, { signal }: RequestInit) => ({ response: await fetch(slow.url, { signal }) })
      const started = Date.now()
      expect(await readCaptionsFile('https://tube.example/en.vtt', plain as never, 200)).toBeNull()
      expect(Date.now() - started).toBeLessThan(3_000)
    } finally {
      await slow.stop(true)
    }
  })
})

describe('asking the Pod', () => {
  const answers: Array<{ status: number, body: unknown }> = []
  const asked: Array<{ method: string, path: string, auth: string | null, body: unknown }> = []
  const pod = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      asked.push({ method: request.method, path: new URL(request.url).pathname, auth: request.headers.get('authorization'), body: await request.json().catch(() => null) })
      const { status, body } = answers.shift()!
      return Response.json(body, { status })
    },
  })
  const user = { endpoint: pod.url.origin, token: 'alice-token' } as User
  const job = { id: 'job.sig', status: 'waiting', progress: 0, language: null, vtt: null }

  test('hands on the file and the language, and reads how far it is', async () => {
    answers.push({ status: 202, body: job }, { status: 200, body: { ...job, status: 'done', progress: 1, language: 'pt', vtt: 'WEBVTT\n' } })
    expect(await makeCaptions(user, 'https://pod.example/a.mp4', 'pt-BR')).toMatchObject({ id: 'job.sig', status: 'waiting' })
    expect(await captionsJob(user, 'job.sig')).toEqual({ id: 'job.sig', status: 'done', progress: 1, language: 'pt', vtt: 'WEBVTT\n' })
    expect(asked).toEqual([
      { method: 'POST', path: '/api/captions', auth: 'Bearer alice-token', body: { url: 'https://pod.example/a.mp4', language: 'pt-BR' } },
      { method: 'GET', path: '/api/captions/job.sig', auth: 'Bearer alice-token', body: null },
    ])
  })

  test('says why there are none, and leaves an ended sign-in to its own answer', async () => {
    const reasonFor = async (status: number, reason?: string, read = false) => {
      answers.push({ status, body: { message: 'x', data: { reason } } })
      const error = await (read ? captionsJob(user, 'job.sig') : makeCaptions(user, 'https://pod.example/a.mp4', null)).catch((thrown: unknown) => thrown)
      return error instanceof CaptionsError ? error.reason : error
    }
    expect(await reasonFor(422, 'no-sound')).toBe('no-sound')
    expect(await reasonFor(422, 'unsupported-media-type')).toBe('unusable')
    expect(await reasonFor(503, 'busy')).toBe('busy')
    expect(await reasonFor(429)).toBe('too-often')
    expect(await reasonFor(404, undefined, true)).toBe('gone')
    // A Pod from before this has no such address.
    expect(await reasonFor(404)).toBe('unavailable')
    expect(await reasonFor(401)).toBeInstanceOf(HTTPError)
    pod.stop(true)
  })
})
