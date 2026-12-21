// OpenCode 1 sends nothing once the model list it was started with is no longer
// trusted: not from the fetch override, not on an open WebSocket, and not on
// another account or transport.

import { afterEach, beforeEach, describe, expect, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CatalogTrustRefusal } from '@cortexkit/common-auth/catalog-trust'
import {
  OPENAI_AGENT_HEADER,
  type OpenAICacheKeepManager,
  vaultPaths,
} from '@cortexkit/openai-auth-core/internal'
import {
  installCatalogTrust,
  TRUST_REFUSALS,
} from '../../../core/src/tests/fixtures/catalog-trust.ts'
import {
  type MockDaemon,
  startMockDaemon,
  vaultLogin,
} from '../../../core/src/tests/fixtures/mock-claustrum'
import { CodexAuthPlugin } from '../index'
import { drainSidebarWrites } from '../sidebar-state'
import { createWebSocketFetch, TITLE_HEADER } from '../ws-pool'
import {
  loadHostPolicy,
  type Normalized,
} from './fixtures/opencode1-error-policy'
import {
  installWire,
  mockPluginInput,
  PLACEHOLDER,
  quotaMap,
  seedPool,
  type Wire,
} from './fixtures/pool-install'
import { createRequestTestScope } from './request-test-scope'
import { restoreEnv } from './setup-env'

const scope = createRequestTestScope()
const test = scope.it
const PATH_ENV = [
  'OPENCODE_OPENAI_AUTH_FILE',
  'OPENCODE_OPENAI_AUTH_STATE_FILE',
  'OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE',
  'OPENCODE_CONFIG_DIR',
] as const

let dir: string
let wire: Wire
let originalFetch: typeof fetch
let trust: ReturnType<typeof installCatalogTrust>
let daemon: MockDaemon | undefined
let cleanups: Array<() => unknown>

beforeEach(() => {
  scope.capturePluginWork({ vaultPolls: true })
  dir = mkdtempSync(join(tmpdir(), 'oc1-catalog-trust-'))
  process.env.OPENCODE_OPENAI_AUTH_FILE = join(dir, 'openai-auth.json')
  process.env.OPENCODE_OPENAI_AUTH_STATE_FILE = join(dir, 'state.json')
  process.env.OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE = join(
    dir,
    'sidebar.json',
  )
  process.env.OPENCODE_CONFIG_DIR = dir
  originalFetch = globalThis.fetch
  wire = installWire()
  cleanups = []
  trust = installCatalogTrust()
})

afterEach(async () => {
  await scope.teardown(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    trust.restore()
    await daemon?.stop()
    daemon = undefined
    globalThis.fetch = originalFetch
    await drainSidebarWrites()
    for (const name of PATH_ENV) restoreEnv(name)
    rmSync(dir, { recursive: true, force: true })
  })
})

type Route = 'pool' | 'vault' | 'legacy'

/** Loads the plugin on one of its three request paths, counting login reads. */
async function load(route: Route) {
  const rows = [
    { id: 'main', quota: quotaMap(10) },
    { id: 'second', quota: quotaMap(10) },
  ]
  let slot: Record<string, unknown> = PLACEHOLDER
  const stateDir = join(dir, 'vault')
  if (route === 'legacy') {
    slot = {
      type: 'oauth',
      access: 'legacy-token',
      refresh: 'legacy-refresh',
      expires: Date.now() + 3_600_000,
    }
    writeFileSync(
      join(dir, 'openai-auth.json'),
      JSON.stringify({
        version: 1,
        main: { type: 'opencode', provider: 'openai' },
        routing: { mode: 'main-first' },
        accounts: [
          {
            id: 'second',
            type: 'oauth',
            enabled: true,
            access: 'second-token',
            refresh: 'second-refresh',
            expires: Date.now() + 3_600_000,
            accountId: 'chatgpt-second',
          },
        ],
      }),
    )
  } else
    seedPool(
      {
        configFile: join(dir, 'openai-auth.json'),
        stateFile: join(dir, 'state.json'),
      },
      rows,
      { cachekeep: { enabled: true } },
    )
  if (route === 'vault') {
    mkdirSync(stateDir, { mode: 0o700 })
    writeFileSync(
      vaultPaths(stateDir, 'opencode').tokenPath,
      JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
      { mode: 0o600 },
    )
    daemon = await startMockDaemon({
      directory: dir,
      credentials: { 'oauth:openai:work': vaultLogin('chatgpt-work') },
    })
  }
  const hooks = await CodexAuthPlugin(mockPluginInput(), {
    experimentalWebSockets: false,
    vault: {
      stateDir,
      connectionFile: () => daemon?.connectionFile ?? join(dir, 'none.json'),
      pollIntervalMs: 0,
    },
  })
  cleanups.push(() => hooks.dispose?.())
  const reads = { slot: 0 }
  const loaded = (await hooks.auth?.loader?.(
    (async () => {
      reads.slot++
      return { ...slot }
    }) as never,
    { models: {} } as never,
  )) as { fetch: typeof fetch }
  const send = (agent: string) =>
    scope.wrap(loaded.fetch)('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'session-id': 'trust-session',
        'x-opencode-session': 'trust-session',
        [OPENAI_AGENT_HEADER]: agent,
        ...(agent === 'title' ? { [TITLE_HEADER]: 'true' } : {}),
      },
      body: JSON.stringify({ model: 'gpt-5.5', input: [] }),
    })
  return { send, reads }
}

describe('OpenCode 1 model list trust', () => {
  for (const route of ['pool', 'vault', 'legacy'] as const) {
    test(`${route}: a trusted list sends; a refused one sends nothing and reads no login`, async () => {
      const { send, reads } = await load(route)
      expect((await send('build')).status).toBe(200)
      expect(wire.sends).toHaveLength(1)
      for (const [state, message] of TRUST_REFUSALS) {
        trust.set(state)
        const before = { slot: reads.slot, gets: daemon?.gets.length }
        for (const agent of ['build', 'title', 'compaction', 'summary']) {
          const error = await send(agent).then(
            () => undefined,
            (error: unknown) => error,
          )
          expect(error).toBeInstanceOf(CatalogTrustRefusal)
          expect((error as Error).message).toBe(message)
        }
        expect(wire.sends).toHaveLength(1)
        expect({ slot: reads.slot, gets: daemon?.gets.length }).toEqual(before)
      }
      trust.set('verified')
      expect((await send('title')).status).toBe(200)
      expect(wire.sends).toHaveLength(2)
    })
  }

  for (const route of ['pool', 'legacy'] as const) {
    test(`${route}: a list withdrawn during a failed send stops the resend on another account`, async () => {
      const { send } = await load(route)
      const network = globalThis.fetch
      let sends = 0
      globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
        if (!String(input).includes('/responses')) return network(input, init)
        sends++
        trust.set('withdrawn')
        return new Response('{}', { status: 401 })
      }) as typeof fetch
      // The first account's 401 must not stand in for the refusal: the host
      // would then blame the login.
      await expect(send('build')).rejects.toBeInstanceOf(CatalogTrustRefusal)
      expect(sends).toBe(1)
    })
  }
})

test('OpenCode 1 does not send a keep-warm replay for a refused list', async () => {
  // Installed first: the manager keeps the clock it finds at load.
  const clock = spyOn(Date, 'now')
  cleanups.push(() => clock.mockRestore())
  const { send } = await load('pool')
  await send('build')
  const managers = (
    globalThis as {
      __openaiAuthCacheKeepManagers?: Map<string, OpenAICacheKeepManager>
    }
  ).__openaiAuthCacheKeepManagers
  const manager = managers?.get(join(dir, 'openai-auth.json'))
  if (!manager) throw new Error('No keep-warm manager for this store')
  const warm = async () => {
    const [target] = manager.status().targets
    if (!target) throw new Error('No captured request')
    clock.mockReturnValue(target.cacheExpiresAt - 60_000)
    await manager.tick()
    return wire.sends.length
  }
  expect(await warm()).toBe(2)
  trust.set('withdrawn')
  expect(await warm()).toBe(2)
  expect(manager.status().targets).toEqual([])
})

describe('OpenCode 1 WebSocket model list trust', () => {
  /** A Codex WebSocket endpoint; `reply` sees each frame's 1-based number. */
  function serve(
    reply: (
      frame: number,
      socket: { send(data: string): unknown; close(code: number): unknown },
    ) => void,
  ) {
    const frames: Array<Record<string, unknown>> = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request, server) =>
        server.upgrade(request)
          ? undefined
          : new Response(null, { status: 400 }),
      websocket: {
        message(socket, data) {
          frames.push(JSON.parse(String(data)))
          reply(frames.length, socket)
        },
      },
    })
    let http = 0
    const pool = createWebSocketFetch({
      rawWebSocket: true,
      firstEventGraceMs: 0,
      httpFetch: Object.assign(
        async () => {
          http++
          return new Response('{}')
        },
        { preconnect() {} },
      ),
    })
    cleanups.push(() => {
      pool.close()
      // Bun's stop can stay pending after the server closed a socket itself.
      void server.stop(true)
    })
    const send = async (text = 'hi', headers: Record<string, string> = {}) =>
      (
        await pool(new URL('/responses', server.url), {
          method: 'POST',
          headers: {
            authorization: 'Bearer token',
            'session-id': 'trust-session',
            ...headers,
          },
          body: JSON.stringify({
            model: 'gpt-5.5',
            stream: true,
            input: [{ type: 'message', role: 'user', content: text }],
          }),
        })
      ).text()
    return { frames, send, httpSends: () => http }
  }
  const complete = (
    frame: number,
    socket: { send(data: string): unknown },
  ): void => {
    socket.send(
      JSON.stringify({
        type: 'response.completed',
        response: { id: `resp_${frame}` },
      }),
    )
  }

  for (const [state, message] of TRUST_REFUSALS)
    test(`${state}: no frame goes out on a socket that is already open`, async () => {
      const host = serve(complete)
      await host.send()
      const sent = host.frames.length
      expect(sent).toBe(2) // The prewarm and the turn.
      trust.set(state)
      for (const headers of [undefined, { [TITLE_HEADER]: 'true' }])
        await expect(host.send('again', headers)).rejects.toThrow(message)
      expect(host.frames).toHaveLength(sent)
      expect(host.httpSends()).toBe(0)
      trust.set('verified')
      await host.send('after')
      expect(host.frames.length).toBeGreaterThan(sent)
    })

  test('a list withdrawn while the prewarm runs stops the turn that follows it', async () => {
    const host = serve((frame, socket) => {
      trust.set('withdrawn')
      complete(frame, socket)
    })
    await expect(host.send()).rejects.toBeInstanceOf(CatalogTrustRefusal)
    expect(host.frames).toHaveLength(1)
    expect(host.frames[0]?.generate).toBe(false)
    expect(host.httpSends()).toBe(0)
  })

  test('a list withdrawn before the prewarm sends no frame', async () => {
    const host = serve(complete)
    trust.set('withdrawn')
    await expect(host.send()).rejects.toBeInstanceOf(CatalogTrustRefusal)
    expect(host.frames).toEqual([])
    expect(host.httpSends()).toBe(0)
  })

  test('a frame refused for its size is not resent over HTTP once the list is withdrawn', async () => {
    const host = serve((frame, socket) => {
      if (frame === 1) return complete(frame, socket)
      trust.set('withdrawn')
      socket.close(1009)
    })
    await expect(host.send()).rejects.toBeInstanceOf(CatalogTrustRefusal)
    expect(host.frames).toHaveLength(2)
    expect(host.httpSends()).toBe(0)
  })
})

test("OpenCode 1's own policy retries neither refusal text", async () => {
  const { retryable } = loadHostPolicy()
  const unknown = (message: string) =>
    ({ name: 'UnknownError', data: { message } }) as Normalized
  expect(retryable(unknown('fetch failed'), 'openai')).toBeDefined()
  for (const [, message] of TRUST_REFUSALS)
    expect(retryable(unknown(message), 'openai')).toBeUndefined()
})
