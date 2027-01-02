import { expect, test } from 'bun:test'
import { keepAnswers } from './keptAnswers'

const soon = () => new Promise(resolve => setTimeout(resolve, 1))

test('readers who ask at once share one question, and the next get its answer', async () => {
  const kept = keepAnswers<number>({ freshMs: 1000, staleMs: 5000 })
  let asked = 0
  const load = async () => { await soon(); return ++asked }
  expect(await Promise.all([kept('a', load), kept('a', load), kept('a', load)])).toEqual([1, 1, 1])
  expect(await kept('a', load)).toBe(1)
  expect(await kept('b', load)).toBe(2)
})

test('an older answer is given at once and renewed behind it; one that is too old is waited for', async () => {
  const kept = keepAnswers<number>({ freshMs: 1000, staleMs: 5000 })
  const waited: boolean[] = []
  const load = async (waitedFor: boolean) => waited.push(waitedFor)
  await kept('a', load)
  expect(await kept('a', load, Date.now() + 2000)).toBe(1)
  await soon()
  expect(await kept('a', load)).toBe(2)
  expect(await kept('a', load, Date.now() + 6000)).toBe(3)
  expect(waited).toEqual([true, false, true])
})

test('a hurried first answer is renewed sooner', async () => {
  const kept = keepAnswers<boolean>({ freshMs: 1000, firstFreshMs: 100, staleMs: 5000 })
  const load = async (waitedFor: boolean) => waitedFor
  expect(await kept('a', load)).toBe(true)
  expect(await kept('a', load, Date.now() + 200)).toBe(true)
  await soon()
  expect(await kept('a', load, Date.now() + 200)).toBe(false)
})

test('a failed renewal leaves the answer, a failed first question is the reader\'s, and neither is kept', async () => {
  const kept = keepAnswers<number>({ freshMs: 1000, staleMs: 5000 })
  const fails = async () => { throw new Error('down') }
  await expect(kept('a', fails)).rejects.toThrow('down')
  expect(await kept('a', async () => 1)).toBe(1)
  expect(await kept('a', fails, Date.now() + 2000)).toBe(1)
  await soon()
  expect(await kept('a', fails)).toBe(1)
})

test('keeps no more than it may, no empty ones, and nothing once forgotten', async () => {
  const kept = keepAnswers<number[]>({ freshMs: 1000, staleMs: 5000, most: 2, worthKeeping: answer => answer.length > 0 })
  let asked = 0
  const load = async () => [++asked]
  await kept('a', load)
  await kept('b', load)
  await kept('a', load)
  await kept('c', load)
  expect(await kept('a', load)).toEqual([1])
  expect(await kept('b', load)).toEqual([4])
  await kept('empty', async () => [])
  expect(await kept('empty', load)).toEqual([5])
  kept.forget()
  expect(await kept('a', load)).toEqual([6])
})
