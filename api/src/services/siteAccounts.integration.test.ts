import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { db } from '../db/client'
import { siteAccounts } from '../db/atBridgeSchema'
import { MIN_SITES, refreshSiteAccounts, siteAccountsOf } from './siteAccounts'

const HEAD = 'item,site,bluesky,mastodon,kind\n'
const answer = (count: number, name = 'site') => async () =>
  HEAD + Array.from({ length: count }, (_, n) => `http://www.wikidata.org/entity/Q${n + 1},https://${name}${n}.example/,${name}${n}.example,,\n`).join('')

describe.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')('the stored list of site accounts', () => {
  beforeEach(async () => { await db.delete(siteAccounts) })
  afterAll(async () => { await db.delete(siteAccounts) })

  test('is asked for once a week and replaced as a whole', async () => {
    expect(await refreshSiteAccounts(answer(MIN_SITES, 'old'))).toBe(MIN_SITES)
    expect(await siteAccountsOf('old7.example')).toMatchObject([{ item: 'Q8', bluesky: ['old7.example'] }])
    let asked = 0
    expect(await refreshSiteAccounts(async () => { asked += 1; return '' })).toBeNull()
    expect(asked).toBe(0)
    await db.update(siteAccounts).set({ readAt: new Date(Date.now() - 8 * 86_400_000) })
    expect(await refreshSiteAccounts(answer(MIN_SITES + 5, 'new'))).toBe(MIN_SITES + 5)
    expect(await siteAccountsOf('old7.example')).toEqual([])
    expect(await db.$count(siteAccounts)).toBe(MIN_SITES + 5)
  })

  test('stays when the new one fails, is cut off or is much smaller', async () => {
    await refreshSiteAccounts(answer(MIN_SITES * 2))
    for (const bad of [answer(MIN_SITES + 10), async () => null, async () => '<html>busy</html>', async () => { throw new Error('down') }]) {
      expect(refreshSiteAccounts(bad, true)).rejects.toThrow()
      expect(await db.$count(siteAccounts)).toBe(MIN_SITES * 2)
    }
  })

  test('is asked for by one server at a time', async () => {
    const counts = await Promise.all([refreshSiteAccounts(answer(MIN_SITES)), refreshSiteAccounts(answer(MIN_SITES))])
    expect(counts.filter(count => count !== null)).toEqual([MIN_SITES])
  })
})
