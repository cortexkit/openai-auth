import { expect, test } from 'bun:test'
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
