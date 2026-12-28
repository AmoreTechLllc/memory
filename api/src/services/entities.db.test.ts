/** With a database only (DB_URL to an empty, migrated one): what is looked up, kept and shown again. */
import { afterAll, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { entityAccounts } from '../db/atBridgeSchema'
import { db } from '../db/client'
import { forgetFormer, keep, knownOf } from './knownAccounts'
import { describe, entityPage, lookUp, lookUpIntros, namesOf, notePages, trendNews } from './entities'

const withDatabase = process.env.ENTITIES_DB_TEST === '1' ? test : test.skip
const Q = 'http://www.wikidata.org/entity/'
const TITLE = 'Ana Beltrán leaves Rovers United'

afterAll(async () => {
  if (process.env.ENTITIES_DB_TEST === '1') await db.execute(sql`TRUNCATE entity_names, entities, entity_pages, entity_accounts`)
})

withDatabase('names are asked for once, and pages that name them make their page and their trend', async () => {
  const asked: string[] = []
  const answer = async (query: string) => {
    asked.push(query)
    if (query.includes('?name ?item ?links')) return `name,item,links\r\nAna Beltrán,${Q}Q42,80\r\nRovers United,${Q}Q43,60\r\nAna Rovers,${Q}Q44,20\r\nAna Rovers,${Q}Q45,19\r\n`
    return 'item,fact,value,language\r\n' + [['Q42', 'kind', `${Q}Q5`, ''], ['Q42', 'name', 'Ana Beltrán', 'en'], ['Q42', 'description', 'footballer', 'en'], ['Q42', 'article', 'https://en.wikipedia.org/wiki/Ana_B', ''], ['Q43', 'kind', `${Q}Q476028`, ''], ['Q43', 'organization', '', ''], ['Q43', 'name', 'Rovers United', 'en']]
      .map(([item, ...rest]) => `${Q}${item},${rest.join(',')}\r\n`).join('')
  }
  const names = ['Ana Beltrán', 'Rovers United', 'Ana Rovers']
  const settled: string[] = []
  const titles = async (_language: string, open: readonly string[]) => { settled.push(...open); return new Map<string, string>() }
  await lookUp(names, answer, 0, titles)
  expect(asked).toHaveLength(2)
  expect(asked[1]).not.toContain('Q44')
  await lookUp(names, answer, 0, titles)
  expect(asked).toHaveLength(2)

  // Only the name several are called is asked of Wikipedia.
  expect([...new Set(settled)]).toEqual(['Ana Rovers'])

  const [named] = await namesOf([TITLE])
  expect(named!.map(({ entity }) => entity.item)).toEqual(['Q42', 'Q43'])
  const page = { url: 'https://news.example/ana', title: TITLE, description: null, image: null, people: 12 }
  await notePages([{ ...page, items: ['Q42', 'Q43'] }])
  await notePages([{ ...page, people: 9, items: ['Q42', 'Q43'] }])
  const found = await entityPage('Q42', ['en'])
  expect(found?.page).toMatchObject({ id: 'Q42', name: 'Ana Beltrán', kind: 'person', stories: [{ url: page.url, people: 12, coverage: [] }], others: [{ id: 'Q43' }] })
  expect(await entityPage('Q99', ['en'])).toBeNull()

  const wanted: string[] = []
  const intros = async (language: string, titles: readonly string[]) => {
    wanted.push(`${language}: ${titles.join()}`)
    return new Map([['Q42', 'Ana Beltrán is a footballer.'], ['Q99', 'Someone else.']])
  }
  await expect(lookUpIntros(async () => { throw new Error('busy') }, 0)).rejects.toThrow('busy')
  expect(await lookUpIntros(intros, 0)).toBe(2)
  expect(await lookUpIntros(intros, 0)).toBe(0)
  expect(wanted).toEqual(['en: Ana B'])
  expect((await entityPage('Q42', ['fr']))?.page).toMatchObject({ intro: 'Ana Beltrán is a footballer.', wikipedia: 'https://en.wikipedia.org/wiki/Ana_B' })
  expect((await trendNews('AnaBeltrán', ['en'])).about?.intro).toBe('Ana Beltrán is a footballer.')

  expect(await trendNews('AnaBeltrán', ['en'])).toMatchObject({ about: { id: 'Q42' }, stories: [{ url: page.url }], others: [{ id: 'Q43' }] })
  expect(await trendNews('leaves', ['en'])).toMatchObject({ about: null, stories: [{ url: page.url }] })
  expect(await trendNews('nothing', ['en'])).toEqual({ about: null, stories: [], others: [] })
})

withDatabase('Wikipedia settles a name, and a confirmed account gives its page and place without any news', async () => {
  const answer = async (query: string) => query.includes('?name ?item ?links')
    ? `name,item,links\r\nTrumpo,${Q}Q51,70\r\nTrumpo,${Q}Q52,65\r\n`
    : 'item,fact,value,language\r\n' + ['Q51', 'Q53', 'Q54'].filter(item => query.includes(`wd:${item} `)).flatMap(item => [[item, 'kind', `${Q}Q5`, ''], [item, 'name', `Name ${item}`, 'en'], [item, 'links', item === 'Q54' ? '90' : '80', '']])
      .map(([item, ...rest]) => `${Q}${item},${rest.join(',')}\r\n`).join('')
  const names = async (title: string) => (await namesOf([title]))[0]!.map(({ entity }) => entity.item)
  await expect(lookUp(['Trumpo'], async () => null, 0, async () => new Map())).rejects.toThrow('cut off')
  await lookUp(['Trumpo'], answer, 0, async () => { throw new Error('busy') })
  expect(await names('Markets fall as Trumpo waits')).toEqual([])
  await db.execute(sql`UPDATE entity_names SET read_at = now() - interval '31 days'`)
  await lookUp(['Trumpo'], answer, 0, async () => new Map([['Trumpo', 'Q53']]))
  expect(await names('Markets fall as Trumpo waits')).toEqual(['Q53'])

  await describe(['Q51', 'Q54'], answer, 0)
  const uri = 'https://social.example/users/q51'
  const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
  expect(await entityPage('Q51', ['en'])).toBeNull()
  await keep('Q51', [uri, did], ['verified', 'organization'])
  // Looked for from the other side in vain: it stays.
  await keep(null, [did], [])
  expect(await knownOf(null, did, ['en'])).toMatchObject({ known: { id: 'Q51', name: 'Name Q51', stories: 0, signals: ['verified', 'organization'] }, pending: false })
  expect((await entityPage('Q51', ['en']))?.page).toMatchObject({ id: 'Q51', stories: [] })
  expect(await knownOf('https://social.example/users/x', null, ['en'])).toEqual({ known: null, pending: false })

  // The first to open a profile gets the answer itself when it comes in time, and else hears that it is on its way.
  const fresh = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
  let done = () => {}
  const slow = new Promise<void>(resolve => { done = resolve })
  expect(await knownOf(null, fresh, ['en'], () => slow, 5)).toEqual({ known: null, pending: true })
  done()
  expect(await knownOf(null, fresh, ['en'], () => keep('Q53', [fresh], ['verified']), 5_000)).toMatchObject({ known: { id: 'Q53' }, pending: false })
  // Once somebody was looked for, whoever was found or not, nobody waits again.
  let looks = 0
  const look = async () => { looks += 1 }
  const nobody = 'did:plc:dddddddddddddddddddddddd'
  await keep(null, [nobody], [])
  expect(await knownOf(null, nobody, ['en'], look)).toEqual({ known: null, pending: false })
  await knownOf(null, fresh, ['en'], look)
  expect(looks).toBe(0)

  await notePages([{ url: 'https://news.example/three', title: 'Three', description: null, image: null, people: 3, items: ['Q53', 'Q54', 'Q51'] }])
  expect((await entityPage('Q53', ['en']))?.page.others.map(({ id }) => id)).toEqual(['Q51', 'Q54'])
  expect(await knownOf(uri, did, ['en'])).toMatchObject({ known: { stories: 1 } })
})

withDatabase('what gave no answer is asked again a day later, and an account that no longer passes is forgotten', async () => {
  // Merged or deleted at Wikidata: no facts, and no reason to stop everything else.
  let asked = 0
  const nothing = async () => { asked += 1; return 'item,fact,value,language\r\n' }
  expect((await describe(['Q71'], nothing, 0)).get('Q71')?.kind).toBeNull()
  await describe(['Q71'], nothing, 0)
  expect(asked).toBe(1)

  // One word that Wikipedia couldn't settle links nothing yet.
  const names = async (query: string) => (query.includes('?name ?item ?links') ? `name,item,links\r\nTrump,${Q}Q72,99\r\n` : 'item,fact,value,language\r\n')
  await lookUp(['Trump'], names, 0, async () => { throw new Error('busy') })
  expect((await namesOf(['Trump raises tariffs']))[0]).toEqual([])

  const did = 'did:plc:cccccccccccccccccccccccc'
  const named = { item: 'Q73', kind: 'person', names: { en: 'Mira Sole' }, site: null, bluesky: [], mastodon: [], tieNames: ['Example Institute'] }
  const view = { did, handle: 'mira.example', displayName: 'Mira Sole', description: 'Example Institute' }
  const now = (shown: Record<string, unknown> | null) => ({
    fetchJson: async () => null, blueskyProfile: async () => shown, packs: async () => [], profiles: async () => [], listed: async () => [],
  })
  const kept = async () => (await db.select().from(entityAccounts).where(eq(entityAccounts.account, did))).length
  await keep('Q73', [did], ['verified', 'organization'])
  await forgetFormer(named, [], now(null))
  expect(await kept()).toBe(1)
  await forgetFormer(named, [], now({ ...view, verification: { verifiedStatus: 'valid' } }))
  expect(await kept()).toBe(1)
  await forgetFormer(named, [], now(view))
  expect(await kept()).toBe(0)
})
