import { expect, mock, spyOn, test } from 'bun:test'
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { bridgedHandle, createBridgedPeople } from './bridgedPeople'

const HOUR = 60 * 60_000
const cy = 'https://other.example/users/cy_b'
const dee = 'https://m.example/@dee'

test('the handle the bridge gives someone comes from their address', () => {
  expect([cy, dee, 'https://m.example/users/_x', 'https://m.example/users/a.b', 'https://m.example/', 'http://m.example/users/a', 'https://m.example:8443/users/a', 'did:plc:abc', 'x'].map(bridgedHandle))
    .toEqual(['cy-b.other.example.ap.brid.gy', 'dee.m.example.ap.brid.gy', null, null, null, null, null, null, null])
})

test('people are looked up behind the page, once, and again when the answer is old', async () => {
  let now = 0
  const find = mock(async (_handles: string[]) => new Set(['cy-b.other.example.ap.brid.gy']))
  const people = createBridgedPeople(find, () => now)
  expect(people.withBridgedAccount([cy, dee, cy]).size).toBe(0)
  await people.settled()
  expect([...people.withBridgedAccount([cy, dee])]).toEqual([cy])
  await people.settled()
  expect(find.mock.calls).toEqual([[['cy-b.other.example.ap.brid.gy', 'dee.m.example.ap.brid.gy']]])
  now = 2 * HOUR
  people.withBridgedAccount([cy, dee])
  await people.settled()
  expect(find.mock.calls[1]).toEqual([['dee.m.example.ap.brid.gy']])
})

test('a failed lookup changes nothing, and is tried again', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  let [now, down] = [0, false]
  const find = mock(async (handles: string[]) => { if (down) throw new Error('503'); return new Set(handles) })
  const people = createBridgedPeople(find, () => now)
  people.withBridgedAccount([cy])
  await people.settled()
  ;[now, down] = [25 * HOUR, true]
  for (let i = 0; i < 2; i++) { expect([...people.withBridgedAccount([cy])]).toEqual([cy]); await people.settled() }
  expect(find).toHaveBeenCalledTimes(2)
  now += 2 * 60_000
  people.withBridgedAccount([cy])
  await people.settled()
  expect(find).toHaveBeenCalledTimes(3)
  warn.mockRestore()
})

test('the AppView is asked for handles, and says which exist', async () => {
  const asked: string[] = []
  const client = new BlueskyAppViewClient({ fetchImpl: (async (url: string) => { asked.push(url); return Response.json({ profiles: [{ did: 'did:plc:x', handle: 'A.m.example.ap.brid.gy' }, null] }) }) as never })
  expect([...await client.getKnownHandles(['a.m.example.ap.brid.gy', 'b.m.example.ap.brid.gy'])]).toEqual(['a.m.example.ap.brid.gy'])
  expect(asked[0]).toEndWith('getProfiles?actors=a.m.example.ap.brid.gy&actors=b.m.example.ap.brid.gy')
})
