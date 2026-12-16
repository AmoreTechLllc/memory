// Builds the static docs site for frontend developers: the guide (docs/FRONTEND.md) and the API reference.
// Usage: bun scripts/build-docs-site.ts [outDir]   (default: docs-site)
// The reference comes from the running API's own OpenAPI output, so it always matches the code.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { marked } from 'marked'

const outDir = process.argv[2] ?? 'docs-site'
const SCALAR_SCRIPT = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.88.1/dist/browser/standalone.js'
// Servers the reference's "try it" client offers; DOCS_SERVER_URLS overrides them (comma-separated).
const serverUrls = (process.env.DOCS_SERVER_URLS ?? 'http://localhost:8794')
  .split(',')
  .map(url => url.trim())
  .filter(Boolean)

async function exportOpenApi(): Promise<Record<string, unknown>> {
  const port = 18000 + Math.floor(Math.random() * 1000)
  // Starts the API without a database: /docs/json needs none, and nothing is written.
  const api = Bun.spawn(['bun', 'src/index.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      API_PORT: String(port),
      JWT_SECRET: process.env.JWT_SECRET ?? 'docs-site-build-only',
      DB_URL: process.env.DB_URL ?? 'postgres://docs@127.0.0.1:1/none',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/docs/json`)
        if (response.ok) return await response.json() as Record<string, unknown>
      } catch {
        // Not listening yet.
      }
      await Bun.sleep(250)
    }
    throw new Error('The API did not serve /docs/json within 30 seconds')
  } finally {
    api.kill()
  }
}

// Nav styles are scoped to .site-nav so they don't touch the API reference's own layout.
const NAV_CSS = `
  .site-nav { display: flex; gap: 20px; align-items: center; padding: 10px 24px; border-bottom: 1px solid var(--site-line, #e3e3e6);
    font: 15px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--site-bg, #fff); }
  .site-nav strong { margin-right: auto; color: var(--site-fg, #1c1c1e); }
  .site-nav a { color: var(--site-muted, #6b6b70); text-decoration: none; }
  .site-nav a[aria-current="page"] { color: var(--site-fg, #1c1c1e); font-weight: 600; }
  @media (prefers-color-scheme: dark) { .site-nav { --site-line: #2e2e33; --site-bg: #151517; --site-fg: #ececee; --site-muted: #a0a0a8; } }
`

const GUIDE_CSS = `
  :root { color-scheme: light dark; --fg: #1c1c1e; --muted: #6b6b70; --line: #e3e3e6; --bg: #fff; --code: #f4f4f6; --accent: #3b5bdb; }
  @media (prefers-color-scheme: dark) { :root { --fg: #ececee; --muted: #a0a0a8; --line: #2e2e33; --bg: #151517; --code: #222226; --accent: #8ea6ff; } }
  body { margin: 0; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: var(--bg); }
  .site-nav { position: sticky; top: 0; z-index: 10; }
  main { max-width: 860px; margin: 0 auto; padding: 24px 24px 80px; }
  main a { color: var(--accent); }
  main h1 { font-size: 2rem; line-height: 1.2; }
  main h2 { margin-top: 2.2em; padding-top: 0.6em; border-top: 1px solid var(--line); }
  main code { font: 0.88em ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); padding: 0.1em 0.35em; border-radius: 4px; }
  main pre { background: var(--code); padding: 14px 16px; border-radius: 8px; overflow-x: auto; }
  main pre code { padding: 0; background: none; }
  main table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 0.94em; display: block; overflow-x: auto; }
  main th, main td { border: 1px solid var(--line); padding: 8px 10px; text-align: left; vertical-align: top; }
  main th { background: var(--code); }
`

function page(title: string, active: 'guide' | 'reference', body: string, css = ''): string {
  const link = (href: string, label: string, key: typeof active) =>
    `<a href="${href}"${key === active ? ' aria-current="page"' : ''}>${label}</a>`
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${NAV_CSS}${css}</style>
</head>
<body>
<nav class="site-nav"><strong>Memory API</strong>${link('index.html', 'Guide', 'guide')}${link('reference.html', 'API reference', 'reference')}<a href="openapi.json">OpenAPI file</a></nav>
${body}
</body>
</html>
`
}

// Hosted copies never show Scalar's own developer toolbar; the "try it" client stays.
const SCALAR_CONFIG = JSON.stringify({ showDeveloperTools: 'never' })

const openapi = await exportOpenApi()
openapi.servers = serverUrls.map(url => ({ url }))

const guide = await readFile('docs/FRONTEND.md', 'utf8')
const guideHtml = await marked.parse(guide, { gfm: true })

await mkdir(outDir, { recursive: true })
await writeFile(join(outDir, 'openapi.json'), JSON.stringify(openapi, null, 2))
await writeFile(join(outDir, 'index.html'), page('Memory API: frontend guide', 'guide', `<main>\n${guideHtml}</main>`, GUIDE_CSS))
await writeFile(
  join(outDir, 'reference.html'),
  page(
    'Memory API: reference',
    'reference',
    `<script id="api-reference" data-url="openapi.json" data-configuration='${SCALAR_CONFIG}'></script>\n<script src="${SCALAR_SCRIPT}"></script>`,
  ),
)
// GitHub Pages serves files as they are, without Jekyll processing.
await writeFile(join(outDir, '.nojekyll'), '')

const pathCount = Object.keys((openapi.paths ?? {}) as Record<string, unknown>).length
console.info(`Docs site written to ${outDir}: guide, reference (${pathCount} paths), openapi.json`)
