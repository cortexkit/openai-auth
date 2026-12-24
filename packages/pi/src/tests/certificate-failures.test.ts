// On a network whose certificate authority Pi doesn't trust, pi-ai repeats a
// failed fetch and keeps only its text. These tests run its real Codex stream:
// one send, the finished text, and no mark on any account.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { connect, createServer as createTcpServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PiSlot } from '@cortexkit/common-auth/pi-slot'
import { quotaCodec } from '@cortexkit/common-auth/quota'
import { openPoolStore } from '@cortexkit/common-auth/store'
import {
  OpenAiVault,
  setCertificateProgram,
  vaultStateDir,
} from '@cortexkit/openai-auth-core/internal'
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  isRetryableAssistantError,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import { closeOpenAICodexWebSocketSessions } from '@earendil-works/pi-ai/api/openai-codex-responses'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import {
  CERTIFICATE_CODE,
  CERTIFICATE_ERRORS,
  certificateText,
  connectionReset,
} from '../../../core/src/tests/fixtures/certificate-errors.ts'
import { installVaultRelay } from '../../../core/src/tests/fixtures/host-vault.ts'
import {
  chatgptAccessToken,
  startMockDaemon,
  vaultLogin,
} from '../../../core/src/tests/fixtures/mock-claustrum.ts'
import { LOCALHOST_CERTIFICATE } from '../../../core/src/tests/fixtures/tls-certificates.ts'
import { createPiMenu } from '../commands.ts'
import { installRawCodexWebSocket } from '../index.ts'
import { PiOpenAIRuntime } from '../runtime.ts'
import { VAULT_PLACEHOLDER_KEY } from '../vault-slot.ts'
import { isolatePiAgentDir } from './test-isolation.ts'

isolatePiAgentDir()

const TEXT = certificateText('Pi')
const NATIVE = chatgptAccessToken('chatgpt-native')
const HOUR = 3_600_000

let dir: string
let paths: { configPath: string; statePath: string }
let cleanups: Array<() => unknown>
/** What each kind of request fails with; a missing one succeeds. */
let failures: Partial<Record<'model' | 'usage' | 'token', () => unknown>>
let sent: { model: string[]; usage: number; token: number }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-certificates-'))
  paths = {
    configPath: join(dir, 'openai-auth.json'),
    statePath: join(dir, 'openai-auth-state.json'),
  }
  cleanups = []
  failures = {}
  sent = { model: [], usage: 0, token: 0 }
})

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  closeOpenAICodexWebSocketSessions()
  setCertificateProgram('OpenCode')
  rmSync(dir, { recursive: true, force: true })
})

const answered = () =>
  new Response(
    [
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
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )

const network = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/wham/usage')) {
      sent.usage++
      if (failures.usage) throw failures.usage()
      return Response.json({
        rate_limit: {
          primary_window: {
            used_percent: 10,
            limit_window_seconds: 18_000,
            reset_at: Math.floor((Date.now() + 2 * HOUR) / 1000),
          },
        },
      })
    }
    if (url.includes('/oauth/token')) {
      sent.token++
      if (failures.token) throw failures.token()
      return Response.json({
        access_token: chatgptAccessToken('chatgpt-alpha'),
        refresh_token: 'rotated',
        expires_in: 3_600,
      })
    }
    sent.model.push(new Headers(init?.headers).get('authorization') ?? '')
    if (failures.model) throw failures.model()
    return answered()
  },
  { preconnect() {} },
) as typeof fetch

function store() {
  return openPoolStore({ provider: 'openai', ...paths, quota: quotaCodec })
}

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
    paths: () => paths,
    fetchImpl: network,
    slot,
    ...(vault ? { vault } : {}),
  })
  cleanups.push(() => runtime.dispose())
  const send = (
    options: Partial<SimpleStreamOptions> = {},
    baseUrl = 'https://chatgpt.com/backend-api',
  ): Promise<AssistantMessage> =>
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
        { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] },
        {
          transport: 'sse',
          fetch: network,
          apiKey: vault ? VAULT_PLACEHOLDER_KEY : NATIVE,
          sessionId: 'pi-certificates',
          maxRetries: 3,
          ...options,
        },
      )
      .result()
  return { runtime, send }
}

describe('Pi model requests', () => {
  for (const [name, fail] of CERTIFICATE_ERRORS)
    test(`${name}: one send with one account, the text, and the account serves again afterwards`, async () => {
      const alpha = chatgptAccessToken('chatgpt-alpha')
      await store().add({
        id: 'alpha',
        identity: 'chatgpt-alpha',
        credential: {
          type: 'oauth',
          access: alpha,
          refresh: 'refresh-alpha',
          expires: Date.now() + 24 * HOUR,
        },
      })
      const { send } = start()
      failures.model = fail
      const result = await send()
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).toBe(TEXT)
      expect(sent.model).toEqual([`Bearer ${NATIVE}`])
      // Pi asks this before it sends the turn again.
      expect(isRetryableAssistantError(result)).toBe(false)

      failures = {}
      expect((await send()).stopReason).toBe('stop')
      expect(sent.model).toEqual([`Bearer ${NATIVE}`, `Bearer ${NATIVE}`])
    })

  test('a broken connection is still sent again', async () => {
    const { send } = start()
    failures.model = () => {
      delete failures.model
      return connectionReset()
    }
    expect((await send()).stopReason).toBe('stop')
    expect(sent.model).toHaveLength(2)
    failures.model = connectionReset
    expect((await send({ maxRetries: 0 })).errorMessage).toBe('read ECONNRESET')
  })

  test('a real server with a self-made certificate gives the text over WebSocket and HTTP', async () => {
    let requests = 0
    const server = createServer(LOCALHOST_CERTIFICATE, () => {
      requests++
    })
    server.on('upgrade', () => {
      requests++
    })
    server.on('tlsClientError', () => {})
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    // Bun reports no refused connection to the TLS server, so count them before it.
    let connections = 0
    const relayed: Socket[] = []
    const front = createTcpServer((socket) => {
      connections++
      const target = connect((server.address() as { port: number }).port)
      relayed.push(socket, target)
      for (const end of [socket, target]) end.on('error', () => {})
      socket.pipe(target).pipe(socket)
    })
    await new Promise<void>((resolve) =>
      front.listen(0, '127.0.0.1', () => resolve()),
    )
    cleanups.push(async () => {
      front.close()
      // A refused handshake can leave its connection half open, and the TLS
      // server closes only once every connection is gone.
      for (const socket of relayed) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const { port } = front.address() as { port: number }
    const { send } = start()
    let calls = 0
    const counted = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        calls++
        return fetch(input, init)
      },
      { preconnect() {} },
    ) as typeof fetch
    for (const transport of ['sse', 'auto'] as const) {
      calls = 0
      connections = 0
      const result = await send(
        { transport, fetch: counted, sessionId: `pi-tls-${transport}` },
        `https://localhost:${port}`,
      )
      expect(result.errorMessage).toBe(
        TEXT.replace(CERTIFICATE_CODE, 'DEPTH_ZERO_SELF_SIGNED_CERT'),
      )
      expect(calls).toBe(1)
      // The WebSocket is tried first and falls back to HTTP.
      expect(connections).toBe(transport === 'auto' ? 2 : 1)
    }
    expect(requests).toBe(0)
  })
})

describe('Pi accounts that cannot serve', () => {
  const addExpired = (id: string) =>
    store().add({
      id,
      identity: `chatgpt-${id}`,
      credential: {
        type: 'oauth',
        access: chatgptAccessToken(`chatgpt-${id}`),
        refresh: `refresh-${id}`,
        expires: Date.now() - HOUR,
      },
    })

  for (const [name, fail] of CERTIFICATE_ERRORS)
    test(`${name}: a failed first usage check shows the text, not a wait`, async () => {
      failures.usage = fail
      const { send } = start()
      expect((await send()).errorMessage).toBe(TEXT)
      expect(sent.model).toEqual([])
    })

  for (const [name, fail] of CERTIFICATE_ERRORS)
    test(`${name}: a failed token refresh leaves the healthy account serving and is not backed off`, async () => {
      await addExpired('alpha')
      failures.token = fail
      const { runtime, send } = start()
      await runtime.start()
      expect((await send()).stopReason).toBe('stop')
      const attempts = sent.token
      expect((await send()).stopReason).toBe('stop')
      expect(sent.token).toBeGreaterThan(attempts)
      expect(runtime.pool.certificateFailure('refresh')?.message).toBe(TEXT)
      expect(
        readFileSync(paths.configPath, 'utf8') +
          readFileSync(paths.statePath, 'utf8'),
      ).not.toContain(CERTIFICATE_CODE)
    })

  test('a failed token refresh is named when no account can serve', async () => {
    await addExpired('alpha')
    failures = { token: CERTIFICATE_ERRORS[1][1], usage: connectionReset }
    const { runtime, send } = start()
    await runtime.start()
    expect((await send()).errorMessage).toBe(TEXT)
    expect(sent.model).toEqual([])
    failures = { usage: connectionReset, token: connectionReset }
    expect((await send()).errorMessage).toStartWith(
      'No OpenAI account has a quota reading yet',
    )
  })

  test('a broken connection during a refresh keeps its retry delay', async () => {
    await addExpired('alpha')
    failures.token = connectionReset
    const { runtime, send } = start()
    await runtime.start()
    await send()
    const attempts = sent.token
    await send()
    expect(sent.token).toBe(attempts)
    expect(runtime.pool.certificateFailure('refresh')).toBeUndefined()
  })

  test('a vault account is treated the same', async () => {
    const daemon = await startMockDaemon({
      directory: dir,
      credentials: { 'oauth:openai:work': vaultLogin('chatgpt-work') },
    })
    cleanups.push(() => daemon.stop())
    const relay = await installVaultRelay(daemon.connectionFile)
    cleanups.push(() => relay.close())
    const { runtime, send } = start(
      new OpenAiVault({
        host: 'pi',
        stateDir: vaultStateDir(paths.statePath),
        pollIntervalMs: 0,
        fetchImpl: () => network,
      }),
    )
    failures = { usage: CERTIFICATE_ERRORS[0][1] }
    await runtime.vault.refresh()
    expect(await runtime.vault.pollStale(0)).toMatchObject([
      { ok: false, error: TEXT },
    ])
    expect((await send()).errorMessage).toBe(TEXT)
    expect(sent.model).toEqual([])

    failures = { model: CERTIFICATE_ERRORS[1][1] }
    await runtime.vault.pollStale(0)
    expect((await send()).errorMessage).toBe(TEXT)
    expect(sent.model).toHaveLength(1)
    failures = {}
    expect((await send()).stopReason).toBe('stop')
  })

  test('the quota check and a reset credit show the text', async () => {
    await addExpired('alpha')
    const { runtime } = start()
    await runtime.start()
    await runtime.pool.settled()
    runtime.main.observeToken(NATIVE)
    await runtime.main.pending()
    failures = {
      token: CERTIFICATE_ERRORS[0][1],
      usage: CERTIFICATE_ERRORS[1][1],
    }
    const menu = createPiMenu(runtime.commandSupport())
    const all = await menu.apply(
      {
        command: 'openai',
        sectionId: 'quota',
        actionId: 'check',
        values: { account: '*' },
      },
      { notify() {} },
    )
    expect(all).toMatchObject({ ok: false, code: 'quota-check-failed' })
    expect(all.text).toBe(TEXT)

    const quota = all.menu.sections.find(({ id }) => id === 'quota')
    const one = await menu.apply(
      {
        command: 'openai',
        sectionId: 'quota',
        itemId: 'alpha',
        actionId:
          quota?.items.find(({ id }) => id === 'alpha')?.actions?.[0]?.id ?? '',
        values: {},
      },
      { notify() {} },
    )
    expect(one).toMatchObject({ ok: false, text: TEXT })

    await expect(
      runtime.commandSupport().resetCredits?.().resolveResetTarget('alpha'),
    ).rejects.toThrow(TEXT)
  })
})
