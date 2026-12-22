import { afterEach, expect, spyOn, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { waitForPi } from '@cortexkit/common-auth/limits'
import { mutateAccounts } from '@cortexkit/openai-auth-core/internal'
import {
  type Api,
  type AssistantMessageEvent,
  createAssistantMessageEventStream,
  isRetryableAssistantError,
  type Model,
} from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { chatgptAccessToken } from '../../../core/src/tests/fixtures/mock-claustrum.ts'
import { registerPiProvider } from '../index.ts'
import { type RouteAccount, routePiRequest } from '../pool-request.ts'
import {
  errorEvent,
  PiOpenAIRuntime,
  type PiOpenAIRuntimeDeps,
} from '../runtime.ts'
import { isolatePiAgentDir } from './test-isolation.ts'

// Pi waits for a turn's terminal event even after the stream closes, so each
// turn here goes through Pi's real agent: without that event the turn never
// settles and the test times out.

const agentDir = isolatePiAgentDir()
const access = chatgptAccessToken('native-terminal-event')
const shown = 'Already shown'
const afterOutput =
  'The response ended early after part of it had already been shown. It was not sent again, because repeating it would duplicate that output and re-run any tools it had started.'
const cancelledText = 'Request was aborted'

const outputFrames = [
  '{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"m","role":"assistant","status":"in_progress","content":[]}}',
  `{"type":"response.output_text.delta","output_index":0,"item_id":"m","delta":"${shown}"}`,
]
const completedFrames = [
  ...outputFrames,
  `{"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"m","role":"assistant","status":"completed","content":[{"type":"output_text","text":"${shown}"}]}}`,
  '{"type":"response.completed","response":{"id":"r","status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
]

function sse(frames: string[], signal?: AbortSignal | null) {
  const body = frames.map((frame) => `data: ${frame}\n\n`).join('')
  return new Response(
    signal
      ? // Stays open until the request is cancelled, as a live response would.
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body))
            signal.addEventListener('abort', () =>
              controller.error(signal.reason),
            )
          },
        })
      : body,
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function untilAborted(signal: AbortSignal | null | undefined) {
  return new Promise<never>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason))
  })
}

interface Harness {
  dir: string
  runtime: PiOpenAIRuntime
  /** Authorization headers of the model requests that reached the provider. */
  sends: string[]
  /** Terminal events pushed to each stream Pi was given, in stream order. */
  terminals: AssistantMessageEvent[][]
  /** Answers the next model request; the default completes. */
  reply: (init: RequestInit | undefined) => Response | Promise<Response>
  /** The usage percentage the quota endpoint reports. */
  used: number
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function openHarness(
  overrides: Partial<PiOpenAIRuntimeDeps> = {},
): Promise<Harness> {
  const dir = agentDir()
  const paths = {
    configPath: join(dir, 'pool.json'),
    statePath: join(dir, 'pool-state.json'),
  }
  const reset = Math.floor(Date.now() / 1_000) + 60
  const terminals: AssistantMessageEvent[][] = []
  const originalFetch = globalThis.fetch
  const runtime = new PiOpenAIRuntime({
    paths: () => paths,
    streamSimple,
    createStream: () => {
      const stream = createAssistantMessageEventStream()
      const terminal: AssistantMessageEvent[] = []
      terminals.push(terminal)
      const push = stream.push.bind(stream)
      // Pi's stream ignores a second terminal event, so count what is sent.
      stream.push = (event) => {
        if (event.type === 'done' || event.type === 'error')
          terminal.push(event)
        push(event)
      }
      return stream
    },
    ...overrides,
  })
  const harness: Harness = {
    dir,
    runtime,
    sends: [],
    terminals,
    reply: () => sse(completedFrames),
    used: 10,
  }
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.endsWith('/wham/usage'))
        return Response.json({
          rate_limit: {
            primary_window: {
              used_percent: harness.used,
              limit_window_seconds: 18_000,
              reset_at: reset,
            },
          },
        })
      if (!url.endsWith('/codex/responses'))
        throw new Error(`Unexpected test request: ${url}`)
      harness.sends.push(new Headers(init?.headers).get('authorization') ?? '')
      return harness.reply(init)
    },
    originalFetch,
  )
  cleanups.push(async () => {
    await Promise.all([runtime.pool.dispose(), runtime.vault.dispose()])
    globalThis.fetch = originalFetch
  })
  await mutateAccounts((storage) => {
    storage.killswitch = { enabled: false }
    storage.routing = { mode: 'main-first', maxSameAccountWait: 15 }
    return storage
  }, paths)
  runtime.main.observeToken(access)
  await runtime.main.pending()
  return harness
}

async function openSession(harness: Harness): Promise<{
  session: AgentSession
  retries: string[]
}> {
  const { dir, runtime } = harness
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      'openai-codex': {
        type: 'oauth',
        access,
        refresh: 'unused-refresh',
        expires: Date.now() + 3_600_000,
      },
    }),
    { mode: 0o600 },
  )
  const settingsManager = SettingsManager.inMemory({
    defaultProvider: 'openai-codex',
    defaultModel: 'gpt-6.1-sol',
    transport: 'sse',
    retry: {
      enabled: true,
      baseDelayMs: 1,
      maxRetries: 1,
      provider: { maxRetries: 0 },
    },
  })
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    extensionFactories: [(pi) => registerPiProvider(pi, runtime)],
  })
  await resourceLoader.reload()
  const { session, extensionsResult } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(dir),
    noTools: 'all',
  })
  cleanups.push(() => session.dispose())
  expect(extensionsResult.errors).toEqual([])
  await session.bindExtensions({})
  const retries: string[] = []
  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === 'auto_retry_start') retries.push(event.errorMessage)
  })
  return { session, retries }
}

function assistants(session: AgentSession) {
  return session.messages.flatMap((message) =>
    message.role === 'assistant' ? [message] : [],
  )
}

function expectCancelledTurn(
  harness: Harness,
  { session, retries }: { session: AgentSession; retries: string[] },
) {
  expect(session.isStreaming).toBe(false)
  expect(retries).toEqual([])
  expect(assistants(session)).toHaveLength(1)
  expect(assistants(session)[0]).toMatchObject({ stopReason: 'aborted' })
  expect(harness.terminals).toHaveLength(1)
  expect(harness.terminals[0]).toHaveLength(1)
  expect(harness.terminals[0]?.[0]).toMatchObject({
    type: 'error',
    reason: 'aborted',
  })
}

async function expectNextPromptWorks(harness: Harness, session: AgentSession) {
  harness.reply = () => sse(completedFrames)
  await session.prompt('Again')
  expect(assistants(session)).toHaveLength(2)
  expect(assistants(session)[1]).toMatchObject({
    stopReason: 'stop',
    content: [{ type: 'text', text: shown }],
  })
  expect(harness.terminals[1]?.map((event) => event.type)).toEqual(['done'])
}

test('Pi settles a turn cancelled while its request is in flight', async () => {
  const harness = await openHarness()
  const opened = await openSession(harness)
  const sent = Promise.withResolvers<void>()
  harness.reply = (init) => {
    sent.resolve()
    return untilAborted(init?.signal)
  }
  const turn = opened.session.prompt('Hello')
  await sent.promise
  await opened.session.abort()
  await turn
  expectCancelledTurn(harness, opened)
  expect(assistants(opened.session)[0]?.errorMessage).toBe(cancelledText)
  expect(harness.sends).toHaveLength(1)
  await expectNextPromptWorks(harness, opened.session)
})

test('Pi settles a turn cancelled while an account is still being chosen', async () => {
  const harness = await openHarness()
  const opened = await openSession(harness)
  const routing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const prepare = spyOn(
    harness.runtime.pool,
    'prepareTokens',
  ).mockImplementationOnce(() => {
    routing.resolve()
    return release.promise
  })
  try {
    const turn = opened.session.prompt('Hello')
    await routing.promise
    const cancelled = opened.session.abort()
    release.resolve()
    await Promise.all([cancelled, turn])
  } finally {
    prepare.mockRestore()
  }
  expectCancelledTurn(harness, opened)
  expect(assistants(opened.session)[0]).toMatchObject({
    content: [],
    errorMessage: cancelledText,
  })
  expect(harness.sends).toEqual([])
  await expectNextPromptWorks(harness, opened.session)
})

test('Pi settles a turn cancelled during a usage-limit wait', async () => {
  const harness = await openHarness()
  const opened = await openSession(harness)
  let cancelled: Promise<void> | undefined
  harness.runtime.setWorkingMessage = (message) => {
    if (message) cancelled ??= opened.session.abort()
  }
  harness.used = 100
  harness.reply = () =>
    Response.json(
      { error: { type: 'usage_limit_reached', resets_in_seconds: 60 } },
      { status: 429, headers: { 'x-codex-primary-used-percent': '100' } },
    )
  await opened.session.prompt('Hello')
  expect(cancelled).toBeDefined()
  await cancelled
  expectCancelledTurn(harness, opened)
  expect(assistants(opened.session)[0]?.errorMessage).toBe(cancelledText)
  expect(harness.sends).toHaveLength(1)
  harness.used = 10
  await harness.runtime.main.pollNow()
  await expectNextPromptWorks(harness, opened.session)
})

test('Pi settles a turn cancelled before its request starts', async () => {
  const harness = await openHarness()
  const opened = await openSession(harness)
  let cancelled: Promise<void> | undefined
  const { runtime } = harness
  const start = runtime.stream.bind(runtime)
  const stream = spyOn(runtime, 'stream').mockImplementationOnce(
    (model, context, options) => {
      cancelled = opened.session.abort()
      expect(options?.signal?.aborted).toBe(true)
      return start(model, context, options)
    },
  )
  try {
    await opened.session.prompt('Hello')
    expect(cancelled).toBeDefined()
    await cancelled
  } finally {
    stream.mockRestore()
  }
  expectCancelledTurn(harness, opened)
  expect(harness.sends).toEqual([])
  await expectNextPromptWorks(harness, opened.session)
})

test('Pi keeps shown output and gets one terminal event when a turn is cancelled later', async () => {
  const harness = await openHarness()
  const opened = await openSession(harness)
  let cancelled: Promise<void> | undefined
  opened.session.subscribe((event) => {
    if (
      event.type === 'message_update' &&
      event.assistantMessageEvent.type === 'text_delta'
    )
      cancelled ??= opened.session.abort()
  })
  harness.reply = (init) => sse(outputFrames, init?.signal)
  await opened.session.prompt('Hello')
  expect(cancelled).toBeDefined()
  await cancelled
  expectCancelledTurn(harness, opened)
  expect(assistants(opened.session)[0]).toMatchObject({
    content: [{ type: 'text', text: shown }],
  })
  await expectNextPromptWorks(harness, opened.session)
})

test('Pi gets exactly one done event for a completed turn', async () => {
  const harness = await openHarness()
  const { session, retries } = await openSession(harness)
  await session.prompt('Hello')
  expect(retries).toEqual([])
  expect(assistants(session)).toHaveLength(1)
  expect(assistants(session)[0]).toMatchObject({ stopReason: 'stop' })
  expect(harness.terminals.map((events) => events.map((e) => e.type))).toEqual([
    ['done'],
  ])
})

/** An attempt that closes without a terminal event, optionally after text. */
function endsWithoutTerminal(
  model: Model<Api>,
  text?: string,
  beforeEnd?: () => void,
) {
  const blank = errorEvent(model, '')
  if (blank.type !== 'error') throw new Error('Expected an error event')
  const { errorMessage: _message, ...message } = blank.error
  const partial = {
    ...message,
    stopReason: 'stop' as const,
    content: text ? [{ type: 'text' as const, text }] : [],
  }
  const stream = createAssistantMessageEventStream()
  stream[Symbol.asyncIterator] = async function* () {
    yield { type: 'start', partial }
    if (text)
      yield { type: 'text_delta', contentIndex: 0, delta: text, partial }
    beforeEnd?.()
  }
  return stream
}

test('Pi retries a response that stops before any output, with pi-ai’s own error', async () => {
  const seen: string[][] = []
  for (const source of ['pi-ai', 'no terminal event'] as const) {
    let attempts = 0
    const harness = await openHarness(
      source === 'pi-ai'
        ? {}
        : {
            streamSimple: (model, context, options) =>
              attempts++
                ? streamSimple(model, context, options)
                : endsWithoutTerminal(model),
          },
    )
    const { session, retries } = await openSession(harness)
    if (source === 'pi-ai')
      harness.reply = () => (attempts++ ? sse(completedFrames) : sse([]))
    await session.prompt('Hello')
    expect(session.isStreaming).toBe(false)
    expect(assistants(session).at(-1)).toMatchObject({ stopReason: 'stop' })
    expect(harness.terminals.map((e) => e.map(({ type }) => type))).toEqual([
      ['error'],
      ['done'],
    ])
    seen.push(retries)
  }
  expect(seen[0]).toHaveLength(1)
  expect(seen[1]).toEqual(seen[0] ?? [])
})

test('Pi settles without a retry when a response stops after output with no terminal event', async () => {
  const harness = await openHarness({
    streamSimple: (model) => endsWithoutTerminal(model, shown),
  })
  const { session, retries } = await openSession(harness)
  await session.prompt('Hello')
  expect(session.isStreaming).toBe(false)
  expect(retries).toEqual([])
  expect(assistants(session)).toHaveLength(1)
  expect(assistants(session)[0]).toMatchObject({
    stopReason: 'error',
    errorMessage: afterOutput,
    content: [{ type: 'text', text: shown }],
  })
  expect(harness.terminals.map((e) => e.map(({ type }) => type))).toEqual([
    ['error'],
  ])
})

const MODEL: Model<Api> = {
  id: 'gpt-5.4',
  name: 'GPT-5.4',
  api: 'openai-codex-responses',
  provider: 'openai-codex',
  baseUrl: 'https://chatgpt.com/backend-api',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 272_000,
  maxTokens: 128_000,
}

function request(harness: Harness, signal: AbortSignal) {
  return harness.runtime
    .stream(
      MODEL,
      { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] },
      { apiKey: access, sessionId: 'cancelled', transport: 'sse', signal },
    )
    .result()
}

test('a cancelled attempt’s own aborted event is the one Pi gets', async () => {
  const controller = new AbortController()
  const harness = await openHarness({
    streamSimple: (model) => {
      const event = errorEvent(model, cancelledText)
      if (event.type !== 'error') throw new Error('Expected an error event')
      const stream = createAssistantMessageEventStream()
      controller.abort()
      stream.push({
        type: 'error',
        reason: 'aborted',
        error: {
          ...event.error,
          stopReason: 'aborted',
          responseId: 'from-the-attempt',
        },
      })
      return stream
    },
  })
  expect(await request(harness, controller.signal)).toMatchObject({
    stopReason: 'aborted',
    responseId: 'from-the-attempt',
  })
  expect(harness.terminals.map((events) => events.length)).toEqual([1])
})

for (const stage of ['before output', 'after output'] as const)
  test(`a retryable failure ${stage} is reported as cancelled once the signal is aborted`, async () => {
    const controller = new AbortController()
    const harness = await openHarness({
      streamSimple: (model) =>
        endsWithoutTerminal(
          model,
          stage === 'after output' ? shown : undefined,
          () => {
            controller.abort()
            throw new Error('read ECONNRESET')
          },
        ),
    })
    const message = await request(harness, controller.signal)
    expect(message).toMatchObject({
      stopReason: 'aborted',
      errorMessage: cancelledText,
      content: stage === 'after output' ? [{ type: 'text', text: shown }] : [],
    })
    expect(isRetryableAssistantError(message)).toBe(false)
    expect(harness.terminals.map((events) => events.length)).toEqual([1])
  })

test('a wait that fails after the signal is aborted is reported as cancelled', async () => {
  const controller = new AbortController()
  const harness = await openHarness({
    waitForPi: async (delay, options) => {
      const waiting = waitForPi(delay, options)
      controller.abort()
      await waiting
      throw new Error('read ECONNRESET')
    },
  })
  harness.runtime.setWorkingMessage = () => {}
  harness.used = 100
  harness.reply = () =>
    Response.json(
      { error: { type: 'usage_limit_reached', resets_in_seconds: 60 } },
      { status: 429, headers: { 'x-codex-primary-used-percent': '100' } },
    )
  expect(await request(harness, controller.signal)).toMatchObject({
    stopReason: 'aborted',
    errorMessage: cancelledText,
  })
  expect(harness.sends).toHaveLength(1)
  expect(harness.terminals.map((events) => events.length)).toEqual([1])
})

test('a request cancelled during its first quota reading chooses no account', async () => {
  const account: RouteAccount = { id: 'main', token: 'token' }
  let cancelled = false
  let pins = 0
  let sends = 0
  const result = await routePiRequest({
    accounts: () => [account],
    storage: null,
    mode: 'sticky-balanced',
    sessionId: 'cancelled',
    requestBytes: 10,
    now: Date.now,
    cancelled: () => cancelled,
    refreshBackoff: () => new Map(),
    requestPull: async () => {
      cancelled = true
      account.quota = {
        limits: [
          {
            scope: 'all',
            label: 'primary',
            kind: 'reading',
            usedPercent: 10,
            checkedAt: Date.now(),
          },
        ],
      }
    },
    send: async () => {
      sends++
      return { status: 200 }
    },
    placePin: () => {
      pins++
      return { accountId: 'main' }
    },
  })
  expect(cancelled).toBe(true)
  expect(result.kind).toBe('blocked')
  expect(pins).toBe(0)
  expect(sends).toBe(0)
})
