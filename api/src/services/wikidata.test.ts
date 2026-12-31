import { expect, setSystemTime, test } from 'bun:test'
import { askTitles } from './wikipediaNames'
import { askWikidata, noteAnswer, throwIfRefused } from './wikidata'

test('after a refusal nothing more is asked for half an hour, not even what was already waiting', async () => {
  const start = Date.now()
  try {
    setSystemTime(start)
    noteAnswer(503)
    expect(throwIfRefused).not.toThrow()
    noteAnswer(429)
    await expect(askWikidata('Test', 'SELECT', { timeoutMs: 1, maxBytes: 1 })).rejects.toThrow('refused')
    await expect(askTitles('en', ['Kyoto'])).rejects.toThrow('refused')
    setSystemTime(start + 31 * 60_000)
    expect(throwIfRefused).not.toThrow()
  } finally {
    setSystemTime()
  }
})
