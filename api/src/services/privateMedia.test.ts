import { afterAll, describe, expect, it } from 'bun:test'
import { podFile } from './podFile'
import { isOwnPodFile, privateMediaPath, privateMediaTarget } from './privateMedia'

const ID = '7f9c2ba4-e88f-4d3c-9a41-0c5f6b1d2e3f'
const DAY = 24 * 60 * 60 * 1000
const tokenOf = (path: string) => path.split('/').at(-1)!

describe('a link to a file of a post that isn\'t public', () => {
  it('names the file until the end of the next day, and stays the same through a day', () => {
    const now = 20_000 * DAY + 1000
    const token = tokenOf(privateMediaPath(ID, now))
    expect(tokenOf(privateMediaPath(ID, now + DAY - 2000))).toBe(token)
    expect(privateMediaTarget(token, now)).toBe(ID)
    expect(privateMediaTarget(token, now + DAY)).toBe(ID)
    expect(privateMediaTarget(token, now + 2 * DAY)).toBeNull()
  })

  it('can\'t be made or changed by anyone else', () => {
    const token = tokenOf(privateMediaPath(ID))
    const [id, day, signature] = token.split('.') as [string, string, string]
    expect(privateMediaTarget(`${id.replace('7', '8')}.${day}.${signature}`)).toBeNull()
    expect(privateMediaTarget(`${id}.${Number(day) + 1}.${signature}`)).toBeNull()
    expect(privateMediaTarget(`${id}.${day}.${'A'.repeat(32)}`)).toBeNull()
    expect(privateMediaTarget('')).toBeNull()
  })

  it('takes the author\'s sign-in only to their own data on their Pod', () => {
    const user = { endpoint: 'https://pod.example', userName: 'alice' }
    expect(isOwnPodFile(user, 'https://pod.example/alice/data/a.jpeg')).toBe(true)
    for (const url of ['https://pod.example/bob/data/a.jpeg', 'https://pod.example/alice/data/../../bob/data/a.jpeg', 'https://pod.example.evil/alice/data/a', 'https://evil.example/?https://pod.example/alice/data/a', 'nothing']) {
      expect(isOwnPodFile(user, url)).toBe(false)
    }
  })
})

describe('a file read from the Pod', () => {
  const pod = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      if (request.headers.get('authorization') !== 'Bearer pod-token') return new Response('no', { status: 404 })
      const type = new URL(request.url).pathname === '/page' ? 'text/html' : 'image/jpeg'
      const range = request.headers.get('range')
      return new Response('jp', { status: range ? 206 : 200, headers: { 'Content-Type': type, 'Set-Cookie': 'a=b', ...(range ? { 'Content-Range': 'bytes 0-1/10' } : {}) } })
    },
  })
  afterAll(() => pod.stop(true))
  const images = (type: string) => type.startsWith('image/')

  it('is passed on with its type and the part asked for, and nothing else the Pod says', async () => {
    const answer = await podFile({ token: 'pod-token' }, `${pod.url.origin}/a`, images, 'bytes=0-1')
    expect(answer?.status).toBe(206)
    expect(answer?.headers.get('content-type')).toBe('image/jpeg')
    expect(answer?.headers.get('content-range')).toBe('bytes 0-1/10')
    expect(answer?.headers.get('cache-control')).toStartWith('private')
    expect(answer?.headers.has('set-cookie')).toBe(false)
    expect(await answer?.text()).toBe('jp')
  })

  it('is not there without the sign-in, or when it isn\'t media', async () => {
    expect(await podFile({ token: 'other' }, `${pod.url.origin}/a`, images)).toBeNull()
    expect(await podFile({ token: 'pod-token' }, `${pod.url.origin}/page`, images)).toBeNull()
  })
})
