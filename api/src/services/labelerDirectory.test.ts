import { describe, expect, it } from 'bun:test'
import { createLabelerDirectory, labelerOf, readLabelerDids } from './labelerDirectory'

const did = (n: number) => `did:plc:${String.fromCharCode(97 + n).repeat(24)}`
const defined = (identifier: string, name: string, more: object = {}) => ({ identifier, severity: 'inform', locales: [{ lang: 'en', name, description: '' }], ...more })
const view = (n: number, name: string, likeCount: number, definitions: object[], creator: object = {}) => ({
  creator: { did: did(n), handle: `l${n}.example`, displayName: name, description: `About ${name}`, ...creator },
  likeCount,
  policies: { labelValues: [], labelValueDefinitions: definitions },
})
const SPOILERS = view(0, 'Spoiler Droid', 5, [defined('spoil', 'Spoilers', { locales: [{ lang: 'en', name: 'Spoilers' }, { lang: 'es', name: 'Destripes' }] })])
const ART = view(1, 'Fair Art', 90, [defined('ai', 'AI imagery'), defined('nsfw', 'Adult art', { adultOnly: true })])
const KINK = view(2, 'Kinks', 70, [defined('k', 'Kink', { adultOnly: true })])
const views = [SPOILERS, ART, KINK]
const asked = { adult: false, locale: 'en' }
const names = (page: { items: { profile: { name: string | null } }[] } | null) => page?.items.map(({ profile }) => profile.name)
const directoryOf = (list: unknown[] = views, now?: () => number) => createLabelerDirectory(async () => [0, 1, 2, 3].map(did), async () => list, now)

describe('labeler directory', () => {
  it('lists the most liked first, without adult labels unless they are wanted', async () => {
    const directory = directoryOf()
    expect(await directory(asked)).toEqual({
      items: [
        { did: did(1), profile: { name: 'Fair Art', handle: '@l1.example', avatar: null, description: 'About Fair Art' }, likeCount: 90, labelCount: 1, labels: ['AI imagery'] },
        { did: did(0), profile: { name: 'Spoiler Droid', handle: '@l0.example', avatar: null, description: 'About Spoiler Droid' }, likeCount: 5, labelCount: 1, labels: ['Spoilers'] },
      ],
      total: 2,
      cursor: null,
    })
    expect(names(await directory({ ...asked, adult: true }))).toEqual(['Fair Art', 'Kinks', 'Spoiler Droid'])
    expect((await directory({ ...asked, search: 'adult' }))?.total).toBe(0)
  })

  it('searches names, handles, descriptions and labels from the start of a word, and answers in the asker\'s language', async () => {
    const directory = directoryOf()
    expect(names(await directory({ ...asked, search: 'ai' }))).toEqual(['Fair Art'])
    expect((await directory({ ...asked, search: 'air' }))?.total).toBe(0)
    expect(names(await directory({ ...asked, search: '@L0.example' }))).toEqual(['Spoiler Droid'])
    expect(names(await directory({ ...asked, search: 'about spóil' }))).toEqual(['Spoiler Droid'])
    expect((await directory({ adult: false, locale: 'es', search: 'destripes' }))?.items[0].labels).toEqual(['Destripes'])
    expect(names(await directoryOf([view(0, 'おみくじラベラー', 1, [defined('a', '大吉')])])({ ...asked, search: 'ラベラー' }))).toEqual(['おみくじラベラー'])
  })

  it('pages', async () => {
    const directory = directoryOf()
    const first = await directory({ ...asked, limit: 1 })
    expect([names(first), first?.cursor]).toEqual([['Fair Art'], '1'])
    const second = await directory({ ...asked, limit: 1, offset: 1 })
    expect([names(second), second?.cursor]).toEqual([['Spoiler Droid'], null])
  })

  it('leaves out labelers without labels, marked accounts and answers that are not labelers', () => {
    expect(labelerOf(view(0, 'Empty', 1, []))).toBe(null)
    expect(labelerOf(view(0, 'Scam', 1, [defined('a', 'A')], { labels: [{ val: 'scam' }] }))).toBe(null)
    expect(labelerOf({ ...view(0, 'Orders', 1, []), policies: { labelValues: ['!hide'] } })).toBe(null)
    expect(labelerOf({ ...view(0, 'Plain', 1, []), policies: { labelValues: ['rude'] } })?.labels[0].names[0].name).toBe('rude')
    for (const wrong of [null, 'x', {}, { creator: null, policies: {} }, view(0, 'Bad', 1, [defined('a', 'A')], { did: 'nope' })]) expect(labelerOf(wrong)).toBe(null)
  })

  it('reads once for everyone, shows the old one while it reads again, and tries again after a failure', async () => {
    let time = 1
    let reads = 0
    let down = true
    const directory = createLabelerDirectory(async () => { reads += 1; if (down) throw new Error('down'); return [did(0)] }, async () => [SPOILERS], () => time)
    expect(await directory(asked)).toBe(null)
    expect(await directory(asked)).toBe(null)
    expect(reads).toBe(1)
    down = false
    time += 61_000
    expect((await Promise.all([directory(asked), directory(asked)])).map(names)).toEqual([['Spoiler Droid'], ['Spoiler Droid']])
    expect(reads).toBe(2)
    down = true
    time += 7 * 60 * 60_000
    expect(names(await directory(asked))).toEqual(['Spoiler Droid'])
    await Bun.sleep(1)
    expect(names(await directory(asked))).toEqual(['Spoiler Droid'])
    expect(reads).toBe(3)
  })

  it('keeps what it knew of labelers that could not be read this time', async () => {
    let time = 1
    let fail = false
    const many = Array.from({ length: 21 }, (_, n) => did(n))
    const directory = createLabelerDirectory(async () => many, async dids => {
      if (dids.includes(did(20)) && fail) throw new Error('down')
      return dids.map(one => view(many.indexOf(one), `L${many.indexOf(one)}`, 1, [defined('a', 'A')]))
    }, () => time)
    expect((await directory(asked))?.total).toBe(21)
    fail = true
    time += 7 * 60 * 60_000
    await directory(asked)
    await Bun.sleep(1)
    expect((await directory(asked))?.total).toBe(21)
  })

  it('follows the relay\'s pages and takes only real account ids', async () => {
    const asks: string[] = []
    const pages = [{ repos: [{ did: did(0) }, { did: 'did:plc:short' }, null], cursor: 'n' }, { repos: [{ did: did(1) }, { did: did(0) }] }]
    const answer = (async (url: string) => { asks.push(new URL(url).searchParams.get('cursor') ?? ''); return Response.json(pages[asks.length - 1]) }) as unknown as typeof fetch
    expect(await readLabelerDids(answer)).toEqual([did(0), did(1)])
    expect(asks).toEqual(['', 'n'])
    await expect(readLabelerDids((async () => new Response('', { status: 500 })) as unknown as typeof fetch)).rejects.toThrow('500')
  })
})
