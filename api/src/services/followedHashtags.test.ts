import { afterAll, expect, test } from 'bun:test'
import User from '../decorater/User'
import { followedHashtags, followHashtags, readFollowedHashtags, setHashtagFollowed } from './followedHashtags'

let tags: string[] = ['jazz']
let reads = 0
let status = 200
/** Whose list the Pod answers with, when it isn't the one asking. */
let otherOwner: string | null = null
/** Holds the next list answer until it is released, with the tags as they were when it was asked for. */
let hold: Promise<void> | null = null
const pod = Bun.serve({
  port: 0,
  async fetch(request) {
    if (status !== 200) return Response.json({}, { status })
    const canonicalAccountId = otherOwner ?? `${new URL(request.url).origin}/${request.headers.get('authorization')?.replace('Bearer ', '')}`
    if (request.method !== 'GET') {
      const { data } = await request.json() as any
      tags = request.method === 'POST' ? [...tags, data.tag] : tags.filter(tag => tag !== data.tag)
      return Response.json({ data: { canonicalAccountId, hashtags: tags.map(tag => ({ tag })) } })
    }
    reads++
    const now = tags
    const waiting = hold
    hold = null
    await waiting
    return Response.json({ data: { canonicalAccountId, hashtags: now.map(tag => ({ tag: `#${tag.toUpperCase()}` })) } })
  },
})
afterAll(() => pod.stop(true))

const user = (name: string) => {
  const account = new User(undefined, name)
  account.endpoint = pod.url.origin
  account.getWebId = () => `${pod.url.origin}/${name}`
  return account
}

test('the tags are read once a minute at most, and a change counts at once', async () => {
  const ada = user('ada')
  expect([...await followedHashtags(ada)]).toEqual(['jazz'])
  await followedHashtags(ada)
  expect(reads).toBe(1)
  expect(await setHashtagFollowed(ada, 'blues', true)).toEqual(['jazz', 'blues'])
  expect([...await followedHashtags(ada)]).toEqual(['jazz', 'blues'])
  await setHashtagFollowed(ada, 'jazz', false)
  expect([...await followedHashtags(ada)]).toEqual(['blues'])
  expect(reads).toBe(1)
})

test('a read begun before a change does not bring the old list back', async () => {
  const bob = user('bob')
  for (const read of [followedHashtags, readFollowedHashtags]) {
    tags = ['jazz']
    let release = () => {}
    hold = new Promise<void>((resolve) => { release = resolve })
    const slow = read(bob)
    await Bun.sleep(30)
    await setHashtagFollowed(bob, 'vinyl', true)
    release()
    await slow
    expect([...await followedHashtags(bob)]).toEqual(['jazz', 'vinyl'])
  }
})

test('a list the Pod keeps under the app, one for everybody, is never taken for the person\'s own', async () => {
  otherOwner = 'https://memory.example/app'
  tags = ['private']
  const kim = user('kim')
  expect((await followedHashtags(kim)).size).toBe(0)
  await expect(readFollowedHashtags(kim)).rejects.toMatchObject({ status: 502 })
  await expect(setHashtagFollowed(kim, 'jazz', true)).rejects.toMatchObject({ status: 502 })
  await expect(followHashtags(kim, ['jazz'])).rejects.toMatchObject({ status: 502 })
  expect((await followedHashtags(kim)).size).toBe(0)
  otherOwner = null
})

test('a Pod that does not answer leaves the feed without tags, never without posts', async () => {
  status = 500
  expect((await followedHashtags(user('eve'))).size).toBe(0)
  await expect(readFollowedHashtags(user('eve'))).rejects.toMatchObject({ status: 502 })
  status = 200
  const nobody = user('zed')
  nobody.token = ''
  expect((await followedHashtags(nobody)).size).toBe(0)
})
