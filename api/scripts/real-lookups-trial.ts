import { calledNow, describeNow, lookUp } from '../src/services/entities'
const time = async (label: string, work: () => Promise<unknown>) => { const at = Date.now(); try { const said = await work(); console.log(label, Date.now() - at, 'ms', JSON.stringify(said)) } catch (error) { console.log(label, Date.now() - at, 'ms FAILED', String(error)) } }
const who = (name: string) => time(name, async () => (await describeNow(await calledNow(name))).map(({ item, kind, intros }) => `${item} ${kind} ${Object.keys(intros).length}`))
for (const name of ['Timnit Gebru', 'Robert Eggers', 'Mark Hamill', 'Cher', 'Jamelle Bouie']) { await who(name); await Bun.sleep(4000) }
await time('again Timnit Gebru', async () => (await describeNow(await calledNow('Timnit Gebru'))).length)
// While the news is being looked up
const news = time('news batch', () => lookUp(['Emmanuel Macron', 'Lagos', 'Kyoto', 'Angela Merkel', 'Nairobi']))
await Bun.sleep(500)
await who('Neil Gaiman'); await news
process.exit(0)
