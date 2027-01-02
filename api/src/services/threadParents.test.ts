import { expect, test } from 'bun:test'
import { readMissingParents, type ThreadRow } from './threadParents'

const reply = (id: string, parent: string | null, more: Partial<ThreadRow> = {}): ThreadRow =>
  ({ atUri: null, objectUri: id, authorId: null, isPublic: true, replyParentUri: parent, replyRootUri: 'root', ...more })
const from = (rows: ThreadRow[], reads: string[][] = []) => async (uris: string[]) => {
  reads.push(uris)
  return rows.filter(row => uris.includes(row.objectUri ?? row.atUri ?? ''))
}
const ids = (rows: ThreadRow[]) => rows.map(row => row.objectUri ?? row.atUri)

test('reads the way up from each answer, each reply once', async () => {
  const reads: string[][] = []
  const older = [reply('a', 'root'), reply('b', 'a'), reply('c', 'b')]
  expect(ids(await readMissingParents([reply('e', 'c'), reply('d', 'c'), reply('x', 'root')], ['root'], from(older, reads)))).toEqual(['c', 'b', 'a'])
  expect(reads).toEqual([['c'], ['b'], ['a']])
})

test('reads nothing when the page holds every reply it answers', async () => {
  const reads: string[][] = []
  expect(await readMissingParents([reply('b', 'a'), reply('a', 'root'), reply('q', null)], ['root'], from([], reads))).toEqual([])
  expect(reads).toEqual([])
})

test('leaves out a reply that is not public or not of this thread, and what is above it', async () => {
  const older = [reply('private', 'top', { isPublic: false }), reply('elsewhere', 'top', { replyRootUri: 'other' }), reply('top', 'root')]
  expect(await readMissingParents([reply('1', 'private'), reply('2', 'elsewhere')], ['root'], from(older))).toEqual([])
})

test('ends when replies answer each other in a circle, and after a set number of steps', async () => {
  expect(ids(await readMissingParents([reply('c', 'a')], ['root'], from([reply('a', 'b'), reply('b', 'a')])))).toEqual(['a', 'b'])
  const chain = Array.from({ length: 50 }, (_, index) => reply(`n${index}`, `n${index + 1}`))
  expect(await readMissingParents([reply('low', 'n0')], ['root'], from(chain))).toHaveLength(6)
})

test('takes a person\'s own post over the copy that came in of it', async () => {
  const older = [reply('a', 'root'), reply('a', 'root', { authorId: 4 }), reply('a', 'root')]
  expect((await readMissingParents([reply('b', 'a')], ['root'], from(older))).map(row => row.authorId)).toEqual([4])
})

test('brings 60 at most, unless told how many it may', async () => {
  const at = (n: number) => `https://a.example/many/${n}`
  const row = (uri: string, parent: string) => ({ atUri: null, objectUri: uri, authorId: null, isPublic: true, replyParentUri: parent, replyRootUri: 'https://a.example/first' })
  const page = Array.from({ length: 90 }, (_, n) => row(`${at(n)}/answer`, at(n)))
  const read = async (uris: string[]) => uris.map(uri => row(uri, 'https://a.example/first'))
  expect(await readMissingParents(page, ['https://a.example/first'], read)).toHaveLength(60)
  expect(await readMissingParents(page, ['https://a.example/first'], read, null, [], 200)).toHaveLength(90)
})
