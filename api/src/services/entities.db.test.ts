/** With a database only (DB_URL to an empty, migrated one): what is looked up, kept and shown again. */
import { afterAll, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { entityPage, lookUp, lookUpIntros, namesOf, notePages, trendNews } from './entities'

const withDatabase = process.env.ENTITIES_DB_TEST === '1' ? test : test.skip
const Q = 'http://www.wikidata.org/entity/'
const TITLE = 'Ana Beltrán leaves Rovers United'

afterAll(async () => {
  if (process.env.ENTITIES_DB_TEST === '1') await db.execute(sql`TRUNCATE entity_names, entities, entity_pages`)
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
  await lookUp(names, answer, 0)
  expect(asked).toHaveLength(2)
  expect(asked[1]).not.toContain('Q44')
  await lookUp(names, answer, 0)
  expect(asked).toHaveLength(2)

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
