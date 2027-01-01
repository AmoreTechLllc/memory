import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import starterPacksPlugin from './starterPacks'

test('the starter packs routes are part of the signed-in API', () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const chain = source.slice(source.indexOf('const protectedRoutes'), source.indexOf('const apiRoutes'))
  expect(chain).toContain('.use(starterPacksPlugin)')
  const routes = (starterPacksPlugin as any).routes.map((route: any) => `${route.method} ${route.path}`)
  expect(routes).toEqual(expect.arrayContaining([
    'GET /starter-packs', 'POST /starter-packs', 'GET /starter-packs/view', 'GET /starter-packs/popular', 'GET /starter-packs/search', 'POST /starter-packs/people',
    'GET /starter-packs/:id', 'PATCH /starter-packs/:id', 'DELETE /starter-packs/:id',
    'POST /starter-packs/:id/members', 'DELETE /starter-packs/:id/members',
  ]))
  // A pack's own id must not catch it.
  for (const path of ['popular', 'search']) expect(routes.indexOf(`GET /starter-packs/${path}`)).toBeLessThan(routes.indexOf('GET /starter-packs/:id'))
})

test('every starter packs route needs a signed-in account', async () => {
  for (const [method, path] of [['GET', '/starter-packs'], ['GET', '/starter-packs/view?uri=https://a.example/c/1'], ['GET', '/starter-packs/search?q=birds'], ['POST', '/starter-packs/people']]) {
    const response = await starterPacksPlugin.handle(new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'POST' ? JSON.stringify({ accounts: ['did:plc:abcdefghijklmnopqrstuvwx'] }) : undefined,
    }))
    expect(response.status).toBe(401)
  }
})
