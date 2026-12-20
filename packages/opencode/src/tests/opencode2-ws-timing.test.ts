import { expect, spyOn, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { installPoolHooks } from '../v2/setup'
import { fakeOpenCode2Host, scope } from './fixtures/opencode2-host'
import { fixture } from './fixtures/opencode2-routing'

test('owned WebSocket exchanges log one ready and first frame with only timing metadata', async () => {
  const host = fakeOpenCode2Host()
  const { openai } = fixture(false)
  const logs: Array<[string, Record<string, unknown> | undefined]> = []
  const installation = await installPoolHooks(host.ctx, openai.adapter, {
    warn() {},
    info(message, fields) {
      if (message === 'send_hook_ready' || message === 'first_frame_hook')
        logs.push([message, fields])
    },
  })
  openai.attach(installation)

  const exchange = scope('ses_timing')
  const handshake = (token: string) =>
    host.fire('experimental.ws.handshake', {
      ...exchange,
      url: 'wss://codex.test/v1/responses',
      headers: { authorization: `Bearer ${token}` },
    })
  const send = () =>
    host.fire('experimental.ws.send', {
      ...exchange,
      frame: JSON.stringify({
        type: 'response.create',
        model: exchange.model.id,
        input: [{ role: 'user', content: 'private prompt' }],
      }),
    })
  const receive = (type: string) =>
    host.fire('experimental.ws.receive', {
      ...exchange,
      frame: JSON.stringify({ type, delta: 'private response' }),
    })

  try {
    await handshake(placeholderSecret('openai'))
    await receive('response.created')
    expect(logs).toEqual([])

    for (const sequence of [1, 2]) {
      const fields = {
        sessionID: exchange.sessionID,
        kind: exchange.kind,
        sequence,
        model: exchange.model.id,
      }
      await send()
      expect(logs).toEqual([['send_hook_ready', fields]])
      await receive('response.created')
      await receive('response.output_text.delta')
      await receive('response.completed')
      expect(logs).toEqual([
        ['send_hook_ready', fields],
        ['first_frame_hook', { ...fields, elapsedMs: expect.any(Number) }],
      ])
      expect(Number(logs[1]?.[1]?.elapsedMs)).toBeGreaterThanOrEqual(0)
      logs.length = 0
    }

    await handshake('plain-api-key')
    await send()
    await receive('response.created')
    expect(logs).toEqual([])
  } finally {
    await installation.dispose()
    openai.dispose()
  }
})

test('owned primary WebSocket responses log bounded per-item delta counts once', async () => {
  const host = fakeOpenCode2Host()
  const { openai } = fixture(false)
  const logs: Array<Record<string, unknown> | undefined> = []
  const installation = await installPoolHooks(host.ctx, openai.adapter, {
    warn() {},
    info(message, fields) {
      if (message === 'stream_deltas') logs.push(fields)
    },
  })
  openai.attach(installation)

  const exchange = scope('ses_deltas')
  const handshake = (token: string) =>
    host.fire('experimental.ws.handshake', {
      ...exchange,
      url: 'wss://codex.test/v1/responses',
      headers: { authorization: `Bearer ${token}` },
    })
  const send = () =>
    host.fire('experimental.ws.send', {
      ...exchange,
      frame: JSON.stringify({
        type: 'response.create',
        model: exchange.model.id,
        input: [{ role: 'user', content: 'private prompt' }],
      }),
    })
  const receive = (frame: string) =>
    host.fire('experimental.ws.receive', { ...exchange, frame })
  const delta = (
    kind: 'output' | 'reasoning_summary',
    index: number,
    text: string,
  ) =>
    JSON.stringify({
      type: `response.${kind}_text.delta`,
      output_index: index,
      delta: text,
    })
  const fields = {
    sessionID: exchange.sessionID,
    kind: exchange.kind,
    model: exchange.model.id,
  }
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    await handshake(placeholderSecret('openai'))
    await send()
    const deltas = [
      [10, delta('output', 1, 'secret')],
      [12, delta('reasoning_summary', 0, 'not shown')],
      [16, delta('output', 2, '雪🙂')],
      [19, delta('output', 1, '\n"\\')],
      [20, delta('reasoning_summary', 0, '')],
    ] as const
    const parse = spyOn(JSON, 'parse')
    try {
      for (const [at, frame] of deltas) {
        now = at
        expect((await receive(frame)).frame).toBe(frame)
      }
      const inputs = deltas.map(([, frame]) => frame)
      expect(
        parse.mock.calls.filter(([input]) => inputs.includes(input)),
      ).toEqual([])
    } finally {
      parse.mockRestore()
    }
    expect(logs).toEqual([])
    const completed = JSON.stringify({ type: 'response.completed' })
    await receive(completed)
    await receive(completed)
    expect(logs).toEqual([
      {
        ...fields,
        sequence: 1,
        items: [
          { item_index: 1, kind: 'text', frames: 2, chars: 9, span_ms: 9 },
          { item_index: 0, kind: 'summary', frames: 2, chars: 9, span_ms: 8 },
          { item_index: 2, kind: 'text', frames: 1, chars: 3, span_ms: 0 },
        ],
      },
    ])

    logs.length = 0
    await send()
    for (let index = 0; index < 33; index++)
      await receive(delta('output', index, 'a'))
    await host.publish('session.execution.failed', {
      sessionID: exchange.sessionID,
    })
    expect(logs).toEqual([
      {
        ...fields,
        sequence: 2,
        items: Array.from({ length: 32 }, (_, item_index) => ({
          item_index,
          kind: 'text',
          frames: 1,
          chars: 1,
          span_ms: 0,
        })),
      },
    ])

    logs.length = 0
    await handshake('plain-api-key')
    await send()
    await receive(delta('output', 0, 'unowned'))
    await receive(completed)
    expect(logs).toEqual([])
  } finally {
    clock.mockRestore()
    await installation.dispose()
    openai.dispose()
  }
})
