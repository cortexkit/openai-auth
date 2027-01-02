import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSettings } from '@cortexkit/common-auth/settings'
import {
  buildKeepwarmBody,
  createLogger,
  flushForTest,
  initLogger,
  resetLoggerForTest,
} from '@cortexkit/openai-auth-core/internal'
import { openaiSettings } from '@cortexkit/openai-auth-core/settings-definition'
import {
  createSettingsSnapshot,
  type SettingsSnapshot,
} from '@cortexkit/openai-auth-core/settings-snapshot'
import {
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type OpenAICodexResponsesOptions,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import { closeOpenAICodexWebSocketSessions } from '@earendil-works/pi-ai/api/openai-codex-responses'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import { installVaultRelay } from '../../../core/src/tests/fixtures/host-vault.ts'
import {
  chatgptAccessToken,
  startMockDaemon,
  vaultLogin,
} from '../../../core/src/tests/fixtures/mock-claustrum.ts'
import { shapePiCodexHttpRequest } from '../codex-wire.ts'
import { createPiMenu } from '../commands.ts'
import { installRawCodexWebSocket } from '../index.ts'
import { RawWebSocket } from '../raw-ws-node.ts'
import { clearPiStickyRouting, setPiStickyRouting } from '../routing.ts'
import { PiOpenAIRuntime } from '../runtime.ts'
import { preparePiSettingsStartup } from '../settings-startup.ts'

const model: Model<'openai-codex-responses'> = {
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
const apiKey = chatgptAccessToken('payload-test-account')
const systemPrompt = '  Answer tersely.\nPreserve punctuation: café.\n'
const sessionId = 'pi-codex-payload-session'
const routingKey = Symbol.for('cortexkit.routing')
const systemId = 'msg_9e4fd0b8-1a27-5801-9e64-f9a84d591bcc'
const wireNow = 1_800_000_000_000
const installationID = '00000000-0000-4000-8000-000000000100'
const firstTurnID = '00000000-0000-7000-8000-000000000001'
const firstUser = {
  role: 'user',
  content: 'Name a colour.',
  timestamp: 1,
} as const
const context: Context = { systemPrompt, messages: [firstUser] }
const effortModel = { ...model, id: 'gpt-6.2-sol' }
const endpointEnv = 'CORTEXKIT_OPENAI_AUTH_CODEX_ENDPOINT'
const liteEnv = 'CORTEXKIT_OPENAI_AUTH_RESPONSES_LITE'
const liteHeader = 'x-openai-internal-codex-responses-lite'
const secondUser = {
  role: 'user',
  content: 'Name another.',
  timestamp: 2,
} as const
const thirdUser = {
  role: 'user',
  content: 'Name one more.',
  timestamp: 3,
} as const
const userItem = (text: string) => ({
  role: 'user',
  content: [{ type: 'input_text', text }],
})
const effortUpdate = (effort: string) => ({
  type: 'configuration_update',
  reasoning: { effort },
})

function developerMessage(text: string, id?: string) {
  return {
    type: 'message',
    ...(id && { id }),
    role: 'developer',
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: {
      content_item_kinds: ['model.base_instructions'],
    },
  }
}

function responseEvents(turn: number, functionCall = false) {
  if (functionCall) {
    const item = {
      type: 'function_call',
      id: `fc_${turn}`,
      call_id: `call_${turn}`,
      name: 'read',
    }
    return [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...item, status: 'in_progress', arguments: '' },
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          ...item,
          status: 'completed',
          arguments: '{"path":"README.md"}',
        },
      },
      {
        type: 'response.completed',
        response: {
          id: `resp_${turn}`,
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ]
  }
  const item = { type: 'message', id: `msg_${turn}`, role: 'assistant' }
  return [
    {
      type: 'response.output_item.added',
      item: { ...item, status: 'in_progress', content: [] },
    },
    { type: 'response.output_text.delta', item_id: item.id, delta: 'Blue.' },
    {
      type: 'response.output_item.done',
      item: {
        ...item,
        status: 'completed',
        content: [{ type: 'output_text', text: 'Blue.' }],
      },
    },
    {
      type: 'response.completed',
      response: {
        id: `resp_${turn}`,
        status: 'completed',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]
}

function mockFetch(
  send: (...args: Parameters<typeof fetch>) => Promise<Response>,
): typeof fetch {
  return Object.assign(send, {
    preconnect() {
      throw new Error('Unexpected preconnect')
    },
  })
}

let dir: string
let runtime: PiOpenAIRuntime
let sdkHttpEncodings: (string | null)[]
let sdkOutputLimits: unknown[]
let wireHttpEncodings: (string | null)[]
let savedEnv: [string, string | undefined][]
let snapshots: SettingsSnapshot[]
let now: number
let warmRequests: { url: string; headers: Headers; body: string }[]
let restoreRouting: (() => void) | undefined
let stopVault: (() => Promise<void>) | undefined

beforeEach(() => {
  savedEnv = [endpointEnv, liteEnv].map((name) => [name, process.env[name]])
  for (const [name] of savedEnv) delete process.env[name]
  dir = mkdtempSync(join(tmpdir(), 'pi-codex-payload-'))
  sdkHttpEncodings = []
  sdkOutputLimits = []
  wireHttpEncodings = []
  snapshots = []
  now = wireNow
  warmRequests = []
  runtime = makeRuntime(dir)
})

function makeRuntime(directory: string, settings?: SettingsSnapshot) {
  let nextTurn = 0
  return new PiOpenAIRuntime({
    ...(settings && { settings }),
    streamSimple(model, context, options) {
      const fetch = options?.fetch
      return streamSimple(model, context, {
        ...options,
        onPayload(payload, payloadModel) {
          sdkOutputLimits.push(
            (payload as Record<string, unknown>).max_output_tokens,
          )
          return options?.onPayload?.(payload, payloadModel)
        },
        fetch: mockFetch(async (input, init) => {
          sdkHttpEncodings.push(
            new Headers(init?.headers).get('content-encoding'),
          )
          if (!fetch) throw new Error('Missing transport wrapper')
          return fetch(input, init)
        }),
      })
    },
    createStream: createAssistantMessageEventStream,
    installWebSocket: installRawCodexWebSocket,
    now: () => now,
    installationID,
    turnUuid: () =>
      `00000000-0000-7000-8000-${String(++nextTurn).padStart(12, '0')}`,
    paths: () => ({
      configPath: join(directory, 'openai-auth.json'),
      statePath: join(directory, 'openai-auth-state.json'),
    }),
    fetchImpl: mockFetch(async (url, init) => {
      if (init?.method === 'POST') {
        warmRequests.push({
          url: String(url),
          headers: new Headers(init.headers),
          body: String(init.body),
        })
        return sseResponse(99)
      }
      return Response.json({
        rate_limit: {
          primary_window: {
            used_percent: 10,
            limit_window_seconds: 18_000,
            reset_at: wireNow / 1000 + 7200,
          },
        },
      })
    }),
  })
}

function writeSettings(values: Record<string, unknown>) {
  const file = join(dir, 'settings.jsonc')
  writeFileSync(file, JSON.stringify({ schema_version: 1, ...values }))
  return file
}

async function openPiSettings(values: Record<string, unknown>) {
  const file = writeSettings(values)
  const handle = openSettings(openaiSettings, {
    file,
    log: { info() {}, warn() {} },
    separateInstall: false,
  })
  const snapshot = await createSettingsSnapshot({ handle, file, host: 'pi' })
  snapshots.push(snapshot)
  return snapshot
}

async function restartRuntime(settings: SettingsSnapshot) {
  await runtime.dispose()
  runtime = makeRuntime(dir, settings)
}

async function useThalamusVault() {
  const daemon = await startMockDaemon({
    directory: dir,
    credentials: {
      'oauth:openai:payload': vaultLogin('payload-test-account', {
        expires_at_ms: wireNow + 3_600_000,
      }),
    },
  })
  stopVault = () => daemon.stop()
  const relay = await installVaultRelay(daemon.connectionFile)
  stopVault = async () => {
    try {
      await relay.close()
    } finally {
      await daemon.stop()
    }
  }
  expect(await runtime.readAuthority()).toBe('host')
  await runtime.vault.refresh()
  await runtime.vault.pollStale(0)
}

function setRoutingAccessor(accessor: unknown) {
  if (!restoreRouting) {
    const original = Object.getOwnPropertyDescriptor(globalThis, routingKey)
    restoreRouting = () => {
      if (original) Object.defineProperty(globalThis, routingKey, original)
      else Reflect.deleteProperty(globalThis, routingKey)
    }
  }
  Reflect.set(globalThis, routingKey, accessor)
}

function setRunOutputCap(read: () => number) {
  setRoutingAccessor((id: string) =>
    id === sessionId ? { max_output_tokens: read } : undefined,
  )
}

afterEach(async () => {
  await runtime.dispose()
  restoreRouting?.()
  restoreRouting = undefined
  await stopVault?.()
  stopVault = undefined
  for (const snapshot of snapshots) snapshot.dispose()
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(dir, { recursive: true, force: true })
})

async function httpRequest(
  options?: Pick<
    SimpleStreamOptions,
    'cacheRetention' | 'onPayload' | 'reasoning' | 'sessionId' | 'toolChoice'
  > &
    Pick<OpenAICodexResponsesOptions, 'textVerbosity'>,
  requestModel = model,
  requestContext = context,
) {
  const requests: { json: string; headers: Headers }[] = []
  const result = await runtime
    .stream(requestModel, requestContext, {
      apiKey,
      transport: 'sse',
      ...options,
      fetch: mockFetch(async (_input, init) => {
        const payload = new Response(init?.body)
        const headers = new Headers(init?.headers)
        const encoded = headers.get('content-encoding')
        wireHttpEncodings.push(encoded)
        const json =
          encoded === 'zstd'
            ? new TextDecoder().decode(
                Bun.zstdDecompressSync(await payload.arrayBuffer()),
              )
            : await payload.text()
        requests.push({ json, headers })
        return sseResponse(1)
      }),
    })
    .result()
  expect(result.errorMessage).toBeUndefined()
  expect(result.stopReason).toBe('stop')
  expect(requests).toHaveLength(1)
  const [request] = requests
  if (!request) throw new Error('No captured HTTP request')
  return request
}

async function tickAtWarmLead(id = sessionId) {
  // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private cacheKeep member, which dot access cannot name
  const manager = runtime['cacheKeep'].manager
  const status = manager.status()
  const target = status.targets.find(({ sessionKey }) => sessionKey === id)
  expect(target).toBeDefined()
  if (!target) throw new Error('Expected a captured primary request')
  now = target.cacheExpiresAt - status.leadMs + 1
  await manager.tick()
}

async function httpBody(...args: Parameters<typeof httpRequest>) {
  return JSON.parse((await httpRequest(...args)).json) as Record<
    string,
    unknown
  >
}

function sseResponse(turn: number, events: unknown[] = responseEvents(turn)) {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

const fixtureUserAgent =
  'codex_exec/0.177.1 (<platform>) unknown (codex_exec; 0.177.1)'

function normalizeUserAgent(
  headers: Headers,
): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(headers),
    'user-agent': headers
      .get('user-agent')
      ?.replace(/^(\S+ \()[^)]+\)/, '$1<platform>)'),
  }
}

function expectedTurn(turn_id: string) {
  return {
    session_id: 'pi-codex-payload-session',
    thread_id: 'pi-codex-payload-session',
    thread_source: 'user',
    turn_id,
    sandbox: 'seccomp',
    turn_started_at_unix_ms: 1_800_000_000_000,
    request_kind: 'turn',
    window_id: 'pi-codex-payload-session:0',
  }
}

const clientAndAccountHeaders = {
  authorization: `Bearer ${apiKey}`,
  'chatgpt-account-id': 'payload-test-account',
  originator: 'codex_exec',
  version: '0.177.1',
  'user-agent': fixtureUserAgent,
  'x-codex-beta-features': 'terminal_resize_reflow',
}
const primaryIdentityHeaders = {
  'session-id': 'pi-codex-payload-session',
  'thread-id': 'pi-codex-payload-session',
  'x-client-request-id': 'pi-codex-payload-session',
  'x-codex-window-id': 'pi-codex-payload-session:0',
}
const expectedReadTool = {
  type: 'function',
  name: 'read',
  description: 'Read a file',
  strict: false,
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}

test('Pi HTTP sends the OC1 body bytes and application headers with omitted and explicit fields', async () => {
  for (const explicit of [false, true]) {
    const { json, headers } = await httpRequest(
      {
        sessionId,
        ...(explicit && {
          toolChoice: 'auto' as const,
          textVerbosity: 'medium' as const,
          onPayload(raw: unknown) {
            const body = raw as { tools: Record<string, unknown>[] }
            const tool = body.tools[0]
            if (!tool) throw new Error('Missing test tool')
            tool.strict = true
          },
        }),
      },
      model,
      {
        ...context,
        tools: [
          {
            ...readTool,
            parameters: { ...readTool.parameters, $schema: 'dialect' },
          },
        ],
      },
    )
    expect(json).toBe(
      JSON.stringify({
        model: 'gpt-5.4',
        input: [
          developerMessage(
            '  Answer tersely.\nPreserve punctuation: café.\n',
            'msg_9e4fd0b8-1a27-5801-9e64-f9a84d591bcc',
          ),
          {
            role: 'user',
            content: [{ type: 'input_text', text: 'Name a colour.' }],
          },
        ],
        tools: [{ ...expectedReadTool, strict: explicit }],
        ...(explicit && { tool_choice: 'auto' }),
        parallel_tool_calls: true,
        reasoning: { effort: 'none', summary: 'auto' },
        store: false,
        stream: true,
        include: ['reasoning.encrypted_content'],
        prompt_cache_key: 'pi-codex-payload-session',
        ...(explicit && { text: { verbosity: 'medium' } }),
        client_metadata: {
          'x-codex-installation-id': '00000000-0000-4000-8000-000000000100',
          'x-codex-window-id': 'pi-codex-payload-session:0',
        },
      }),
    )
    expect(normalizeUserAgent(headers)).toEqual({
      ...clientAndAccountHeaders,
      accept: 'text/event-stream',
      'content-type': 'application/json',
      ...primaryIdentityHeaders,
      'x-codex-turn-metadata': JSON.stringify(
        expectedTurn(
          explicit ? '00000000-0000-7000-8000-000000000002' : firstTurnID,
        ),
      ),
    })
  }
})

test('Pi HTTP sends the OC1 Responses Lite body and header for supported models', async () => {
  await restartRuntime(
    await openPiSettings({ responses_lite: { default: false, pi: true } }),
  )
  const { json, headers } = await httpRequest(
    {
      sessionId,
      reasoning: 'low',
      onPayload(raw) {
        const body = raw as { input: unknown[]; tools: unknown[] }
        body.input.push({
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_image', image_url: 'fixture.jpg', detail: 'high' },
          ],
        })
        body.tools.push({ type: 'web_search' })
      },
    },
    effortModel,
    { ...context, tools: [readTool] },
  )
  expect(headers.get(liteHeader)).toBe('true')
  expect(json).toBe(
    JSON.stringify({
      model: 'gpt-6.2-sol',
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [expectedReadTool],
        },
        {
          type: 'message',
          id: systemId,
          role: 'developer',
          content: [{ type: 'input_text', text: systemPrompt }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['model.base_instructions'],
            content_item_metadata: [
              { provenance: { type: 'harness', hook: false } },
            ],
          },
        },
        userItem('Name a colour.'),
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: 'fixture.jpg' }],
        },
      ],
      parallel_tool_calls: false,
      reasoning: { effort: 'low', summary: 'auto', context: 'all_turns' },
      store: false,
      stream: true,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: sessionId,
      client_metadata: {
        'x-codex-installation-id': installationID,
        'x-codex-window-id': `${sessionId}:0`,
      },
    }),
  )

  const unsupported = await httpRequest()
  expect(unsupported.headers.has(liteHeader)).toBe(false)
  expect(JSON.parse(unsupported.json).parallel_tool_calls).toBe(true)
})

test('Pi shapes a helper without sending any primary cache identity', async () => {
  const { json, headers } = await httpRequest(
    {
      sessionId,
      cacheRetention: 'none',
      onPayload(raw) {
        const body = raw as Record<string, unknown>
        body.text = { verbosity: 'low' }
        body.tool_choice = 'required'
        body.prompt_cache_key = 'do-not-use-for-helper'
      },
    },
    model,
    { ...context, tools: [readTool] },
  )
  expect(json).toBe(
    JSON.stringify({
      model: 'gpt-5.4',
      input: [developerMessage(systemPrompt), userItem('Name a colour.')],
      tools: [expectedReadTool],
      tool_choice: 'required',
      parallel_tool_calls: true,
      reasoning: { effort: 'none', summary: 'auto' },
      store: false,
      stream: true,
      include: ['reasoning.encrypted_content'],
      text: { verbosity: 'low' },
    }),
  )
  expect(normalizeUserAgent(headers)).toEqual({
    ...clientAndAccountHeaders,
    accept: 'text/event-stream',
    'content-type': 'application/json',
  })
})

test('Pi sends uncompressed JSON after pi-ai zstd-encodes the HTTP request', async () => {
  const sent = await httpBody({ sessionId })
  expect(sdkHttpEncodings).toEqual(['zstd'])
  expect(wireHttpEncodings).toEqual([null])
  expect(sent.input).toEqual([
    developerMessage(systemPrompt, systemId),
    userItem(firstUser.content),
  ])
})

test('Pi restores GPT-6.2 replayed call status without instructions and keeps GPT-6.1 input bytes', async () => {
  for (const id of ['gpt-6.1-sol', 'gpt-6.2-sol']) {
    const requestContext: Context = {
      messages: [
        firstUser,
        {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: id,
          content: [
            {
              type: 'toolCall',
              id: 'call_1|fc_1',
              name: 'read',
              arguments: { path: 'README.md' },
            },
          ],
          stopReason: 'toolUse',
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { ...model.cost, total: 0 },
          },
          timestamp: 2,
        },
        {
          role: 'toolResult',
          toolCallId: 'call_1|fc_1',
          toolName: 'read',
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          timestamp: 3,
        },
      ],
    }
    const replayed = {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'read',
      arguments: '{"path":"README.md"}',
    }
    let sdkInput: readonly unknown[] = []
    let suppliedInput: readonly unknown[] = []
    let sdkInputBytes = ''
    const sent = await httpBody(
      {
        onPayload(raw) {
          const body = raw as { input: unknown[] }
          sdkInput = body.input
          expect(sdkInput[1]).toEqual({ ...replayed, status: 'completed' })
          // Keep testing older or caller-supplied input that lacks a replay status.
          body.input = [
            sdkInput[0],
            replayed,
            ...sdkInput.slice(2),
            { ...replayed, id: 'fc_explicit', status: 'incomplete' },
          ]
          suppliedInput = body.input
          sdkInputBytes = JSON.stringify(body.input)
          return body
        },
      },
      { ...model, id },
      requestContext,
    )
    if (id === 'gpt-6.1-sol')
      expect(JSON.stringify(sent.input)).toBe(sdkInputBytes)
    else {
      expect(JSON.stringify(sent.input)).toBe(
        JSON.stringify([
          sdkInput[0],
          { ...replayed, status: 'completed' },
          sdkInput[2],
          { ...replayed, id: 'fc_explicit', status: 'incomplete' },
        ]),
      )
      expect(suppliedInput[1]).toEqual(replayed)
    }
  }
})

test('Codex HTTP sends system instructions as the leading developer message', async () => {
  const body = await httpBody({ sessionId })
  expect(body.prompt_cache_key).toBe(sessionId)
  expect(body).not.toHaveProperty('instructions')
  expect(body.input).toEqual([
    developerMessage(systemPrompt, systemId),
    {
      role: 'user',
      content: [{ type: 'input_text', text: firstUser.content }],
    },
  ])
})

test('Pi HTTP preserves the base-instructions shape for a Pi 1.5 payload', () => {
  const result = shapePiCodexHttpRequest(
    {
      body: JSON.stringify({
        model: model.id,
        instructions: systemPrompt,
        input: [userItem(firstUser.content)],
        reasoning: { effort: 'none' },
      }),
    },
    {
      threadID: sessionId,
      windowID: `${sessionId}:0`,
      installationID,
      now: () => wireNow,
      turn: () => ({ turnID: firstTurnID, turnStartedAt: wireNow }),
    },
    false,
  )
  const body = JSON.parse(String(result?.body))
  expect(body).not.toHaveProperty('instructions')
  expect(body.prompt_cache_key).toBe(sessionId)
  expect(body.reasoning).toEqual({ effort: 'none' })
  expect(body.input).toEqual([
    developerMessage(systemPrompt, systemId),
    userItem(firstUser.content),
  ])
})

test('Pi HTTP strips the SDK output limit but preserves a caller-set limit', async () => {
  const implicit = await httpBody()
  expect(sdkOutputLimits).toEqual([model.maxTokens])
  expect(implicit).not.toHaveProperty('max_output_tokens')

  const explicit = await httpBody({
    onPayload(raw) {
      const body = raw as Record<string, unknown>
      body.max_output_tokens = 19
    },
  })
  expect(explicit.max_output_tokens).toBe(19)
})

test('Pi HTTP sends the hosted run cap before the caller can override it', async () => {
  await useThalamusVault()
  setRunOutputCap(() => 300)
  const body = await httpBody({ sessionId })
  expect(body.max_output_tokens).toBe(300)
  const overridden = await httpBody({
    sessionId,
    onPayload(raw) {
      const body = raw as Record<string, unknown>
      expect(body.max_output_tokens).toBe(300)
      body.max_output_tokens = 19
    },
  })
  expect(overridden.max_output_tokens).toBe(19)
})

test('Pi HTTP omits an output cap when the hosted run does not supply a valid one', async () => {
  await useThalamusVault()
  for (const accessor of [
    undefined,
    () => undefined,
    () => ({}),
    ...[undefined, 0, -1, 1.5, '300', Infinity].map((cap) => () => ({
      max_output_tokens: () => cap,
    })),
    () => ({
      max_output_tokens() {
        throw new Error('Unavailable run cap')
      },
    }),
  ]) {
    setRoutingAccessor(accessor)
    expect(await httpBody({ sessionId })).not.toHaveProperty(
      'max_output_tokens',
    )
  }
})

test('Pi HTTP ignores the routing cap when not hosted by Thalamus', async () => {
  const read = { cap: () => 300 }
  const cap = spyOn(read, 'cap')
  setRunOutputCap(cap)
  expect(await httpBody({ sessionId })).not.toHaveProperty('max_output_tokens')
  expect(cap).not.toHaveBeenCalled()
})

test('Pi pins gpt-6.2-sol HTTP effort and replays each update at its original user message', async () => {
  const helper = (reasoning: 'high' | 'medium') =>
    httpBody({ sessionId, reasoning, cacheRetention: 'none' }, effortModel)
  await helper('high')
  const opening = await httpBody({ sessionId, reasoning: 'low' }, effortModel)
  const summary = await helper('medium')
  const changed = await httpBody(
    { sessionId, reasoning: 'high' },
    effortModel,
    {
      systemPrompt,
      messages: [firstUser, secondUser],
    },
  )
  const next = await httpBody({ sessionId, reasoning: 'low' }, effortModel, {
    systemPrompt,
    messages: [firstUser, secondUser, thirdUser],
  })
  expect([opening, changed, next].map((body) => body.reasoning)).toEqual([
    { effort: 'low', summary: 'auto' },
    { effort: 'low', summary: 'auto' },
    { effort: 'low', summary: 'auto' },
  ])
  const openingInput = opening.input as unknown[]
  const changedInput = changed.input as unknown[]
  const nextInput = next.input as unknown[]
  expect(JSON.stringify(changedInput.slice(0, -2))).toBe(
    JSON.stringify(openingInput),
  )
  expect(changedInput.slice(-2)).toEqual([
    effortUpdate('high'),
    userItem(secondUser.content),
  ])
  expect(JSON.stringify(nextInput.slice(0, -2))).toBe(
    JSON.stringify(changedInput),
  )
  expect(nextInput.slice(-2)).toEqual([
    effortUpdate('low'),
    userItem(thirdUser.content),
  ])
  expect(summary).not.toHaveProperty('prompt_cache_key')
  expect(summary.reasoning).toEqual({ effort: 'medium', summary: 'auto' })
  expect(summary.input).toEqual([
    developerMessage(systemPrompt),
    userItem(firstUser.content),
  ])
})

test('Pi leaves native effort updates and top-level effort alone in a pinned session', async () => {
  const opening = await httpBody({ sessionId, reasoning: 'low' }, effortModel)
  expect(opening.reasoning).toEqual({ effort: 'low', summary: 'auto' })

  // pi-ai uses the first recorded assistant effort as the native baseline.
  const priorReply: Context['messages'][number] = {
    role: 'assistant',
    api: effortModel.api,
    provider: effortModel.provider,
    model: effortModel.id,
    providerThinkingLevel: 'medium',
    content: [{ type: 'text', text: 'Blue.', textSignature: 'msg_1' }],
    stopReason: 'stop',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { ...model.cost, total: 0 },
    },
    timestamp: 2,
  }
  const changed = await httpBody(
    { sessionId, reasoning: 'high' },
    { ...effortModel, compat: { supportsMidConvoEffort: true } },
    { systemPrompt, messages: [firstUser, priorReply, secondUser] },
  )
  expect({ reasoning: changed.reasoning, input: changed.input }).toEqual({
    reasoning: { effort: 'medium', summary: 'auto' },
    input: [
      developerMessage(systemPrompt, systemId),
      userItem(firstUser.content),
      {
        type: 'message',
        role: 'assistant',
        id: 'msg_1',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Blue.', annotations: [] }],
      },
      userItem(secondUser.content),
      effortUpdate('high'),
    ],
  })
})

test('Codex HTTP omits the base instructions id without a Pi session id', async () => {
  const body = await httpBody()
  expect(body).not.toHaveProperty('prompt_cache_key')
  expect(body).not.toHaveProperty('instructions')
  expect(body.input).toEqual([
    developerMessage(systemPrompt),
    {
      role: 'user',
      content: [{ type: 'input_text', text: firstUser.content }],
    },
  ])
})

test('Codex transforms an awaited onPayload replacement after leading additional tools', async () => {
  const additionalTools = {
    type: 'additional_tools',
    role: 'developer',
    tools: [],
  }
  const moreTools = { ...additionalTools, tools: [expectedReadTool] }
  const laterDeveloper = { role: 'developer', content: 'Later developer note.' }
  const laterSystem = { role: 'system', content: 'Later system note.' }
  const body = await httpBody({
    sessionId,
    async onPayload(raw, receivedModel) {
      await Promise.resolve()
      expect(receivedModel.id).toBe(model.id)
      const original = raw as { input: unknown[] }
      expect(original).not.toHaveProperty('instructions')
      expect(original.input[0]).toEqual({
        role: 'developer',
        content: systemPrompt,
      })
      return {
        ...original,
        input: [
          additionalTools,
          moreTools,
          { role: 'system', content: 'Replacement prompt.' },
          ...original.input.slice(1),
          laterDeveloper,
          laterSystem,
        ],
        metadata: { caller: 'replacement' },
      }
    },
  })
  expect(body).not.toHaveProperty('instructions')
  expect(body.metadata).toEqual({ caller: 'replacement' })
  expect(body.input).toEqual([
    additionalTools,
    moreTools,
    developerMessage(
      'Replacement prompt.',
      'msg_863029c1-4b0c-5d97-a1b6-4156e117721d',
    ),
    userItem(firstUser.content),
    laterDeveloper,
    laterSystem,
  ])
})

test('Codex transforms in-place onPayload edits without mutating the SDK body', async () => {
  type HookBody = {
    input: [{ role: string; content: string }, ...unknown[]]
    metadata?: Record<string, unknown>
  }
  let sdkBody: HookBody | undefined
  const body = await httpBody({
    sessionId,
    async onPayload(raw) {
      await Promise.resolve()
      sdkBody = raw as HookBody
      expect(sdkBody).not.toHaveProperty('instructions')
      expect(sdkBody.input[0]).toEqual({
        role: 'developer',
        content: systemPrompt,
      })
      sdkBody.input[0].content = 'Edited prompt.'
      sdkBody.metadata = { caller: 'in-place' }
    },
  })
  expect(body).not.toHaveProperty('instructions')
  expect(body.metadata).toEqual({ caller: 'in-place' })
  expect(body.input).toEqual([
    developerMessage(
      'Edited prompt.',
      'msg_b2c7bd31-aeb8-5ffc-93d2-37be42031b32',
    ),
    {
      role: 'user',
      content: [{ type: 'input_text', text: firstUser.content }],
    },
  ])
  expect(sdkBody?.input).toEqual([
    { role: 'developer', content: 'Edited prompt.' },
    userItem(firstUser.content),
  ])
})

test('Pi HTTP gives explicit instructions precedence over the bare SDK prompt', async () => {
  const body = await httpBody({
    onPayload(raw) {
      return { ...(raw as object), instructions: 'Explicit base prompt.' }
    },
  })
  expect(body).not.toHaveProperty('instructions')
  expect(body.input).toEqual([
    developerMessage('Explicit base prompt.'),
    { role: 'developer', content: systemPrompt },
    userItem(firstUser.content),
  ])
})

function spyOnRawCodexFrames() {
  const frames: string[] = []
  const rawSend = RawWebSocket.prototype.send
  const seam = spyOn(RawWebSocket.prototype, 'send').mockImplementation(
    function (this: RawWebSocket, data: string) {
      expect(globalThis.WebSocket.name).toBe('PiRawCodexWebSocket')
      expect(this).toBeInstanceOf(globalThis.WebSocket)
      frames.push(data)
      rawSend.call(this, data)
    },
  )
  return { frames, restore: () => seam.mockRestore() }
}

async function captureWebSocketFrames(
  run: (url: string) => Promise<void>,
  events: (turn: number) => unknown[] | undefined = responseEvents,
  http?: (request: Request) => Response,
) {
  const frames: Record<string, unknown>[] = []
  const wireFrames: string[] = []
  const upgrades: Headers[] = []
  const upgradeUrls: string[] = []
  let connections = 0
  const seam = spyOnRawCodexFrames()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      const headers = new Headers(request.headers)
      const url = request.url
      if (server.upgrade(request)) {
        upgrades.push(headers)
        upgradeUrls.push(url)
        return
      }
      return http?.(request) ?? new Response(null, { status: 400 })
    },
    websocket: {
      open() {
        connections++
      },
      message(socket, frame) {
        wireFrames.push(frame.toString())
        frames.push(JSON.parse(frame.toString()))
        const reply = events(frames.length)
        for (const event of reply ?? []) socket.send(JSON.stringify(event))
      },
    },
  })
  try {
    await run(server.url.href)
    expect(wireFrames).toEqual(seam.frames)
    return { frames, connections, upgrades, upgradeUrls }
  } finally {
    seam.restore()
    await server.stop(true)
  }
}

function applicationUpgradeHeaders(upgrade: Headers) {
  const application = new Headers(upgrade)
  for (const name of [
    'connection',
    'host',
    'upgrade',
    'sec-websocket-key',
    'sec-websocket-version',
  ])
    application.delete(name)
  return normalizeUserAgent(application)
}

test('Pi Diagnostics applies log level and redacted HTTP and WebSocket dumps live', async () => {
  const settingsEnv = 'PI_OPENAI_AUTH_SETTINGS_FILE'
  const previous = process.env[settingsEnv]
  const dumpDir = join(dir, 'dumps')
  const file = writeSettings({
    request_dumps: true,
    dump_dir: { pi: dumpDir },
    dump_max_bytes: { pi: 65_536 },
    log_level: { pi: 'error' },
  })
  const paths = {
    configPath: join(dir, 'openai-auth.json'),
    statePath: join(dir, 'openai-auth-state.json'),
  }
  const bearer = 'not-a-real-opaque-bearer-1234'
  const jwt = chatgptAccessToken('another-identity')
  const accountId = 'payload-test-account'
  const secretText = `public marker Bearer ${bearer} JWT ${jwt} account ${accountId} token ${apiKey}`
  const request: Context = {
    messages: [{ role: 'user', content: secretText, timestamp: 1 }],
  }
  const artifacts = () => (existsSync(dumpDir) ? readdirSync(dumpDir) : [])
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(10)
  }
  process.env[settingsEnv] = file
  try {
    const startup = await preparePiSettingsStartup({ paths })
    const snapshot = startup.snapshot!
    expect(snapshot.get('request_dumps')).toBe(false)
    snapshots.push(snapshot)
    await restartRuntime(snapshot)
    const log = createLogger('test-diagnostics')
    const logPath = join(dir, 'pi-openai-auth.log')
    log.warn('below configured level')
    log.error('at configured level', {
      authorization: `Bearer ${bearer}`,
      jwt,
      chatgptAccountId: accountId,
    })
    await flushForTest()
    expect(existsSync(logPath)).toBe(true)
    const beforeEdit = readFileSync(logPath, 'utf8')
    expect(beforeEdit).toContain('at configured level')
    expect(beforeEdit).not.toContain('below configured level')

    await httpRequest({ sessionId }, model, request)
    expect(artifacts()).toEqual([])
    const menu = createPiMenu(runtime.commandSupport(), {
      settingsStartup: startup,
    })
    const edit = (actionId: string, values: Record<string, string | boolean>) =>
      menu.apply(
        { command: 'openai', sectionId: 'diagnostics', actionId, values },
        { notify() {} },
      )
    expect(await edit('logging', { level: 'debug' })).toMatchObject({
      ok: true,
    })
    expect(snapshot.get('log_level')).toBe('debug')
    expect(await edit('dump', { enabled: true })).toMatchObject({ ok: true })
    log.debug('after Diagnostics change')
    const http = await httpRequest({ sessionId }, model, request)
    expect(http.json).toContain(secretText)
    const wsSession = `${sessionId}-diagnostics`
    try {
      const { frames } = await captureWebSocketFrames(async (baseUrl) => {
        const result = await runtime
          .stream({ ...model, baseUrl }, request, {
            ...cachedWebSocketOptions(),
            sessionId: wsSession,
          })
          .result()
        expect(result.responseId).toBe('resp_1')
      })
      expect(JSON.stringify(frames[0])).toContain(secretText)
    } finally {
      closeOpenAICodexWebSocketSessions(wsSession)
    }

    await until(() => artifacts().length === 6)
    const files = artifacts()
    expect(files.filter((name) => name.endsWith('.body.json'))).toHaveLength(2)
    for (const transport of ['http', 'websocket']) {
      const name = files.find(
        (name) =>
          name.includes(`-${transport}-`) && name.endsWith('.body.json'),
      )!
      expect(
        JSON.stringify(JSON.parse(readFileSync(join(dumpDir, name), 'utf8'))),
      ).toContain('public marker')
    }
    await flushForTest()
    const logs = readFileSync(logPath, 'utf8')
    expect(logs).toContain('after Diagnostics change')
    const dumped = files
      .map((name) => readFileSync(join(dumpDir, name), 'utf8'))
      .join('\n')
    for (const secret of [bearer, jwt, accountId, apiKey]) {
      expect(logs).not.toContain(secret)
      expect(dumped).not.toContain(secret)
    }

    // Retention protects the current dump but discards old groups over the cap.
    const old = new Date(Date.now() - 86_400_000)
    for (const name of files) utimesSync(join(dumpDir, name), old, old)
    const handle = openSettings(openaiSettings, {
      file,
      log,
      separateInstall: false,
    })
    await handle.update(
      [{ setting: 'dump_max_bytes', value: 4096, level: 'pi' }],
      { host: 'pi' },
    )
    await snapshot.refresh()
    await httpRequest({ sessionId })
    await until(
      () =>
        artifacts().length === 3 &&
        files.every((name) => !artifacts().includes(name)),
    )
    expect(artifacts()).toHaveLength(3)
    expect(artifacts().some((name) => files.includes(name))).toBe(false)
    expect(await edit('dump', { enabled: false })).toMatchObject({ ok: true })
    await httpRequest({ sessionId })
    expect(artifacts()).toHaveLength(3)
  } finally {
    if (previous === undefined) delete process.env[settingsEnv]
    else process.env[settingsEnv] = previous
    resetLoggerForTest()
  }
})

function frameMetadata(frame: Record<string, unknown> | undefined) {
  return frame?.client_metadata as Record<string, string> | undefined
}

test('Pi uses the startup Codex endpoint for HTTP and WebSocket until restart, with env taking precedence', async () => {
  const httpUrls: string[] = []
  const { upgrades, upgradeUrls, frames } = await captureWebSocketFrames(
    async (baseUrl) => {
      const initial = `${baseUrl}configured/responses`
      const updated = `${baseUrl}updated/responses?relay=pi`
      const override = `${baseUrl}override/responses`
      const snapshot = await openPiSettings({
        codex_api_endpoint: {
          default: 'https://opencode.invalid',
          pi: initial,
        },
      })
      await restartRuntime(snapshot)
      const fetch = mockFetch(async (input, init) => {
        // A broken rewrite must not send the fixture token to ChatGPT.
        if (typeof input !== 'string' || !input.startsWith(baseUrl))
          return new Response(null, { status: 400 })
        return globalThis.fetch(input, init)
      })
      const history = [...context.messages]
      const sendBoth = async (expected: string, turn: number) => {
        const http = await runtime
          .stream(model, context, { apiKey, transport: 'sse', fetch })
          .result()
        expect(httpUrls.at(-1)).toBe(expected)
        expect(http.responseId).toBe(`resp_${turn + 10}`)
        const ws = await runtime
          .stream(
            model,
            { systemPrompt, messages: [...history] },
            {
              apiKey,
              sessionId,
              transport: 'auto',
              fetch,
            },
          )
          .result()
        expect(ws.responseId).toBe(`resp_${turn}`)
        history.push(ws, { ...secondUser, content: `Turn ${turn + 1}` })
      }

      await sendBoth(initial, 1)
      writeSettings({ codex_api_endpoint: { pi: updated } })
      await snapshot.refresh()
      expect(snapshot.get('codex_api_endpoint')).toBe(updated)
      await sendBoth(initial, 2)

      await restartRuntime(snapshot)
      await sendBoth(updated, 3)
      process.env[endpointEnv] = ` ${override} `
      await restartRuntime(snapshot)
      await sendBoth(override, 4)
    },
    responseEvents,
    (request) => {
      httpUrls.push(request.url)
      return sseResponse(httpUrls.length + 10)
    },
  )
  expect(httpUrls).toHaveLength(4)
  expect(
    upgradeUrls.map((url) => {
      const { pathname, search } = new URL(url)
      return pathname + search
    }),
  ).toEqual([
    '/configured/responses',
    '/updated/responses?relay=pi',
    '/override/responses',
  ])
  expect(upgrades.map((headers) => headers.get('authorization'))).toEqual(
    Array(3).fill(`Bearer ${apiKey}`),
  )
  expect(frames.map((frame) => frame.previous_response_id)).toEqual([
    undefined,
    'resp_1',
    undefined,
    undefined,
  ])
})

function transformedResponseEvents(turn: number, modelId = model.id) {
  return responseEvents(turn).map((event) =>
    event.type === 'response.completed'
      ? {
          ...event,
          response: {
            ...event.response,
            model: modelId,
            input_transformations: [
              {
                action: 'removed',
                type: 'reasoning',
                reason: 'prefix_mismatch',
                id: 'private-reasoning-id',
              },
            ],
          },
        }
      : event,
  )
}

test('Pi logs Codex transformed input items on HTTP and WebSocket completion', async () => {
  const file = join(dir, 'pi.log')
  initLogger({ file, level: 'info' })
  try {
    const http = await runtime
      .stream(model, context, {
        apiKey,
        transport: 'sse',
        fetch: mockFetch(async () =>
          sseResponse(1, transformedResponseEvents(1)),
        ),
      })
      .result()
    expect(http.responseId).toBe('resp_1')
    await captureWebSocketFrames(async (baseUrl) => {
      const ws = await runtime
        .stream({ ...model, baseUrl }, context, cachedWebSocketOptions())
        .result()
      expect(ws.responseId).toBe('resp_1')
    }, transformedResponseEvents)

    await flushForTest()
    const logFile = Bun.file(file)
    const log = (await logFile.exists()) ? await logFile.text() : ''
    const message = 'Codex transformed input items '
    const records = log
      .split('\n')
      .filter((line) => line.includes(message))
      .map((line) =>
        JSON.parse(line.slice(line.indexOf(message) + message.length)),
      )
    expect(records).toEqual(
      ['http', 'websocket'].map((transport) => ({
        model: model.id,
        count: 1,
        items: { 'removed:reasoning': 1 },
        reasons: { prefix_mismatch: 1 },
        transport,
        host: 'pi',
      })),
    )
    expect(log).not.toContain('private-reasoning-id')
  } finally {
    resetLoggerForTest()
  }
})

test.each(['sse', 'websocket-cached'] as const)(
  'Pi drops its warm target on a transformed %s foreground response and re-arms on a clean reply',
  async (transport) => {
    await restartRuntime(
      await openPiSettings({ cache_keep_enabled: { pi: true } }),
    )
    const id = `${sessionId}-transformed-${transport}`
    // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private cacheKeep member, which dot access cannot name
    const manager = runtime['cacheKeep'].manager
    const events = (turn: number) =>
      turn === 2
        ? transformedResponseEvents(turn, effortModel.id)
        : responseEvents(turn)
    const run = async (baseUrl?: string) => {
      let turn = 0
      const model = baseUrl ? { ...effortModel, baseUrl } : effortModel
      const options: SimpleStreamOptions = {
        ...cachedWebSocketOptions(),
        transport,
        sessionId: id,
        ...(transport === 'sse' && {
          fetch: mockFetch(async () => sseResponse(++turn, events(turn))),
        }),
      }
      const first = await (async () => {
        const track = spyOn(manager, 'track')
        try {
          const result = await runtime.stream(model, context, options).result()
          expect(track.mock.calls[0]?.[0]).toMatchObject({
            bodyText: expect.any(String),
            meta: { modelHint: model.id },
          })
          return result
        } finally {
          track.mockRestore()
        }
      })()
      expect(first.responseId).toBe('resp_1')
      expect(manager.status().tracked).toBe(1)
      const secondContext = {
        systemPrompt,
        messages: [firstUser, first, secondUser],
      }
      const second = await runtime
        .stream(model, secondContext, options)
        .result()
      expect(second.responseId).toBe('resp_2')
      expect(manager.status().tracked).toBe(0)
      now += 29 * 60_000
      await manager.tick()
      expect(warmRequests).toHaveLength(0)
      const third = await runtime
        .stream(
          model,
          {
            systemPrompt,
            messages: [...secondContext.messages, second, thirdUser],
          },
          options,
        )
        .result()
      expect(third.responseId).toBe('resp_3')
      await tickAtWarmLead(id)
      expect(warmRequests).toHaveLength(1)
    }
    if (transport === 'sse') await run()
    else {
      try {
        const { frames } = await captureWebSocketFrames(run, events)
        expect(frames.map((frame) => frame.previous_response_id)).toEqual([
          undefined,
          'resp_1',
          'resp_2',
        ])
      } finally {
        closeOpenAICodexWebSocketSessions(id)
      }
    }
  },
)

test('Pi sends helper WebSocket frames without cache or turn metadata', async () => {
  const { frames, upgrades } = await captureWebSocketFrames(async (baseUrl) => {
    const result = await runtime
      .stream(
        { ...model, baseUrl },
        { ...context, tools: [readTool] },
        {
          ...cachedWebSocketOptions(),
          cacheRetention: 'none',
        },
      )
      .result()
    expect(result.responseId).toBe('resp_1')
  })
  expect(upgrades.map(applicationUpgradeHeaders)).toEqual([
    {
      ...clientAndAccountHeaders,
      'openai-beta': 'responses_websockets=2026-02-06',
    },
  ])
  expect(frames).toHaveLength(1)
  expect(frames[0]).not.toHaveProperty('prompt_cache_key')
  expect(frames[0]).not.toHaveProperty('client_metadata')
  expect(frames[0]).not.toHaveProperty('instructions')
  expect(frames[0]?.input).toEqual([
    developerMessage(systemPrompt),
    userItem('Name a colour.'),
  ])
  expect(frames[0]?.tools).toEqual([expectedReadTool])
})

test('Pi keeps the turn when a standard chained WebSocket send falls back to Lite HTTP', async () => {
  await restartRuntime(await openPiSettings({ responses_lite: { pi: true } }))
  const fallbackSession = 'pi-codex-fallback-wire'
  const http: { headers: Headers; body: Record<string, unknown> }[] = []
  const { frames, connections, upgrades } = await captureWebSocketFrames(
    async (baseUrl) => {
      const socketModel = { ...effortModel, baseUrl }
      const options: SimpleStreamOptions = {
        apiKey,
        transport: 'auto',
        sessionId: fallbackSession,
        // The server withholds all events for the delta, so pi-ai uses SSE.
        timeoutMs: 500,
        fetch: mockFetch(async (_input, init) => {
          http.push({
            headers: new Headers(init?.headers),
            body: JSON.parse(await new Response(init?.body).text()),
          })
          return sseResponse(2)
        }),
      }
      const first = await runtime.stream(socketModel, context, options).result()
      expect(first.responseId).toBe('resp_1')
      const second = await runtime
        .stream(
          socketModel,
          {
            systemPrompt,
            messages: [firstUser, first, secondUser],
          },
          options,
        )
        .result()
      expect(second.responseId).toBe('resp_2')
    },
    (turn) => (turn === 1 ? responseEvents(1) : undefined),
  )

  expect(connections).toBe(1)
  expect(upgrades[0]?.has(liteHeader)).toBe(false)
  expect(frames).toHaveLength(2)
  for (const frame of frames) {
    expect(frame.parallel_tool_calls).toBe(true)
    expect(frame.reasoning).not.toHaveProperty('context')
  }
  const delta = frames[1]
  expect(delta?.previous_response_id).toBe('resp_1')
  expect(delta?.input).toEqual([userItem('Name another.')])
  expect(http).toHaveLength(1)
  const fallback = http[0]
  expect(fallback?.headers.get(liteHeader)).toBe('true')
  expect(fallback?.body.parallel_tool_calls).toBe(false)
  expect(fallback?.body).not.toHaveProperty('previous_response_id')
  expect(fallback?.body.prompt_cache_key).toBe(fallbackSession)
  const fullInput = fallback?.body.input as Record<string, unknown>[]
  expect(fullInput[0]).toEqual({
    type: 'additional_tools',
    role: 'developer',
    tools: [],
  })
  expect(fullInput.map((item) => item.role)).toEqual([
    'developer',
    'developer',
    'user',
    'assistant',
    'user',
  ])
  expect(fullInput.at(-1)).toEqual(userItem('Name another.'))
  const turn = frameMetadata(delta)?.['x-codex-turn-metadata']
  expect(JSON.parse(turn ?? 'null')?.turn_id).toBe(
    '00000000-0000-7000-8000-000000000002',
  )
  expect(fallback?.headers.get('x-codex-turn-metadata')).toBe(turn)
})

test('Pi does not complete a newer turn when a superseded attempt succeeds late', async () => {
  const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const releaseOlder = Promise.withResolvers<void>()
  const rejectNewer = Promise.withResolvers<void>()
  const sentTurns: unknown[] = []
  const options: SimpleStreamOptions = {
    apiKey,
    sessionId: 'pi-codex-overlapping-attempts',
    transport: 'sse',
    maxRetries: 0,
    fetch: mockFetch(async (_input, init) => {
      const i = sentTurns.length
      const turn = new Headers(init?.headers).get('x-codex-turn-metadata')
      sentTurns.push(JSON.parse(turn ?? 'null')?.turn_id)
      entered[i]?.resolve()
      if (i === 0) await releaseOlder.promise
      if (i === 1) {
        await rejectNewer.promise
        return new Response('{"error":{"message":"Rejected fixture send"}}', {
          status: 400,
        })
      }
      return sseResponse(i + 1)
    }),
  }
  const nextContext = { systemPrompt, messages: [firstUser, secondUser] }
  try {
    const older = runtime.stream(model, context, options)
    await entered[0]?.promise
    const newer = runtime.stream(model, nextContext, options)
    await entered[1]?.promise
    releaseOlder.resolve()
    expect((await older.result()).responseId).toBe('resp_1')
    rejectNewer.resolve()
    expect((await newer.result()).stopReason).toBe('error')
    expect(
      (await runtime.stream(model, nextContext, options).result()).responseId,
    ).toBe('resp_3')
    const secondTurnID = '00000000-0000-7000-8000-000000000002'
    expect(sentTurns).toEqual([firstTurnID, secondTurnID, secondTurnID])
  } finally {
    releaseOlder.resolve()
    rejectNewer.resolve()
  }
})

test('Codex cached WebSocket sends the developer message once and only new input on turn two', async () => {
  const followup = { ...secondUser, content: 'Name another. '.repeat(64) }
  const { frames, connections } = await captureWebSocketFrames(
    async (baseUrl) => {
      // Leave little enough room that the added input reduces the SDK limit.
      const socketModel = { ...model, baseUrl, contextWindow: 6_000 }
      const options: SimpleStreamOptions = {
        apiKey,
        transport: 'websocket-cached',
        sessionId,
        fetch: mockFetch(async () => {
          throw new Error('Expected to send over the WebSocket')
        }),
      }
      const first = await runtime.stream(socketModel, context, options).result()
      expect(first.errorMessage).toBeUndefined()
      expect(first.responseId).toBe('resp_1')
      const second = await runtime
        .stream(
          socketModel,
          {
            systemPrompt,
            messages: [firstUser, first, followup],
          },
          options,
        )
        .result()
      expect(second.errorMessage).toBeUndefined()
      expect(second.responseId).toBe('resp_2')
    },
  )

  expect(connections).toBe(1)
  expect(frames).toHaveLength(2)
  const [full, delta] = frames
  expect(sdkOutputLimits).toHaveLength(2)
  expect(sdkOutputLimits[0]).toBeGreaterThan(sdkOutputLimits[1] as number)
  expect(delta?.previous_response_id).toBe('resp_1')
  expect(full).not.toHaveProperty('max_output_tokens')
  expect(delta).not.toHaveProperty('max_output_tokens')
  expect(full?.type).toBe('response.create')
  expect(full?.prompt_cache_key).toBe(sessionId)
  expect(full).not.toHaveProperty('instructions')
  expect(full).not.toHaveProperty('previous_response_id')
  expect(full?.input).toEqual([
    developerMessage(systemPrompt, systemId),
    {
      role: 'user',
      content: [{ type: 'input_text', text: firstUser.content }],
    },
  ])
  expect(delta?.type).toBe('response.create')
  expect(delta?.prompt_cache_key).toBe(sessionId)
  expect(delta).not.toHaveProperty('instructions')
  expect(delta?.input).toEqual([
    {
      role: 'user',
      content: [{ type: 'input_text', text: followup.content }],
    },
  ])
})

test('Pi keeps gpt-6.2-sol WebSocket turns chained after injecting an effort update', async () => {
  const payloads: unknown[][] = []
  const { frames, connections } = await captureWebSocketFrames(
    async (baseUrl) => {
      const socketModel = { ...effortModel, baseUrl }
      const options: SimpleStreamOptions = {
        apiKey,
        transport: 'websocket-cached',
        sessionId,
        fetch: mockFetch(async () => {
          throw new Error('Expected to send over the WebSocket')
        }),
        onPayload(raw) {
          payloads.push((raw as { input: unknown[] }).input)
        },
      }
      const messages = [firstUser, secondUser, thirdUser]
      const history: Context['messages'] = []
      for (const [i, message] of messages.entries()) {
        history.push(message)
        const result = await runtime
          .stream(
            socketModel,
            { systemPrompt, messages: [...history] },
            {
              ...options,
              reasoning: i === 0 ? 'low' : 'high',
            },
          )
          .result()
        expect(result.errorMessage).toBeUndefined()
        expect(result.responseId).toBe(`resp_${i + 1}`)
        history.push(result)
      }
    },
  )

  expect(connections).toBe(1)
  expect(frames.map((frame) => frame.previous_response_id)).toEqual([
    undefined,
    'resp_1',
    'resp_2',
  ])
  expect(frames.map((frame) => frame.reasoning)).toEqual(
    Array(3).fill({ effort: 'low', summary: 'auto' }),
  )
  expect(frames.map((frame) => frame.input)).toEqual([
    [developerMessage(systemPrompt, systemId), userItem(firstUser.content)],
    [effortUpdate('high'), userItem(secondUser.content)],
    [userItem(thirdUser.content)],
  ])
  expect(payloads.map((input) => input.length)).toEqual([2, 4, 6])
})

test('Pi keeps Lite warm at the configured HTTP endpoint with a fresh same-account bearer', async () => {
  const endpoint = 'https://pi-custom.invalid/own/responses'
  await restartRuntime(
    await openPiSettings({
      cache_keep_enabled: { pi: true },
      codex_api_endpoint: { pi: endpoint },
      responses_lite: { pi: true },
    }),
  )
  const rotated = chatgptAccessToken('payload-test-account', 'fresh')
  runtime.resolveMainToken = async () => rotated
  const foreground = await httpRequest(
    {
      sessionId,
      onPayload: (body) => ({
        ...(body as object),
        store: true,
        max_output_tokens: 19,
        max_completion_tokens: 29,
        max_tokens: 39,
      }),
    },
    effortModel,
  )
  expect(foreground.headers.get(liteHeader)).toBe('true')
  expect(JSON.parse(foreground.json).max_output_tokens).toBe(19)
  // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private cacheKeep member, which dot access cannot name
  await runtime['cacheKeep'].manager.tick()
  expect(warmRequests).toHaveLength(0)
  await tickAtWarmLead()
  // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private cacheKeep member, which dot access cannot name
  await runtime['cacheKeep'].manager.tick()
  expect(warmRequests).toHaveLength(1)
  const warm = warmRequests[0]!
  expect(warm.url).toBe(endpoint)
  expect(warm.body).toBe(buildKeepwarmBody(foreground.json))
  expect(JSON.parse(warm.body)).toHaveProperty('store', false)
  for (const cap of [
    'max_output_tokens',
    'max_completion_tokens',
    'max_tokens',
  ])
    expect(JSON.parse(warm.body)).not.toHaveProperty(cap)
  expect(warm.headers.get(liteHeader)).toBe('true')
  expect(warm.headers.get('authorization')).toBe(`Bearer ${rotated}`)
  expect(warm.headers.get('chatgpt-account-id')).toBe('payload-test-account')
  expect(warm.headers.get('originator')).toBe(
    foreground.headers.get('originator'),
  )
})

test('Pi chains hosted WebSocket turns with the run cap but omits it from HTTP warming', async () => {
  await restartRuntime(
    await openPiSettings({
      cache_keep_enabled: { pi: true },
      responses_lite: { pi: true },
    }),
  )
  await useThalamusVault()
  setRunOutputCap(() => 300)
  const { frames, connections } = await captureWebSocketFrames(
    async (baseUrl) => {
      const socketModel = { ...model, baseUrl }
      const options = cachedWebSocketOptions()
      const first = await runtime.stream(socketModel, context, options).result()
      const secondContext = {
        systemPrompt,
        messages: [firstUser, first, secondUser],
      }
      const second = await runtime
        .stream(socketModel, secondContext, options)
        .result()
      expect(second.responseId).toBe('resp_2')
      await tickAtWarmLead()
      expect(warmRequests).toHaveLength(1)
      const warm = warmRequests[0]!
      expect(warm.url).toBe(`${baseUrl}codex/responses`)
      expect(warm.headers.get(liteHeader)).toBeNull()
      expect(warm.headers.get('sec-websocket-key')).toBeNull()
      const body = JSON.parse(warm.body)
      expect(body).not.toHaveProperty('type')
      expect(body).not.toHaveProperty('previous_response_id')
      expect(body).not.toHaveProperty('max_output_tokens')
      expect(Object.keys(body.client_metadata)).toEqual([
        'x-codex-installation-id',
        'x-codex-window-id',
      ])
      expect(body.input).toEqual([
        developerMessage(systemPrompt, systemId),
        userItem(firstUser.content),
        expect.objectContaining({ role: 'assistant' }),
        userItem(secondUser.content),
      ])
      const third = await runtime
        .stream(
          socketModel,
          {
            systemPrompt,
            messages: [...secondContext.messages, second, thirdUser],
          },
          options,
        )
        .result()
      expect(third.responseId).toBe('resp_3')
    },
  )
  expect(connections).toBe(1)
  expect(frames.map((frame) => frame.max_output_tokens)).toEqual([
    300, 300, 300,
  ])
  expect(frames.map((frame) => frame.previous_response_id)).toEqual([
    undefined,
    'resp_1',
    'resp_2',
  ])
  closeOpenAICodexWebSocketSessions(sessionId)
})

test('Pi keeps its clean capture when helper, rejected, aborted and superseded sends finish', async () => {
  await restartRuntime(
    await openPiSettings({ cache_keep_enabled: { pi: true } }),
  )
  const foreground = await httpRequest({ sessionId })
  const otherContext = { systemPrompt, messages: [secondUser] }
  await httpRequest({ sessionId, cacheRetention: 'none' }, model, otherContext)

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const options: SimpleStreamOptions = {
    apiKey,
    sessionId,
    transport: 'sse',
    maxRetries: 0,
  }
  const old = runtime.stream(model, otherContext, {
    ...options,
    fetch: mockFetch(async () => {
      entered.resolve()
      await release.promise
      return sseResponse(3)
    }),
  })
  try {
    await entered.promise
    const refused = await runtime
      .stream(model, otherContext, {
        ...options,
        fetch: mockFetch(
          async () =>
            new Response('{"error":{"message":"Rejected"}}', { status: 400 }),
        ),
      })
      .result()
    expect(refused.stopReason).toBe('error')
  } finally {
    release.resolve()
  }
  expect((await old.result()).responseId).toBe('resp_3')

  const controller = new AbortController()
  const aborted = runtime.stream(model, otherContext, {
    ...options,
    signal: controller.signal,
    fetch: mockFetch(async () => {
      controller.abort()
      return sseResponse(4)
    }),
  })
  for await (const _event of aborted) {
  }
  expect(controller.signal.aborted).toBe(true)
  await tickAtWarmLead()
  expect(warmRequests.map(({ body }) => body)).toEqual([
    buildKeepwarmBody(foreground.json),
  ])
})

test.each(['tool_waits', 'no wait', 'auto'] as const)(
  'Pi cache plan %s warms and stops only as requested by the routing handle',
  async (scenario) => {
    const key = Symbol.for('cortexkit.routing')
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    const stops: unknown[] = []
    const reads: string[] = []
    let wait = scenario === 'tool_waits' ? { since: now } : null
    Reflect.set(globalThis, key, (id: string) => ({
      cache: () => ({ keep_warm: scenario === 'auto' ? 'auto' : 'tool_waits' }),
      tool_wait: () => {
        reads.push(id)
        return wait
      },
      report(value: { kind: string }) {
        if (value.kind === 'cache_warm_stopped') stops.push([id, value])
      },
    }))
    try {
      const foreground = await httpRequest({ sessionId })
      // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private cacheKeep member, which dot access cannot name
      const manager = runtime['cacheKeep'].manager
      const tickDue = async () => {
        const [target] = manager.status().targets
        expect(target?.sessionKey).toBe(sessionId)
        now = target!.cacheExpiresAt - 30_000
        await manager.tick()
      }
      if (scenario === 'tool_waits') {
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const primary = runtime.stream(model, context, {
          apiKey,
          sessionId,
          transport: 'sse',
          maxRetries: 0,
          fetch: mockFetch(async () => {
            entered.resolve()
            await release.promise
            return new Response('refused', { status: 400 })
          }),
        })
        try {
          await entered.promise
          await tickDue()
          expect(reads).toEqual([])
          expect(warmRequests).toEqual([])
          expect(stops).toEqual([])
        } finally {
          release.resolve()
          await primary.result()
        }
      }

      await tickDue()
      expect(warmRequests.map(({ body }) => body)).toEqual(
        scenario === 'no wait' ? [] : [buildKeepwarmBody(foreground.json)],
      )
      expect(stops).toEqual([])
      if (scenario === 'no wait') expect(manager.status().tracked).toBe(0)
      if (scenario === 'tool_waits') {
        expect(reads).toContain(sessionId)
        wait = null
        await tickDue()
        expect(manager.status().tracked).toBe(0)
        expect(warmRequests).toHaveLength(1)
        expect(stops).toEqual([
          [
            sessionId,
            { kind: 'cache_warm_stopped', at: now, reason: 'run-ended' },
          ],
        ])
      }
      if (scenario === 'auto') expect(reads).toEqual([])
      else expect([...new Set(reads)]).toEqual([sessionId])
    } finally {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  },
)

test.each(['account', 'identity', 'identity before first warm'])(
  'Pi drops a changed %s without sending',
  async (changed) => {
    const key = Symbol.for('cortexkit.routing')
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    const cacheReports: Record<string, unknown>[] = []
    Reflect.set(globalThis, key, (id: string) => ({
      report(payload: Record<string, unknown>) {
        if (id === sessionId) cacheReports.push(payload)
      },
    }))
    try {
      await restartRuntime(
        await openPiSettings({ cache_keep_enabled: { pi: true } }),
      )
      await httpRequest({ sessionId })
      const warmed = changed !== 'identity before first warm'
      if (warmed) await tickAtWarmLead()
      if (changed === 'account') setPiStickyRouting(sessionId, 'another-route')
      else
        runtime.resolveMainToken = async () =>
          chatgptAccessToken('another-login')
      await tickAtWarmLead()
      expect(warmRequests).toHaveLength(warmed ? 1 : 0)
      // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private cacheKeep member, which dot access cannot name
      expect(runtime['cacheKeep'].manager.status().tracked).toBe(0)
      expect(
        cacheReports.filter(
          (report) => report.kind === 'cache_touch' && report.source === 'warm',
        ),
      ).toHaveLength(warmed ? 1 : 0)
      expect(
        cacheReports.filter((report) => report.kind === 'cache_warm_stopped'),
      ).toHaveLength(warmed ? 1 : 0)
    } finally {
      clearPiStickyRouting(sessionId)
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  },
)

function cachedWebSocketOptions(): SimpleStreamOptions {
  return {
    apiKey,
    transport: 'websocket-cached',
    sessionId,
    fetch: mockFetch(async () => {
      throw new Error('Expected to send over the WebSocket')
    }),
  }
}

const readTool = {
  name: 'read',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}

test('Pi chains GPT-6.2 after a completed call and restores statuses on full WebSocket sends', async () => {
  const toolOutput = (id: string): Context['messages'][number] => ({
    role: 'toolResult',
    toolCallId: id,
    toolName: 'read',
    content: [{ type: 'text', text: 'Read result.' }],
    isError: false,
    timestamp: 3,
  })
  const { frames, connections, upgrades } = await captureWebSocketFrames(
    async (baseUrl) => {
      const socketModel = { ...effortModel, baseUrl }
      const seed: Context['messages'][number] = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: socketModel.id,
        content: [
          {
            type: 'toolCall',
            id: 'call_seed|fc_seed',
            name: 'read',
            arguments: { path: 'seed' },
          },
          {
            type: 'toolCall',
            id: 'call_explicit|fc_explicit',
            name: 'read',
            arguments: { path: 'explicit' },
          },
        ],
        stopReason: 'toolUse',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { ...model.cost, total: 0 },
        },
        timestamp: 2,
      }
      const history: Context['messages'] = [
        firstUser,
        seed,
        toolOutput('call_seed|fc_seed'),
        toolOutput('call_explicit|fc_explicit'),
      ]
      const options: SimpleStreamOptions = {
        ...cachedWebSocketOptions(),
        onPayload(raw) {
          const body = raw as { input: Record<string, unknown>[] }
          const seed = body.input.find((item) => item.id === 'fc_seed')
          const explicit = body.input.find((item) => item.id === 'fc_explicit')
          if (!seed || !explicit) throw new Error('Missing replayed tool call')
          // pi-ai now sends completed by default; still exercise wire repair.
          delete seed.status
          explicit.status = 'incomplete'
        },
      }
      const send = () =>
        runtime
          .stream(
            socketModel,
            {
              systemPrompt,
              messages: [...history],
              tools: [readTool],
            },
            options,
          )
          .result()

      const first = await send()
      expect(first.stopReason).toBe('toolUse')
      expect(first.content).toEqual([
        {
          type: 'toolCall',
          id: 'call_1|fc_1',
          name: 'read',
          arguments: { path: 'README.md' },
        },
      ])
      history.push(first, toolOutput('call_1|fc_1'))
      const second = await send()
      expect(second.responseId).toBe('resp_2')
      history.push(second, thirdUser)
      const third = await send()
      expect(third.responseId).toBe('resp_3')
      closeOpenAICodexWebSocketSessions(sessionId)
      const resend = await send()
      expect(resend.responseId).toBe('resp_4')
    },
    (turn) => responseEvents(turn, turn === 1),
  )
  expect(connections).toBe(2)
  expect(frames.map((frame) => frame.previous_response_id)).toEqual([
    undefined,
    'resp_1',
    'resp_2',
    undefined,
  ])
  const upgrade = {
    ...clientAndAccountHeaders,
    'openai-beta': 'responses_websockets=2026-02-06',
    ...primaryIdentityHeaders,
  }
  expect(upgrades.map(applicationUpgradeHeaders)).toEqual([upgrade, upgrade])
  expect(frames.slice(0, 3).map(frameMetadata)).toEqual(
    [firstTurnID, firstTurnID, '00000000-0000-7000-8000-000000000002'].map(
      (id) => ({
        'x-codex-installation-id': '00000000-0000-4000-8000-000000000100',
        'x-codex-window-id': 'pi-codex-payload-session:0',
        'x-codex-turn-metadata': JSON.stringify(expectedTurn(id)),
        'x-codex-ws-stream-request-start-ms': '1800000000000',
      }),
    ),
  )
  for (const frame of frames) expect(frame).not.toHaveProperty('instructions')
  const [full, toolDelta, userDelta, resend] = frames.map(
    (frame) => frame.input as Record<string, unknown>[],
  )
  expect(toolDelta).toEqual([
    { type: 'function_call_output', call_id: 'call_1', output: 'Read result.' },
  ])
  expect(userDelta).toEqual([userItem(thirdUser.content)])
  for (const input of [full!, resend!]) {
    expect(input[0]).toEqual(developerMessage(systemPrompt, systemId))
    expect(input.filter((item) => item.role === 'developer')).toEqual([
      developerMessage(systemPrompt, systemId),
    ])
  }
  const callStatuses = (input: Record<string, unknown>[]) =>
    input
      .filter((item) => item.type === 'function_call')
      .map(({ id, status }) => [id, status])
  expect(callStatuses(full!)).toEqual([
    ['fc_seed', 'completed'],
    ['fc_explicit', 'incomplete'],
  ])
  expect(callStatuses(resend!)).toEqual([
    ['fc_seed', 'completed'],
    ['fc_explicit', 'incomplete'],
    ['fc_1', 'completed'],
  ])
})

test.each(['prefix', 'tools', 'instructions'] as const)(
  'Pi sends the full WebSocket request if %s changed',
  async (change) => {
    const { frames, connections } = await captureWebSocketFrames(
      async (baseUrl) => {
        const socketModel = { ...model, baseUrl }
        const options = cachedWebSocketOptions()
        const first = await runtime
          .stream(socketModel, context, options)
          .result()
        expect(first.responseId).toBe('resp_1')
        const next = await runtime
          .stream(
            socketModel,
            {
              systemPrompt:
                change === 'instructions'
                  ? 'A replacement prompt.'
                  : systemPrompt,
              messages: [
                change === 'prefix'
                  ? { ...firstUser, content: 'Edited user message' }
                  : firstUser,
                first,
                secondUser,
              ],
              ...(change === 'tools' ? { tools: [readTool] } : {}),
            },
            options,
          )
          .result()
        expect(next.responseId).toBe('resp_2')
      },
    )
    expect(connections).toBe(1)
    expect(frames).toHaveLength(2)
    expect(frames[1]).not.toHaveProperty('previous_response_id')
    expect(frames[1]).not.toHaveProperty('instructions')
    expect(frames[1]?.input).toMatchObject([
      {
        role: 'developer',
        content: [
          {
            type: 'input_text',
            text:
              change === 'instructions'
                ? 'A replacement prompt.'
                : systemPrompt,
          },
        ],
      },
      userItem(change === 'prefix' ? 'Edited user message' : firstUser.content),
      { role: 'assistant' },
      userItem(secondUser.content),
    ])
    if (change === 'tools')
      expect(frames[1]?.tools).toMatchObject([{ name: 'read' }])
  },
)

test.each([
  [
    'Pi stays on WebSocket when the bearer rotates for the same account and session',
    'idle',
  ],
  [
    'Pi opens a separate WebSocket after bearer rotation while the cached socket is busy',
    'busy',
  ],
  [
    'Pi replaces the old WebSocket if it goes idle while the new payload is prepared',
    'payload',
  ],
] as const)('%s', async (_title, rotation) => {
  const seam = spyOnRawCodexFrames()
  const oldSocketClosed = Promise.withResolvers<void>()
  const releaseOpening = Promise.withResolvers<() => void>()
  let oldWasClosed = false
  const upgrades: (string | null)[] = []
  const wire: { socket: number; data: string }[] = []
  const server = Bun.serve<number>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      const authorization = request.headers.get('authorization')
      if (server.upgrade(request, { data: upgrades.length })) {
        upgrades.push(authorization)
        return
      }
      return new Response(null, { status: 400 })
    },
    websocket: {
      message(socket, frame) {
        wire.push({ socket: socket.data, data: frame.toString() })
        const events = responseEvents(wire.length)
        const send = (events: unknown[]) => {
          for (const event of events) socket.send(JSON.stringify(event))
        }
        if (wire.length === 1 && rotation !== 'idle') {
          send(events.slice(0, 2))
          releaseOpening.resolve(() => send(events.slice(2)))
        } else send(events)
      },
      close(socket) {
        if (socket.data === 0) {
          oldWasClosed = true
          oldSocketClosed.resolve()
        }
      },
    },
  })
  try {
    const socketModel = { ...model, baseUrl: server.url.href }
    const rotated = chatgptAccessToken('payload-test-account', 'refreshed')
    const socketSessionId = `${sessionId}-rotated-${rotation}`
    const options = {
      ...cachedWebSocketOptions(),
      sessionId: socketSessionId,
      maxRetries: 0,
      fetch: mockFetch(async () => {
        throw new Error('Unexpected HTTP fallback after bearer rotation')
      }),
    }
    const start = (
      messages: Context['messages'],
      token: string,
      onPayload?: SimpleStreamOptions['onPayload'],
    ) =>
      runtime.stream(
        socketModel,
        { systemPrompt, messages },
        { ...options, apiKey: token, onPayload },
      )

    const opening = start([firstUser], apiKey)
    let secondMessages: Context['messages']
    if (rotation === 'idle') {
      const first = await opening.result()
      expect(first.responseId).toBe('resp_1')
      secondMessages = [firstUser, first, secondUser]
    } else {
      for await (const event of opening) {
        if (event.type === 'error' || event.type === 'done')
          throw new Error('Opening turn did not stay active')
        if (event.type === 'text_delta') break
      }
      secondMessages = [firstUser, secondUser]
    }
    const finishOpening = async () => {
      ;(await releaseOpening.promise)()
      expect((await opening.result()).responseId).toBe('resp_1')
    }
    const second = await start(
      secondMessages,
      rotated,
      rotation === 'payload' ? finishOpening : undefined,
    ).result()
    expect(second.errorMessage).toBeUndefined()
    expect(second.responseId).toBe('resp_2')
    if (rotation === 'busy') {
      expect(oldWasClosed).toBe(false)
      await finishOpening()
    } else await oldSocketClosed.promise
    const third = await start(
      [...secondMessages, second, thirdUser],
      rotated,
    ).result()
    expect(third.responseId).toBe('resp_3')
    await oldSocketClosed.promise

    expect(upgrades).toEqual([
      `Bearer ${apiKey}`,
      `Bearer ${rotated}`,
      ...(rotation === 'busy' ? [`Bearer ${rotated}`] : []),
    ])
    expect(wire.map(({ socket }) => socket)).toEqual([
      0,
      1,
      rotation === 'busy' ? 2 : 1,
    ])
    expect(wire.map(({ data }) => data)).toEqual(seam.frames)
    const frames = wire.map(({ data }) => JSON.parse(data))
    expect(frames.map((frame) => frame.previous_response_id)).toEqual([
      undefined,
      undefined,
      rotation === 'busy' ? undefined : 'resp_2',
    ])
    expect(frames[1].input[0]).toMatchObject({ role: 'developer' })
  } finally {
    seam.restore()
    closeOpenAICodexWebSocketSessions(`${sessionId}-rotated-${rotation}`)
    await server.stop(true)
  }
})

function rateLimitsFrame(usedPercent: number) {
  return {
    type: 'codex.rate_limits',
    rate_limits: {
      primary: { used_percent: usedPercent, window_minutes: 300 },
    },
  }
}

test('Pi binds overlapping Codex sockets by attempt, URL and bearer and leaves foreign sockets untouched', async () => {
  const other = makeRuntime(join(dir, 'other'))
  const original = globalThis.WebSocket
  const seam = spyOnRawCodexFrames()
  const firstObserver = spyOn(runtime, 'observeWebSocketMessage')
  const otherObserver = spyOn(other, 'observeWebSocketMessage')
  const seen: {
    label: string
    path: string
    authorization: string | null
    data: string
  }[] = []
  const quota = {
    priming: 11,
    first: 21,
    other: 37,
    'foreign-bearer': 82,
    'foreign-path': 93,
  }
  type Label = keyof typeof quota
  const server = Bun.serve<{
    label: Label
    path: string
    authorization: string | null
  }>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      const label = request.headers.get('x-fixture-socket') as Label
      const path = new URL(request.url).pathname
      const authorization = request.headers.get('authorization')
      if (server.upgrade(request, { data: { label, path, authorization } }))
        return
      return new Response(null, { status: 400 })
    },
    websocket: {
      message(socket, frame) {
        const { label } = socket.data
        seen.push({ ...socket.data, data: frame.toString() })
        socket.send(JSON.stringify(rateLimitsFrame(quota[label])))
        if (label === 'first' || label === 'other' || label === 'priming') {
          const turn = label === 'first' ? 1 : label === 'other' ? 2 : 0
          for (const event of responseEvents(turn))
            socket.send(JSON.stringify(event))
        }
      },
    },
  })
  const codexPath = '/codex/responses'
  const socketModel = { ...model, baseUrl: server.url.href }
  const otherToken = chatgptAccessToken('other-payload-test-account')
  const foreignBody = JSON.stringify({
    type: 'response.create',
    model: 'gpt-6.2',
    instructions: 'Foreign bytes',
    input: [],
  })
  const foreignSockets: { native: boolean; url: string; response: string }[] =
    []
  const awaitingOther = Promise.withResolvers<void>()
  const foreignDone = Promise.withResolvers<void>()
  async function sendForeign(label: Label, path: string, token: string) {
    const url = new URL(path, server.url)
    url.protocol = 'ws:'
    const socket = Reflect.construct(globalThis.WebSocket, [
      url,
      {
        headers: {
          'x-fixture-socket': label,
          authorization: `Bearer ${token}`,
        },
      },
    ]) as WebSocket
    try {
      const response = await new Promise<string>((resolve, reject) => {
        socket.addEventListener('open', () => socket.send(foreignBody))
        socket.addEventListener('message', (event) => resolve(event.data))
        socket.addEventListener('error', () =>
          reject(new Error('Foreign socket failed')),
        )
      })
      foreignSockets.push({
        native: socket instanceof original,
        url: socket.url,
        response,
      })
    } finally {
      socket.close()
    }
  }
  try {
    const options = cachedWebSocketOptions()
    // An unrelated SDK call can cache Bun's constructor while no shim is installed.
    const priming = await streamSimple(socketModel, context, {
      ...options,
      cacheRetention: 'none',
      headers: { 'x-fixture-socket': 'priming' },
    }).result()
    expect(priming.responseId).toBe('resp_0')
    expect(seam.frames).toEqual([])
    const first = runtime.stream(socketModel, context, {
      ...options,
      headers: { 'x-fixture-socket': 'first' },
      async onPayload() {
        await awaitingOther.promise
        try {
          await sendForeign('foreign-bearer', codexPath, 'foreign-token')
          await sendForeign('foreign-path', '/sentinel', apiKey)
        } finally {
          foreignDone.resolve()
        }
      },
    })
    const second = other.stream(socketModel, context, {
      ...options,
      sessionId: `${sessionId}-other`,
      apiKey: otherToken,
      headers: { 'x-fixture-socket': 'other' },
      async onPayload() {
        awaitingOther.resolve()
        await foreignDone.promise
      },
    })
    expect(
      (await Promise.all([first.result(), second.result()])).map(
        (result) => result.responseId,
      ),
    ).toEqual(['resp_1', 'resp_2'])

    const owned = seen.filter(
      ({ label }) => label === 'first' || label === 'other',
    )
    expect(owned.map(({ data }) => data).sort()).toEqual(
      [...seam.frames].sort(),
    )
    expect(
      owned
        .map(({ label, path, authorization, data }) => [
          label,
          path,
          authorization,
          JSON.parse(data).prompt_cache_key,
        ])
        .sort(),
    ).toEqual([
      ['first', codexPath, `Bearer ${apiKey}`, sessionId],
      ['other', codexPath, `Bearer ${otherToken}`, `${sessionId}-other`],
    ])
    const observedLimits = (observer: typeof firstObserver) =>
      observer.mock.calls
        .map(([{ token }, data]) => [token, JSON.parse(data)] as const)
        .filter(([, frame]) => frame.type === 'codex.rate_limits')
    expect(observedLimits(firstObserver)).toEqual([
      [apiKey, rateLimitsFrame(21)],
    ])
    expect(observedLimits(otherObserver)).toEqual([
      [otherToken, rateLimitsFrame(37)],
    ])
    expect(seen.filter(({ label }) => label.startsWith('foreign-'))).toEqual([
      {
        label: 'foreign-bearer',
        path: codexPath,
        authorization: 'Bearer foreign-token',
        data: foreignBody,
      },
      {
        label: 'foreign-path',
        path: '/sentinel',
        authorization: `Bearer ${apiKey}`,
        data: foreignBody,
      },
    ])
    const wsOrigin = server.url.origin.replace(/^http:/, 'ws:')
    expect(foreignSockets).toEqual([
      {
        native: true,
        url: `${wsOrigin}${codexPath}`,
        response: JSON.stringify(rateLimitsFrame(82)),
      },
      {
        native: true,
        url: `${wsOrigin}/sentinel`,
        response: JSON.stringify(rateLimitsFrame(93)),
      },
    ])
  } finally {
    firstObserver.mockRestore()
    otherObserver.mockRestore()
    seam.restore()
    closeOpenAICodexWebSocketSessions(sessionId)
    closeOpenAICodexWebSocketSessions(`${sessionId}-other`)
    await Promise.all([
      server.stop(true),
      other.pool.dispose(),
      other.vault.dispose(),
    ])
  }
})
