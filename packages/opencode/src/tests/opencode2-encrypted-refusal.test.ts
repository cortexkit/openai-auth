import { expect, mock, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { installPoolHooks } from '../v2/setup'
import {
  fakeOpenCode2Host,
  type RequestKind,
  scope,
} from './fixtures/opencode2-host'
import { fixture } from './fixtures/opencode2-routing'

const code = 'invalid_encrypted_content'
const warning = `Codex refused ${code}`
const itemId = 'rs_123456789012345'
const responseCiphertext = 'gAAAAAB-private-reasoning-ciphertext'
const requestCiphertext = 'private-request-reasoning-ciphertext'
const sessionID = 'encrypted-refusal'
const model = 'gpt-6'
const authorization = `Bearer ${placeholderSecret('openai')}`

function body(chained: boolean) {
  return {
    model,
    input: [
      { type: 'reasoning', id: itemId, encrypted_content: requestCiphertext },
    ],
    ...(chained ? { previous_response_id: 'resp_previous' } : {}),
  }
}

async function setup(vaultMode = true) {
  const warn = mock((_message: string, _data?: Record<string, unknown>) => {})
  const log = { warn, debug() {} }
  const { openai, refused } = fixture(vaultMode, 'ordered', Date.now, { log })
  const host = fakeOpenCode2Host()
  const installation = await installPoolHooks(host.ctx, openai.adapter, log)

  async function sendHttp(kind: RequestKind = 'primary') {
    const sent = await host.fire('http.request', {
      ...scope(sessionID, kind),
      request: new Request('https://codex.test/v1/responses', {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body(false)),
      }),
    })
    return async (response: Response) => {
      const received = await host.fire('http.response', { ...sent, response })
      return received.response.text()
    }
  }

  async function sendWs(chained: boolean) {
    await host.fire('experimental.ws.handshake', {
      ...scope(sessionID),
      url: 'wss://codex.test/v1/responses',
      headers: { authorization },
    })
    await host.fire('experimental.ws.send', {
      ...scope(sessionID),
      frame: JSON.stringify({ type: 'response.create', ...body(chained) }),
    })
    return async (event: unknown) =>
      host.fire('experimental.ws.receive', {
        ...scope(sessionID),
        frame: JSON.stringify(event),
      })
  }

  return {
    refused,
    sendHttp,
    sendWs,
    warnings: () => warn.mock.calls.filter(([message]) => message === warning),
    async dispose() {
      await installation.dispose()
      openai.dispose()
    },
  }
}

function failed(error: unknown) {
  return { type: 'response.failed', response: { error } }
}

test('HTTP 400 encrypted refusal logs the account switch for the refused send', async () => {
  const env = await setup()
  try {
    await (await env.sendHttp())(new Response('ok'))
    env.refused.add('vault:a')
    const refused = await env.sendHttp()
    await (await env.sendHttp())(new Response('ok'))
    const token = 'vault:b-token'
    const response = Response.json(
      {
        error: {
          code,
          message: `The encrypted content ${responseCiphertext} for item ${itemId} could not be verified. Reason: ${token} ${responseCiphertext} ${'x'.repeat(250)}`,
        },
      },
      { status: 400 },
    )
    await refused(response)
    expect(env.warnings()).toEqual([
      [
        warning,
        {
          sessionID,
          kind: 'primary',
          transport: 'http',
          chained: false,
          accountId: 'vault:b',
          previousAccountId: 'vault:a',
          accountChanged: true,
          itemId: 'rs_123456789',
          reason: `[credential] [encrypted content] ${'x'.repeat(200)}`.slice(
            0,
            200,
          ),
          model,
        },
      ],
    ])
    const line = JSON.stringify(env.warnings()[0])
    for (const secret of [
      token,
      requestCiphertext,
      responseCiphertext,
      'account-b',
    ])
      expect(line).not.toContain(secret)
  } finally {
    await env.dispose()
  }
})

test.each([
  [
    'flat',
    { type: 'error', code, message: `Could not verify item ${itemId}.` },
  ],
  [
    'wrapped',
    {
      type: 'error',
      error: { code, message: `Could not verify item ${itemId}.` },
    },
  ],
])(
  'WebSocket %s error logs a chained send on the same account',
  async (_shape, event) => {
    const env = await setup(false)
    try {
      await (await env.sendHttp())(new Response('ok'))
      const receive = await env.sendWs(true)
      await receive(event)
      expect(env.warnings()).toEqual([
        [
          warning,
          {
            sessionID,
            kind: 'primary',
            transport: 'ws',
            chained: true,
            accountId: 'main',
            previousAccountId: 'main',
            accountChanged: false,
            itemId: 'rs_123456789',
            model,
          },
        ],
      ])
    } finally {
      await env.dispose()
    }
  },
)

test('WebSocket response.failed logs an unknown previous account for the first send', async () => {
  const env = await setup(false)
  try {
    const receive = await env.sendWs(false)
    await receive(failed({ code }))
    expect(env.warnings()).toEqual([
      [
        warning,
        {
          sessionID,
          kind: 'primary',
          transport: 'ws',
          chained: false,
          accountId: 'main',
          accountChanged: 'unknown',
          model,
        },
      ],
    ])
  } finally {
    await env.dispose()
  }
})

test('HTTP SSE response.failed logs an auxiliary send once without changing the stream', async () => {
  const env = await setup(false)
  try {
    await (await env.sendHttp())(new Response('ok'))
    const respond = await env.sendHttp('title')
    const failure = failed({ code, message: 'Reason: Organization mismatch.' })
    const events =
      `event: response.failed\ndata: ${JSON.stringify(failure)}\n\n`.repeat(2)
    const delivered = await respond(
      new Response(events, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    )
    expect(delivered).toBe(events)
    expect(env.warnings()).toEqual([
      [
        warning,
        {
          sessionID,
          kind: 'title',
          transport: 'http',
          chained: false,
          accountId: 'main',
          previousAccountId: 'main',
          accountChanged: false,
          reason: 'Organization mismatch.',
          model,
        },
      ],
    ])
  } finally {
    await env.dispose()
  }
})

test('HTTP 400 without the exact error code does not log an encrypted refusal', async () => {
  const env = await setup(false)
  try {
    const respond = await env.sendHttp()
    const error = {
      code: 'invalid_request',
      message: `Unrecognized field: ${code}`,
    }
    const delivered = await respond(Response.json({ error }, { status: 400 }))
    expect(JSON.parse(delivered)).toEqual({ error })
    expect(env.warnings()).toEqual([])
  } finally {
    await env.dispose()
  }
})
