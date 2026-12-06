// A loopback stand-in for the Codex Responses backend with two ChatGPT
// accounts, speaking just enough HTTP SSE and WebSocket for one OpenCode 2
// turn. It records which account each request arrived under (bearer and
// `chatgpt-account-id` together), reports quota the way Codex does
// (`x-codex-*` headers, `codex.rate_limits` frames), and refuses on request
// with Codex's usage-limit shapes or a 401. It also answers the quota poll
// (`/backend-api/wham/usage`) for a plugin pointed at it.

import { createServer } from 'node:net'
import { chatgptAccessToken } from '../../../../core/src/tests/fixtures/mock-claustrum.ts'

export const MOCK_ACCOUNTS = {
  A: { token: 'tok-A', id: 'acct-A', used: 33 },
  B: { token: 'tok-B', id: 'acct-B', used: 55 },
  C: { token: 'tok-C', id: 'acct-C', used: 12 },
  // The account the mock Claustrum vault serves: its token is a JWT naming
  // the account, as the vault's OpenAI logins are.
  V: { token: chatgptAccessToken('acct-V'), id: 'acct-V', used: 21 },
} as const

export type MockAccount = keyof typeof MOCK_ACCOUNTS
export type Identity = MockAccount | 'none'

/** How the next agent-loop request of an account is refused. */
export type RejectMode =
  | 'usage-limit'
  | 'short-limit'
  | 'failed-before-output'
  | 'failed-after-text'
  | 'failed-after-tool'
  | 'cut-after-text'
  | 'cut-after-tool'
  | 'unauthorized'
  | 'stream-error-missing-type'
  | 'stream-error-plain-type'

export interface WireRecord {
  readonly transport: 'http' | 'ws'
  readonly action: 'request' | 'handshake' | 'frame'
  readonly connection?: number
  readonly kind?: 'primary' | 'other'
  readonly identity: Identity
  /** The `chatgpt-account-id` header as sent. */
  readonly accountHeader: string | null
  /** Some header carried one of the `forbidden` values the mock was started with. */
  readonly forbiddenSeen: boolean
  readonly rejected?: RejectMode
}

function identify(headers: Headers): Identity {
  const token = /^Bearer (.+)$/i.exec(headers.get('authorization') ?? '')?.[1]
  const account = headers.get('chatgpt-account-id')
  for (const [name, entry] of Object.entries(MOCK_ACCOUNTS)) {
    if (token === entry.token && account === entry.id)
      return name as MockAccount
  }
  return 'none'
}

function responseEvents(text: string, id: string) {
  const itemID = `msg_${id}`
  const response = (status: string, output: unknown[]) => ({
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    model: 'gpt-5.5',
    output,
    usage:
      status === 'completed'
        ? {
            input_tokens: 11,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 3,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 14,
          }
        : null,
  })
  const done = {
    id: itemID,
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  return [
    {
      type: 'response.created',
      sequence_number: 0,
      response: response('in_progress', []),
    },
    {
      type: 'response.output_item.added',
      sequence_number: 1,
      output_index: 0,
      item: {
        id: itemID,
        type: 'message',
        status: 'in_progress',
        role: 'assistant',
        content: [],
      },
    },
    {
      type: 'response.content_part.added',
      sequence_number: 2,
      item_id: itemID,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      sequence_number: 3,
      item_id: itemID,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: 'response.output_text.done',
      sequence_number: 4,
      item_id: itemID,
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: 'response.content_part.done',
      sequence_number: 5,
      item_id: itemID,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text, annotations: [] },
    },
    {
      type: 'response.output_item.done',
      sequence_number: 6,
      output_index: 0,
      item: done,
    },
    {
      type: 'response.completed',
      sequence_number: 7,
      response: response('completed', [done]),
    },
  ]
}

/** Codex's refusal for an account whose usage window is spent. */
const USAGE_LIMIT = {
  type: 'usage_limit_reached',
  message: 'The usage limit has been reached',
  resets_in_seconds: 1800,
}

const priorReasoning = {
  type: 'reasoning',
  id: 'rs_previous',
  encrypted_content: 'fixture-from-previous-generation',
  summary: [],
}
export const ENCRYPTED_REFUSAL = {
  code: 'invalid_encrypted_content',
  message: `The encrypted content for item ${priorReasoning.id} could not be verified. Reason: Encrypted content could not be decrypted or parsed.`,
}
const SECOND_REFUSAL = {
  code: 'different_error',
  message: 'The fixture rejected the retry.',
}
export type EncryptedCase = 'full' | 'chained' | 'late' | 'twice'

function reasoningReply(text: string, id: string, chained: boolean) {
  const [created, ...events] = responseEvents(text, id)
  const completed = events.pop()
  if (!created || !completed?.response)
    throw new Error('Fixture is missing a response envelope')
  return [
    created,
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: priorReasoning,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: priorReasoning,
    },
    ...events.map((event) => ({ ...event, output_index: 1 })),
    {
      ...completed,
      response: {
        ...completed.response,
        id: chained ? completed.response.id : undefined,
        output: [priorReasoning, ...completed.response.output],
      },
    },
  ]
}

const toSSE = (events: unknown[]) =>
  events
    .map(
      (event) =>
        `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join('')

const quotaHeaders = (identity: Identity): Record<string, string> =>
  identity === 'none'
    ? {}
    : {
        'x-codex-primary-used-percent': String(MOCK_ACCOUNTS[identity].used),
        'x-codex-primary-window-minutes': '300',
      }

const quotaFrame = (identity: Identity) => ({
  type: 'codex.rate_limits',
  rate_limits: {
    primary:
      identity === 'none'
        ? null
        : { used_percent: MOCK_ACCOUNTS[identity].used, window_minutes: 300 },
    secondary: null,
  },
})

/** One agent-loop request as sent: its headers and its parsed body. */
export interface WireSample {
  readonly transport: 'http' | 'ws'
  readonly headers: Record<string, string>
  readonly body: unknown
}

export interface MockCodex {
  readonly url: string
  readonly records: WireRecord[]
  /** Agent-loop requests in full, for reading what the host's driver sends. */
  readonly samples: WireSample[]
  readonly cuts: Array<{ connection: number; code: number; afterTool: boolean }>
  readonly httpStreams: Array<{
    kind: 'primary' | 'other'
    responseId: string
    requestAt: number
    terminalAt?: number
    cancelledAt?: number
  }>
  /** Refuses the next agent-loop request of `account` once. */
  reject(account: MockAccount, mode: RejectMode): void
  /** Releases a socket cut waiting for the host's completed tool result. */
  toolCompleted(): void
  stop(): Promise<void>
}

export function startMockCodex(
  forbidden: readonly string[],
  options: {
    now?: () => number
    resetMs?: number
    used?: Partial<Record<MockAccount, number>>
    /** Deliver each SSE event separately so the host can cancel after completion, before EOF. */
    httpStream?: { terminalDelayMs: number; holdBeforeTerminal?: boolean }
    encrypted?: EncryptedCase
  } = {},
): MockCodex {
  const records: WireRecord[] = []
  const samples: WireSample[] = []
  const cuts: MockCodex['cuts'] = []
  const httpStreams: MockCodex['httpStreams'] = []
  const parse = (text: string): unknown => {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  const rejects: Array<{ account: MockAccount; mode: RejectMode }> = []
  let requests = 0
  let connections = 0
  let seededReasoning = false
  let refusedReasoning = false
  const chained =
    options.encrypted === 'chained' || options.encrypted === 'late'
  const rejectReasoning = (body: string, previous?: unknown) => {
    if (!options.encrypted || !seededReasoning) return undefined
    if (options.encrypted === 'twice' && refusedReasoning) return SECOND_REFUSAL
    if (
      body.includes(priorReasoning.encrypted_content) ||
      (chained && previous)
    ) {
      refusedReasoning = true
      return ENCRYPTED_REFUSAL
    }
  }
  let cutAfterTool: (() => void) | undefined
  const terminateCuts: Array<() => void> = []
  const shortLimit = () => ({
    type: 'usage_limit_reached',
    message: 'The usage limit has been reached',
    resets_at:
      ((options.now?.() ?? Date.now()) + (options.resetMs ?? 1000)) / 1000,
  })
  const failedEvents = (
    mode: RejectMode,
    id: string,
    toolArguments = '{"filePath":"sentinel.txt"}',
  ) => {
    const events: unknown[] = [responseEvents('', id)[0]]
    if (mode === 'failed-after-text')
      events.push(...responseEvents('DO-NOT-REPLAY', id).slice(1, -1))
    if (mode === 'failed-after-tool') {
      const item = {
        id: `fc_${id}`,
        type: 'function_call',
        call_id: `call_${id}`,
        name: 'read',
        arguments: toolArguments,
        status: 'completed',
      }
      events.push(
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...item, arguments: '', status: 'in_progress' },
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: 0,
          delta: item.arguments,
        },
        {
          type: 'response.function_call_arguments.done',
          item_id: item.id,
          output_index: 0,
          arguments: item.arguments,
        },
        { type: 'response.output_item.done', output_index: 0, item },
      )
    }
    events.push({
      type: 'response.failed',
      response: {
        id,
        status: 'failed',
        error: { ...shortLimit(), code: 'usage_limit_reached' },
      },
    })
    return events
  }
  const carriesForbidden = (headers: Headers) =>
    [...headers.values()].some((value) =>
      forbidden.some((secret) => value.includes(secret)),
    )
  const takeReject = (identity: Identity) => {
    const index = rejects.findIndex((entry) => entry.account === identity)
    if (index < 0) return undefined
    return rejects.splice(index, 1)[0]?.mode
  }
  type Socket = {
    connection: number
    identity: Identity
    accountHeader: string | null
    headers: Record<string, string>
  }

  const server = Bun.serve<Socket>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const identity = identify(request.headers)
      const accountHeader = request.headers.get('chatgpt-account-id')
      const forbiddenSeen = carriesForbidden(request.headers)
      if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const connection = ++connections
        records.push({
          transport: 'ws',
          action: 'handshake',
          connection,
          identity,
          accountHeader,
          forbiddenSeen,
        })
        if (
          server.upgrade(request, {
            data: {
              connection,
              identity,
              accountHeader,
              headers: Object.fromEntries(request.headers),
            },
          })
        )
          return undefined
        return new Response('upgrade failed', { status: 400 })
      }
      if (
        request.method === 'GET' &&
        new URL(request.url).pathname === '/backend-api/wham/usage'
      ) {
        const token = /^Bearer (.+)$/i.exec(
          request.headers.get('authorization') ?? '',
        )?.[1]
        const account = Object.values(MOCK_ACCOUNTS).find(
          (entry) => entry.token === token,
        )
        if (!account) return new Response('{}', { status: 401 })
        return Response.json({
          rate_limit: {
            primary_window: {
              used_percent:
                options.used?.[
                  Object.entries(MOCK_ACCOUNTS).find(
                    ([, entry]) => entry === account,
                  )?.[0] as MockAccount
                ] ?? account.used,
              limit_window_seconds: 18_000,
              reset_at: Math.floor(Date.now() / 1000) + 7200,
            },
          },
        })
      }
      const body = await request.text()
      if (
        request.method !== 'POST' ||
        !/\/responses$/.test(new URL(request.url).pathname)
      ) {
        return Response.json(
          { error: { message: 'mock: no route' } },
          { status: 404 },
        )
      }
      const index = ++requests
      // The agent loop (the model turn that may call tools) sends tool
      // definitions; title requests do not, so `tools` tells them apart.
      const kind = /"tools"\s*:/.test(body) ? 'primary' : 'other'
      const rejected = kind === 'primary' ? takeReject(identity) : undefined
      if (kind === 'primary')
        samples.push({
          transport: 'http',
          headers: Object.fromEntries(request.headers),
          body: parse(body),
        })
      records.push({
        transport: 'http',
        action: 'request',
        kind,
        identity,
        accountHeader,
        forbiddenSeen,
        ...(rejected ? { rejected } : {}),
      })
      if (rejected === 'usage-limit' || rejected === 'short-limit') {
        return Response.json(
          { error: rejected === 'short-limit' ? shortLimit() : USAGE_LIMIT },
          { status: 429, headers: quotaHeaders(identity) },
        )
      }
      if (rejected === 'unauthorized') {
        return Response.json(
          {
            error: {
              message: 'Your authentication token has expired.',
              code: 'token_expired',
            },
          },
          { status: 401 },
        )
      }
      const encryptedError = kind === 'primary' && rejectReasoning(body)
      if (encryptedError)
        return Response.json({ error: encryptedError }, { status: 400 })
      if (options.encrypted && kind === 'primary' && !seededReasoning) {
        seededReasoning = true
        return new Response(
          toSSE(
            reasoningReply(
              `MOCK-HTTP-REPLY-${index}-${identity}`,
              `r${index}`,
              false,
            ),
          ),
          {
            headers: { 'content-type': 'text/event-stream' },
          },
        )
      }
      if (rejected?.startsWith('failed-'))
        return new Response(toSSE(failedEvents(rejected, `r${index}`)), {
          headers: { 'content-type': 'text/event-stream' },
        })
      if (rejected?.startsWith('stream-error-')) {
        const token = request.headers
          .get('authorization')
          ?.replace(/^Bearer /, '')
        const bytes = new TextEncoder().encode(
          toSSE([
            {
              type: 'error',
              sequence_number: 0,
              code: 'invalid_api_key',
              message: `Stream refused key ${token}; ${MOCK_ACCOUNTS.V.token}`,
            },
          ]),
        )
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let index = 0; index < bytes.length; index += 7)
                controller.enqueue(bytes.slice(index, index + 7))
              controller.close()
            },
          }),
          {
            headers:
              rejected === 'stream-error-plain-type'
                ? { 'content-type': 'text/plain' }
                : {},
          },
        )
      }
      const events = responseEvents(
        `MOCK-HTTP-REPLY-${index}-${identity}`,
        `r${index}`,
      )
      let responseBody: BodyInit = toSSE(events)
      if (options.httpStream) {
        const timing = {
          kind,
          responseId: `r${index}`,
          requestAt: Date.now(),
        } as MockCodex['httpStreams'][number]
        httpStreams.push(timing)
        const stream = options.httpStream
        let cancelled = false
        responseBody = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (const event of events) {
              if (event.type === 'response.completed') {
                if (stream.holdBeforeTerminal) return
                await Bun.sleep(stream.terminalDelayMs)
              } else await Bun.sleep(10)
              if (cancelled) return
              controller.enqueue(new TextEncoder().encode(toSSE([event])))
              if (event.type === 'response.completed')
                timing.terminalAt = Date.now()
            }
            // Keep EOF separate from the terminal event. The host may cancel
            // after consuming completion instead of asking for the next chunk.
            await Bun.sleep(100)
            if (!cancelled) controller.close()
          },
          cancel() {
            cancelled = true
            timing.cancelledAt = Date.now()
          },
        })
      }
      return new Response(responseBody, {
        headers: {
          'content-type': 'text/event-stream',
          ...quotaHeaders(identity),
        },
      })
    },
    websocket: {
      message(socket, message) {
        const { connection, identity, accountHeader, headers } = socket.data
        const body = parse(String(message))
        samples.push({ transport: 'ws', headers, body })
        // OpenCode 1 prewarms a socket without generating output. A prewarm
        // must not consume a refusal queued for an owned generation attempt.
        const prewarm =
          (body as { generate?: boolean } | null)?.generate === false
        const index = ++requests
        const rejected = prewarm ? undefined : takeReject(identity)
        records.push({
          transport: 'ws',
          action: 'frame',
          connection,
          kind: prewarm ? 'other' : 'primary',
          identity,
          accountHeader,
          forbiddenSeen: false,
          ...(rejected ? { rejected } : {}),
        })
        const send = (event: unknown) => socket.send(JSON.stringify(event))
        send(quotaFrame(identity))
        if (options.encrypted && !prewarm) {
          const id = `ws${connection}_${index}`
          const previous = (body as { previous_response_id?: string } | null)
            ?.previous_response_id
          const error = rejectReasoning(String(message), previous)
          if (error) {
            if (options.encrypted === 'late') {
              for (const event of responseEvents('DO-NOT-REPLAY', id).slice(
                0,
                -1,
              ))
                send(event)
              send({
                type: 'response.failed',
                response: { id, error, status: 'failed' },
              })
            } else if (options.encrypted === 'full') {
              send({
                type: 'response.failed',
                response: { id, error, status: 'failed' },
              })
            } else send({ type: 'error', status: 400, error })
            return
          }
          if (!seededReasoning) {
            seededReasoning = true
            for (const event of reasoningReply(
              `MOCK-WS-REPLY-${index}-${identity}`,
              id,
              chained,
            ))
              send(event)
            return
          }
        }
        if (rejected === 'usage-limit' || rejected === 'short-limit') {
          send({
            type: 'error',
            status: 429,
            error: rejected === 'short-limit' ? shortLimit() : USAGE_LIMIT,
          })
          return
        }
        if (rejected?.startsWith('failed-')) {
          for (const event of failedEvents(
            rejected,
            `ws${connection}_${index}`,
          ))
            send(event)
          return
        }
        if (rejected === 'cut-after-text' || rejected === 'cut-after-tool') {
          const mode =
            rejected === 'cut-after-text'
              ? 'failed-after-text'
              : 'failed-after-tool'
          // Omit response.failed: only the transport, not the provider,
          // ends this attempt after the host has received its output.
          for (const event of failedEvents(
            mode,
            `ws${connection}_${index}`,
            '{"path":"sentinel.txt"}',
          ).slice(0, -1))
            send(event)
          const cut = () => {
            const afterTool = rejected === 'cut-after-tool'
            cuts.push({
              connection,
              code: afterTool ? 1006 : 1012,
              afterTool,
            })
            terminateCuts.push(() => socket.terminate())
            if (afterTool) socket.terminate()
            else socket.close(1012, 'mock service restart')
          }
          if (rejected === 'cut-after-tool') cutAfterTool = cut
          else setImmediate(cut)
          return
        }
        for (const event of responseEvents(
          `MOCK-WS-REPLY-${index}-${identity}`,
          `ws${connection}_${index}`,
        ))
          send(event)
      },
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    records,
    samples,
    cuts,
    httpStreams,
    reject(account, mode) {
      rejects.push({ account, mode })
    },
    toolCompleted() {
      const cut = cutAfterTool
      cutAfterTool = undefined
      cut?.()
    },
    async stop() {
      for (const terminate of terminateCuts) terminate()
      const port = server.port
      const stopped = server.stop(true)
      if (cuts.length === 0) {
        await stopped
        return
      }
      // Bun 1.3.14 leaves stop(true) pending with pendingWebSockets at 1
      // after a server-side terminate() or close(1012), even with the peer
      // closed. Force-close those sockets and prove the listening port is free.
      const probe = createServer()
      await new Promise<void>((resolve, reject) => {
        probe.once('error', reject)
        probe.listen(port, '127.0.0.1', () => {
          probe.close((error) => (error ? reject(error) : resolve()))
        })
      })
    },
  }
}
