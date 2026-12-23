import { mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

let created: string | undefined

/**
 * Where the log file and the request dumps go when no setting names a place.
 *
 * On Linux the temp folder belongs to every account of the computer, so a fixed
 * name there works only for the first account that uses it, and another account
 * could prepare it. The state directory is private to the account. macOS and
 * Windows give each account a temp folder of its own.
 */
export function defaultDiagnosticsDir(): string {
  if (process.platform !== 'linux') return tmpdir()
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state')
  const dir = join(base, 'cortexkit', 'openai-auth')
  // The logger doesn't create its folder on Linux, and the first line can be
  // written before anything else has made this one.
  if (created !== dir) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      created = dir
    } catch {
      // Without the folder log lines are dropped; a request must not fail.
    }
  }
  return dir
}
