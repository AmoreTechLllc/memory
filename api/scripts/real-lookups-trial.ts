import { namesQuery, readNames } from '../src/services/entities'
import { askWikidata } from '../src/services/wikidata'
const ask = (q: string) => askWikidata('PaperEntities', q, { timeoutMs: 60000, maxBytes: 9e6 })
const norm = (csv: string | null) => JSON.stringify([...(csv ? readNames(csv) : null) ?? []].map(([n, i]) => [n, i.map(x => x.item).sort()]).sort())
const time = async (label: string, q: string) => { const at = Date.now(); try { const said = norm(await ask(q)); console.log(label, Date.now() - at, 'ms', said.length, Bun.hash(said).toString(36)); } catch (error) { console.log(label, Date.now() - at, 'ms FAILED', String(error)) } await Bun.sleep(4000) }
const split = (q: string, inside: boolean) => {
  const values = /VALUES \?name \{.*\}/.exec(q)![0]; const head = q.slice(0, q.indexOf('SELECT'))
  const links = '?item wikibase:sitelinks ?links . FILTER(?links >= 5)'
  const part = (p: string) => `{ ${values} ?item ${p} ?name . ${inside ? links : ''} }`
  return `${head}SELECT DISTINCT ?name ?item ?links WHERE { ${part('rdfs:label')} UNION ${part('skos:altLabel')} ${inside ? '' : links} }`
}
const many = ['Emmanuel Macron','Lagos','Kyoto','Angela Merkel','Nairobi','Trump','Japan','Robert Eggers','Mark Hamill','Cher','Jamelle Bouie','Neil Gaiman','CBC News','Cuba','Apple','Paris','Amazon','Brazil','Lula','Taylor Swift','NASA','Ukraine','Kyiv','Vladimir Putin','Gaza','Berlin','Tokyo','Mexico City','Netflix','Google']
for (const [label, names] of [['one', ['Timnit Gebru']], ['other', ['Hayao Miyazaki']], ['many', many]] as const) {
  const q = namesQuery(names)
  await time(label + ' now', q); await time(label + ' split', split(q, false)); await time(label + ' split inside', split(q, true))
}
process.exit(0)
