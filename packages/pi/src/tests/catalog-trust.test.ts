// Pi sends nothing once the model list it was started with is no longer
// trusted. pi-ai resends and changes transport inside one attempt, so these
// tests run its real Codex stream against a counting endpoint.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PiSlot } from '@cortexkit/common-auth/pi-slot'
import {
  OpenAiVault,
  vaultStateDir,
} from '@cortexkit/openai-auth-core/internal'
import {
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import { closeOpenAICodexWebSocketSessions } from '@earendil-works/pi-ai/api/openai-codex-responses'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import {
  installCatalogTrust,
  TRUST_REFUSALS,
} from '../../../core/src/tests/fixtures/catalog-trust.ts'
import { installVaultRelay } from '../../../core/src/tests/fixtures/host-vault.ts'
import {
  chatgptAccessToken,
  type MockDaemon,
  startMockDaemon,
  vaultLogin,
} from '../../../core/src/tests/fixtures/mock-claustrum.ts'
import { installRawCodexWebSocket } from '../index.ts'
import { PiOpenAIRuntime } from '../runtime.ts'
import { VAULT_PLACEHOLDER_KEY } from '../vault-slot.ts'
import { isolatePiAgentDir } from './test-isolation.ts'

isolatePiAgentDir()

const NATIVE = chatgptAccessToken('chatgpt-native')
const CONTEXT: Context = {
  messages: [{ role: 'user', content: 'hello', timestamp: 0 }],
}
const SESSION = 'pi-trust-session'
const routingKey = Symbol.for('cortexkit.routing')
const EVENTS = [
  {
    type: 'response.output_item.added',
    item: {
      type: 'message',
      id: 'm1',
      role: 'assistant',
      status: 'in_progress',
      content: [],
    },
  },
  { type: 'response.output_text.delta', item_id: 'm1', delta: 'hi' },
  {
    type: 'response.output_item.done',
    item: {
      type: 'message',
      id: 'm1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'hi' }],
    },
  },
  {
    type: 'response.completed',
    response: {
      id: 'r1',
      status: 'completed',
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  },
]
const answered = () =>
  new Response(
    EVENTS.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )

let dir: string
let trust: ReturnType<typeof installCatalogTrust>
let cleanups: Array<() => unknown>
let http: number
let reply: () => Response
let now: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-catalog-trust-'))
  cleanups = []
  http = 0
  reply = answered
  now = Date.now()
  trust = installCatalogTrust()
})

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  closeOpenAICodexWebSocketSessions()
  trust.restore()
  rmSync(dir, { recursive: true, force: true })
})

const network = Object.assign(
  async (input: RequestInfo | URL) => {
    if (String(input).includes('/wham/usage'))
      return Response.json({
        rate_limit: {
          primary_window: {
            used_percent: 10,
            limit_window_seconds: 18_000,
            reset_at: Math.floor(Date.now() / 1000) + 7_200,
          },
        },
      })
    http++
    return reply()
  },
  { preconnect() {} },
) as typeof fetch

function start(vault?: OpenAiVault) {
  const slot: PiSlot = {
    inspect: async () => ({ slot: 'empty' }),
    enterVault: async () => {},
    exitVault: async () => 'nothing-to-do',
  }
  const runtime = new PiOpenAIRuntime({
    streamSimple,
    createStream: createAssistantMessageEventStream,
    installWebSocket: installRawCodexWebSocket,
    paths: () => ({
      configPath: join(dir, 'openai-auth.json'),
      statePath: join(dir, 'openai-auth-state.json'),
    }),
    fetchImpl: network,
    now: () => now,
    slot,
    ...(vault ? { vault } : {}),
  })
  cleanups.push(() => runtime.dispose())
  const send = (
    options: Partial<SimpleStreamOptions> = {},
    baseUrl = 'https://chatgpt.com/backend-api',
  ) =>
    runtime
      .stream(
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          api: 'openai-codex-responses',
          provider: 'openai-codex',
          baseUrl,
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 272_000,
          maxTokens: 128_000,
        } satisfies Model<'openai-codex-responses'>,
        CONTEXT,
        {
          transport: 'sse',
          fetch: network,
          apiKey: vault ? VAULT_PLACEHOLDER_KEY : NATIVE,
          sessionId: SESSION,
          ...options,
        },
      )
      .result()
  return { runtime, send }
}

/** What Pi sends beside the agent loop, for titles, compaction and summaries. */
const HELPER = { cacheRetention: 'none' } as const

describe('Pi model list trust', () => {
  for (const [state, message] of TRUST_REFUSALS)
    test(`${state}: primary and helper requests are refused and send nothing`, async () => {
      const { send } = start()
      expect((await send()).stopReason).toBe('stop')
      expect(http).toBe(1)
      trust.set(state)
      for (const options of [{}, HELPER, { ...HELPER, sessionId: undefined }]) {
        const result = await send(options)
        expect(result.stopReason).toBe('error')
        expect(result.errorMessage).toBe(message)
      }
      expect(http).toBe(1)
      trust.set('verified')
      expect((await send(HELPER)).stopReason).toBe('stop')
      expect(http).toBe(2)
    })

  test('a refused request asks routing nothing, reads no vault login and is not billed', async () => {
    const daemon: MockDaemon = await startMockDaemon({
      directory: dir,
      credentials: { 'oauth:openai:work': vaultLogin('chatgpt-work') },
    })
    cleanups.push(() => daemon.stop())
    const relay = await installVaultRelay(daemon.connectionFile)
    cleanups.push(() => relay.close())
    const asks: unknown[] = []
    const billed: unknown[] = []
    const original = Object.getOwnPropertyDescriptor(globalThis, routingKey)
    cleanups.push(() => {
      if (original) Object.defineProperty(globalThis, routingKey, original)
      else Reflect.deleteProperty(globalThis, routingKey)
    })
    Reflect.set(globalThis, routingKey, () => ({
      accountFor: async (ask: unknown) => {
        asks.push(ask)
        return { account_id: 'chatgpt-work' }
      },
      report: (report: { kind?: string }) => {
        if (report.kind === 'billing') billed.push(report)
      },
    }))
    const { runtime, send } = start(
      new OpenAiVault({
        host: 'pi',
        stateDir: vaultStateDir(join(dir, 'openai-auth-state.json')),
        pollIntervalMs: 0,
        fetchImpl: () => network,
      }),
    )
    expect(await runtime.readAuthority()).toBe('host')
    await runtime.vault.refresh()
    await runtime.vault.pollStale(0)
    expect((await send()).stopReason).toBe('stop')
    expect({ asks: asks.length, billed: billed.length, http }).toEqual({
      asks: 1,
      billed: 1,
      http: 1,
    })
    const gets = daemon.gets.length
    trust.set('withdrawn')
    for (const options of [{}, HELPER])
      expect((await send(options)).errorMessage).toBe(TRUST_REFUSALS[0][1])
    expect({ asks: asks.length, billed: billed.length, http }).toEqual({
      asks: 1,
      billed: 1,
      http: 1,
    })
    expect(daemon.gets).toHaveLength(gets)
  })

  test("pi-ai's own resend is refused at once with the refusal text", async () => {
    const { send } = start()
    reply = () => {
      trust.set('withdrawn')
      return new Response('overloaded', { status: 500 })
    }
    const result = await send({ maxRetries: 3 })
    expect(result.errorMessage).toBe(TRUST_REFUSALS[0][1])
    expect(result.stopReason).toBe('error')
    expect(http).toBe(1)
  })

  test('a rate limit answered before the withdrawal does not move the request to another account', async () => {
    const { send } = start()
    reply = () => {
      trust.set('withdrawn')
      return new Response('{"error":{"message":"slow down"}}', { status: 429 })
    }
    const result = await send({ maxRetries: 3 })
    expect(result.errorMessage).toBe(TRUST_REFUSALS[0][1])
    expect(http).toBe(1)
  })

  test('a keep-warm replay is not sent for a refused list', async () => {
    writeFileSync(
      join(dir, 'openai-auth.json'),
      JSON.stringify({
        version: 1,
        main: { type: 'opencode', provider: 'openai' },
        accounts: [],
        cachekeep: { enabled: true },
      }),
    )
    const original = Object.getOwnPropertyDescriptor(globalThis, routingKey)
    cleanups.push(() => {
      if (original) Object.defineProperty(globalThis, routingKey, original)
      else Reflect.deleteProperty(globalThis, routingKey)
    })
    Reflect.set(globalThis, routingKey, () => ({
      cache: () => ({ keep_warm: 'always' }),
    }))
    const { runtime, send } = start()
    runtime.resolveMainToken = async () => NATIVE
    // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private cacheKeep member, which dot access cannot name
    const { manager } = runtime['cacheKeep']
    const warm = async () => {
      const [target] = manager.status().targets
      if (!target) throw new Error('No captured request')
      now = target.cacheExpiresAt - 10_000
      await manager.tick()
      return http
    }
    expect((await send()).stopReason).toBe('stop')
    expect(await warm()).toBe(2)
    trust.set('withdrawn')
    expect(await warm()).toBe(2)
    expect(manager.status().targets).toEqual([])
  })
})

describe('Pi WebSocket model list trust', () => {
  function serve(
    onFrame: (
      frame: number,
      socket: { send(data: string): unknown; close(code?: number): unknown },
    ) => void,
  ) {
    const frames: string[] = []
    let connections = 0
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request, server) =>
        server.upgrade(request)
          ? undefined
          : new Response(null, { status: 400 }),
      websocket: {
        open() {
          connections++
        },
        message(socket, data) {
          frames.push(String(data))
          onFrame(frames.length, socket)
        },
      },
    })
    cleanups.push(() => {
      // Bun's stop can stay pending after the server closed a socket itself.
      void server.stop(true)
    })
    return { frames, url: server.url.href, connections: () => connections }
  }
  const complete = (_: number, socket: { send(data: string): unknown }) => {
    for (const event of EVENTS) socket.send(JSON.stringify(event))
  }
  const cached = (sessionId: string) => ({
    transport: 'websocket-cached' as const,
    sessionId,
  })

  for (const [state, message] of TRUST_REFUSALS)
    test(`${state}: a turn on a cached socket is refused without an HTTP fallback`, async () => {
      const host = serve(complete)
      const { send } = start()
      const options = cached(`pi-trust-ws-${state}`)
      expect((await send(options, host.url)).stopReason).toBe('stop')
      trust.set(state)
      expect((await send(options, host.url)).errorMessage).toBe(message)
      expect(host.frames).toHaveLength(1)
      expect(http).toBe(0)
      trust.set('verified')
      expect((await send(options, host.url)).stopReason).toBe('stop')
      expect(host.frames).toHaveLength(2)
    })

  test("pi-ai's reconnect after a connection limit is refused before its frame", async () => {
    const host = serve((_, socket) => {
      trust.set('withdrawn')
      socket.send(
        JSON.stringify({
          type: 'error',
          code: 'websocket_connection_limit_reached',
          message: 'limit',
        }),
      )
    })
    const { send } = start()
    const seen: unknown[] = []
    const result = await send(
      {
        ...cached('pi-trust-ws-reconnect'),
        onProviderStreamEvent: (event) => {
          seen.push(event)
        },
      },
      host.url,
    )
    expect(host.connections()).toBe(2)
    expect(result.errorMessage).toBe(TRUST_REFUSALS[0][1])
    expect(host.frames).toHaveLength(1)
    expect(http).toBe(0)
    // Only the server's own frame reaches the caller's observer.
    expect(seen).toHaveLength(1)
  })

  test('the HTTP fallback for a dropped socket is refused', async () => {
    const host = serve((_, socket) => {
      trust.set('withdrawn')
      socket.close(1011)
    })
    const { send } = start()
    const result = await send(cached('pi-trust-ws-drop'), host.url)
    expect(result.errorMessage).toBe(TRUST_REFUSALS[0][1])
    expect(host.frames).toHaveLength(1)
    expect(http).toBe(0)
  })
})
