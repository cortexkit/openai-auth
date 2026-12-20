import { expect, spyOn, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { installPoolHooks } from '../v2/setup'
import { fakeOpenCode2Host, scope } from './fixtures/opencode2-host'
import { fixture } from './fixtures/opencode2-routing'

test('owned HTTP streams log inspected SSE deltas once without changing the body', async () => {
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

  const exchange = scope('ses_http_deltas')
  const compact = String.raw`{"type":"response.output_text.delta","delta":"\uD83D\uDE42","output_index":2,"logprobs":[]}`
  const spaced =
    '{ "type": "response.output_text.delta", "delta": "text", "output_index": 2 }'
  const summary =
    '{"type":"response.reasoning_summary_text.delta","output_index":0,"delta":"private"}'
  const terminal = '{"type":"response.incomplete"}'
  const clock = spyOn(performance, 'now').mockReturnValue(0)
  try {
    for (const frames of [
      [compact, spaced, summary],
      [compact, spaced, summary, terminal, terminal],
    ]) {
      const { request } = await host.fire('http.request', {
        ...exchange,
        request: new Request('https://codex.test/v1/responses', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${placeholderSecret('openai')}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: exchange.model.id,
            input: [],
            stream: true,
          }),
        }),
      })
      const body = frames.map((frame) => `data: ${frame}\n\n`).join('')
      const parse = spyOn(JSON, 'parse')
      try {
        const draft = await host.fire('http.response', {
          ...exchange,
          request,
          response: new Response(body, {
            headers: { 'content-type': 'text/event-stream' },
          }),
        })
        expect(await draft.response.text()).toBe(body)
        const parsed = parse.mock.calls.map(([input]) => input)
        expect(parsed.filter((input) => input === spaced)).toHaveLength(1)
        expect(parsed).not.toContain(compact)
        expect(parsed).not.toContain(summary)
      } finally {
        parse.mockRestore()
      }
      expect(logs).toEqual([
        {
          sessionID: exchange.sessionID,
          kind: exchange.kind,
          model: exchange.model.id,
          attemptId: expect.any(String),
          items: [
            { item_index: 2, kind: 'text', frames: 2, chars: 6, span_ms: 0 },
            { item_index: 0, kind: 'summary', frames: 1, chars: 7, span_ms: 0 },
          ],
        },
      ])
      logs.length = 0
    }
  } finally {
    clock.mockRestore()
    await installation.dispose()
    openai.dispose()
  }
})
