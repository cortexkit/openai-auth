import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireRefreshFileLock, lockPathFor } from '@cortexkit/common-auth/fs'
import { quotaCodec } from '@cortexkit/common-auth/quota'
import * as poolStores from '@cortexkit/common-auth/store'
import type { AccountPaths } from '@cortexkit/openai-auth-core/internal'
import extension from '../index.ts'
import { PiPoolSource, type PiPoolSourceDeps } from '../pool-source.ts'
import { PiOpenAIRuntime } from '../runtime.ts'

const HOUR_MS = 60 * 60 * 1000
const QUIT_TEST =
  'quitting Pi while a quota write owns the account store leaves it free for the next Pi'

const openPoolStore = poolStores.openPoolStore

function openStore(
  paths: AccountPaths,
  options: Partial<poolStores.OpenPoolStoreOptions> = {},
) {
  return openPoolStore({
    provider: 'openai',
    ...paths,
    quota: quotaCodec,
    ...options,
  })
}

function login(id: string, expires = Date.now() + 240 * HOUR_MS) {
  return {
    id,
    identity: id,
    credential: {
      type: 'oauth' as const,
      access: `access-${id}`,
      refresh: `refresh-${id}`,
      expires,
    },
  }
}

/** Lets everything that is already settled run its callbacks. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * One Pi that quits: the registered `session_shutdown` handler, then the
 * process exit, as Pi does it. The quota write is stopped right after it has
 * written the file, while it still owns the store's locks. It goes on only
 * once the shutdown has closed the pool store and the vault: a shutdown that
 * ends by then didn't wait for the write, and the process exits with the locks.
 */
async function quitDuringQuotaWrite(): Promise<never> {
  const paths = {
    configPath: process.env.PI_OPENAI_AUTH_FILE!,
    statePath: process.env.PI_OPENAI_AUTH_STATE_FILE!,
  }
  await openStore(paths).add(login('first'))
  globalThis.fetch = (async () =>
    Response.json({
      rate_limit: {
        primary_window: {
          used_percent: 10,
          limit_window_seconds: 18_000,
          reset_at: Math.floor(Date.now() / 1000) + 3_600,
        },
      },
    })) as unknown as typeof fetch
  const writing = Promise.withResolvers<void>()
  const finishWrite = Promise.withResolvers<void>()
  spyOn(poolStores, 'openPoolStore').mockImplementation((options) =>
    openPoolStore({
      ...options,
      onStep: async (step, info) => {
        await options.onStep?.(step, info)
        // Only the queued quota write names no account.
        if (step !== 'after-config-write' || info.rowId !== undefined) return
        writing.resolve()
        await finishWrite.promise
      },
    }),
  )
  let runtime: PiOpenAIRuntime | undefined
  const support = PiOpenAIRuntime.prototype.commandSupport
  spyOn(PiOpenAIRuntime.prototype, 'commandSupport').mockImplementation(
    function (this: PiOpenAIRuntime) {
      runtime = this
      return support.call(this)
    },
  )
  let shutdown: (() => Promise<void>) | undefined
  await extension({
    registerCommand() {},
    registerProvider() {},
    on(name: string, handler: () => Promise<void>) {
      if (name === 'session_shutdown') shutdown = handler
    },
  } as never)
  if (!runtime || !shutdown) throw new Error('the extension did not start')
  const store = runtime.pool.poolStore()
  const closed = Promise.withResolvers<void>()
  const close = store.close.bind(store)
  store.close = async () => {
    await close()
    closed.resolve()
  }
  await runtime.pool.load()
  await writing.promise

  const quit = shutdown().then(() => 'quit' as const)
  const resumed = Promise.all([closed.promise, runtime.vault.dispose()])
    .then(turn)
    .then(() => 'still waiting' as const)
  const first = await Promise.race([quit, resumed])
  console.log(`SHUTDOWN ${first}`)
  if (first === 'still waiting') {
    finishWrite.resolve()
    await quit
  }
  process.exit(0)
}

test(QUIT_TEST, async () => {
  if (process.env.PI_SHUTDOWN_LOCKS_CHILD) return quitDuringQuotaWrite()
  const home = mkdtempSync(join(tmpdir(), 'pi-shutdown-locks-'))
  const paths = {
    configPath: join(home, 'pool.json'),
    statePath: join(home, 'state.json'),
  }
  try {
    const child = spawn(
      process.execPath,
      ['test', './src/tests/shutdown-locks.test.ts', '-t', QUIT_TEST],
      {
        cwd: join(import.meta.dir, '../..'),
        env: {
          ...process.env,
          PI_SHUTDOWN_LOCKS_CHILD: '1',
          PI_OPENAI_AUTH_FILE: paths.configPath,
          PI_OPENAI_AUTH_STATE_FILE: paths.statePath,
        },
      },
    )
    let output = ''
    child.stdout.on('data', (data) => {
      output += data
    })
    child.stderr.on('data', (data) => {
      output += data
    })
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    expect(output).toContain('SHUTDOWN')
    expect(code).toBe(0)
    // The next Pi adds an account. It may not have to wait for a lock: with no
    // time to wait, a lock left behind refuses the write.
    const next = openStore(paths, { lockOptions: { timeoutMs: 0 } })
    const added = await next.add(login('second')).then(
      () => 'added',
      (error: poolStores.PoolOperationError) =>
        `${error.kind}: ${error.message}`,
    )
    expect(added).toBe('added')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

describe('closing the Pi account pool', () => {
  let dir: string
  let paths: AccountPaths
  const sources: PiPoolSource[] = []
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pi-shutdown-locks-'))
    paths = {
      configPath: join(dir, 'pool.json'),
      statePath: join(dir, 'state.json'),
    }
  })
  afterEach(async () => {
    for (const source of sources.splice(0)) {
      await source.dispose()
      await source.settled()
    }
    rmSync(dir, { recursive: true, force: true })
  })

  function open(deps: Partial<PiPoolSourceDeps>): PiPoolSource {
    const source = new PiPoolSource({
      paths: () => paths,
      refreshProvider: async () => {
        throw new Error('no refresh expected')
      },
      pullQuota: async () => {
        throw new Error('no quota')
      },
      ...deps,
    })
    sources.push(source)
    return source
  }

  const lockFiles = () =>
    readdirSync(dir).filter((name) => name.endsWith('.lock'))

  /** Starts a refresh whose provider answer the test holds back. */
  async function refreshing(deps: Partial<PiPoolSourceDeps> = {}) {
    await openStore(paths).add(login('first', Date.now() + HOUR_MS))
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    const source = open({
      refreshProvider: async () => {
        asked.resolve()
        await answer.promise
        return {
          access: 'access-rotated',
          refresh: 'refresh-rotated',
          expires: Date.now() + 240 * HOUR_MS,
        }
      },
      ...deps,
    })
    const { rows } = await source.load()
    // The row's first quota poll takes store locks too; let it end first.
    await source.poolStore().pullsSettled()
    void source.prepareTokens(rows, null)
    await asked.promise
    return { source, answer }
  }

  test('saves a token refresh that is already with the provider and releases its locks', async () => {
    const { source, answer } = await refreshing()
    try {
      let closed = false
      const closing = source.dispose().then(() => {
        closed = true
      })
      await source.poolStore().close()
      await turn()
      expect(closed).toBe(false)
      answer.resolve()
      await closing
      expect(lockFiles()).toEqual([])
      const load = await openStore(paths).read()
      if (load.status !== 'ready') throw new Error('pool is not ready')
      expect(load.rows[0]?.credential).toMatchObject({
        access: 'access-rotated',
        refresh: 'refresh-rotated',
      })
    } finally {
      answer.resolve()
    }
  })

  test('stops waiting for a lock holder that never finishes', async () => {
    const { source, answer } = await refreshing({ disposeWaitMs: 20 })
    try {
      await source.dispose()
      expect(lockFiles()).not.toEqual([])
    } finally {
      answer.resolve()
    }
  })

  test('does not wait for a write that has no lock yet', async () => {
    await openStore(paths).add(login('first'))
    const other = await acquireRefreshFileLock({
      path: paths.configPath,
      name: 'save',
      ttlMs: 10_000,
    })
    if (!other) throw new Error('could not take the store lock')
    try {
      // Without the bound, only not waiting at all lets this end.
      const source = open({ disposeWaitMs: 2 ** 31 - 1 })
      await source.load()
      await source.dispose()
      expect(existsSync(lockPathFor(paths.configPath, 'save'))).toBe(true)
      await other.assertOwned()
    } finally {
      await other.release()
    }
  })

  test('drops a quota reading that arrives after closing', async () => {
    await openStore(paths).add(login('first'))
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    const events: string[] = []
    const source = open({
      pullQuota: async () => {
        asked.resolve()
        await answer.promise
        return {
          snapshot: {},
          observation: {
            checkedAt: Date.now(),
            readings: [{ label: 'primary', usedPercent: 1 }],
          },
        }
      },
      store: {
        onStep: (step) => {
          events.push(step)
        },
      },
    })
    // The idle pass writes each reading itself, not through the queue that
    // refuses readings once its store is closed.
    const polling = source.pollRows(null, { persistQuota: true })
    await asked.promise
    await source.dispose()
    answer.resolve()
    await polling
    expect(events).toEqual([])
  })
})
