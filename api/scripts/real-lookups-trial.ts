/** One-off: which items a few plain names have, and what settles them. */
import { lookUp } from '../src/services/entities'
import { meantBy } from '../src/services/entityNames'
import { askTitles } from '../src/services/wikipediaNames'
import { db } from '../src/db/client'
import { entityNames } from '../src/db/atBridgeSchema'
const names = ['Trump', 'Japan', 'China', 'Apple', 'iPhone', 'Artemis', 'Lula', 'Werwulf', 'Germany', 'Nintendo', 'Merz', 'India', 'Israel', 'Meta', 'Texas', 'Obama']
try { await lookUp(names) } catch (error) { console.log('FAIL', error) }
for (const row of await db.select().from(entityNames)) console.log(row.name, '=>', meantBy(row.name, row.items as never), JSON.stringify(row.items))
for (const language of ['en','es','fr','de','pt','ja']) { console.log(language, JSON.stringify([...await askTitles(language, names)])); await Bun.sleep(1000) }
process.exit(0)
