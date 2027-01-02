import { expect, test } from 'bun:test'
import { postsOfUnwanted, searchedPeople, withoutLabelled, type LabelSources } from './recommended'
import { DEFAULT_LABEL_SETTINGS, type AppliedLabel, type LabelSettings } from './moderationDecision'

const LABELER = 'did:plc:labeler'
const settings = (change: Partial<LabelSettings> = {}): LabelSettings => ({ ...DEFAULT_LABEL_SETTINGS, labelers: [{ did: LABELER, name: null, enabled: true }], ...change })
/** Accounts with one label each, as the labeler gives them. */
function sources(labels: Record<string, string>, given: LabelSettings | null = settings()) {
  const asked: { uris: string[], labelers: readonly string[] | null }[] = []
  const stand: LabelSources = {
    settings: async () => given,
    labels: async (subjects, labelers) => {
      asked.push({ uris: subjects.map(({ uri }) => uri), labelers })
      const bySubject = new Map(subjects.flatMap(({ uri }): [string, AppliedLabel[]][] => (labels[uri] ? [[uri, [{ src: LABELER, val: labels[uri]! }]]] : [])))
      return { bySubject, unavailable: new Set<string>(), labelers: [LABELER] }
    },
    definitions: async () => ({ body: {}, definitions: new Map([[LABELER, new Map([
      ['spam', { identifier: 'spam', severity: 'alert', blurs: 'content', defaultSetting: 'hide', name: 'Spam' }],
      ['rude', { identifier: 'rude', severity: 'inform', blurs: 'none', defaultSetting: 'warn', name: 'Rude' }],
    ] as const)]]) as any }),
  }
  return { stand, asked }
}
const user = {}
type Person = { did: string | null, handle: string, avatarUrl: string | null, note: string | null }
const person = (id: string, did: string | null = `did:plc:${id}`): Person => ({ did, handle: `@${id}.example`, avatarUrl: `https://cdn.example/${id}`, note: `I am ${id}` })
const names = (people: { handle: string }[]) => people.map(({ handle }) => handle)
const people = [person('spammer'), person('adult'), person('rude'), person('plain'), person('fedi', null)]
const LABELS = { 'did:plc:spammer': 'spam', 'did:plc:adult': 'porn', 'did:plc:rude': 'rude' }

test('a recommendation leaves out accounts whose label hides or covers them, and keeps those with a badge', async () => {
  const { stand, asked } = sources(LABELS)
  expect(names(await withoutLabelled(user, people, ({ did }) => [did], stand))).toEqual(['@rude.example', '@plain.example', '@fedi.example'])
  // Only public DIDs and the labelers are asked about.
  expect(asked).toEqual([{ uris: ['did:plc:spammer', 'did:plc:adult', 'did:plc:rude', 'did:plc:plain'], labelers: [LABELER] }])
})

test('what the person set for a label counts', async () => {
  const off = sources(LABELS, settings({ adultContentEnabled: true, labels: [{ labeler: LABELER, label: 'spam', visibility: 'ignore' }, { labeler: null, label: 'porn', visibility: 'ignore' }] }))
  expect(names(await withoutLabelled(user, people, ({ did }) => [did], off.stand))).toHaveLength(5)
  const strict = sources(LABELS, settings({ labels: [{ labeler: LABELER, label: 'rude', visibility: 'hide' }] }))
  expect(names(await withoutLabelled(user, people, ({ did }) => [did], strict.stand))).toEqual(['@plain.example', '@fedi.example'])
  // Without settings the adult lock still holds.
  const unknown = sources(LABELS, null)
  expect(names(await withoutLabelled(user, people, ({ did }) => [did], unknown.stand))).not.toContain('@adult.example')
  expect(unknown.asked[0]!.labelers).toBeNull()
})

test('labels that cannot be read hide nobody', async () => {
  const { stand } = sources(LABELS)
  expect(await withoutLabelled(user, people, ({ did }) => [did], { ...stand, labels: async () => { throw new Error('down') } })).toHaveLength(5)
})

test('a search finds a hidden account by its whole handle only, and without a picture', async () => {
  const { stand } = sources(LABELS)
  expect(names(await searchedPeople(user, 'spam', people, stand))).toEqual(['@rude.example', '@plain.example', '@fedi.example'])
  const exact = await searchedPeople(user, '@Spammer.example', people, stand)
  expect(exact[0]).toEqual({ ...person('spammer'), avatarUrl: null, note: null })
  const warned = sources(LABELS, settings({ adultContentEnabled: true, labels: [{ labeler: null, label: 'porn', visibility: 'warn' }] }))
  const found = await searchedPeople(user, 'a', people, warned.stand)
  expect(found.find(({ handle }) => handle === '@adult.example')).toEqual({ ...person('adult'), avatarUrl: null })
  expect(found.find(({ handle }) => handle === '@plain.example')).toEqual(person('plain'))
})

test('only "less, because of the person" is about the author', () => {
  const at = '2027-01-01T00:00:00Z'
  expect(postsOfUnwanted([
    { post: 'a', event: 'less', reason: 'person', at }, { post: 'b', event: 'less', reason: 'topic', at },
    { post: 'c', event: 'less', reason: null, at }, { post: 'd', event: 'more', reason: 'person', at },
  ])).toEqual(['a'])
})
