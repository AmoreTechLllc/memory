import { expect, test } from 'bun:test'
import { forgetViewerReads, readOncePerViewer } from './viewerReads'

test('requests of the same moment share one read, and nothing is kept after it', async () => {
  let reads = 0
  const gates: Array<() => void> = []
  const read = () => new Promise<number>((resolve) => { const n = ++reads; gates.push(() => resolve(n)) })
  const first = readOncePerViewer('ada', 's1', read, 1_000)
  const second = readOncePerViewer('ada', 's1', read, 1_200)
  // Another sign-in, another person, and someone who comes later ask for themselves.
  const others = [readOncePerViewer('ada', 's2', read, 1_200), readOncePerViewer('bob', 's1', read, 1_200), readOncePerViewer('ada', 's1', read, 1_250)]
  expect(reads).toBe(4)
  gates.forEach(open => open())
  expect(await Promise.all([first, second, ...others])).toEqual([1, 1, 2, 3, 4])
  const after = readOncePerViewer('ada', 's1', read, 1_251)
  expect(reads).toBe(5)
  gates.at(-1)!()
  await after
})

test('whoever asks after a change reads anew, and a failed read is not shared with the next', async () => {
  let reads = 0
  const read = () => { const n = ++reads; return new Promise<number>(resolve => setTimeout(() => resolve(n), 5)) }
  const before = readOncePerViewer('ada', 's', read, 1)
  forgetViewerReads('bob')
  expect(await Promise.all([readOncePerViewer('ada', 's', read, 2), (forgetViewerReads('ada'), readOncePerViewer('ada', 's', read, 3)), before])).toEqual([1, 2, 1])
  const fails = () => Promise.reject(new Error('the Pod is down'))
  await expect(readOncePerViewer('ada', 's', fails, 4)).rejects.toThrow('the Pod is down')
  expect(await readOncePerViewer('ada', 's', read, 5)).toBe(3)
})
