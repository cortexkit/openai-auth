import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { createRpcClient } from '../rpc/rpc-client'
import { resolveRpcDir } from '../rpc/rpc-dir'
import {
  RPC_SERVER_REGISTRY_KEY,
  type RpcServerHandle,
} from '../rpc/rpc-server'
import type { CacheKeepLease } from '../v2/cache-keep'
import { installControlPlane } from '../v2/control-plane'
import { type OpenAIAuthV2Options, setupOpenAIAuth } from '../v2/setup'
import {
  fakeOpenCode2Host,
  poolFiles,
  scope,
  seedPool,
} from './fixtures/opencode2-host'
import {
  type LegacyRelease,
  legacyReleases,
  loadLegacyOpenCode2,
} from './fixtures/opencode2-release'

// An OpenCode 2 in-place update can run a published release of this plugin
// and this checkout in one process. They share the process-wide keep-warm and
// RPC registries, so this checkout must stay correct whatever the older copy
// does to them. The older copies cannot be changed; these tests load them from
// their published packages (see fixtures/opencode2-release.ts).

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function store() {
  const files = poolFiles()
  cleanups.push(() => rmSync(files.dir, { recursive: true, force: true }))
  seedPool(files, 'main-first', [{ id: 'main' }])
  return files
}

function options(files: ReturnType<typeof store>): OpenAIAuthV2Options {
  return {
    paths: files.paths,
    sidebarStateFile: join(files.dir, 'sidebar.json'),
    heartbeat: false,
    poolMigration: false,
    vault: {
      stateDir: join(files.dir, 'vault'),
      connectionFile: () => join(files.dir, 'no-vault.json'),
      pollIntervalMs: 0,
    },
    fetch: Object.assign(async () => new Response('{}', { status: 503 }), {
      preconnect: () => {},
    }) as typeof fetch,
  }
}

async function startLegacy(
  release: LegacyRelease,
  ctx: Parameters<typeof setupOpenAIAuth>[0],
  setupOptions: OpenAIAuthV2Options,
) {
  const createLegacy = await loadLegacyOpenCode2(release)
  const { setup } = createLegacy(setupOptions)
  if (!setup)
    throw new Error(`The v${release.version} plugin has no OpenCode 2 setup`)
  const stop = await setup(ctx as Parameters<typeof setup>[0])
  cleanups.push(() => stop?.())
}

async function keepsNewerWarmTarget(release: LegacyRelease) {
  const older = `v${release.version}`
  const files = store()
  const config = JSON.parse(readFileSync(files.configPath, 'utf8'))
  config.cacheKeep = { enabled: true }
  writeFileSync(files.configPath, JSON.stringify(config))
  let now = Date.now()
  const warmed: unknown[] = []
  const setupOptions: OpenAIAuthV2Options = {
    ...options(files),
    now: () => now,
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        if (!String(url).endsWith('/responses'))
          return new Response('{}', { status: 503 })
        warmed.push(JSON.parse(String(init?.body)).input)
        return new Response('{}')
      },
      { preconnect: () => {} },
    ) as typeof fetch,
  }
  const newerHost = fakeOpenCode2Host()
  const olderHost = fakeOpenCode2Host()
  const stop = await setupOpenAIAuth(newerHost.ctx, setupOptions)
  cleanups.push(() => stop?.())

  type Entry = { manager: CacheKeepLease['manager']; holders: unknown[] }
  const registry: Map<string, Entry> = Reflect.get(
    globalThis,
    Symbol.for('@cortexkit/openai-auth/opencode2-cache-keep'),
  )
  const key = JSON.stringify([files.configPath, files.statePath])
  const entry = registry.get(key)!
  expect(entry.holders).toHaveLength(1)
  const checkingParent = Promise.withResolvers<void>()
  const resumeCapture = Promise.withResolvers<void>()
  const legacyCtx: Parameters<typeof setupOpenAIAuth>[0] = olderHost.ctx
  const getSession = legacyCtx.session.get.bind(legacyCtx.session)
  legacyCtx.session.get = async (input: Parameters<typeof getSession>[0]) => {
    if (input.sessionID === 'ses_reload_keep_warm') {
      checkingParent.resolve()
      await resumeCapture.promise
    }
    return getSession(input)
  }
  await startLegacy(release, legacyCtx, setupOptions)
  const legacy = registry.get(key)!
  if (release.checksKeepWarmShape) {
    // This release retires an entry of another shape when a location starts,
    // and nothing this checkout does can prevent that.
    expect(legacy, `${older} must retire this checkout's entry`).not.toBe(entry)
  } else {
    expect(legacy, `both releases must use this checkout's entry`).toBe(entry)
    expect(entry.holders, `${older} must share the entry`).toHaveLength(2)
  }

  const session = scope('ses_reload_keep_warm')
  const ownedHeaders = {
    authorization: `Bearer ${placeholderSecret('openai')}`,
    'content-type': 'application/json',
  }
  const request = (host: typeof olderHost, content: string) =>
    host.fire('http.request', {
      ...session,
      request: new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: ownedHeaders,
        body: JSON.stringify({
          model: 'gpt-5.5',
          input: [{ role: 'user', content }],
        }),
      }),
    })
  const stale = request(olderHost, `older ${older}`)
  let expected: unknown
  try {
    const atCapture = await Promise.race([
      checkingParent.promise.then(() => true),
      stale.then(() => false),
    ])
    expect(atCapture, `${older} must start capturing first`).toBe(true)
    expect(entry.manager.status().tracked).toBe(0)
    now += 1
    const current = await request(newerHost, 'newer checkout')
    // This checkout captures an HTTP send once the host reports its response.
    await newerHost.fire('http.response', {
      ...current,
      response: new Response(null),
    })
    expected = (await current.request.json()).input
    expect(expected).toContainEqual({ role: 'user', content: 'newer checkout' })
    expect(entry.manager.status().tracked).toBe(1)
    expect(
      registry.get(key),
      `this checkout must hold the entry after its capture`,
    ).toBe(entry)
  } finally {
    resumeCapture.resolve()
    await stale
  }

  // The older copy must not take the entry back with a capture of its own.
  const later = await request(olderHost, `later ${older}`)
  await olderHost.fire('http.response', {
    ...later,
    response: new Response(null),
  })
  expect(registry.get(key), `${older} must not take the entry back`).toBe(entry)

  now += 4 * 60_000
  await entry.manager.tick()
  // Only one manager warms: a retired one sends nothing.
  if (legacy !== entry) await legacy.manager.tick()
  expect(
    warmed,
    `the late ${older} completion must not replace this checkout's warm target`,
  ).toEqual([expected])
}

async function waitFor<T>(
  read: () => T | undefined,
  message: string,
): Promise<T> {
  const deadline = Date.now() + 2_000
  do {
    const value = read()
    if (value !== undefined) return value
    await Bun.sleep(5)
  } while (Date.now() < deadline)
  throw new Error(message)
}

async function servesAfterRetry(release: LegacyRelease) {
  const older = `v${release.version}`
  const files = store()
  const config = files.readConfig()
  config.accounts[0]!.enabled = false
  writeFileSync(files.configPath, JSON.stringify(config))
  const directory = files.dir
  const olderHost = fakeOpenCode2Host({ directory })
  const newerHost = fakeOpenCode2Host({ directory })
  const { dir } = await resolveRpcDir(directory)
  const registryKey = Symbol.for(RPC_SERVER_REGISTRY_KEY)
  type Registry = {
    servers: Map<string, RpcServerHandle>
    pending: Map<string, Promise<void>>
  }
  const registry: Registry = Reflect.get(globalThis, registryKey) ?? {
    servers: new Map(),
    pending: new Map(),
  }
  Reflect.set(globalThis, registryKey, registry)
  cleanups.push(async () => {
    await registry.pending.get(dir)?.catch(() => {})
    await registry.servers.get(dir)?.stop()
    registry.servers.delete(dir)
  })
  const resume = Promise.withResolvers<void>()
  let stops = 0
  registry.servers.set(dir, {
    port: 1,
    token: 'fixture',
    stop: () => {
      if (++stops === 1)
        return Promise.reject(new Error('fixture hand-over fault'))
      return resume.promise
    },
  })
  const menuFor = (title: string) => {
    const menu = { command: 'openai' as const, title, sections: [] }
    return {
      open: async () => ({ command: 'openai' as const, menu }),
      apply: async () => ({
        command: 'openai' as const,
        ok: true,
        text: title,
        menu,
      }),
    }
  }
  await startLegacy(release, olderHost.ctx, {
    ...options(files),
    controlPlane: menuFor(older),
  })
  expect(stops, `${older} must enter the shared RPC registry`).toBe(1)
  expect(olderHost.commands.map(({ name }) => name)).toEqual(['openai'])

  const allowRetryStop = Promise.withResolvers<void>()
  const setServer = registry.servers.set.bind(registry.servers)
  let successorStop: (() => void) | undefined
  const publish = spyOn(registry.servers, 'set').mockImplementation(
    (key: string, server: RpcServerHandle) => {
      if (key === dir && !successorStop) {
        const stop = server.stop.bind(server)
        const spy = spyOn(server, 'stop').mockImplementation(async () => {
          await allowRetryStop.promise
          await stop()
        })
        successorStop = () => spy.mockRestore()
      }
      return setServer(key, server)
    },
  )
  const apply = () =>
    createRpcClient(dir, process.pid).apply(
      {
        command: 'openai',
        sectionId: 'connection',
        actionId: 'check',
        sessionId: 'ses_reload_dialog',
      },
      200,
    )
  const installing = installControlPlane(
    newerHost.ctx,
    menuFor('checkout'),
  ).then((stop) => {
    cleanups.push(stop)
  })
  try {
    const successor = await waitFor(() => {
      const pending = registry.pending.get(dir)
      return stops === 2 && pending ? { pending } : undefined
    }, 'this checkout did not reach the shared RPC predecessor')
    const retry = await waitFor(() => {
      const pending = registry.pending.get(dir)
      return pending && pending !== successor.pending ? { pending } : undefined
    }, `${older} did not queue a retry behind this checkout in the shared RPC registry`)
    resume.resolve()
    await successor.pending
    await installing
    expect(newerHost.commands.map(({ name }) => name)).toEqual(['openai'])
    expect(successorStop, 'this checkout must publish a server').toBeDefined()
    expect(await apply()).toMatchObject({ ok: true, text: 'checkout' })
    allowRetryStop.resolve()
    await retry.pending.catch(() => {})

    const deadline = Date.now() + 1_000
    let response: Awaited<ReturnType<typeof apply>> | string
    do {
      response = await apply().catch((error: unknown) => String(error))
      if (
        typeof response !== 'string' &&
        response.ok &&
        response.text === 'checkout'
      )
        break
      await Bun.sleep(10)
    } while (Date.now() < deadline)
    expect(
      response,
      `this checkout's dialog RPC must answer after the ${older} retry`,
    ).toMatchObject({
      command: 'openai',
      ok: true,
      text: 'checkout',
    })
  } finally {
    resume.resolve()
    allowRetryStop.resolve()
    await installing.catch(() => {})
    await registry.pending.get(dir)?.catch(() => {})
    successorStop?.()
    publish.mockRestore()
  }
}

for (const release of legacyReleases) {
  const compat = release.serverPath ? test : test.skip
  describe(`next to v${release.version} in one process`, () => {
    compat('this copy keeps its newer warm target', () =>
      keepsNewerWarmTarget(release),
    )
    compat(
      'this copy serves RPC after an older retry',
      () => servesAfterRetry(release),
      10_000,
    )
  })
}
