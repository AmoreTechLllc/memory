import { expect, test } from 'bun:test'
import { actorIsSearchable } from './ApRemoteIngestionService'

test('an account is found by the text of its posts only when it asks to be', () => {
  expect(actorIsSearchable({ indexable: true })).toBe(true)
  expect(actorIsSearchable({ searchableBy: 'https://www.w3.org/ns/activitystreams#Public' })).toBe(true)
  for (const actor of [
    {}, { indexable: false }, { indexable: 'perhaps' }, { indexable: true, noindex: true },
    { indexable: true, summary: '<p>Painter. <a href="https://a.example/tags/NoBots">#<span>NoBots</span></a></p>' },
    { indexable: true, summary: 'Painter #noai' }, { indexable: true, tag: [{ type: 'Hashtag', name: '#NoIndex' }] },
    { searchableBy: ['https://a.example/ada/followers'] },
  ]) expect(actorIsSearchable(actor)).toBe(false)
})
