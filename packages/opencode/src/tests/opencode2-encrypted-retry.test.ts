import { expect, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { installPoolHooks } from '../v2/setup'
import { fakeOpenCode2Host, scope } from './fixtures/opencode2-host'
import { ENCRYPTED_REFUSAL } from './fixtures/opencode2-mock-codex'

const scoped = scope('ses_encrypted')
const headers = { authorization: `Bearer ${placeholderSecret('openai')}` }
const user = { type: 'message', role: 'user', content: 'say \\u0061' }
const plain = { type: 'reasoning', id: 'rs_plain', summary: [] }
const cipher = {
  type: 'reasoning',
  id: 'rs_previous',
  encrypted_content: 'fixture-cipher',
}
const notReasoning = {
  type: 'function_call_output',
  call_id: 'call_1',
  output: 'hello',
  encrypted_content: 'extra field',
}
const input = [user, cipher, plain, notReasoning]

async function fixture() {
  const host = fakeOpenCode2Host()
  const logs: unknown[] = []
  let identity = 'acct-a'
  const installed = await installPoolHooks(
    host.ctx,
    {
      providerID: 'openai',
      chooseAccount: () => 'a',
      accountHeaders: () => ({
        headers: {
          authorization: 'Bearer fixture',
          'chatgpt-account-id': identity,
        },
        attempt: {
          kind: 'pool',
          token: 'fixture',
          credentialEpoch: 1,
          identity,
        },
      }),
      rewriteWebSocketFrame: ({ frame }) => frame,
      inspectEvent: ({ data }) =>
        data.includes('response.output_text.delta')
          ? { outputStarted: true }
          : undefined,
    },
    {
      warn: () => {},
      info: (message, fields) => logs.push({ message, fields }),
    },
  )
  const sendHttp = (body: string) =>
    host.fire('http.request', {
      ...scoped,
      request: new Request('https://codex.invalid/responses', {
        method: 'POST',
        headers,
        body,
      }),
    })
  const httpResponse = async (request: Request, response: Response) =>
    (await host.fire('http.response', { ...scoped, request, response }))
      .response
  const handshake = (owned = true) =>
    host.fire('experimental.ws.handshake', {
      ...scoped,
      url: 'wss://codex.invalid/responses',
      headers: owned
        ? { ...headers }
        : { authorization: 'Bearer other-integration' },
    })
  const sendWs = (frame: string) =>
    host.fire('experimental.ws.send', { ...scoped, frame })
  const receive = (frame: object) =>
    host.fire('experimental.ws.receive', {
      ...scoped,
      frame: JSON.stringify(frame),
    })
  const retry = (error = ENCRYPTED_REFUSAL, attempt = 1) =>
    host.fire('retry', {
      ...scoped,
      attempt,
      error: {
        type: 'provider.invalid-request',
        message: `${error.code}: ${error.message}`,
      },
      decision: { retry: false } as { retry: boolean; delay?: number },
    })
  return {
    changeIdentity: () => {
      identity = 'acct-b'
    },
    dispose: installed.dispose,
    logs,
    sendHttp,
    httpResponse,
    handshake,
    sendWs,
    receive,
    retry,
  }
}

test('a completed WebSocket exchange cannot arm a retry on a stray refusal', async () => {
  const f = await fixture()
  try {
    await f.handshake()
    await f.sendWs(JSON.stringify({ type: 'response.create', input }))
    await f.receive({ type: 'response.completed', response: { id: 'resp_1' } })
    await f.receive({ type: 'error', status: 400, error: ENCRYPTED_REFUSAL })
    expect((await f.retry()).decision).toEqual({ retry: false })
  } finally {
    await f.dispose()
  }
})

test('a retry must not send after the configured row gets a different account', async () => {
  const f = await fixture()
  try {
    const body = JSON.stringify({ model: 'gpt-5.5', input })
    const first = await f.sendHttp(body)
    await f.httpResponse(
      first.request,
      Response.json({ error: ENCRYPTED_REFUSAL }, { status: 400 }),
    )
    expect((await f.retry()).decision).toEqual({ retry: true, delay: 0 })
    f.changeIdentity()
    await expect(f.sendHttp(body)).rejects.toThrow(ENCRYPTED_REFUSAL.message)
  } finally {
    await f.dispose()
  }
})

test('normal HTTP and WS bodies stay byte-identical, including JSON whitespace', async () => {
  const f = await fixture()
  try {
    const raw = String.raw`{ "type": "response.create", "input": [ {"type":"message","content":"\u0061"}, {"type":"reasoning","encrypted_content":"fixture"} ] }`
    expect(await (await f.sendHttp(raw)).request.text()).toBe(raw)
    await f.handshake()
    expect((await f.sendWs(raw)).frame).toBe(raw)
    expect(
      f.logs.filter((row) =>
        JSON.stringify(row).includes('encrypted reasoning retry'),
      ),
    ).toEqual([])
  } finally {
    await f.dispose()
  }
})

test('a foreign WS refusal does not open a retry', async () => {
  const f = await fixture()
  try {
    await f.handshake(false)
    await f.sendWs(JSON.stringify({ type: 'response.create', input }))
    await f.receive({ type: 'error', status: 400, error: ENCRYPTED_REFUSAL })
    expect((await f.retry()).decision).toEqual({ retry: false })
  } finally {
    await f.dispose()
  }
})

test('retry retains unencrypted reasoning and other item bytes, and reports the first error on SSE failure', async () => {
  const f = await fixture()
  try {
    const body = JSON.stringify({ model: 'gpt-5.5', input })
    const first = await f.sendHttp(body)
    await f.httpResponse(
      first.request,
      Response.json({ error: ENCRYPTED_REFUSAL }, { status: 400 }),
    )
    expect((await f.retry()).decision).toEqual({ retry: true, delay: 0 })
    const { request } = await f.sendHttp(body)
    expect(await request.text()).toBe(
      JSON.stringify({ model: 'gpt-5.5', input: [user, plain, notReasoning] }),
    )
    const second = await f.httpResponse(
      request,
      new Response(
        'data: {"type":"response.failed","response":{"error":{"code":"other_error","message":"second error"}}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    )
    const stream = await second.text()
    expect(stream).toContain(ENCRYPTED_REFUSAL.message)
    expect(stream).not.toContain('second error')
    expect((await f.retry(ENCRYPTED_REFUSAL, 2)).decision).toEqual({
      retry: false,
    })
    expect(
      f.logs.filter((row) =>
        JSON.stringify(row).includes('encrypted reasoning retry'),
      ),
    ).toEqual([
      {
        message: 'opencode2 encrypted reasoning retry',
        fields: {
          sessionID: scoped.sessionID,
          transport: 'http',
          itemsDropped: 1,
          outcome: 'failed',
        },
      },
    ])
  } finally {
    await f.dispose()
  }
})

test('another error code with the same message does not open a retry', async () => {
  const f = await fixture()
  try {
    await f.handshake()
    await f.sendWs(JSON.stringify({ type: 'response.create', input }))
    const error = { ...ENCRYPTED_REFUSAL, code: 'different_error' }
    await f.receive({ type: 'error', status: 400, error })
    expect((await f.retry(error)).decision).toEqual({ retry: false })
  } finally {
    await f.dispose()
  }
})
