import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const TIMEOUT_MS = 60_000
let last: Promise<unknown> = Promise.resolve()

/** The converter's source: Bun runs it as it is, beside the bundled API in dist/ as well as from src/. */
function converterPath(): string {
  for (let directory = import.meta.dir; ; directory = dirname(directory)) {
    const path = join(directory, 'src/workers/heicToJpeg.ts')
    if (existsSync(path)) return path
    if (directory === dirname(directory)) throw new Error('The HEIC converter is missing')
  }
}

/**
 * Turns an iPhone's HEIC photo into a JPEG, which every browser and server can show. The file comes from a stranger and
 * its pixels take a lot of memory, so it is read in a process of its own, without the API's secrets, one at a time.
 */
export async function convertHeicToJpeg(input: string, output: string): Promise<void> {
  const convert = () =>
    run(process.execPath, ['run', converterPath(), input, output], {
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      // Another folder, so that Bun doesn't load the API's .env for it.
      cwd: dirname(output),
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
    })
  const turn = last.then(convert, convert)
  last = turn.catch(() => undefined)
  await turn
}
