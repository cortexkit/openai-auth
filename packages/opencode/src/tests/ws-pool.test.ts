import { describe, expect, spyOn, test } from 'bun:test'
import { APICallError } from 'ai'
import { prepareCodexRequest } from '../codex-request'
import { resetSettingsForTest } from '../config'
import { DUMP_SESSION_HEADER } from '../dump'
import { EMPTY_BEARER_MESSAGE } from '../index'
import { ResponseStreamError } from '../response-stream-error'
import * as canonicalModule from '../util/canonical-input'
import {
  connectResponsesWebSocket,
  OVERSIZED_FRAME_MESSAGE,
  TERMINAL_AFTER_OUTPUT_MESSAGE,
} from '../ws'
import {
  applyTurnId,
  CODEX_BODY_KEY_ORDER,
  createWebSocketFetch,
  orderCodexBody,
} from '../ws-pool'

function entry() {
  return {
    lastUsedAt: 0,
    busy: false,
    fallback: false,
    streamFailures: 0,
  } as Parameters<typeof applyTurnId>[0]
}

function body(input: unknown[]) {
  return {
    type: 'response.create',
    input,
    client_metadata: {
      'x-codex-turn-metadata': JSON.stringify({
        session_id: 'sid',
        thread_id: 'sid',
        thread_source: 'user',
        turn_id: 'PER_REQUEST_SHOULD_BE_OVERRIDDEN',
        sandbox: 'seccomp',
        turn_started_at_unix_ms: 1,
        request_kind: 'turn',
        window_id: 'sid:0',
      }),
    },
  }
}

function meta(result: Record<string, unknown>) {
  const cm = result.client_metadata as Record<string, string>
  return JSON.parse(cm['x-codex-turn-metadata']!) as Record<string, unknown>
}

function turnID(result: Record<string, unknown>) {
  return meta(result).turn_id as string
}

describe('applyTurnId', () => {
  test('keeps one turn_id across a tool-loop and ignores the per-request base id', () => {
    const e = entry()
    const userTurn = turnID(
      applyTurnId(e, body([{ type: 'message', role: 'user', content: [] }])),
    )
    const cont1 = turnID(
      applyTurnId(
        e,
        body([{ type: 'function_call_output', call_id: 'a', output: 'x' }]),
      ),
    )
    const cont2 = turnID(
      applyTurnId(
        e,
        body([{ type: 'function_call_output', call_id: 'b', output: 'y' }]),
      ),
    )

    expect(userTurn).not.toBe('PER_REQUEST_SHOULD_BE_OVERRIDDEN')
    expect(cont1).toBe(userTurn)
    expect(cont2).toBe(userTurn)
  })

  test('does not rotate turn_id when a continuation keeps an inline (unfinalized) function_call', () => {
    // The continuation guard may keep an aborted/unfinalized function_call inline
    // alongside its output. That item is non-_output but is NOT a new user turn —
    // applyTurnId must keep the active turn_id (rotating it would bust the cache).
    const e = entry()
    const userTurn = turnID(
      applyTurnId(e, body([{ type: 'message', role: 'user', content: [] }])),
    )
    const cont = turnID(
      applyTurnId(
        e,
        body([
          { type: 'function_call', call_id: 'aborted', name: 'aft_zoom' },
          { type: 'function_call_output', call_id: 'aborted', output: 'x' },
        ]),
      ),
    )
    expect(cont).toBe(userTurn)
  })

  test('rotates turn_id when a new (non-output) message starts a turn', () => {
    const e = entry()
    const first = turnID(
      applyTurnId(e, body([{ type: 'message', role: 'user', content: [] }])),
    )
    turnID(
      applyTurnId(
        e,
        body([{ type: 'function_call_output', call_id: 'a', output: 'x' }]),
      ),
    )
    const second = turnID(
      applyTurnId(e, body([{ type: 'message', role: 'user', content: [] }])),
    )

    expect(second).not.toBe(first)
  })

  test('turn_started_at is stable across the tool-loop', () => {
    const e = entry()
    const startedAt = (result: Record<string, unknown>) =>
      meta(result).turn_started_at_unix_ms
    const t0 = startedAt(
      applyTurnId(e, body([{ type: 'message', role: 'user', content: [] }])),
    )
    const t1 = startedAt(
      applyTurnId(
        e,
        body([{ type: 'function_call_output', call_id: 'a', output: 'x' }]),
      ),
    )
    expect(t1).toBe(t0)
  })
})

describe('orderCodexBody', () => {
  test('orders known response body keys and leaves unknown keys trailing', () => {
    const input = {
      stream: true,
      extra_key: 'kept-last',
      client_metadata: {},
      model: 'gpt-5.5',
      input: [],
      prompt_cache_key: 'session-1',
    }

    const ordered = orderCodexBody(input)
    expect(Object.keys(ordered)).toEqual([
      ...CODEX_BODY_KEY_ORDER.filter((key) => key in input),
      'extra_key',
    ])
  })
})

describe('createWebSocketFetch', () => {
  test('restores GPT-6.2 replayed call status before WebSocket suffix comparison and preserves GPT-6.1 input', async () => {
    const user = { type: 'message', role: 'user', content: 'go' }
    const call = {
      type: 'function_call',
      call_id: 'c1',
      name: 'read',
      arguments: '{ "path": "README.md" }',
    }
    const completed = { ...call, status: 'completed' }
    const output = { type: 'function_call_output', call_id: 'c1', output: 'ok' }
    for (const model of ['gpt-6.1-sol', 'gpt-6.2-sol']) {
      const sent: Array<Record<string, unknown>> = []
      await withFakeWebSocket(
        ({ message }) => ({
          send(data) {
            sent.push(JSON.parse(data))
            message(
              JSON.stringify({
                type: 'response.completed',
                response: { id: `resp_${sent.length}` },
              }),
            )
          },
        }),
        async () => {
          const fetch = createWebSocketFetch()
          const metadata = {
            threadID: 'session-1',
            turnID: 'turn',
            windowID: 'window',
          }
          const send = async (input: unknown[]) => {
            const headers = new Headers()
            const { init } = prepareCodexRequest({
              init: streamRequest({ model, input }),
              headers,
              metadata,
              installationID: 'installation',
              websocket: true,
              responsesLite: false,
              rewriteLite: () => {},
            })
            const response = await fetch('https://example.test/responses', {
              ...init,
              headers,
            })
            await response.text()
          }
          try {
            const expectedCall = model === 'gpt-6.2-sol' ? completed : call
            await send([user, call])
            expect(JSON.stringify(sent[1]?.input)).toBe(
              JSON.stringify([user, expectedCall]),
            )
            // A host that already carries status should match the restored history.
            await send([user, expectedCall, output])
            expect(sent).toHaveLength(3)
            expect(sent[2]?.previous_response_id).toBe('resp_2')
            expect(sent[2]?.input).toEqual([output])
          } finally {
            fetch.close()
          }
        },
      )
    }
  })

  test('prewarm continuation uses the actual ordered request signature', async () => {
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const frame = JSON.parse(data)
          sent.push(frame)
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: 'prewarm-or-main' },
            }),
          )
        },
      }),
      async () => {
        const fetch = createWebSocketFetch()
        try {
          for (const ownConstructor of [true, false]) {
            const response = await fetch('https://example.test/responses', {
              ...streamRequest({
                input: [{ role: 'user', content: 'hello' }],
                ...(ownConstructor ? { constructor: 0 } : {}),
              }),
              headers: { 'session-id': `prewarm-signature-${ownConstructor}` },
            })
            await response.text()
            expect(sent.at(-2)!.generate).toBe(false)
            expect(Object.hasOwn(sent.at(-2)!, 'constructor')).toBe(false)
            if (ownConstructor)
              expect(sent.at(-1)!.previous_response_id).toBeUndefined()
            else
              expect(sent.at(-1)!.previous_response_id).toBe('prewarm-or-main')
          }
        } finally {
          fetch.close()
        }
      },
    )
  })

  test('canonicalization failures return an errored response instead of rejecting fetch', async () => {
    const canonicalizer = spyOn(
      canonicalModule,
      'canonicalInput',
    ).mockImplementation(() => {
      throw new Error('injected canonicalization failure')
    })
    const fetch = createWebSocketFetch()
    try {
      const response = await fetch(
        'https://example.test/responses',
        streamRequest({ input: [{ role: 'user', content: 'hello' }] }),
      )
      expect(canonicalizer).toHaveBeenCalledTimes(1)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/event-stream')
      const failure = await response.text().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(ResponseStreamError)
      expect(failure).toMatchObject({
        message: 'injected canonicalization failure',
      })
    } finally {
      canonicalizer.mockRestore()
      fetch.close()
    }
  })

  test('disabled dumps serialize only the wire frames', async () => {
    const originalDump = process.env.CORTEXKIT_OPENAI_AUTH_DUMP
    process.env.CORTEXKIT_OPENAI_AUTH_DUMP = '0'
    resetSettingsForTest()
    const request = streamRequest({ input: [{ role: 'user', content: 'hi' }] })
    const stringify = JSON.stringify
    let dumpSerializations = 0
    let wireSerializations = 0
    JSON.stringify = ((value: unknown, ...args: unknown[]) => {
      if (value && typeof value === 'object' && 'input' in value) {
        if ('type' in value && value.type === 'response.create')
          wireSerializations++
        else dumpSerializations++
      }
      return Reflect.apply(stringify, JSON, [value, ...args])
    }) as typeof JSON.stringify
    try {
      await withFakeWebSocket(
        ({ message }) => ({
          send(data) {
            const frame = JSON.parse(data)
            message(
              stringify({
                type: 'response.completed',
                response: { id: frame.generate === false ? 'prewarm' : 'main' },
              }),
            )
          },
        }),
        async () => {
          const fetch = createWebSocketFetch()
          try {
            await (
              await fetch('https://example.test/responses', request)
            ).text()
          } finally {
            fetch.close()
          }
        },
      )
      expect(wireSerializations).toBe(2)
      expect(dumpSerializations).toBe(0)
    } finally {
      JSON.stringify = stringify
      if (originalDump === undefined)
        delete process.env.CORTEXKIT_OPENAI_AUTH_DUMP
      else process.env.CORTEXKIT_OPENAI_AUTH_DUMP = originalDump
      resetSettingsForTest()
    }
  })

  test('cached WS decisions preserve append edits tool order compaction and prewarm', async () => {
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const frame = JSON.parse(data)
          sent.push(frame)
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: `response_${sent.length}` },
            }),
          )
        },
      }),
      async () => {
        const fetch = createWebSocketFetch()
        const user = { type: 'message', role: 'user', content: 'one' }
        const out = { type: 'function_call_output', call_id: 'c', output: 'ok' }
        const tools = [
          { type: 'function', name: 'a' },
          { type: 'function', name: 'b' },
        ]
        const send = async (input: unknown[], list = tools) => {
          const response = await fetch(
            'https://example.test/responses',
            streamRequest({ ...body(input), tools: list }),
          )
          await response.text()
          return sent.at(-1)!
        }
        try {
          const first = await send([user])
          expect(sent[0]!.generate).toBe(false)
          expect(first.previous_response_id).toBe('response_1')
          const appended = await send([user, out])
          expect(appended.previous_response_id).toBe('response_2')
          expect(appended.input).toEqual([out])
          expect(turnID(appended)).toBe(turnID(first))
          const reordered = await send(
            [user, out, { ...out, output: 'next' }],
            [...tools].reverse(),
          )
          expect(reordered.previous_response_id).toBeUndefined()
          expect(reordered.input).toHaveLength(3)
          expect(turnID(reordered)).not.toBe(turnID(appended))
          const edited = await send(
            [{ ...user, content: 'edited' }, out],
            [...tools].reverse(),
          )
          expect(sent.at(-2)!.generate).toBe(false)
          expect(edited.previous_response_id).toBe(
            `response_${sent.length - 1}`,
          )
          expect(edited.input).toHaveLength(2)
          expect(turnID(edited)).not.toBe(turnID(reordered))
          const compacted = await send([{ ...user, content: 'summary' }])
          expect(sent.at(-2)!.generate).toBe(false)
          expect(compacted.input).toHaveLength(1)
          const continued = await send([{ ...user, content: 'summary' }, out])
          expect(continued.input).toEqual([out])
          expect(turnID(continued)).toBe(turnID(compacted))
        } finally {
          fetch.close()
        }
      },
    )
  })

  test('attributes quota by the internal account key and threads the served ChatGPT id', async () => {
    const quotaCalls: Array<{
      accessToken: string
      accountId?: string
      servedChatgptAccountId?: string
    }> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'codex.rate_limits',
              rate_limits: {
                primary: { used_percent: 10, window_minutes: 300 },
              },
            }),
          )
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: 'resp_1' },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onQuota: (_s, accessToken, accountId, servedChatgptAccountId) => {
            quotaCalls.push({
              accessToken,
              accountId,
              servedChatgptAccountId,
            })
          },
        })

        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-q',
              authorization: 'Bearer tok-main',
              // Wire account id is the ChatGPT stable id — must NOT be used as the
              // quota key. The internal QUOTA_ACCOUNT_HEADER is 'main' here.
              'chatgpt-account-id': 'chatgpt-stable-xyz',
              'x-openai-auth-quota-account': 'main',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )
        await response.text()

        expect(quotaCalls).toHaveLength(1)
        expect(quotaCalls[0]?.accountId).toBe('main')
        expect(quotaCalls[0]?.accessToken).toBe('tok-main')
        expect(quotaCalls[0]?.servedChatgptAccountId).toBe('chatgpt-stable-xyz')
        websocketFetch.close()
      },
    )
  })

  test('attributes a mid-stream response.failed rate_limit_reached_type to the connection that sent it', async () => {
    const rateLimitCalls: Array<{ window: string; accountId?: string }> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'response.failed',
              response: {
                id: 'resp_1',
                failed: { rate_limit_reached_type: 'secondary' },
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window, accountId) => {
            rateLimitCalls.push({ window, accountId })
          },
        })

        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-rl',
              authorization: 'Bearer tok-fb',
              'chatgpt-account-id': 'chatgpt-stable-fb',
              'x-openai-auth-quota-account': 'fb-1',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )
        // The rate-limit response.failed must error the body with a RETRYABLE
        // stream error (so OpenCode re-issues and the fetch override reroutes),
        // NOT stream the frame and close normally. Reading the body must reject.
        let streamError: unknown
        try {
          await response.text()
        } catch (err) {
          streamError = err
        }
        expect(streamError).toBeInstanceOf(ResponseStreamError)
        expect((streamError as { isRetryable?: boolean }).isRetryable).toBe(
          true,
        )
        // Human-readable rate-limit message (surfaced to the user on the
        // native runtime, which does not auto-reroute).
        expect(
          (streamError as { message: string }).message.toLowerCase(),
        ).toContain('rate limit')

        expect(rateLimitCalls).toHaveLength(1)
        expect(rateLimitCalls[0]?.window).toBe('secondary')
        // Attributed by the internal quota storage key captured at send time
        // (mirrors onQuota's requestAccountId), not the wire chatgpt-account-id.
        // The mark must be set BEFORE the body errors, so it's live when
        // OpenCode re-issues.
        expect(rateLimitCalls[0]?.accountId).toBe('fb-1')
        websocketFetch.close()
      },
    )
  })

  test('keeps a rate-limit response.failed retryable after a lifecycle frame before output', async () => {
    const rateLimitCalls: string[] = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.created' }))
          message(
            JSON.stringify({
              type: 'response.failed',
              response: {
                failed: { rate_limit_reached_type: 'secondary' },
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window) => rateLimitCalls.push(window),
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        await expect(response.text()).rejects.toBeInstanceOf(
          ResponseStreamError,
        )
        expect(rateLimitCalls).toEqual(['secondary'])
        websocketFetch.close()
      },
    )
  })

  test('marks an admission-time usage limit with the provider reset and duration before rejecting the stream', async () => {
    const resetAtSeconds = 1_784_958_366
    const rateLimitCalls: Array<{
      window: string
      accountId?: string
      resetAt?: number
      windowMinutes?: number
    }> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'usage_limit_reached',
                message: 'The usage limit has been reached',
                plan_type: 'team',
                limit_window_minutes: 10080,
                resets_at: resetAtSeconds,
                eligible_promo: null,
                resets_in_seconds: 514_504,
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window, accountId, resetAt, windowMinutes) => {
            rateLimitCalls.push({ window, accountId, resetAt, windowMinutes })
          },
        })

        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-admission-rl',
              authorization: 'Bearer tok-main',
              'x-openai-auth-quota-account': 'main',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )

        await expect(response.text()).rejects.toMatchObject({
          isRetryable: true,
        })
        expect(rateLimitCalls).toEqual([
          {
            window: 'usage_limit_reached',
            accountId: 'main',
            resetAt: resetAtSeconds * 1000,
            windowMinutes: 10080,
          },
        ])
        websocketFetch.close()
      },
    )
  })

  test('does not classify a 503 circuit-open admission error as a rate limit', async () => {
    const rateLimitCalls: string[] = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              error: {
                message: 'Service Unavailable',
                type: null,
                code: 'biscuit_baker_service_me_circuit_open',
                param: null,
              },
              status: 503,
              type: 'error',
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window) => rateLimitCalls.push(window),
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ status: 503 })
        expect(rateLimitCalls).toEqual([])
        websocketFetch.close()
      },
    )
  })

  test('classifies status 429 with another error type but leaves reset undefined for the bounded default', async () => {
    const rateLimitCalls: Array<{ window: string; resetAt?: number }> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'error',
              status: 429,
              error: {
                type: 'rate_limit_exceeded',
                message: 'Rate limit exceeded',
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window, _accountId, resetAt) =>
            rateLimitCalls.push({ window, resetAt }),
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        await expect(response.text()).rejects.toBeInstanceOf(
          ResponseStreamError,
        )
        expect(rateLimitCalls).toEqual([
          { window: 'rate_limit_exceeded', resetAt: undefined },
        ])
        const { resolveMidStreamRateLimitResetAt } = await import(
          '@cortexkit/openai-auth-core/internal'
        )
        expect(
          resolveMidStreamRateLimitResetAt(
            undefined,
            rateLimitCalls[0]!.window,
            1_000,
            60_000,
            rateLimitCalls[0]!.resetAt,
          ),
        ).toBe(61_000)
        websocketFetch.close()
      },
    )
  })

  test('marks a 429 after a lifecycle frame before output', async () => {
    const rateLimitCalls: string[] = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.created' }))
          message(
            JSON.stringify({
              type: 'error',
              status: 429,
              error: {
                type: 'rate_limit_exceeded',
                message: 'Rate limit exceeded',
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window) => rateLimitCalls.push(window),
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        await expect(response.text()).rejects.toMatchObject({
          isRetryable: true,
        })
        expect(rateLimitCalls).toEqual(['rate_limit_exceeded'])
        websocketFetch.close()
      },
    )
  })

  test('keeps websocket connection-limit admission errors on HTTP fallback without a rate-limit mark', async () => {
    const rateLimitCalls: string[] = []
    let httpRequests = 0
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'error',
              status: 400,
              error: {
                type: 'invalid_request_error',
                code: 'websocket_connection_limit_reached',
                message: 'Responses websocket connection limit reached',
              },
            }),
          )
        },
      }),
      async () => {
        const httpFetch: typeof globalThis.fetch = Object.assign(
          async () => {
            httpRequests++
            return new Response('http')
          },
          { preconnect: () => {} },
        )
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          httpFetch,
          onRateLimitReached: (window) => rateLimitCalls.push(window),
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        expect(await response.text()).toBe('http')
        expect(httpRequests).toBe(1)
        expect(rateLimitCalls).toEqual([])
        websocketFetch.close()
      },
    )
  })

  test('leaves an untyped statusless error on the benign terminal path without a rate-limit mark', async () => {
    const rateLimitCalls: string[] = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'error',
              error: { message: 'provider rejected request' },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window) => rateLimitCalls.push(window),
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const text = await response.text()

        expect(text).toContain('provider rejected request')
        expect(text).toContain('data: [DONE]')
        expect(rateLimitCalls).toEqual([])
        websocketFetch.close()
      },
    )
  })

  test('keeps admission rate-limit reroute alive after a dropped frame (no emitted output)', async () => {
    // A frame that does not parse as an event is dropped from the SSE output,
    // so it must NOT mark the stream as having emitted. If it did, a following
    // admission-time usage limit would skip the retryable reroute and silently
    // enqueue the error frame.
    const rateLimitCalls: Array<{ window: string; accountId?: string }> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message('not a json event')
          message(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'usage_limit_reached',
                message: 'The usage limit has been reached',
                resets_at: 1_784_958_366,
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window, accountId) => {
            rateLimitCalls.push({ window, accountId })
          },
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-control-frame-admission',
              authorization: 'Bearer tok-main',
              'x-openai-auth-quota-account': 'main',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )
        await expect(response.text()).rejects.toMatchObject({
          isRetryable: true,
        })
        expect(rateLimitCalls).toEqual([
          { window: 'usage_limit_reached', accountId: 'main' },
        ])
        websocketFetch.close()
      },
    )
  })

  test('falls back to HTTP when a native WebSocket upgrade fails before open', async () => {
    // The standard (non-raw) WebSocket API exposes no HTTP status/body on a
    // failed upgrade, so an admission 429 there is invisible to
    // parseRateLimitSignal. Any upgrade failure on the native client must fall
    // back to HTTP, which surfaces the real status for classification.
    let httpRequests = 0
    await withFakeWebSocket(
      ({ close }) => {
        queueMicrotask(() => close(1006, 'upgrade rejected'))
        return { autoOpen: false }
      },
      async () => {
        const httpFetch: typeof globalThis.fetch = Object.assign(
          async () => {
            httpRequests++
            return new Response('http')
          },
          { preconnect: () => {} },
        )
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          httpFetch,
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        expect(await response.text()).toBe('http')
        expect(httpRequests).toBe(1)
        websocketFetch.close()
      },
    )
  })

  test('marks and reroutes when the prewarm connection hits an admission rate limit', async () => {
    // The first request on a fresh connection prewarms (generate:false) before
    // the main turn. A usage limit on the PREWARM connection must mark the
    // account and surface a retryable error too — not only on the main
    // connection — so the re-issued turn reroutes off the exhausted account.
    const rateLimitCalls: Array<{ window: string; accountId?: string }> = []
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sent.push(parsed)
          if (parsed.generate === false) {
            message(
              JSON.stringify({
                type: 'error',
                error: {
                  type: 'usage_limit_reached',
                  message: 'The usage limit has been reached',
                  resets_at: 1_784_958_366,
                },
              }),
            )
          }
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window, accountId) => {
            rateLimitCalls.push({ window, accountId })
          },
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-prewarm-admission',
              authorization: 'Bearer tok-main',
              'x-openai-auth-quota-account': 'main',
            },
            body: JSON.stringify({
              stream: true,
              input: [
                { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
              ],
            }),
          },
        )
        await expect(response.text()).rejects.toMatchObject({
          isRetryable: true,
        })
        expect(rateLimitCalls).toEqual([
          { window: 'usage_limit_reached', accountId: 'main' },
        ])
        // Only the prewarm went out on this account; the main turn never sent.
        expect(sent).toHaveLength(1)
        expect(sent[0]).toMatchObject({ generate: false })
        websocketFetch.close()
      },
    )
  })

  test('does NOT force a retry when output already streamed before a rate-limit failure (no duplicate replay)', async () => {
    // A rate_limit_reached_type arriving AFTER meaningful output has streamed
    // must still MARK the account (steer the next turn away) but must NOT error
    // the body — OpenCode has already persisted the emitted parts, so a retry
    // would replay text / re-run tools / double-bill. The body must complete
    // normally; only the mark is set.
    const rateLimitCalls: Array<{ window: string; accountId?: string }> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          // First emit real output, THEN fail with a rate limit mid-stream.
          message(
            JSON.stringify({
              type: 'response.output_text.delta',
              delta: 'partial answer',
            }),
          )
          message(
            JSON.stringify({
              type: 'response.failed',
              response: {
                id: 'resp_rl_after_output',
                failed: { rate_limit_reached_type: 'primary' },
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          onRateLimitReached: (window, accountId) => {
            rateLimitCalls.push({ window, accountId })
          },
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-rl-after-output',
              authorization: 'Bearer tok-main',
              'x-openai-auth-quota-account': 'main',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )
        // Body must NOT reject: reading it to completion resolves.
        const text = await response.text()
        expect(text).toContain('partial answer')
        // The mark is still set so the NEXT turn reroutes off this account.
        expect(rateLimitCalls).toHaveLength(1)
        expect(rateLimitCalls[0]?.accountId).toBe('main')
        websocketFetch.close()
      },
    )
  })

  test('preserves reasoning summaries on websocket requests and forwards reasoning deltas', async () => {
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          sent.push(JSON.parse(data) as Record<string, unknown>)
          message(
            JSON.stringify({
              type: 'response.reasoning_summary_text.delta',
              item_id: 'rs_1',
              delta: 'thinking',
            }),
          )
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: 'resp_1' },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })

        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({
            reasoning: { effort: 'medium', summary: 'auto' },
            input: [],
          }),
        )

        expect(sent[0]?.reasoning).toEqual({
          effort: 'medium',
          summary: 'auto',
        })
        expect(await response.text()).toContain(
          'data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","delta":"thinking"}',
        )
        websocketFetch.close()
      },
    )
  })

  test('falls back to HTTP immediately when the websocket lane hits the connection limit', async () => {
    let httpRequests = 0
    let sockets = 0
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          sockets++
          message(
            JSON.stringify({
              type: 'error',
              status: 400,
              error: {
                type: 'invalid_request_error',
                code: 'websocket_connection_limit_reached',
                message: 'Responses websocket connection limit reached',
              },
            }),
          )
        },
      }),
      async () => {
        const httpFetch: typeof globalThis.fetch = Object.assign(
          async () => {
            httpRequests++
            return new Response('http')
          },
          { preconnect: () => {} },
        )
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          httpFetch,
        })

        const first = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const second = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        expect(await first.text()).toBe('http')
        expect(await second.text()).toBe('http')
        expect(httpRequests).toBe(2)
        expect(sockets).toBe(1)
        websocketFetch.close()
      },
    )
  })

  test('keeps rotating turn_id per user turn after a session falls back to HTTP', async () => {
    // prepareCodexRequest skips HTTP turn rotation whenever the request was
    // prepared for the WebSocket, leaving it to the pool. Once a session is
    // stuck in fallback the pool used to hand the request straight to
    // httpFetch, so nothing rotated and the session sent one frozen turn_id
    // for the rest of its life — a cross-turn cache bust on every later turn.
    const turnIds: Array<string | undefined> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'error',
              status: 400,
              error: {
                code: 'websocket_connection_limit_reached',
                message: 'Responses websocket connection limit reached',
              },
            }),
          )
        },
      }),
      async () => {
        const httpFetch: typeof globalThis.fetch = Object.assign(
          async (_input: RequestInfo | URL, init?: RequestInit) => {
            const header = new Headers(init?.headers).get(
              'x-codex-turn-metadata',
            )
            turnIds.push(
              header
                ? (JSON.parse(header) as { turn_id?: string }).turn_id
                : undefined,
            )
            return new Response('http')
          },
          { preconnect: () => {} },
        )
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          httpFetch,
          firstEventGraceMs: 1,
        })
        const turn = (input: unknown[]) => ({
          method: 'POST',
          headers: {
            'session-id': 'sess-frozen-turn',
            'x-codex-turn-metadata': JSON.stringify({
              session_id: 'thread-1',
              thread_id: 'thread-1',
              thread_source: 'user',
              turn_id: 'initial-turn',
              turn_started_at_unix_ms: 1,
              request_kind: 'turn',
              window_id: 'window-1',
            }),
          },
          body: JSON.stringify({ stream: true, input }),
        })

        // Turn 1 trips the connection limit and pins the session to HTTP.
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn([
            { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
          ]),
        )
        // A tool continuation inside the SAME turn must not rotate.
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn([
            { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
            { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
          ]),
        )
        // A genuinely new user turn must rotate.
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn([
            { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
            { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
            { role: 'user', content: [{ type: 'input_text', text: 'two' }] },
          ]),
        )

        expect(turnIds).toHaveLength(3)
        // The stale inbound turn_id never survives to the wire.
        expect(turnIds).not.toContain('initial-turn')
        // Tool continuation reuses the turn; the new user turn mints a new one.
        expect(turnIds[1]).toBe(turnIds[0])
        expect(turnIds[2]).not.toBe(turnIds[0])
        websocketFetch.close()
      },
    )
  })

  test('sanitizes websocket-shaped requests before HTTP fallback', async () => {
    let fallbackInit: RequestInit | undefined
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'error',
              status: 400,
              error: {
                code: 'websocket_connection_limit_reached',
                message: 'Responses websocket connection limit reached',
              },
            }),
          )
        },
      }),
      async () => {
        const httpFetch: typeof globalThis.fetch = Object.assign(
          async (_input: RequestInfo | URL, init?: RequestInit) => {
            fallbackInit = init
            return new Response('http')
          },
          { preconnect: () => {} },
        )
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          httpFetch,
          firstEventGraceMs: 1,
        })

        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({
            input: [],
            client_metadata: {
              keep: 'stable',
              'x-codex-installation-id': 'install-1',
              'x-codex-window-id': 'window-1',
              'x-codex-turn-metadata': '{"turn_id":"ws-only"}',
              'x-codex-ws-stream-request-start-ms': '12345',
              ws_request_header_x_openai_internal_codex_responses_lite: 'true',
            },
          }),
        )

        expect(await response.text()).toBe('http')
        if (!fallbackInit) throw new Error('missing fallback init')
        const headers = new Headers(fallbackInit.headers)
        expect(headers.get('accept')).toBe('text/event-stream')
        expect(headers.get('content-type')).toBe('application/json')
        expect(headers.get('x-openai-internal-codex-responses-lite')).toBe(
          'true',
        )
        const fallbackBody = JSON.parse(String(fallbackInit.body)) as Record<
          string,
          unknown
        >
        expect(fallbackBody.client_metadata).toEqual({
          keep: 'stable',
          'x-codex-installation-id': 'install-1',
          'x-codex-window-id': 'window-1',
        })
        websocketFetch.close()
      },
    )
  })

  test('keeps the full first request after prewarm so historical tool outputs keep their tool calls', async () => {
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sent.push(parsed)
          message(
            JSON.stringify({
              type: 'response.completed',
              response: {
                id: parsed.generate === false ? 'resp_prewarm' : 'resp_main',
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })

        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
              {
                type: 'function_call',
                call_id: 'call_1',
                name: 'read',
                arguments: '{"filePath":"README.md"}',
              },
              {
                type: 'function_call_output',
                call_id: 'call_1',
                output: 'contents',
              },
            ],
          }),
        )

        expect(sent).toHaveLength(2)
        expect(sent[0]).toMatchObject({
          generate: false,
          input: [],
        })
        expect(sent[1]).toMatchObject({
          previous_response_id: 'resp_prewarm',
          input: [
            { type: 'message', role: 'user' },
            { type: 'function_call', call_id: 'call_1' },
            { type: 'function_call_output', call_id: 'call_1' },
          ],
        })
        websocketFetch.close()
      },
    )
  })

  // Guards a property that currently holds structurally rather than by any one
  // line: the peer's close destroys the socket, and continuation state lives on
  // that socket, so a chain cannot outlive the response it was refused on.
  // Removing the continuation reset, the entry invalidation, or both leaves
  // this green. It is here for the change that would break it — reconnecting
  // and resuming a chain across a dead socket.
  test('a killed continuation is not chained to again; the retry re-sends full input', async () => {
    const sent: Array<Record<string, unknown>> = []
    let killed = false
    await withFakeWebSocket(
      ({ message, close }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sent.push(parsed)
          const isPrewarm = parsed.generate === false
          // Kill the first tool continuation the way the peer does: a clean FIN
          // with no close frame, before anything streams. A main request that
          // merely follows a prewarm also carries previous_response_id, so the
          // tool output is what identifies the continuation under test.
          const isToolContinuation =
            Array.isArray(parsed.input) &&
            parsed.input.some(
              (item) =>
                typeof item === 'object' &&
                item !== null &&
                (item as Record<string, unknown>).type ===
                  'function_call_output',
            )
          if (!isPrewarm && !killed && isToolContinuation) {
            killed = true
            close(1006, 'socket closed')
            return
          }
          if (!isPrewarm) {
            message(
              JSON.stringify({
                type: 'response.output_item.done',
                item: {
                  type: 'function_call',
                  call_id: 'call_1',
                  name: 'bash',
                },
              }),
            )
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: {
                id: isPrewarm
                  ? `resp_prewarm_${sent.length}`
                  : `resp_main_${sent.length}`,
              },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const toolTurn = () =>
          websocketFetch(
            'https://example.test/backend-api/codex/responses',
            streamRequest({
              input: [
                {
                  role: 'user',
                  content: [{ type: 'input_text', text: 'one' }],
                },
                { type: 'function_call', call_id: 'call_1', name: 'bash' },
                {
                  type: 'function_call_output',
                  call_id: 'call_1',
                  output: 'ok',
                },
              ],
            }),
          )

        await (
          await websocketFetch(
            'https://example.test/backend-api/codex/responses',
            streamRequest({
              input: [
                {
                  role: 'user',
                  content: [{ type: 'input_text', text: 'one' }],
                },
              ],
            }),
          )
        ).text()

        // Same turn, so no prewarm: this chains to the prior response and sends
        // only the suffix. It dies before output.
        try {
          const dying = await toolTurn()
          await dying.text()
        } catch {
          // The failure is the point; the retry below is what is under test.
        }

        // The host reissues the identical request.
        await (await toolTurn()).text()

        const mains = sent.filter((s) => s.generate !== false)
        const killedRequest = mains.at(-2)
        const retried = mains.at(-1)
        // The killed attempt was a trimmed suffix against the prior response.
        expect(killedRequest?.previous_response_id).toBe('resp_main_2')
        expect(killedRequest?.input).toHaveLength(1)
        // The retry must not chain to the response the peer refused to serve.
        // It opens a fresh socket, so it may chain to that socket's own prewarm
        // — what matters is that it carries the whole input rather than the
        // suffix it would send if the killed chain had survived.
        expect(retried?.previous_response_id).not.toBe('resp_main_2')
        expect(retried?.input).toHaveLength(3)
        websocketFetch.close()
      },
    )
  })

  test('prewarms again for a fresh user turn instead of continuing from the prior turn response', async () => {
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sent.push(parsed)
          const isPrewarm = parsed.generate === false
          const id = isPrewarm
            ? `resp_prewarm_${sent.length}`
            : `resp_main_${sent.length}`
          // A real main response finalizes the tool call it makes (emits its
          // output_item.done). That's what makes call_1 safe to trim from the
          // next continuation.
          if (!isPrewarm) {
            message(
              JSON.stringify({
                type: 'response.output_item.done',
                item: {
                  type: 'function_call',
                  call_id: 'call_1',
                  name: 'bash',
                },
              }),
            )
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })

        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
            ],
          }),
        )
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
              { type: 'function_call', call_id: 'call_1', name: 'bash' },
              { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
            ],
          }),
        )
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
              { type: 'function_call', call_id: 'call_1', name: 'bash' },
              { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
              {
                role: 'assistant',
                content: [{ type: 'output_text', text: 'done' }],
              },
              { role: 'user', content: [{ type: 'input_text', text: 'two' }] },
            ],
          }),
        )

        expect(sent).toHaveLength(5)
        expect(sent[0]).toMatchObject({ generate: false, input: [] })
        expect(sent[1]?.previous_response_id).toBe('resp_prewarm_1')
        expect(sent[2]).toMatchObject({
          previous_response_id: 'resp_main_2',
          input: [{ type: 'function_call_output', call_id: 'call_1' }],
        })
        expect(sent[3]).toMatchObject({ generate: false, input: [] })
        expect(sent[4]?.previous_response_id).toBe('resp_prewarm_4')
        expect(sent[4]?.input).toHaveLength(5)
        websocketFetch.close()
      },
    )
  })

  test('reuses the socket and its continuation chain across a same-account token refresh', async () => {
    // An OAuth refresh changes the bearer on a routine cadence. If the pool key
    // includes the token, the next turn lands on a different key, gets a cold
    // socket, and loses the previous_response_id chain (continuation is
    // connection scoped) — a full prompt-cache bust for an event that is not a
    // account change at all. Same ChatGPT identity must mean the same socket.
    const sent: Array<Record<string, unknown>> = []
    let sockets = 0
    await withFakeWebSocket(
      ({ message }) => {
        sockets++
        return {
          send(data) {
            const parsed = JSON.parse(data) as Record<string, unknown>
            sent.push(parsed)
            message(
              JSON.stringify({
                type: 'response.completed',
                response: {
                  id:
                    parsed.generate === false
                      ? `resp_prewarm_${sent.length}`
                      : `resp_main_${sent.length}`,
                },
              }),
            )
          },
        }
      },
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const turn = (token: string, body: Record<string, unknown>) => ({
          method: 'POST',
          headers: {
            'session-id': 'sess-refresh',
            authorization: `Bearer ${token}`,
            'chatgpt-account-id': 'chatgpt-stable-same',
            'x-openai-auth-quota-account': 'main',
          },
          body: JSON.stringify({ stream: true, ...body }),
        })

        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn('tok-before-refresh', {
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
            ],
          }),
        )
        // Same account, refreshed bearer.
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn('tok-after-refresh', {
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
              { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
            ],
          }),
        )

        // One socket across both turns: the refresh did not re-key the pool.
        expect(sockets).toBe(1)
        // Exactly one prewarm (the cold start). A re-key would prewarm again.
        expect(sent.filter((body) => body.generate === false)).toHaveLength(1)
        // The chain survived: the post-refresh turn continues from the prior
        // response rather than replaying the whole conversation cold.
        expect(sent[2]?.previous_response_id).toBe('resp_main_2')
        expect(sent[2]?.input).toEqual([
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
        ])
        websocketFetch.close()
      },
    )
  })

  test('never reuses a socket across two ChatGPT identities on the same session', async () => {
    // The isolation the token hash used to provide must survive keying on
    // identity: two different accounts sharing one session must never share a
    // socket, or one account's codex.rate_limits frames and continuation chain
    // leak into the other.
    const sent: Array<Record<string, unknown>> = []
    let sockets = 0
    await withFakeWebSocket(
      ({ message }) => {
        sockets++
        return {
          send(data) {
            const parsed = JSON.parse(data) as Record<string, unknown>
            sent.push(parsed)
            message(
              JSON.stringify({
                type: 'response.completed',
                response: {
                  id:
                    parsed.generate === false
                      ? `resp_prewarm_${sent.length}`
                      : `resp_main_${sent.length}`,
                },
              }),
            )
          },
        }
      },
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const turn = (accountId: string) => ({
          method: 'POST',
          headers: {
            'session-id': 'sess-switch',
            authorization: 'Bearer tok-shared',
            'chatgpt-account-id': accountId,
            // Both are the primary account at their turn, so the internal quota
            // key is 'main' for both. It therefore cannot be an isolation key.
            'x-openai-auth-quota-account': 'main',
          },
          body: JSON.stringify({
            stream: true,
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
            ],
          }),
        })

        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn('chatgpt-account-a'),
        )
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn('chatgpt-account-b'),
        )

        // A fresh socket per identity, each with its own cold-start prewarm.
        expect(sockets).toBe(2)
        expect(sent.filter((body) => body.generate === false)).toHaveLength(2)
        // Account B never inherits A's chain.
        expect(sent[3]?.previous_response_id).toBe('resp_prewarm_3')
        websocketFetch.close()
      },
    )
  })

  test('never shares a socket between two seats of one ChatGPT workspace', async () => {
    // Two people of one workspace send the same `chatgpt-account-id` header
    // (the workspace id), but they are two accounts with separate allowances
    // and continuation chains. Only the bearer tells them apart.
    const jwt = (auth: Record<string, string>, nonce: string) =>
      `e30.${Buffer.from(
        JSON.stringify({ nonce, 'https://api.openai.com/auth': auth }),
      ).toString('base64url')}.sig`
    const seat = (person: string) => ({
      chatgpt_account_id: 'workspace-shared',
      chatgpt_user_id: person,
      chatgpt_account_user_id: `${person}__workspace-shared`,
    })
    const sent: Array<Record<string, unknown>> = []
    let sockets = 0
    await withFakeWebSocket(
      ({ message }) => {
        sockets++
        return {
          send(data) {
            const parsed = JSON.parse(data) as Record<string, unknown>
            sent.push(parsed)
            message(
              JSON.stringify({
                type: 'response.completed',
                response: { id: `resp_${sent.length}` },
              }),
            )
          },
        }
      },
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const turn = (bearer: string) => ({
          method: 'POST',
          headers: {
            'session-id': 'sess-seats',
            authorization: `Bearer ${bearer}`,
            'chatgpt-account-id': 'workspace-shared',
            'x-openai-auth-quota-account': 'main',
          },
          body: JSON.stringify({
            stream: true,
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
            ],
          }),
        })
        const url = 'https://example.test/backend-api/codex/responses'

        await websocketFetch(url, turn(jwt(seat('user-a'), 'a1')))
        await websocketFetch(url, turn(jwt(seat('user-b'), 'b1')))
        expect(sockets).toBe(2)
        // A refreshed token of the first seat goes back to that seat's socket.
        await websocketFetch(url, turn(jwt(seat('user-a'), 'a2')))
        expect(sockets).toBe(2)
        websocketFetch.close()
      },
    )
  })

  test('isolates two identity-less accounts that share the internal quota key', async () => {
    // Guards the fallback branch specifically. The internal quota key is the
    // literal 'main' for whichever account is primary, so it cannot stand in
    // for identity: keying on it would let a re-login to a different account
    // inherit the previous account's socket. With no wire identity present,
    // the bearer token is the only thing separating these two, and it must
    // still do so.
    const sent: Array<Record<string, unknown>> = []
    let sockets = 0
    await withFakeWebSocket(
      ({ message }) => {
        sockets++
        return {
          send(data) {
            const parsed = JSON.parse(data) as Record<string, unknown>
            sent.push(parsed)
            message(
              JSON.stringify({
                type: 'response.completed',
                response: {
                  id:
                    parsed.generate === false
                      ? `resp_prewarm_${sent.length}`
                      : `resp_main_${sent.length}`,
                },
              }),
            )
          },
        }
      },
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const turn = (token: string) => ({
          method: 'POST',
          headers: {
            'session-id': 'sess-no-identity',
            authorization: `Bearer ${token}`,
            // No chatgpt-account-id on the wire.
            'x-openai-auth-quota-account': 'main',
          },
          body: JSON.stringify({
            stream: true,
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
            ],
          }),
        })

        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn('tok-account-a'),
        )
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          turn('tok-account-b'),
        )

        expect(sockets).toBe(2)
        expect(sent.filter((body) => body.generate === false)).toHaveLength(2)
        expect(sent[3]?.previous_response_id).toBe('resp_prewarm_3')
        websocketFetch.close()
      },
    )
  })

  test('preserves turn_id across a reconnect in the same tool loop', async () => {
    const sent: Array<Record<string, unknown>> = []
    let sockets = 0
    await withFakeWebSocket(
      ({ message }) => {
        sockets++
        return {
          send(data) {
            const parsed = JSON.parse(data) as Record<string, unknown>
            sent.push(parsed)
            message(
              JSON.stringify({
                type: 'response.completed',
                response: {
                  id:
                    parsed.generate === false
                      ? `resp_prewarm_${sent.length}`
                      : `resp_main_${sent.length}`,
                },
              }),
            )
          },
        }
      },
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          maxConnectionAge: 0,
        })
        const url = 'https://example.test/backend-api/codex/responses'
        const user = {
          role: 'user',
          content: [{ type: 'input_text', text: 'go' }],
        }
        const call = { type: 'function_call', call_id: 'call_1', name: 'read' }
        const output = {
          type: 'function_call_output',
          call_id: 'call_1',
          output: 'ok',
        }

        await websocketFetch(
          url,
          streamRequest({
            input: [user],
            client_metadata: body([]).client_metadata,
          }),
        )
        await websocketFetch(
          url,
          streamRequest({
            input: [user, call, output],
            client_metadata: body([]).client_metadata,
          }),
        )

        const mainRequests = sent.filter(
          (request) => request.generate !== false,
        )
        expect(sockets).toBe(2)
        expect(mainRequests).toHaveLength(2)
        const firstMain = mainRequests[0]
        const secondMain = mainRequests[1]
        if (!firstMain || !secondMain) throw new Error('missing main requests')
        expect(secondMain.input).toEqual([
          { ...user, type: 'message' },
          call,
          output,
        ])
        expect(turnID(secondMain)).toBe(turnID(firstMain))
        websocketFetch.close()
      },
    )
  })

  test('keeps an unfinalized (aborted) function_call inline while trimming the finalized one in the same continuation', async () => {
    // Reproduces the real 400 "No tool call found for function call output":
    // a turn's response finalizes call_final but aborts mid-emission of call_aborted.
    // Both come back next turn as function_call+output pairs. The finalized one is
    // safe to trim (it's in previous_response_id's response); the aborted one is NOT
    // there, so trimming its function_call orphans its output -> 400. The aborted
    // function_call must be kept inline; the finalized one must still be trimmed.
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sent.push(parsed)
          const isPrewarm = parsed.generate === false
          const id = isPrewarm
            ? `resp_prewarm_${sent.length}`
            : `resp_main_${sent.length}`
          if (!isPrewarm) {
            // The main response finalizes ONLY call_final. call_aborted is
            // emitted by the model but interrupted before its output_item.done,
            // so it never enters the finalized set.
            message(
              JSON.stringify({
                type: 'response.output_item.done',
                item: {
                  type: 'function_call',
                  call_id: 'call_final',
                  name: 'read',
                },
              }),
            )
          }
          message(
            JSON.stringify({ type: 'response.completed', response: { id } }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })

        // Turn 1: fresh user turn -> prewarm + main. Main finalizes call_final only.
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'go' }] },
            ],
          }),
        )

        // Turn 2: tool continuation. OpenCode replays BOTH calls as
        // function_call+output pairs (the aborted one too).
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({
            input: [
              { role: 'user', content: [{ type: 'input_text', text: 'go' }] },
              { type: 'function_call', call_id: 'call_final', name: 'read' },
              {
                type: 'function_call_output',
                call_id: 'call_final',
                output: 'ok',
              },
              {
                type: 'function_call',
                call_id: 'call_aborted',
                name: 'aft_zoom',
              },
              {
                type: 'function_call_output',
                call_id: 'call_aborted',
                output: '[aborted]',
              },
            ],
          }),
        )

        const continuation = sent[2]
        expect(continuation?.previous_response_id).toBe('resp_main_2')
        // Finalized call: function_call trimmed, output kept.
        // Aborted call: BOTH function_call and output kept (inline match).
        expect(continuation?.input).toEqual([
          { type: 'function_call_output', call_id: 'call_final', output: 'ok' },
          { type: 'function_call', call_id: 'call_aborted', name: 'aft_zoom' },
          {
            type: 'function_call_output',
            call_id: 'call_aborted',
            output: '[aborted]',
          },
        ])
        websocketFetch.close()
      },
    )
  })

  test('still trims a call finalized several responses back when its body item is delayed (cumulative chain set)', async () => {
    // Models staggered parallel tool calls. R1 finalizes call_A AND call_B, but
    // call_A's tool runs slow: its function_call/output do not appear in the body
    // until turn 3 — AFTER the immediately-chained response (R2). The finalized set
    // must be CUMULATIVE across the whole previous_response_id chain, not just the
    // latest response, so call_A (finalized back in R1) is still trimmed. A
    // latest-response-only set would only know call_C and would wrongly re-send
    // call_A's function_call inline — a duplicate the chained context already has.
    const sent: Array<Record<string, unknown>> = []
    let main = 0
    const finalizedByResponse: Record<number, string[]> = {
      1: ['call_A', 'call_B'],
      2: ['call_C'],
    }
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sent.push(parsed)
          if (parsed.generate === false) {
            message(
              JSON.stringify({
                type: 'response.completed',
                response: { id: 'resp_prewarm' },
              }),
            )
            return
          }
          main += 1
          for (const callId of finalizedByResponse[main] ?? []) {
            message(
              JSON.stringify({
                type: 'response.output_item.done',
                item: { type: 'function_call', call_id: callId, name: 'read' },
              }),
            )
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: `resp_main_${main}` },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const url = 'https://example.test/backend-api/codex/responses'
        const user = {
          role: 'user',
          content: [{ type: 'input_text', text: 'go' }],
        }
        const fc = (id: string) => ({
          type: 'function_call',
          call_id: id,
          name: 'read',
        })
        const out = (id: string) => ({
          type: 'function_call_output',
          call_id: id,
          output: id,
        })

        // Turn 1: [user] -> prewarm + R1 (finalizes call_A and call_B).
        await websocketFetch(url, streamRequest({ input: [user] }))
        // Turn 2: only call_B's result is ready (call_A still running). R2 makes call_C.
        await websocketFetch(
          url,
          streamRequest({ input: [user, fc('call_B'), out('call_B')] }),
        )
        // Turn 3: call_A finally lands (finalized way back in R1) alongside call_C's result.
        await websocketFetch(
          url,
          streamRequest({
            input: [
              user,
              fc('call_B'),
              out('call_B'),
              fc('call_A'),
              out('call_A'),
              fc('call_C'),
              out('call_C'),
            ],
          }),
        )

        // Turn-3 suffix = [fc_A, out_A, fc_C, out_C]. call_A (R1) and call_C (R2)
        // are both in the cumulative chain set -> both function_calls trimmed,
        // both outputs kept. No duplicate fc_A re-sent.
        const last = sent[sent.length - 1]
        expect(last?.input).toEqual([out('call_A'), out('call_C')])
        websocketFetch.close()
      },
    )
  })

  test('resets the finalized set after an unchained full replay so a later continuation does not trim a call the chain target lacks', async () => {
    // Guards the round-2 hole: the cumulative finalized set must NOT be inherited
    // across a request that was sent WITHOUT previous_response_id. Sequence:
    //  - R1 finalizes call_B.
    //  - A turn appends only a droppable item (an assistant message), so the
    //    continuation suffix filters to empty -> withContinuation sends the full
    //    body UNCHAINED (no previous_response_id). Its response (R2) does NOT
    //    contain call_B.
    //  - A later turn sends call_B's function_call+output. If the finalized set had
    //    been inherited across the unchained break, call_B would be trimmed and
    //    chained to R2 (which lacks it) -> orphan -> 400. It must be kept inline.
    const sent: Array<Record<string, unknown>> = []
    let main = 0
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sent.push(parsed)
          if (parsed.generate === false) {
            message(
              JSON.stringify({
                type: 'response.completed',
                response: { id: 'resp_prewarm' },
              }),
            )
            return
          }
          main += 1
          // Only R1 finalizes call_B. R2 (the unchained full replay) finalizes nothing.
          if (main === 1) {
            message(
              JSON.stringify({
                type: 'response.output_item.done',
                item: {
                  type: 'function_call',
                  call_id: 'call_B',
                  name: 'read',
                },
              }),
            )
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: `resp_main_${main}` },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const url = 'https://example.test/backend-api/codex/responses'
        const user = {
          role: 'user',
          content: [{ type: 'input_text', text: 'go' }],
        }
        const assistant = {
          role: 'assistant',
          content: [{ type: 'output_text', text: 'thinking' }],
        }
        const fcB = { type: 'function_call', call_id: 'call_B', name: 'read' }
        const outB = {
          type: 'function_call_output',
          call_id: 'call_B',
          output: 'b',
        }

        // Turn 1: [user] -> prewarm + R1 (finalizes call_B).
        await websocketFetch(url, streamRequest({ input: [user] }))
        // Turn 2: appends only an assistant message -> suffix filters to empty ->
        // sent as an UNCHAINED full replay (no previous_response_id). R2 response.
        await websocketFetch(url, streamRequest({ input: [user, assistant] }))
        const r2 = sent[sent.length - 1]
        expect(r2?.previous_response_id).toBeUndefined()
        // Turn 3: call_B's invocation+output land. Must be kept inline (chained to
        // R2, which does not contain call_B).
        await websocketFetch(
          url,
          streamRequest({ input: [user, assistant, fcB, outB] }),
        )
        const r3 = sent[sent.length - 1]
        expect(r3?.previous_response_id).toBe('resp_main_2')
        expect(r3?.input).toEqual([fcB, outB])
        websocketFetch.close()
      },
    )
  })

  test('treats custom_tool_call symmetrically: trims finalized, keeps unfinalized inline', async () => {
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sent.push(parsed)
          const isPrewarm = parsed.generate === false
          if (!isPrewarm) {
            message(
              JSON.stringify({
                type: 'response.output_item.done',
                item: { type: 'custom_tool_call', call_id: 'ct_final' },
              }),
            )
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: isPrewarm ? 'resp_prewarm' : 'resp_main' },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const url = 'https://example.test/backend-api/codex/responses'
        const user = {
          role: 'user',
          content: [{ type: 'input_text', text: 'go' }],
        }
        await websocketFetch(url, streamRequest({ input: [user] }))
        await websocketFetch(
          url,
          streamRequest({
            input: [
              user,
              { type: 'custom_tool_call', call_id: 'ct_final' },
              {
                type: 'custom_tool_call_output',
                call_id: 'ct_final',
                output: 'ok',
              },
              { type: 'custom_tool_call', call_id: 'ct_aborted' },
              {
                type: 'custom_tool_call_output',
                call_id: 'ct_aborted',
                output: '[aborted]',
              },
            ],
          }),
        )
        const last = sent[sent.length - 1]
        expect(last?.input).toEqual([
          {
            type: 'custom_tool_call_output',
            call_id: 'ct_final',
            output: 'ok',
          },
          { type: 'custom_tool_call', call_id: 'ct_aborted' },
          {
            type: 'custom_tool_call_output',
            call_id: 'ct_aborted',
            output: '[aborted]',
          },
        ])
        websocketFetch.close()
      },
    )
  })

  test('removes websocket pool entries by original OpenCode session id', async () => {
    let sockets = 0
    const sent: Array<Record<string, unknown>> = []
    await withFakeWebSocket(
      ({ message }) => {
        sockets++
        return {
          send(data) {
            const parsed = JSON.parse(data) as Record<string, unknown>
            sent.push(parsed)
            message(
              JSON.stringify({
                type: 'response.completed',
                response: {
                  id:
                    parsed.generate === false
                      ? `resp_prewarm_${sockets}`
                      : `resp_main_${sockets}`,
                },
              }),
            )
          },
        }
      },
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const request = streamRequest({
          input: [
            { role: 'user', content: [{ type: 'input_text', text: 'one' }] },
          ],
        })
        request.headers = {
          'session-id': 'codex-thread-id',
          [DUMP_SESSION_HEADER]: 'ses_original',
        }

        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          request,
        )
        websocketFetch.remove('ses_original')
        await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          request,
        )

        expect(sockets).toBe(2)
        expect(sent.filter((body) => body.generate === false)).toHaveLength(2)
        websocketFetch.close()
      },
    )
  })

  test('idle-prunes websocket fallback entries so a later turn can retry websocket', async () => {
    let sockets = 0
    let httpRequests = 0
    await withFakeWebSocket(
      ({ message }) => {
        sockets++
        const socketNumber = sockets
        return {
          send() {
            if (socketNumber === 1) {
              message(
                JSON.stringify({
                  type: 'error',
                  status: 400,
                  error: {
                    code: 'websocket_connection_limit_reached',
                    message: 'Responses websocket connection limit reached',
                  },
                }),
              )
              return
            }
            message(
              JSON.stringify({
                type: 'response.completed',
                response: { id: `resp_${socketNumber}` },
              }),
            )
          },
        }
      },
      async () => {
        const httpFetch: typeof globalThis.fetch = Object.assign(
          async () => {
            httpRequests++
            return new Response('http')
          },
          { preconnect: () => {} },
        )
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          httpFetch,
          idleTimeout: 1,
        })

        const first = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        expect(await first.text()).toBe('http')
        await new Promise((resolve) => setTimeout(resolve, 20))
        const second = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        expect(await second.text()).toContain('[DONE]')
        expect(httpRequests).toBe(1)
        expect(sockets).toBe(2)
        websocketFetch.close()
      },
    )
  })

  test('returns response headers without waiting for first websocket event', async () => {
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          // Delay the first provider event. The fetch wrapper must still
          // resolve response headers before this arrives.
          setTimeout(() => {
            message(
              JSON.stringify({
                type: 'response.completed',
                response: { id: 'resp_delayed' },
              }),
            )
          }, 20)
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          firstEventGraceMs: 0,
        })
        const started = Date.now()

        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        expect(Date.now() - started).toBeLessThan(100)
        expect(response.status).toBe(200)
        expect(await response.text()).toContain('[DONE]')
        websocketFetch.close()
      },
    )
  })

  test('surfaces websocket stream failures as retryable AI SDK API errors', async () => {
    await withFakeWebSocket(
      ({ close }) => ({
        send() {
          close(1006, 'connection dropped')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          firstEventGraceMs: 0,
        })

        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const error = await response.text().then(
          () => undefined,
          (caught) => caught,
        )

        expect(APICallError.isInstance(error)).toBe(true)
        expect(error).toMatchObject({
          isRetryable: true,
          name: 'ProviderResponseStreamError',
        })
        websocketFetch.close()
      },
    )
  })

  test('keeps a socket error before output retryable', async () => {
    await withFakeWebSocket(
      ({ error }) => ({
        send() {
          error('connection dropped')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          firstEventGraceMs: 0,
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const error = await response.text().then(
          () => undefined,
          (caught) => caught,
        )

        expect(error).toBeInstanceOf(ResponseStreamError)
        expect(error).toMatchObject({ isRetryable: true })
        websocketFetch.close()
      },
    )
  })

  test('keeps a socket error after a lifecycle frame but before output retryable', async () => {
    let failSocket: () => void = () => {
      throw new Error('socket failure was not initialized')
    }
    await withFakeWebSocket(
      ({ error, message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.created' }))
          failSocket = () => error('connection dropped')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const reader = response.body!.getReader()

        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'response.created',
        )
        failSocket()
        const error = await reader.read().then(
          () => undefined,
          (caught) => caught,
        )

        expect(error).toBeInstanceOf(ResponseStreamError)
        expect(error).toMatchObject({ isRetryable: true })
        websocketFetch.close()
      },
    )
  })

  test('surfaces a socket error after output without a retryable stream marker', async () => {
    let failSocket: () => void = () => {
      throw new Error('socket failure was not initialized')
    }
    await withFakeWebSocket(
      ({ error, message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.output_text.delta' }))
          failSocket = () => error('connection dropped')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const reader = response.body!.getReader()

        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'response.output_text.delta',
        )
        failSocket()
        const error = await reader.read().then(
          () => undefined,
          (caught) => caught,
        )

        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(ResponseStreamError)
        expect(APICallError.isInstance(error)).toBe(false)
        websocketFetch.close()
      },
    )
  })

  test('surfaces an early close after output without a retryable stream marker', async () => {
    let failSocket: () => void = () => {
      throw new Error('socket failure was not initialized')
    }
    await withFakeWebSocket(
      ({ close, message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.output_text.delta' }))
          failSocket = () => close(1006, 'connection dropped')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const reader = response.body!.getReader()

        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'response.output_text.delta',
        )
        failSocket()
        const error = await reader.read().then(
          () => undefined,
          (caught) => caught,
        )

        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(ResponseStreamError)
        expect(APICallError.isInstance(error)).toBe(false)
        websocketFetch.close()
      },
    )
  })

  test('surfaces an idle timeout after output without a retryable stream marker', async () => {
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.output_text.delta' }))
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          idleTimeout: 1,
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const reader = response.body!.getReader()

        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'response.output_text.delta',
        )
        await new Promise((resolve) => setTimeout(resolve, 20))
        const error = await reader.read().then(
          () => undefined,
          (caught) => caught,
        )

        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(ResponseStreamError)
        expect(APICallError.isInstance(error)).toBe(false)
        websocketFetch.close()
      },
    )
  })

  test('surfaces a binary frame after output without a retryable stream marker', async () => {
    let failSocket: () => void = () => {
      throw new Error('socket failure was not initialized')
    }
    await withFakeWebSocket(
      ({ binary, message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.output_text.delta' }))
          failSocket = () => binary(new Uint8Array([1]))
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const reader = response.body!.getReader()

        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'response.output_text.delta',
        )
        failSocket()
        const error = await reader.read().then(
          () => undefined,
          (caught) => caught,
        )

        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe(TERMINAL_AFTER_OUTPUT_MESSAGE)
        expect(error).not.toBeInstanceOf(ResponseStreamError)
        expect(APICallError.isInstance(error)).toBe(false)
        websocketFetch.close()
      },
    )
  })

  test('surfaces a connection-limit callback failure after output without a retryable stream marker', async () => {
    let failSocket: () => void = () => {
      throw new Error('socket failure was not initialized')
    }
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.output_text.delta' }))
          failSocket = () =>
            message(
              JSON.stringify({
                type: 'error',
                error: {
                  code: 'websocket_connection_limit_reached',
                  message: 'Responses websocket connection limit reached',
                },
              }),
            )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const reader = response.body!.getReader()

        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'response.output_text.delta',
        )
        failSocket()
        const error = await reader.read().then(
          () => undefined,
          (caught) => caught,
        )

        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(ResponseStreamError)
        expect(APICallError.isInstance(error)).toBe(false)
        websocketFetch.close()
      },
    )
  })

  test('surfaces a wrapped 503 after output without a retryable stream marker', async () => {
    let failSocket: () => void = () => {
      throw new Error('socket failure was not initialized')
    }
    await withFakeWebSocket(
      ({ message }) => ({
        send() {
          message(JSON.stringify({ type: 'response.output_text.delta' }))
          failSocket = () =>
            message(
              JSON.stringify({
                type: 'error',
                status: 503,
                // Wording the host's retry patterns match: it must not be
                // what reaches the host after output.
                error: { message: 'Service Unavailable' },
              }),
            )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )
        const reader = response.body!.getReader()

        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'response.output_text.delta',
        )
        failSocket()
        const error = await reader.read().then(
          () => undefined,
          (caught) => caught,
        )

        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(ResponseStreamError)
        expect(APICallError.isInstance(error)).toBe(false)
        expect((error as Error).message).toBe(TERMINAL_AFTER_OUTPUT_MESSAGE)
        websocketFetch.close()
      },
    )
  })

  test('preserves provider header timeout abort reason so OpenCode can retry it', async () => {
    class HeaderTimeoutError extends Error {
      override readonly name = 'ProviderHeaderTimeoutError'
      readonly ms = 10_000
    }

    await withFakeWebSocket(
      () => ({ autoOpen: false }),
      async () => {
        const controller = new AbortController()
        const reason = new HeaderTimeoutError(
          'Provider response headers timed out after 10000ms',
        )
        const connection = connectResponsesWebSocket({
          url: 'wss://example.test/backend-api/codex/responses',
          headers: {},
          signal: controller.signal,
        })

        controller.abort(reason)
        let caught: unknown
        try {
          await connection
        } catch (error) {
          caught = error
        }
        expect(caught).toBe(reason)
      },
    )
  })

  test('a 1009 after output has streamed fails with the size and no retry', async () => {
    await withFakeWebSocket(
      ({ message, close }) => ({
        send(data) {
          if (data.length > 5000) {
            // Output first: past this point the turn cannot move to another
            // transport without replaying what the user already saw.
            message(
              JSON.stringify({
                type: 'response.output_item.done',
                item: { type: 'message', id: 'msg_1' },
              }),
            )
            close(1009, '')
            return
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: 'resp_prewarm' },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [{ note: 'x'.repeat(20000) }] }),
        )

        let caught: unknown
        try {
          await response.text()
        } catch (error) {
          caught = error
        }

        // Not a retryable APICallError: after output, replaying would repeat
        // text and re-run tools, so the turn ends here.
        expect(APICallError.isInstance(caught)).toBe(false)
        const failure = caught as Error
        expect(failure.message).toBe(TERMINAL_AFTER_OUTPUT_MESSAGE)
        // The size and the close code are diagnostics, and they travel in the
        // log rather than the surfaced message, which the host pattern-matches.
        expect(failure.message).not.toMatch(/request was \d/)
        websocketFetch.close()
      },
    )
  })

  test('a 1009 arriving after the first-event grace still finishes over HTTP', async () => {
    const httpCalls: string[] = []
    await withFakeWebSocket(
      ({ message, close }) => ({
        send(data) {
          if (data.length > 5000) {
            // A large body is still being written when the grace expires, and
            // the peer only refuses it after reading enough to judge. The
            // verdict therefore lands after the response was handed to the
            // caller, which is the case this path exists for.
            setTimeout(() => close(1009, ''), 40)
            return
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: 'resp_prewarm' },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
          firstEventGraceMs: 5,
          httpFetch: (async (input: URL | RequestInfo) => {
            httpCalls.push(String(input))
            return new Response('{"ok":true}', { status: 200 })
          }) as unknown as typeof fetch,
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [{ note: 'x'.repeat(20000) }] }),
        )

        // The turn survives on the transport that does not impose the limit,
        // instead of failing or resending the same oversized frame. The switch
        // happens while the body is being read, which is after the response
        // itself was handed back.
        expect(await response.text()).toBe('{"ok":true}')
        expect(httpCalls).toHaveLength(1)
        websocketFetch.close()
      },
    )
  })

  test('a 1009 keeps only the affected session on HTTP', async () => {
    const sends: string[] = []
    await withFakeWebSocket(
      ({ close, message }) => ({
        send(data) {
          const { instructions } = JSON.parse(data)
          sends.push(`ws: ${instructions}`)
          if (instructions === 'first turn') {
            close(1009)
            return
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: 'resp_control' },
            }),
          )
        },
      }),
      async () => {
        const url = 'https://example.test/backend-api/codex/responses'
        const websocketFetch = createWebSocketFetch({
          url,
          firstEventGraceMs: 0,
          httpFetch: Object.assign(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
              const { instructions } = JSON.parse(String(init?.body))
              sends.push(`http: ${instructions}`)
              return new Response('HTTP')
            },
            { preconnect: () => {} },
          ),
        })
        try {
          const first = await websocketFetch(
            url,
            streamRequest({ input: [], instructions: 'first turn' }),
          )
          expect(await first.text()).toBe('HTTP')
          expect(sends.splice(0)).toEqual([
            'ws: first turn',
            'http: first turn',
          ])

          const nextTurn = streamRequest({
            input: [],
            instructions: 'next turn',
          })
          const next = await websocketFetch(url, nextTurn)
          expect(await next.text()).toBe('HTTP')
          expect(sends.splice(0)).toEqual(['http: next turn'])

          const control = await websocketFetch(url, {
            ...nextTurn,
            headers: { 'session-id': 'session-2' },
          })
          expect(await control.text()).toContain('resp_control')
          expect(sends).toEqual(['ws: next turn'])
        } finally {
          websocketFetch.close()
        }
      },
    )
  })

  test('an ordinary mid-stream close stays retryable and carries no size', async () => {
    await withFakeWebSocket(
      ({ close }) => ({
        send() {
          close(1006, 'socket closed')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          streamRequest({ input: [] }),
        )

        let caught: unknown
        try {
          await response.text()
        } catch (error) {
          caught = error
        }

        const failure = caught as ResponseStreamError
        expect(failure.isRetryable).toBe(true)
        expect(failure.message).not.toContain('request was')
        websocketFetch.close()
      },
    )
  })
})

function streamRequest(body: Record<string, unknown>): RequestInit {
  return {
    method: 'POST',
    headers: { 'session-id': 'session-1' },
    body: JSON.stringify({ stream: true, ...body }),
  }
}

type FakeWebSocketContext = {
  message(data: string): void
  binary(data: Uint8Array): void
  error(message?: string): void
  close(code?: number, reason?: string): void
}

type FakeWebSocketBehavior = {
  autoOpen?: boolean
  send?: (data: string) => void
  close?: () => void
}

describe('transport close provenance', () => {
  test('a close after output says why it was not retried', async () => {
    // The no-replay gate makes this terminal on purpose. Without the reason in
    // the message it is indistinguishable from the retryable case, which reads
    // as a transport bug and sends operators hunting a fault that is not there.
    await withFakeWebSocket(
      ({ message, close }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'response.output_item.added',
              item: { type: 'message', id: 'msg_1' },
            }),
          )
          // Unframed TCP close: what the hand-rolled client synthesises as 1006.
          close(1006, 'socket closed')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-close-after',
              authorization: 'Bearer tok-main',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )
        let streamError: unknown
        try {
          await response.text()
        } catch (err) {
          streamError = err
        }
        expect((streamError as { message: string })?.message).toBe(
          TERMINAL_AFTER_OUTPUT_MESSAGE,
        )
        // Still terminal: a retryable error here would replay the turn and
        // duplicate whatever was already streamed.
        expect(streamError).not.toBeInstanceOf(ResponseStreamError)
        websocketFetch.close()
      },
    )
  })

  test('the after-output message cannot be read as retryable by the host', () => {
    // opencode decides retries by matching the error message against this set
    // (v1.18.30, packages/opencode/src/session/retry.ts). A match wins even
    // over an explicit non-retryable flag, so any provider wording, peer close
    // reason, byte count or response id that reached the surfaced message could
    // turn a deliberate no-replay into a replay. Copied verbatim; if opencode
    // adds a pattern this test is where the divergence should show up.
    const hostRetryablePatterns = [
      /429|500|502|503|504|524/i,
      /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
      /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
      /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
      /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i,
      /try your request again|retry your request|resource exhausted|resource_exhausted/i,
      /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i,
    ]
    // Each message carries a decision the host must not overturn: the turn is
    // finished, this socket cannot carry this request, or there is no
    // credential to send. Retrying any of them repeats a defect instead of
    // recovering from a hiccup.
    for (const pattern of hostRetryablePatterns) {
      expect(pattern.test(TERMINAL_AFTER_OUTPUT_MESSAGE)).toBe(false)
      expect(pattern.test(OVERSIZED_FRAME_MESSAGE)).toBe(false)
      expect(pattern.test(EMPTY_BEARER_MESSAGE)).toBe(false)
    }
    // An operator names their own fallback accounts, so an id reaching a
    // surfaced message is the same hazard as provider wording. This is the one
    // the empty-bearer guard would have hit: the account it refuses for is a
    // label, and it goes to the log rather than into the message.
    expect(
      hostRetryablePatterns.some((pattern) => pattern.test('acct-429')),
    ).toBe(true)
    expect(EMPTY_BEARER_MESSAGE).not.toContain('acct-429')
    // The inputs that used to reach this message, each of which the host reads
    // as retryable. They are the reason the message is fixed text.
    for (const leaked of [
      'Rate limit reached for gpt-5.6-sol',
      'Internal server error',
      'upstream connect error or disconnect/reset before headers',
      'request was 503 KB',
      'continuation of resp_0429aa',
    ]) {
      expect(
        hostRetryablePatterns.some((pattern) => pattern.test(leaked)),
      ).toBe(true)
      expect(TERMINAL_AFTER_OUTPUT_MESSAGE).not.toContain(leaked)
      expect(OVERSIZED_FRAME_MESSAGE).not.toContain(leaked)
      expect(EMPTY_BEARER_MESSAGE).not.toContain(leaked)
    }
  })

  // prefrontal, CortexKit's worker supervisor, auto-resumes a worker session
  // that ends with this exact text, so a change to its wording must be made
  // there in the same release.
  test('the after-output message keeps the exact wording prefrontal matches', () => {
    expect(TERMINAL_AFTER_OUTPUT_MESSAGE).toBe(
      'The response ended early after part of it had already been shown. It was not sent again, because repeating it would duplicate that output and re-run any tools it had started. The transport log records what ended it.',
    )
  })

  test('a close before any output stays retryable and unsuffixed', async () => {
    await withFakeWebSocket(
      ({ close }) => ({
        send() {
          close(1006, 'socket closed')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-close-before',
              authorization: 'Bearer tok-main',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )
        let streamError: unknown
        try {
          await response.text()
        } catch (err) {
          streamError = err
        }
        expect(streamError).toBeInstanceOf(ResponseStreamError)
        expect((streamError as { isRetryable?: boolean }).isRetryable).toBe(
          true,
        )
        // The suffix belongs only to the terminal case; carrying it here would
        // claim a non-retry that did not happen.
        expect((streamError as { message: string }).message).not.toContain(
          'not retried',
        )
        websocketFetch.close()
      },
    )
  })

  // Observed six times in one day against the live backend: a continuation dies
  // with a bare 1006 after the transport's own envelope frame and nothing else.
  // The reader has seen nothing at that point, because the host's parser has no
  // branch for a `codex.` frame, so the turn can safely be sent again. Treating
  // the envelope as output threw those turns away.
  test('the transport envelope frame alone does not bar a retry', async () => {
    await withFakeWebSocket(
      ({ message, close }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'codex.response.metadata',
              thread_id: 'th-1',
            }),
          )
          message(
            JSON.stringify({
              type: 'response.created',
              response: { id: 'resp-1' },
            }),
          )
          message(
            JSON.stringify({
              type: 'response.metadata',
              response_id: 'resp-1',
            }),
          )
          message(JSON.stringify({ type: 'keepalive' }))
          close(1006, 'socket closed')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-envelope-only',
              authorization: 'Bearer tok-main',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )
        let streamError: unknown
        try {
          await response.text()
        } catch (err) {
          streamError = err
        }
        expect(streamError).toBeInstanceOf(ResponseStreamError)
        expect((streamError as { isRetryable?: boolean }).isRetryable).toBe(
          true,
        )
        expect((streamError as { message: string }).message).not.toBe(
          TERMINAL_AFTER_OUTPUT_MESSAGE,
        )
        websocketFetch.close()
      },
    )
  })

  // The other direction, and the one that must never regress: a reasoning part
  // has shown text, so the reader has seen output and the cut turn must not be
  // retried. A reasoning item that never produced text does not bar a retry
  // (covered in ws-tool-call-recovery.test.ts).
  test('a reasoning part that has shown text does bar a retry', async () => {
    await withFakeWebSocket(
      ({ message, close }) => ({
        send() {
          message(
            JSON.stringify({
              type: 'codex.response.metadata',
              thread_id: 'th-2',
            }),
          )
          message(
            JSON.stringify({
              type: 'response.created',
              response: { id: 'resp-2' },
            }),
          )
          message(
            JSON.stringify({
              type: 'response.output_item.added',
              item: { type: 'reasoning', id: 'rs_1' },
            }),
          )
          message(
            JSON.stringify({
              type: 'response.reasoning_summary_text.delta',
              item_id: 'rs_1',
              summary_index: 0,
              delta: 'Considering the file',
            }),
          )
          close(1006, 'socket closed')
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const response = await websocketFetch(
          'https://example.test/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              'session-id': 'sess-part-opened',
              authorization: 'Bearer tok-main',
            },
            body: JSON.stringify({ stream: true, input: [] }),
          },
        )
        let streamError: unknown
        try {
          await response.text()
        } catch (err) {
          streamError = err
        }
        expect((streamError as { message: string }).message).toBe(
          TERMINAL_AFTER_OUTPUT_MESSAGE,
        )
        expect(streamError).not.toBeInstanceOf(ResponseStreamError)
      },
    )
  })

  // Two turns on one session. The first main response streams one finished
  // function call and then either completes for real or is cut by a service
  // restart (close 1012). Returns the second turn's main request.
  async function secondMainAfterFinishedCall(end: 'completed' | 'restart') {
    const mains: Array<Record<string, unknown>> = []
    let main = 0
    await withFakeWebSocket(
      ({ message, close }) => ({
        send(data) {
          const parsed = JSON.parse(data) as Record<string, unknown>
          if (parsed.generate === false) {
            message(
              JSON.stringify({
                type: 'response.completed',
                response: { id: `resp_prewarm_${main}` },
              }),
            )
            return
          }
          mains.push(parsed)
          main += 1
          message(
            JSON.stringify({
              type: 'response.created',
              response: { id: `resp_main_${main}` },
            }),
          )
          message(
            JSON.stringify({
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                type: 'function_call',
                id: 'fc_1',
                call_id: 'call_1',
                name: 'read',
                arguments: '{}',
                status: 'completed',
              },
            }),
          )
          if (main === 1 && end === 'restart') {
            close(1012, 'service restart')
            return
          }
          message(
            JSON.stringify({
              type: 'response.completed',
              response: { id: `resp_main_${main}` },
            }),
          )
        },
      }),
      async () => {
        const websocketFetch = createWebSocketFetch({
          url: 'https://example.test/backend-api/codex/responses',
        })
        const url = 'https://example.test/backend-api/codex/responses'
        const user = {
          role: 'user',
          content: [{ type: 'input_text', text: 'go' }],
        }
        const first = await websocketFetch(
          url,
          streamRequest({ input: [user] }),
        )
        // Ends normally either way: a cut after a finished call is completed.
        expect(await first.text()).toContain('response.completed')
        await websocketFetch(
          url,
          streamRequest({
            input: [
              user,
              { type: 'function_call', call_id: 'call_1', name: 'read' },
              { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
            ],
          }),
        ).then((response) => response.text())
        websocketFetch.close()
      },
    )
    const second = mains[1]
    if (!second) throw new Error('missing second main request')
    return second
  }

  test('a response completed in place of a cut stream is never chained to', async () => {
    // The server did not finish that response, so previous_response_id naming
    // it would be rejected. (The next turn runs on a fresh socket, which may
    // chain to its own prewarm; it must not chain to the cut response.)
    const second = await secondMainAfterFinishedCall('restart')
    expect(second.previous_response_id).not.toBe('resp_main_1')
    expect(second.input).toContainEqual({
      type: 'function_call',
      call_id: 'call_1',
      name: 'read',
    })
  })

  test('a response the server completed is chained to (control)', async () => {
    const second = await secondMainAfterFinishedCall('completed')
    expect(second.previous_response_id).toBe('resp_main_1')
  })
})

async function withFakeWebSocket(
  behavior: (context: FakeWebSocketContext) => FakeWebSocketBehavior,
  run: () => Promise<void>,
) {
  const original = globalThis.WebSocket

  class FakeWebSocket {
    static OPEN = 1
    static CLOSED = 3

    url: string
    readyState = 0
    private readonly listeners = new Map<
      string,
      Set<{ fn: (event: unknown) => void; once: boolean }>
    >()
    private readonly behavior: FakeWebSocketBehavior

    constructor(url: string) {
      this.url = url
      this.behavior = behavior({
        message: (data) => this.emit('message', { data }),
        binary: (data) => this.emit('message', { data }),
        error: (message = '') => this.emit('error', { message }),
        close: (code = 1000, reason = '') => {
          this.readyState = FakeWebSocket.CLOSED
          this.emit('close', { code, reason })
        },
      })
      if (this.behavior.autoOpen !== false) {
        queueMicrotask(() => {
          this.readyState = FakeWebSocket.OPEN
          this.emit('open', {})
        })
      }
    }

    addEventListener(
      type: string,
      fn: (event: unknown) => void,
      options?: { once?: boolean },
    ) {
      const listeners = this.listeners.get(type) ?? new Set()
      listeners.add({ fn, once: options?.once === true })
      this.listeners.set(type, listeners)
    }

    removeEventListener(type: string, fn: (event: unknown) => void) {
      const listeners = this.listeners.get(type)
      if (!listeners) return
      for (const listener of listeners) {
        if (listener.fn === fn) listeners.delete(listener)
      }
    }

    send(data: string) {
      this.behavior.send?.(data)
    }

    close() {
      this.readyState = FakeWebSocket.CLOSED
      this.behavior.close?.()
    }

    private emit(type: string, event: unknown) {
      const listeners = this.listeners.get(type)
      if (!listeners) return
      for (const listener of [...listeners]) {
        listener.fn(event)
        if (listener.once) listeners.delete(listener)
      }
    }
  }

  ;(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    FakeWebSocket as unknown as typeof WebSocket
  try {
    await run()
  } finally {
    ;(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      original
  }
}

describe('clean HTTP completion observation', () => {
  test('preserves split SSE bytes and accepts only at clean EOF', async () => {
    const { observeHttpCompletion } = await import('../ws')
    let finish = (_value: Uint8Array) => {}
    let close = () => {}
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        finish = (value) => controller.enqueue(value)
        close = () => controller.close()
      },
    })
    const accepted: boolean[] = []
    const response = observeHttpCompletion(
      new Response(body, {
        headers: { 'content-type': 'text/event-stream', 'x-test': 'preserved' },
      }),
      (clean) => accepted.push(clean),
    )
    const reader = response.body!.getReader()
    const first = 'data: {"type":"response.com'
    const last = 'pleted"}\r\n\r\ndata: [DONE]\n\n'
    finish(new TextEncoder().encode(first))
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(first)
    finish(new TextEncoder().encode(last))
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(last)
    expect(accepted).toEqual([])
    close()
    expect((await reader.read()).done).toBe(true)
    expect(accepted).toEqual([true])
    expect(response.headers.get('x-test')).toBe('preserved')
  })

  for (const [label, data] of [
    ['missing completion', 'data: {"type":"response.created"}\n\n'],
    [
      'failed then completed',
      'data: {"type":"response.failed"}\n\ndata: {"type":"response.completed"}\n\n',
    ],
    ['incomplete', 'data: {"type":"response.incomplete"}\n\n'],
    ['malformed', 'data: broken\n\ndata: {"type":"response.completed"}\n\n'],
  ] as const) {
    test(`rejects ${label} as accepted activity`, async () => {
      const { observeHttpCompletion } = await import('../ws')
      const accepted: boolean[] = []
      const response = observeHttpCompletion(
        new Response(data, {
          headers: { 'content-type': 'text/event-stream' },
        }),
        (clean) => accepted.push(clean),
      )
      expect(await response.text()).toBe(data)
      expect(accepted).toEqual([false])
    })
  }

  test('does not accept a cancelled or non-success response', async () => {
    const { observeHttpCompletion } = await import('../ws')
    const accepted: boolean[] = []
    const response = observeHttpCompletion(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"type":"response.completed"}\n\n',
              ),
            )
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
      (clean) => accepted.push(clean),
    )
    await response.body!.cancel()
    const failure = new Response('provider limit', { status: 429 })
    expect(
      observeHttpCompletion(failure, (clean) => accepted.push(clean)),
    ).toBe(failure)
    expect(accepted).toEqual([])
  })
})
