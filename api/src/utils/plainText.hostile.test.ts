import { expect, test } from 'bun:test'
import { plainText } from './plainText'

test('a post made of broken tags takes no long time, and reads as before', () => {
  const started = performance.now()
  expect(plainText('<'.repeat(100_000), 5)).toBe('<<<<…')
  plainText('</p><p'.repeat(16_000))
  expect(performance.now() - started).toBeLessThan(500)
  expect(plainText('<p>One<br>two</p> <p class="x">3 &lt; 4 <b>and')).toBe('One\ntwo\n\n3 < 4 and')
  expect(plainText('<p>a</p> 1 < 2')).toBe('a 1 < 2')
})
