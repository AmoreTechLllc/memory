import { itemsQuery, namesQuery } from '../src/services/entities'
import { askWikidata } from '../src/services/wikidata'
import { askIntros } from '../src/services/wikipediaIntros'
const time = async (label: string, work: () => Promise<unknown>) => { const at = Date.now(); try { const said = await work(); console.log(label, Date.now() - at, 'ms', String(said).length) } catch (error) { console.log(label, Date.now() - at, 'ms FAILED', String(error)) } }
const ask = (q: string) => askWikidata('PaperEntities', q, { timeoutMs: 60000, maxBytes: 9e6 })
const cut = (q: string, facts: string[], keep: boolean) => q.split('\n').filter(l => { const m = /BIND\("(\w+)" AS \?fact\)/.exec(l); return !m || facts.includes(m[1]!) === keep }).map(l => l).join('\n').replace(/WHERE \{\n\s*UNION /, 'WHERE {\n')
const slow = ['place', 'organization', 'work', 'event']
for (const [name, item] of [['Timnit Gebru', 'Q59753117'], ['Neil Gaiman', 'Q210059']] as const) {
  await time('names ' + name, () => ask(namesQuery([name])))
  await Bun.sleep(3000)
  const q = itemsQuery([item])
  await time('items whole', () => ask(q)); await Bun.sleep(3000)
  await time('items without classes', () => ask(cut(q, slow, false))); await Bun.sleep(3000)
  await time('only classes', () => ask(cut(q, slow, true))); await Bun.sleep(3000)
  await time('only ties', () => ask(cut(q, ['tieSite', 'tieName'], true))); await Bun.sleep(3000)
  await time('only articles', () => ask(cut(q, ['article'], true))); await Bun.sleep(3000)
  for (const l of ['en', 'es', 'ja']) await time('intro ' + l, () => askIntros(l, [name]))
  const api = async (p: string) => { const r = await fetch('https://www.wikidata.org/w/api.php?format=json&formatversion=2&' + p, { headers: { 'User-Agent': 'PaperEntities/1.0 (' + process.env.WIKIDATA_CONTACT + ')' } }); return r.status + await r.text() }
  await time('api entity', () => api('action=wbgetentities&props=labels|descriptions|claims|sitelinks/urls&ids=' + item))
  await time('api search', () => api('action=wbsearchentities&language=en&limit=7&search=' + encodeURIComponent(name)))
  await time('api search', () => api('action=query&list=search&srlimit=7&srsearch=' + encodeURIComponent(`inlabel:"${name}"`)))
}
process.exit(0)
