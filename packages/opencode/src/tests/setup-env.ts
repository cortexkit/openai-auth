/**
 * Test-process floor for all path environment variables.
 *
 * This preload runs ONCE before any test file in the process. It sets a
 * process-wide safe temp directory for every path env that openai-auth reads.
 * The floor guarantees that even a fire-and-forget write that outlives a
 * test's afterEach (e.g. a background timer that fires after the env is
 * restored) resolves to a temp path — never to the operator's live default
 * under /tmp/opencode-openai-auth/.
 *
 * Individual tests still override these envs in beforeEach for per-test
 * isolation; their afterEach MUST restore to the floor value (not delete).
 * See the FLOOR_* exports below.
 *
 * After seeding each floor, the preload asserts the resolved path lives
 * under FLOOR_DIR and never under the operator's live defaults. A silent
 * pass here would let a future edit reintroduce the leak; the preload
 * throws instead so the harness fails to start, not the test.
 */

import { afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { followHomeEnvironment } from './home-floor'

// Captured before HOME is floored below, so the live-default checks compare
// against the operator's real home rather than the floor.
const REAL_HOME = homedir()
followHomeEnvironment(REAL_HOME)

// One unique temp dir per test process — survives the full suite run.
const FLOOR_DIR = mkdtempSync(join(tmpdir(), 'openai-auth-test-floor-'))

export const FLOOR_SIDEBAR_STATE_FILE = join(FLOOR_DIR, 'sidebar-state.json')
export const FLOOR_AUTH_FILE = join(FLOOR_DIR, 'openai-auth.json')
export const FLOOR_STATE_FILE = join(FLOOR_DIR, 'openai-auth-state.json')
export const FLOOR_LOG_FILE = join(FLOOR_DIR, 'openai-auth.log')
export const FLOOR_MODELS_CACHE = join(FLOOR_DIR, 'models.json')
// The Claustrum vault's connection file, floored so no test reaches a vault
// running on the developer's machine: nothing exists here, so a connection
// fails at once unless a test points the plugin at its mock daemon.
export const FLOOR_CLAUSTRUM_CONNECTION = join(
  FLOOR_DIR,
  'claustrum-connection.json',
)

// Set the floor values only if the env is not already set (a parent process
// or CI may have pre-configured them intentionally).
if (!process.env.OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE) {
  process.env.OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE = FLOOR_SIDEBAR_STATE_FILE
}
if (!process.env.OPENCODE_OPENAI_AUTH_FILE) {
  process.env.OPENCODE_OPENAI_AUTH_FILE = FLOOR_AUTH_FILE
}
if (!process.env.OPENCODE_OPENAI_AUTH_STATE_FILE) {
  process.env.OPENCODE_OPENAI_AUTH_STATE_FILE = FLOOR_STATE_FILE
}
if (!process.env.OPENCODE_OPENAI_AUTH_LOG_FILE) {
  process.env.OPENCODE_OPENAI_AUTH_LOG_FILE = FLOOR_LOG_FILE
}
if (!process.env.OPENCODE_OPENAI_AUTH_MODELS_CACHE) {
  process.env.OPENCODE_OPENAI_AUTH_MODELS_CACHE = FLOOR_MODELS_CACHE
}
if (!process.env.CLAUSTRUM_SUBC_CONNECTION) {
  process.env.CLAUSTRUM_SUBC_CONNECTION = FLOOR_CLAUSTRUM_CONNECTION
}

// Directory roots. The leaf files above are not enough on their own: a test
// that removes a leaf (or never set one) falls back to a default derived from
// these roots, and on a developer machine those point at live data. The
// sessions file (openai-auth-sessions.json) is resolved from
// OPENCODE_CONFIG_DIR, then XDG_CONFIG_HOME, and the Claustrum connection file
// from XDG_RUNTIME_DIR, then HOME. So the roots are floored unconditionally,
// even when the shell already sets them: an inherited XDG_CONFIG_HOME is
// exactly the live directory this preload exists to keep tests out of.
//
// HOME is floored too. Bun's os.homedir() would keep returning the real home
// after that, so followHomeEnvironment (above) makes it read HOME at call time,
// as Node does. Without it, code that derives a default from the home folder
// (Pi's default store at ~/.pi/agent, the ~/.local/state fallback) reached the
// operator's real files.
export const FLOOR_ROOTS = {
  HOME: join(FLOOR_DIR, 'home'),
  XDG_CONFIG_HOME: join(FLOOR_DIR, 'xdg', 'config'),
  XDG_DATA_HOME: join(FLOOR_DIR, 'xdg', 'data'),
  XDG_STATE_HOME: join(FLOOR_DIR, 'xdg', 'state'),
  XDG_CACHE_HOME: join(FLOOR_DIR, 'xdg', 'cache'),
  XDG_RUNTIME_DIR: join(FLOOR_DIR, 'xdg', 'runtime'),
  OPENCODE_CONFIG_DIR: join(FLOOR_DIR, 'xdg', 'config', 'opencode'),
} as const
for (const [name, path] of Object.entries(FLOOR_ROOTS)) {
  mkdirSync(path, { recursive: true })
  process.env[name] = path
}

/**
 * Every environment variable the preload floors, with its floor value.
 * Captured after seeding, so an operator's pre-set leaf value is what gets
 * restored for that leaf.
 */
export const FLOOR_ENV: Readonly<Record<string, string>> = Object.freeze({
  OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE: envValue(
    'OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE',
  ),
  OPENCODE_OPENAI_AUTH_FILE: envValue('OPENCODE_OPENAI_AUTH_FILE'),
  OPENCODE_OPENAI_AUTH_STATE_FILE: envValue('OPENCODE_OPENAI_AUTH_STATE_FILE'),
  OPENCODE_OPENAI_AUTH_LOG_FILE: envValue('OPENCODE_OPENAI_AUTH_LOG_FILE'),
  OPENCODE_OPENAI_AUTH_MODELS_CACHE: envValue(
    'OPENCODE_OPENAI_AUTH_MODELS_CACHE',
  ),
  CLAUSTRUM_SUBC_CONNECTION: envValue('CLAUSTRUM_SUBC_CONNECTION'),
  ...FLOOR_ROOTS,
})

function envValue(name: string): string {
  const value = process.env[name]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`setup-env preload: ${name} is not set after seeding`)
  }
  return value
}

/**
 * Restore an environment variable a test changed. Use this in cleanup instead
 * of `delete process.env.X`: deleting a floored variable does not return it to
 * "unset", it returns it to the operator's live default, and background work
 * from an earlier loader then reads or writes live files. A test that needs a
 * variable genuinely unset can still delete it inside its own body; the
 * cleanup puts the floor back.
 */
export function restoreEnv(name: string, previous?: string): void {
  if (previous !== undefined) {
    process.env[name] = previous
  } else if (name in FLOOR_ENV) {
    process.env[name] = FLOOR_ENV[name]
  } else {
    delete process.env[name]
  }
}

/**
 * Unset a floored variable inside a test body, to exercise the code path that
 * runs when it is absent. The test's cleanup (or the backstop below) restores
 * the floor. Named separately from a bare `delete` so the floor-env guard test
 * can refuse the bare form everywhere without refusing this deliberate one.
 */
export function unsetEnv(name: string): void {
  delete process.env[name]
}

// Backstop for a cleanup that slips through with `delete` anyway (the
// floor-env guard test forbids the literal form, but not a computed key):
// after every test, put back any floored variable that is now missing.
afterEach(() => {
  for (const [name, value] of Object.entries(FLOOR_ENV)) {
    if (!process.env[name]) process.env[name] = value
  }
})

/** The failure text of `assertFloorSidebarLocal`, for tests that check it. */
export const FLOOR_SIDEBAR_VAULT_LEAK =
  'left a vault-mode snapshot in the shared floor sidebar file'

/**
 * Fail the test that leaves the shared floor sidebar file in vault mode.
 *
 * Every test that does not name its own OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE
 * writes this one file, and it lives for the whole test process. A vault-mode
 * machine snapshot (one that lists `vaultAccounts`) changes how every later
 * write merges: while the file lists vault accounts, a write keeps only vault
 * routing entries and pins (`writeMergedSidebarState`), so a later local-mode
 * test loses the routing entry its request just recorded. Whether that test
 * fails then depends on which file Bun happened to run before it, and Bun
 * does not promise a file order (it differs between machines, and with
 * --randomize), so the failure shows up on one CI host and not another. The
 * file is removed before throwing, so only the test that left the snapshot
 * fails, not every test after it.
 */
export function assertFloorSidebarLocal(
  file: string = FLOOR_ENV.OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE ??
    FLOOR_SIDEBAR_STATE_FILE,
): void {
  let vaultMode = false
  try {
    const state = JSON.parse(readFileSync(file, 'utf8')) as unknown
    vaultMode =
      typeof state === 'object' &&
      state !== null &&
      Array.isArray((state as { vaultAccounts?: unknown }).vaultAccounts)
  } catch {
    // No file, or one no reader would parse: nothing that changes a merge.
    return
  }
  if (!vaultMode) return
  rmSync(file, { force: true })
  throw new Error(
    `This test ${FLOOR_SIDEBAR_VAULT_LEAK} (${file}). Later local-mode ` +
      'tests would lose their sidebar routing entries. Point ' +
      'OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE at a file of its own for any ' +
      'test that runs the plugin in vault mode.',
  )
}

// Runs after each test file's own afterEach, so the plugin has been disposed
// and its sidebar writes drained by the time the file is read.
afterEach(() => assertFloorSidebarLocal())

// Tests never need the network. A request that escapes its stub (typically
// background work from a loader that outlives the test that restored
// globalThis.fetch) would otherwise reach chatgpt.com with a fixture bearer,
// and a 401 there triggers a forced refresh against auth.openai.com. Loopback
// stays open for the RPC server tests. Tests that save and restore
// globalThis.fetch capture this guard, so restoring puts it back.
const realFetch = globalThis.fetch
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
export const NETWORK_GUARD_MESSAGE = 'network access is disabled in tests'
const guardedFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url,
  )
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return Promise.reject(
      new TypeError(`${NETWORK_GUARD_MESSAGE}: ${url.host}`),
    )
  }
  return realFetch(input, init)
}) as typeof fetch
globalThis.fetch = Object.assign(guardedFetch, realFetch)

// Preload assertions: every floor-resolved path must live under FLOOR_DIR
// AND must not be under the operator's live defaults. Resolved at preload
// time so a misconfigured env (a stale parent process, a stray export) is
// caught before any test can write to the operator's real config dir.
const HOME_CONFIG = join(REAL_HOME, '.config')
const HOME_LOCAL_SHARE = join(REAL_HOME, '.local', 'share')

function isUnder(child: string, parent: string): boolean {
  const c = resolve(child) + sep
  const p = resolve(parent) + sep
  return c.startsWith(p)
}

// Exported for tests so they can drive the assertion with a synthetic
// `~/.config`-shaped path and prove the preload guard refuses it. The
// preload itself cannot be re-driven after import (modules cache), so the
// guard logic lives in a small pure helper that the test imports directly.
export function assertFloor(
  label: string,
  path: string,
  lockPath?: string,
  opts: {
    homeConfig?: string
    homeLocalShare?: string
    floorDir?: string
  } = {},
): void {
  const floorDir = opts.floorDir ?? FLOOR_DIR
  const homeConfig = opts.homeConfig ?? HOME_CONFIG
  const homeLocalShare = opts.homeLocalShare ?? HOME_LOCAL_SHARE
  if (!isAbsolute(path)) {
    throw new Error(`setup-env preload: ${label} is not absolute: ${path}`)
  }
  if (!isUnder(path, floorDir)) {
    throw new Error(
      `setup-env preload: ${label} resolved outside FLOOR_DIR. ` +
        `expected under ${floorDir}, got ${path}`,
    )
  }
  if (isUnder(path, homeConfig) || isUnder(path, homeLocalShare)) {
    throw new Error(
      `setup-env preload: ${label} resolves under the operator's live default ` +
        `(${homeConfig} or ${homeLocalShare}). got ${path}`,
    )
  }
  if (lockPath) {
    if (!isAbsolute(lockPath)) {
      throw new Error(
        `setup-env preload: ${label} lock is not absolute: ${lockPath}`,
      )
    }
    if (!isUnder(lockPath, floorDir)) {
      throw new Error(
        `setup-env preload: ${label} lock resolved outside FLOOR_DIR. ` +
          `expected under ${floorDir}, got ${lockPath}`,
      )
    }
    if (isUnder(lockPath, homeConfig) || isUnder(lockPath, homeLocalShare)) {
      throw new Error(
        `setup-env preload: ${label} lock resolves under the operator's live default. got ${lockPath}`,
      )
    }
  }
}

function envPath(name: string): string {
  const value = process.env[name]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`setup-env preload: ${name} is not set after seeding`)
  }
  return value
}

assertFloor(
  'OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE',
  envPath('OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE'),
)
assertFloor('OPENCODE_OPENAI_AUTH_FILE', envPath('OPENCODE_OPENAI_AUTH_FILE'))
assertFloor(
  'OPENCODE_OPENAI_AUTH_STATE_FILE',
  envPath('OPENCODE_OPENAI_AUTH_STATE_FILE'),
)
assertFloor(
  'OPENCODE_OPENAI_AUTH_LOG_FILE',
  envPath('OPENCODE_OPENAI_AUTH_LOG_FILE'),
)
assertFloor(
  'OPENCODE_OPENAI_AUTH_MODELS_CACHE',
  envPath('OPENCODE_OPENAI_AUTH_MODELS_CACHE'),
)
assertFloor('CLAUSTRUM_SUBC_CONNECTION', envPath('CLAUSTRUM_SUBC_CONNECTION'))
for (const name of Object.keys(FLOOR_ROOTS)) {
  assertFloor(name, envPath(name))
}

// Belt-and-suspenders: remove the floor temp dir when the test process exits
// so each run doesn't leak a directory under /tmp.
process.on('exit', () => {
  try {
    rmSync(FLOOR_DIR, { recursive: true, force: true })
  } catch {}
})

// A host that Thalamus starts sets CORTEXKIT_VAULT_HOST=thalamus, and a test
// process started inside one inherits it, which would run every vault test in
// hosted mode. Clear it here; tests that exercise hosted mode set it themselves.
// Children spawned without an `env` option still get the original value, so
// those that reach vault code pass `env` built from process.env.
delete process.env.CORTEXKIT_VAULT_HOST
// Thalamus also names a model list trust file, whose state would decide whether
// tests may send. Tests of that check install their own file.
delete process.env.CORTEXKIT_MODEL_FACTS_TRUST
delete process.env.CORTEXKIT_MODEL_FACTS_TRUST_ID
