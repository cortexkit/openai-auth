import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createAssistantMessageEventStream,
  isRetryableAssistantError,
} from '@earendil-works/pi-ai'
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import {
  installCatalogTrust,
  TRUST_REFUSALS,
} from '../../../core/src/tests/fixtures/catalog-trust.ts'
import { chatgptAccessToken } from '../../../core/src/tests/fixtures/mock-claustrum.ts'
import { createPiOpenAIRuntime, registerPiProvider } from '../index.ts'
import {
  errorEvent,
  PiOpenAIRuntime,
  type PiOpenAIRuntimeDeps,
} from '../runtime.ts'
import { isolatePiAgentDir } from './test-isolation.ts'

const agentDir = isolatePiAgentDir()
const access = chatgptAccessToken('native-after-output')
const afterOutput =
  'The response ended early after part of it had already been shown. It was not sent again, because repeating it would duplicate that output and re-run any tools it had started.'
const transportCut =
  'The connection closed before the provider response was complete.'
const partialText = 'Already shown'
const textStart =
  'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"m","role":"assistant","status":"in_progress","content":[]}}'
const output = [
  textStart,
  `data: {"type":"response.output_text.delta","output_index":0,"item_id":"m","delta":"${partialText}"}`,
]
const failure =
  'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_error","message":"503 for account Secret Name 17"}}}'
const completion =
  'data: {"type":"response.completed","response":{"id":"r","status":"completed","usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}}'

function sse(frames: string[]): Response {
  return new Response([...frames, ''].join('\n\n'), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function writeCall(id: string, path: string, content: string): string[] {
  const tool = {
    type: 'function_call',
    id: `fc_${id}`,
    call_id: id,
    name: 'write',
  }
  const args = JSON.stringify({ path, content })
  return [
    `data: ${JSON.stringify({ type: 'response.output_item.added', item: { ...tool, arguments: '' } })}`,
    `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', delta: args })}`,
    `data: ${JSON.stringify({ type: 'response.output_item.done', item: { ...tool, arguments: args } })}`,
  ]
}

async function withPiSession(
  firstReply: string[],
  run: (
    session: AgentSession,
    sends: string[],
    wire: { dir: string; bodies: string[] },
  ) => Promise<void>,
  options?: {
    writeRetry?: string[]
    streamSimple?: PiOpenAIRuntimeDeps['streamSimple']
  },
) {
  const dir = agentDir()
  const paths = {
    configPath: join(dir, 'pool.json'),
    statePath: join(dir, 'pool-state.json'),
  }
  const runtime = options?.streamSimple
    ? new PiOpenAIRuntime({
        paths: () => paths,
        streamSimple: options.streamSimple,
        createStream: createAssistantMessageEventStream,
      })
    : createPiOpenAIRuntime(paths)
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
  const sends: string[] = []
  const bodies: string[] = []
  const fetch = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.endsWith('/wham/usage'))
        return Response.json({
          rate_limit: {
            primary_window: {
              used_percent: 10,
              limit_window_seconds: 18_000,
              reset_at: Math.floor(Date.now() / 1_000) + 7_200,
            },
            secondary_window: {
              used_percent: 10,
              limit_window_seconds: 604_800,
              reset_at: Math.floor(Date.now() / 1_000) + 86_400,
            },
          },
        })
      if (!url.endsWith('/codex/responses'))
        throw new Error(`Unexpected test request: ${url}`)
      sends.push(new Headers(init?.headers).get('authorization') ?? '')
      bodies.push(String(init?.body))
      if (sends.length === 1) return sse(firstReply)
      if (sends.length === 2 && options?.writeRetry)
        return sse(options.writeRetry)
      return sse([completion])
    },
    fetch,
  )
  let session: AgentSession | undefined
  try {
    runtime.main.observeToken(access)
    await runtime.main.pending()
    await resourceLoader.reload()
    const created = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(dir),
      ...(options?.writeRetry ? { tools: ['write'] } : { noTools: 'all' }),
    })
    session = created.session
    expect(created.extensionsResult.errors).toEqual([])
    await session.bindExtensions({})
    expect(session.model?.id).toBe('gpt-6.1-sol')
    await run(session, sends, { dir, bodies })
  } finally {
    session?.dispose()
    await Promise.all([runtime.pool.dispose(), runtime.vault.dispose()])
    globalThis.fetch = fetch
  }
}

test('Pi agent does not retry a provider failure frame after a text delta', async () => {
  await withPiSession([...output, failure], async (session, sends) => {
    const deltas: string[] = []
    session.subscribe((event) => {
      if (
        event.type === 'message_update' &&
        event.assistantMessageEvent.type === 'text_delta'
      )
        deltas.push(event.assistantMessageEvent.delta)
    })
    await session.prompt('Hello')
    expect(deltas).toEqual([partialText])
    expect(sends).toEqual([`Bearer ${access}`])
    expect(session.messages.at(-1)).toMatchObject({
      role: 'assistant',
      stopReason: 'error',
      errorMessage: afterOutput,
    })
  })
})

test('Pi agent retries a cut stream without running the failed reply’s write', async () => {
  await withPiSession(
    writeCall('failed_call', 'failed.txt', 'must not be written'),
    async (session, sends, { dir, bodies }) => {
      const retries: string[] = []
      const toolDeltas: string[] = []
      const executions: string[] = []
      session.subscribe((event) => {
        if (event.type === 'auto_retry_start') retries.push(event.errorMessage)
        if (event.type === 'tool_execution_start')
          executions.push(event.toolCallId)
        if (
          event.type === 'message_update' &&
          event.assistantMessageEvent.type === 'toolcall_delta'
        )
          toolDeltas.push(event.assistantMessageEvent.delta)
      })
      await session.prompt('Write a file')
      expect(toolDeltas[0]).toContain('failed.txt')
      expect(retries).toEqual([transportCut])
      expect(sends).toHaveLength(3)
      expect(executions).toEqual(['completed_call|fc_completed_call'])
      expect(existsSync(join(dir, 'failed.txt'))).toBe(false)
      expect(readFileSync(join(dir, 'completed.txt'), 'utf8')).toBe(
        'written once',
      )
      expect(bodies[1]).not.toContain('failed_call')
      expect(session.sessionManager.getEntries()).toContainEqual(
        expect.objectContaining({ type: 'context_edit' }),
      )
    },
    {
      writeRetry: [
        ...writeCall('completed_call', 'completed.txt', 'written once'),
        completion,
      ],
    },
  )
})

test('Pi agent still retries a provider error before any output', async () => {
  await withPiSession([textStart, failure], async (session, sends) => {
    const retries: string[] = []
    session.subscribe((event) => {
      if (event.type === 'auto_retry_start') retries.push(event.errorMessage)
    })
    await session.prompt('Hello')
    expect(retries).toEqual(['503 for account Secret Name 17'])
    expect(sends).toEqual([`Bearer ${access}`, `Bearer ${access}`])
    expect(session.messages.at(-1)).toMatchObject({
      role: 'assistant',
      stopReason: 'stop',
    })
  })
})

test('Pi agent ends the turn after a model list withdrawal without a send or retry', async () => {
  const trust = installCatalogTrust()
  try {
    await withPiSession([...output, completion], async (session, sends) => {
      const retries: string[] = []
      session.subscribe((event) => {
        if (event.type === 'auto_retry_start') retries.push(event.errorMessage)
      })
      await session.prompt('Hello')
      expect(sends).toHaveLength(1)
      for (const [state, message] of TRUST_REFUSALS) {
        trust.set(state)
        await session.prompt('Hello again')
        expect(session.messages.at(-1)).toMatchObject({
          role: 'assistant',
          stopReason: 'error',
          errorMessage: message,
        })
      }
      expect(sends).toHaveLength(1)
      expect(retries).toEqual([])
    })
  } finally {
    trust.restore()
  }
})

test('Pi uncached stream replaces the provider error after a text delta', async () => {
  await withPiSession([...output, failure], async (session, sends) => {
    if (!session.model) throw new Error('Expected a Codex model')
    const stream = session.modelRuntime.streamSimple(
      session.model,
      { messages: [{ role: 'user', content: 'Summarize', timestamp: 0 }] },
      {
        cacheRetention: 'none',
        sessionId: session.sessionId,
        transport: 'sse',
      },
    )
    const seen: string[] = []
    for await (const event of stream) {
      if (event.type === 'text_delta') seen.push(event.delta)
      if (event.type === 'error') seen.push(event.error.errorMessage ?? '')
    }
    expect(seen).toEqual([partialText, afterOutput])
    expect(sends).toEqual([`Bearer ${access}`])
  })
})

const fakeFailures: {
  name: string
  output?: 'tool'
  message: string
  expected: string
  httpStatus?: number | null
  frame?: object
  aborted?: boolean
  thrown?: Error
  helper?: boolean
}[] = [
  {
    name: 'retries read ECONNRESET after tool argument deltas',
    output: 'tool',
    message: 'read ECONNRESET',
    expected: transportCut,
  },
  {
    name: 'retries read ECONNRESET after text in an uncached helper',
    message: 'read ECONNRESET',
    expected: transportCut,
    helper: true,
  },
  {
    name: 'retries a WebSocket close before completion',
    message: 'WebSocket closed 1006 socket closed',
    expected: transportCut,
    httpStatus: null,
  },
  {
    name: 'retries an interrupted HTTP body read',
    message: 'terminated: other side closed (UND_ERR_SOCKET)',
    expected: transportCut,
  },
  {
    name: 'retries a timeout without treating it as cancellation',
    message: 'The operation was aborted due to timeout',
    expected: transportCut,
  },
  {
    name: 'does not retry after WebSocket completion',
    message: 'read ECONNRESET',
    expected: afterOutput,
    httpStatus: null,
    frame: { type: 'response.completed', response: {} },
  },
  {
    name: 'does not retry transport-like text from a 429',
    message: 'read ECONNRESET',
    expected: afterOutput,
    httpStatus: 429,
  },
  {
    name: 'does not retry a usage limit',
    message: 'usage_limit_reached for Secret Name 17',
    expected: afterOutput,
  },
  {
    name: 'does not retry transport-like text from a provider failure frame',
    message: 'read ECONNRESET',
    expected: afterOutput,
    frame: {
      type: 'response.failed',
      response: { error: { code: 'server_error', message: 'read ECONNRESET' } },
    },
  },
  {
    name: 'does not retry transport-like text from a provider error frame',
    message: 'read ECONNRESET',
    expected: afterOutput,
    frame: { type: 'error', status: 402, message: 'read ECONNRESET' },
  },
  {
    name: 'leaves an aborted event unchanged',
    message: 'Request was aborted',
    expected: 'Request was aborted',
    aborted: true,
  },
  {
    name: 'retries a thrown socket error by code',
    message: 'unused',
    expected: transportCut,
    thrown: Object.assign(new Error('Private socket diagnostic'), {
      code: 'EPIPE',
    }),
  },
  {
    name: 'does not retry an unclassified thrown error',
    message: 'unused',
    expected: afterOutput,
    thrown: new Error('Vault refused to serve the chosen login'),
  },
]

for (const failure of fakeFailures) {
  test(`Pi ${failure.name}`, async () => {
    const streamSimple: PiOpenAIRuntimeDeps['streamSimple'] = (
      model,
      _context,
      options,
    ) => {
      const event = errorEvent(model, failure.message)
      if (event.type !== 'error') throw new Error('Expected an error event')
      if (failure.aborted) {
        event.reason = 'aborted'
        event.error.stopReason = 'aborted'
      }
      const stream = createAssistantMessageEventStream()
      stream[Symbol.asyncIterator] = async function* () {
        if (failure.httpStatus !== null)
          await options?.onResponse?.(
            { status: failure.httpStatus ?? 200, headers: {} },
            model,
          )
        const partial = event.error
        if (failure.output === 'tool') {
          partial.content = [
            { type: 'toolCall', id: 'tool', name: 'write', arguments: {} },
          ]
          yield { type: 'toolcall_start', contentIndex: 0, partial }
          yield { type: 'toolcall_delta', contentIndex: 0, delta: '{', partial }
        } else {
          partial.content = [{ type: 'text', text: partialText }]
          yield {
            type: 'text_delta',
            contentIndex: 0,
            delta: partialText,
            partial,
          }
        }
        if (failure.frame)
          await options?.onProviderStreamEvent?.(failure.frame, model)
        if (failure.thrown) throw failure.thrown
        yield event
      }
      return stream
    }
    await withPiSession(
      [],
      async (session) => {
        if (!session.model) throw new Error('Expected a Codex model')
        const stream = session.modelRuntime.streamSimple(
          session.model,
          { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] },
          {
            ...(failure.helper ? { cacheRetention: 'none' } : {}),
            sessionId: session.sessionId,
            transport: 'sse',
          },
        )
        const events = []
        for await (const event of stream) events.push(event)
        expect(events.map((event) => event.type)).toEqual(
          failure.output === 'tool'
            ? ['toolcall_start', 'toolcall_delta', 'error']
            : ['text_delta', 'error'],
        )
        const terminal = events.at(-1)
        if (terminal?.type !== 'error')
          throw new Error('Expected an error event')
        expect(terminal.reason).toBe(failure.aborted ? 'aborted' : 'error')
        expect(terminal.error.errorMessage).toBe(failure.expected)
        expect(isRetryableAssistantError(terminal.error)).toBe(
          failure.expected === transportCut,
        )
      },
      { streamSimple },
    )
  })
}
