import { describe, expect, spyOn, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { PackedJsonItems } from '@cortexkit/common-auth/cachekeep'
import { CACHE_KEEP_CAPS } from '../core/cachekeep'
import {
  acquireFrameMirror,
  FrameMirror,
  type FrameMirrorCapture,
} from '../v2/frame-mirror'

const user = (content: string) => ({ role: 'user', content })
const text = (content: string) => ({ role: 'assistant', content })
const full = (input: unknown[], fields = {}) =>
  JSON.stringify({
    type: 'response.create',
    model: 'gpt-5.5',
    input,
    ...fields,
  })
const delta = (previous: string, input: unknown[], fields = {}) =>
  full(input, { ...fields, previous_response_id: previous })
function done(
  mirror: FrameMirror,
  sessionID: string,
  item: unknown,
  output_index: number,
) {
  mirror.receive(
    sessionID,
    JSON.stringify({ type: 'response.output_item.done', item, output_index }),
  )
}
function complete(
  mirror: FrameMirror,
  sessionID: string,
  id: string,
  output: unknown[] = [],
  track?: (capture: FrameMirrorCapture) => void,
) {
  for (const [index, item] of output.entries())
    done(mirror, sessionID, item, index)
  mirror.receive(
    sessionID,
    JSON.stringify({ type: 'response.completed', response: { id } }),
    track,
  )
}

function replay(mirror: FrameMirror, sessionID = 'ses') {
  const body = mirror.replay(sessionID)
  return body === undefined ? undefined : JSON.parse(body)
}

describe('OpenCode 2 frame mirror', () => {
  test('disabled mirroring does no JSON work and enabling recovers only at a full frame', () => {
    const mirror = new FrameMirror()
    const frames = [
      full([user('x'.repeat(2 * 1024 * 1024))]),
      delta('old', [user('delta')]),
    ]
    const events = [
      JSON.stringify({ type: 'response.created', response: { id: 'old' } }),
      JSON.stringify({
        type: 'response.output_item.done',
        item: text('answer'),
      }),
      JSON.stringify({ type: 'response.completed', response: { id: 'old' } }),
    ]
    const parse = spyOn(JSON, 'parse')
    const stringify = spyOn(JSON, 'stringify')
    try {
      for (let i = 0; i < 50; i++) {
        mirror.send('ses', frames[i % 2]!)
        for (const frame of events) mirror.receive('ses', frame)
      }
      expect(parse).not.toHaveBeenCalled()
      expect(stringify).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
      stringify.mockRestore()
    }
    mirror.setEnabled(true)
    mirror.send('ses', frames[1]!)
    complete(mirror, 'ses', 'delta')
    expect(replay(mirror)).toBeUndefined()
    mirror.send('ses', frames[0]!)
    complete(mirror, 'ses', 'full')
    expect(replay(mirror)).toBeDefined()
    mirror.send('pending', full([user('also clear pending')]))
    mirror.setEnabled(false)
    expect(mirror.status()).toEqual({ bytes: 0, sessions: [] })
    mirror.setEnabled(true)
    mirror.send('ses', delta('full', [user('no old baseline')]))
    complete(mirror, 'ses', 'lost')
    expect(replay(mirror)).toBeUndefined()
  })

  test('fifty output items never serialize the two MiB head and deltas are never parsed', () => {
    const mirror = new FrameMirror(true)
    mirror.send('ses', full([user('x'.repeat(2 * 1024 * 1024))]))
    complete(mirror, 'ses', 'r1')
    const sent = delta('r1', [user('next')])
    const created = JSON.stringify({
      type: 'response.created',
      response: { id: 'r2' },
    })
    const output = Array.from({ length: 50 }, (_, i) =>
      JSON.stringify({
        type: 'response.output_item.done',
        output_index: i,
        item: text(`item-${i}`),
      }),
    )
    const completed = JSON.stringify({
      type: 'response.completed',
      response: { id: 'r2' },
    })
    const deltaFrame = JSON.stringify({
      type: 'response.output_text.delta',
      delta: 'tokens',
    })
    const stringify = JSON.stringify
    const lengths: number[] = []
    const append = spyOn(PackedJsonItems.prototype, 'append')
    const spy = spyOn(JSON, 'stringify').mockImplementation(((
      ...args: Parameters<typeof JSON.stringify>
    ) => {
      const value = stringify(...args)
      lengths.push(value?.length ?? 0)
      return value
    }) as typeof JSON.stringify)
    try {
      mirror.send('ses', sent)
      mirror.receive('ses', created)
      for (const frame of output) mirror.receive('ses', frame)
      mirror.receive('ses', completed, () => {})
      expect(append.mock.calls).toEqual([
        [
          [
            stringify(user('next')),
            ...Array.from({ length: 50 }, (_, i) =>
              stringify(text(`item-${i}`)),
            ),
          ],
        ],
      ])
      expect(lengths.length).toBeGreaterThanOrEqual(50)
      expect(Math.max(...lengths)).toBeLessThan(1024)
      expect(lengths.reduce((sum, value) => sum + value, 0)).toBeLessThan(
        10_000,
      )
    } finally {
      append.mockRestore()
      spy.mockRestore()
    }
    mirror.send('ses', delta('r2', []))
    const parse = spyOn(JSON, 'parse')
    try {
      for (let i = 0; i < 50; i++) mirror.receive('ses', deltaFrame)
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
    expect(replay(mirror)?.input).toHaveLength(52)
  })

  test('rebuilds tool, compaction, failover and new-socket resends with encrypted output intact', () => {
    const mirror = new FrameMirror(true)
    const tracked: FrameMirrorCapture[] = []
    const track = (capture: FrameMirrorCapture) => tracked.push(capture)
    const reasoning = {
      type: 'reasoning',
      encrypted_content: 'opaque-密文\\u1234',
    }
    const tool = {
      type: 'function_call',
      call_id: 'call',
      name: 'read',
      arguments: '{}',
    }
    const toolOutput = {
      type: 'function_call_output',
      call_id: 'call',
      output: 'readme',
    }
    const fields = {
      instructions: 'system',
      tools: [{ type: 'function', name: 'read' }],
      stream: false,
    }
    let host: unknown[] = [user('use tool')]
    mirror.send('ses', full(host, fields))
    expect(replay(mirror)).toBeUndefined()
    complete(mirror, 'ses', 'r1', [reasoning, tool], track)
    host = [...host, reasoning, tool]
    expect(replay(mirror)).toEqual({
      model: 'gpt-5.5',
      ...fields,
      input: host,
      stream: true,
    })
    mirror.send('ses', delta('r1', [toolOutput], fields))
    complete(mirror, 'ses', 'r2', [text('done')], track)
    host = [...host, toolOutput, text('done')]
    expect(replay(mirror)?.input).toEqual(host)

    // HTTP compaction replaces the next full frame's context, not the old chain.
    host = [user('summary'), text('compacted'), user('after compaction')]
    mirror.send('ses', full(host, { instructions: 'new system' }))
    expect(replay(mirror)).toBeUndefined()
    complete(mirror, 'ses', 'r3', [text('three')], track)
    host = [...host, text('three')]
    expect(replay(mirror)?.input).toEqual(host)
    mirror.send(
      'ses',
      delta('r3', [user('fail over')], { instructions: 'new system' }),
    )
    // The refused pending send is replaced by a full resend on another account.
    host = [...host, user('fail over')]
    mirror.send('ses', full(host))
    complete(mirror, 'ses', 'r4', [text('four')], track)
    host = [...host, text('four')]
    expect(replay(mirror)?.input).toEqual(host)
    mirror.send('ses', full(host))
    complete(mirror, 'ses', 'r5', [text('new socket')], track)
    expect(replay(mirror)?.input).toEqual([...host, text('new socket')])
    expect(tracked.map((capture) => capture.responseID)).toEqual([
      'r1',
      'r2',
      'r3',
      'r4',
      'r5',
    ])
    expect(JSON.parse(tracked.at(-1)!.body.text())).toEqual(replay(mirror))
    expect(replay(mirror)).not.toHaveProperty('type')
    expect(replay(mirror)).not.toHaveProperty('previous_response_id')
    expect(mirror.status().sessions).toEqual([
      expect.objectContaining({
        sessionID: 'ses',
        responseID: 'r5',
        pending: false,
      }),
    ])
  })

  test.each([
    { stream: false, instructions: 'early' },
    { instructions: 'mid', stream: null, store: true },
    { instructions: 'missing' },
  ])(
    'packed captures match the old JSON bytes across deltas and reconnects (%j)',
    (settings) => {
      const mirror = new FrameMirror(true)
      const captures: FrameMirrorCapture[] = []
      const expected: string[] = []
      const fields = {
        model: 'gpt-5.6',
        ...settings,
        tools: [{ type: 'function', name: 'read', description: undefined }],
      }
      const wireFields = JSON.parse(JSON.stringify(fields))
      let history: unknown[] = []
      for (let step = 0; step < 5; step++) {
        const reconnect = step === 0 || step === 3
        const input = [
          user(`quote " 雪🙂 \\ud800 \ud800 ${step}`),
          {
            type: 'function_call_output',
            call_id: 'call',
            output: 'tool\nresult',
          },
        ]
        const body = {
          type: 'response.create',
          ...fields,
          ...(reconnect ? {} : { previous_response_id: `r${step - 1}` }),
          input: reconnect ? [...history, ...input] : input,
        }
        const frame = JSON.stringify(body)
        mirror.send('ses', frame, undefined, { text: frame, body })
        const output = [
          { type: 'reasoning', id: `rs${step}`, encrypted_content: 'opaque雪' },
          text(step === 1 ? '🙂'.repeat(20_000) : 'escaped\r\n\udc00'),
        ]
        complete(mirror, 'ses', `r${step}`, output, (capture) =>
          captures.push(capture),
        )
        history = [...history, ...input, ...output]
        expected.push(
          JSON.stringify({ ...wireFields, input: history, stream: true }),
        )
      }
      expect(captures).toHaveLength(expected.length)
      for (const [i, capture] of captures.entries()) {
        expect(capture.modelHint).toBe('gpt-5.6')
        expect(capture.body.text()).toBe(expected[i]!)
        expect(capture.body.bytes).toBe(Buffer.byteLength(expected[i]!))
      }
    },
  )

  test('tracks exactly once per completed response and ignores unrelated or duplicate events', () => {
    const mirror = new FrameMirror(true)
    const tracked: FrameMirrorCapture[] = []
    const track = (capture: FrameMirrorCapture) => tracked.push(capture)
    mirror.send('ses', full([user('hello')]))
    mirror.receive('ses', 'not json', track)
    mirror.receive(
      'ses',
      JSON.stringify({
        type: 'response.output_text.delta',
        delta: 'not an item',
      }),
      track,
    )
    complete(mirror, 'ses', 'r1', [text('one')], track)
    expect(mirror.status().sessions[0]?.pending).toBe(false)
    complete(mirror, 'ses', 'r1', [], track)
    mirror.send('ses', delta('r1', [user('two')]))
    complete(mirror, 'ses', 'r1', [], track)
    complete(mirror, 'ses', 'r2', [text('two')], track)
    expect(tracked.map((capture) => capture.responseID)).toEqual(['r1', 'r2'])
    expect(replay(mirror)?.input).toEqual([
      user('hello'),
      text('one'),
      user('two'),
      text('two'),
    ])
  })

  test('without terminal output, replays done items by their output indices', () => {
    const mirror = new FrameMirror(true)
    mirror.send('ses', full([user('hello')]))
    done(mirror, 'ses', text('second'), 1)
    done(mirror, 'ses', text('first'), 0)
    complete(mirror, 'ses', 'r1')
    expect(replay(mirror)?.input).toEqual([
      user('hello'),
      text('first'),
      text('second'),
    ])
  })

  test('an explicitly empty terminal output takes precedence over done items', () => {
    const mirror = new FrameMirror(true)
    mirror.send('ses', full([user('hello')]))
    done(mirror, 'ses', text('not in the completed output'), 0)
    mirror.receive(
      'ses',
      '{"type":"response.completed","response":{"id":"r1","output":[]}}',
    )
    expect(replay(mirror)?.input).toEqual([user('hello')])
  })

  test.each([
    ['holes', [0, 2]],
    ['duplicates', [0, 0]],
    ['missing indices', [0, undefined]],
  ] as const)(
    'without terminal output, rejects done items with %s',
    (_name, indices) => {
      const mirror = new FrameMirror(true)
      mirror.send('ses', full([user('hello')]))
      complete(mirror, 'ses', 'r0')
      mirror.send('ses', delta('r0', [user('continue')]))
      indices.forEach((output_index) => {
        mirror.receive(
          'ses',
          JSON.stringify({
            type: 'response.output_item.done',
            item: text('hi'),
            output_index,
          }),
        )
      })
      complete(mirror, 'ses', 'r1')
      expect(replay(mirror)).toBeUndefined()
      mirror.send('ses', delta('r1', [user('still a delta')]))
      complete(mirror, 'ses', 'r2')
      expect(replay(mirror)).toBeUndefined()
    },
  )

  test('warm envelope overrides and WS timing stamps do not invalidate the snapshot', () => {
    const mirror = new FrameMirror(true)
    const timing = (stamp: string) => ({
      'x-codex-turn-metadata': stamp,
      'x-codex-ws-stream-request-start-ms': stamp,
      extension: 'keep',
    })
    const userInput = [user('hello')]
    mirror.send(
      'ses',
      full(userInput, {
        stream: false,
        store: true,
        max_output_tokens: 12,
        max_tokens: 13,
        max_completion_tokens: 14,
        client_metadata: timing('first'),
      }),
    )
    complete(mirror, 'ses', 'r1')
    const suffix = [user('continue')]
    mirror.send(
      'ses',
      delta('r1', suffix, {
        stream: true,
        store: false,
        client_metadata: timing('second'),
      }),
    )
    complete(mirror, 'ses', 'r2')
    expect(replay(mirror)?.input).toEqual([...userInput, ...suffix])
  })

  test('unpacks fields only when their prefix hash differs, preserving the original field order', () => {
    const mirror = new FrameMirror(true)
    const fields = {
      tools: [{ type: 'function', name: 'read' }],
      instructions: 'stay',
    }
    mirror.send('ses', full([user('first')], fields))
    complete(mirror, 'ses', 'r0')
    const join = spyOn(PackedJsonItems.prototype, 'join')
    try {
      mirror.send('ses', delta('r0', [user('second')], fields))
      complete(mirror, 'ses', 'r1')
      expect(join).not.toHaveBeenCalled()
      mirror.send(
        'ses',
        delta('r1', [user('third')], {
          instructions: fields.instructions,
          tools: [{ name: 'read', type: 'function' }],
        }),
      )
      complete(mirror, 'ses', 'r2')
      expect(join).toHaveBeenCalledTimes(1)
    } finally {
      join.mockRestore()
    }
    expect(mirror.replay('ses')).toBe(
      JSON.stringify({
        model: 'gpt-5.5',
        ...fields,
        input: [user('first'), user('second'), user('third')],
        stream: true,
      }),
    )
  })

  test.each([
    ['-0', '0'],
    ['1e400', 'null'],
  ])(
    'raw frames distinguish %s from %s even when JSON.stringify does not',
    (before, after) => {
      const mirror = new FrameMirror(true)
      mirror.send(
        'ses',
        `{"type":"response.create","input":[],"extension":${before}}`,
      )
      complete(mirror, 'ses', 'r1')
      expect(mirror.replay('ses')).toBe(
        `{"extension":${after},"input":[],"stream":true}`,
      )
      mirror.send(
        'ses',
        `{"type":"response.create","previous_response_id":"r1","input":[],"extension":${after}}`,
      )
      complete(mirror, 'ses', 'r2')
      expect(mirror.replay('ses')).toBeUndefined()
    },
  )

  test.each([
    ['missing instructions', { instructions: undefined }],
    ['changed reasoning', { reasoning: { effort: 'high' } }],
    ['changed include', { include: [] }],
    ['changed client metadata', { client_metadata: { unknown: 'changed' } }],
  ] as const)(
    'a chained frame with %s invalidates the snapshot',
    (_name, changed) => {
      const mirror = new FrameMirror(true)
      const fields = {
        instructions: 'system',
        reasoning: { effort: 'medium' },
        include: ['reasoning.encrypted_content'],
        client_metadata: { unknown: 'keep' },
      }
      mirror.send('ses', full([user('hello')], fields))
      complete(mirror, 'ses', 'r0')
      mirror.send(
        'ses',
        delta('r0', [user('continue')], { ...fields, ...changed }),
      )
      complete(mirror, 'ses', 'r1')
      expect(replay(mirror)).toBeUndefined()
    },
  )

  test('an unavailable baseline stores no delta or output until a full frame recovers', () => {
    const mirror = new FrameMirror(true)
    const tracked: FrameMirrorCapture[] = []
    const track = (capture: FrameMirrorCapture) => tracked.push(capture)
    mirror.send('ses', full([user('old')]))
    complete(mirror, 'ses', 'old')
    for (const previous of ['missing', 'old', 'missing']) {
      mirror.send('ses', delta(previous, [user('must not retain')]))
      complete(mirror, 'ses', 'unknown', [text('also not retained')], track)
      expect(replay(mirror)).toBeUndefined()
      expect(mirror.status()).toEqual({ bytes: 0, sessions: [] })
    }
    expect(tracked).toEqual([])
    mirror.send('ses', full([user('recovered')]))
    complete(mirror, 'ses', 'new', [text('ok')], track)
    expect(replay(mirror)?.input).toEqual([user('recovered'), text('ok')])
    expect(tracked).toHaveLength(1)
    mirror.forget('ses')
    expect(mirror.status()).toEqual({ bytes: 0, sessions: [] })
  })

  test('response ids keep stale output and completion out of the pending send', () => {
    const mirror = new FrameMirror(true)
    const tracked: FrameMirrorCapture[] = []
    const track = (capture: FrameMirrorCapture) => tracked.push(capture)
    mirror.send('ses', full([user('hello')]))
    mirror.receive(
      'ses',
      JSON.stringify({ type: 'response.created', response: { id: 'live' } }),
    )
    mirror.receive(
      'ses',
      JSON.stringify({
        type: 'response.output_item.done',
        response_id: 'stale',
        item: text('stale'),
      }),
    )
    complete(mirror, 'ses', 'stale', [], track)
    expect(tracked).toEqual([])
    expect(replay(mirror)).toBeUndefined()
    complete(mirror, 'ses', 'live', [text('live')], track)
    expect(replay(mirror)?.input).toEqual([user('hello'), text('live')])
    expect(tracked).toHaveLength(1)
  })

  test('completed head plus pending input and unfinished output share the byte budget', () => {
    const mirror = new FrameMirror(true)
    const tracked: FrameMirrorCapture[] = []
    const chunk = 'x'.repeat(Math.floor(CACHE_KEEP_CAPS.maxBytes / 4))
    mirror.send('ses', full([user(chunk)]))
    complete(mirror, 'ses', 'r1')
    mirror.send('ses', delta('r1', [user(chunk)]))
    mirror.receive(
      'ses',
      JSON.stringify({ type: 'response.output_item.done', item: text(chunk) }),
    )
    expect(mirror.status().sessions).toHaveLength(1)
    mirror.receive(
      'ses',
      JSON.stringify({ type: 'response.output_item.done', item: text(chunk) }),
    )
    expect(mirror.status()).toEqual({ bytes: 0, sessions: [] })
    complete(mirror, 'ses', 'r2', [], (capture) => tracked.push(capture))
    expect(tracked).toEqual([])
  })

  test('keeps multi-item full and chained sends at the exact byte cap', () => {
    const fields = { model: 'gpt-5.5' }
    const head = { responseID: 'r雪"', input: [user('first')] }
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    const cap = CACHE_KEEP_CAPS.maxBytes
    for (const [chained, extra] of [
      [false, -16],
      [false, 0],
      [false, 1],
      [true, 0],
    ] as const) {
      const input = [user('雪🙂'), user('quote " and newline\n'), user('')]
      const overhead = size({
        fields,
        ...(chained ? { head } : {}),
        pending: { input, output: [] },
      })
      input[2] = user('x'.repeat(cap + extra - overhead))
      const frame = chained
        ? delta(head.responseID, input, fields)
        : full(input, fields)
      const replayInput = chained ? [...head.input, ...input] : input
      const replayText =
        chained || extra < 0
          ? JSON.stringify({ ...fields, input: replayInput, stream: true })
          : undefined
      const legacy = new FrameMirror(true)
      const prepared = new FrameMirror(true)
      for (const mirror of [legacy, prepared]) {
        if (chained) {
          mirror.send('ses', full(head.input, fields))
          complete(mirror, 'ses', head.responseID)
        }
        if (mirror === prepared) {
          Reflect.apply(mirror.send, mirror, [
            'ses',
            frame,
            undefined,
            { text: frame, body: JSON.parse(frame) },
          ])
        } else mirror.send('ses', frame)
        expect(mirror.status().bytes).toBe(extra > 0 ? 0 : cap + extra)
        expect(mirror.status().sessions).toHaveLength(extra > 0 ? 0 : 1)
        complete(mirror, 'ses', 'r2')
        expect(mirror.replay('ses') === replayText).toBe(true)
      }
    }
  })

  test('per-session byte cap drops oversized full frames, pending deltas and completed output', () => {
    const mirror = new FrameMirror(true)
    const huge = user('密'.repeat(Math.ceil(CACHE_KEEP_CAPS.maxBytes / 3)))
    mirror.send('safe', full([user('safe')]))
    complete(mirror, 'safe', 'safe')
    mirror.send('ses', full([huge]))
    expect(replay(mirror)).toBeUndefined()
    expect(mirror.status().sessions.map((s) => s.sessionID)).toEqual(['safe'])
    mirror.send('ses', full([user('small')]))
    complete(mirror, 'ses', 'r1')
    mirror.send('ses', delta('r1', [huge]))
    expect(mirror.status().sessions.map((s) => s.sessionID)).toEqual(['safe'])
    mirror.send('ses', full([user('small')]))
    complete(mirror, 'ses', 'r2', [huge])
    expect(mirror.status().sessions.map((s) => s.sessionID)).toEqual(['safe'])
    expect(mirror.status().bytes).toBeLessThanOrEqual(CACHE_KEEP_CAPS.maxBytes)
  })

  test.each([false, true])(
    'preserves UTF-8 sizing and replay at the send cap (chained: %s)',
    (chained) => {
      const legacy = new FrameMirror(true)
      const prepared = new FrameMirror(true)
      const send = (frame: string) => {
        legacy.send('ses', frame)
        prepared.send('ses', frame, undefined, {
          text: frame,
          body: JSON.parse(frame),
        })
      }
      const fields = { model: 'gpt-5.5', instructions: 'nested "input":[雪]' }
      const prefix = [user('start 🙂')]
      const head = { responseID: 'r雪', input: prefix }
      const escaped = '雪🙂\\"\n\ud800'
      const bytes = Buffer.byteLength(
        JSON.stringify({
          fields,
          ...(chained ? { head } : {}),
          pending: { input: [user(escaped)], output: [] },
        }),
      )
      for (const difference of [-1, 1]) {
        if (chained) {
          send(full(prefix, fields))
          for (const mirror of [legacy, prepared])
            complete(mirror, 'ses', head.responseID)
        }
        const input = [
          user(
            escaped + 'x'.repeat(CACHE_KEEP_CAPS.maxBytes - bytes + difference),
          ),
        ]
        const frame = chained
          ? delta(head.responseID, input, fields)
          : full(input, fields)
        send(frame)
        expect(legacy.status().bytes).toBe(
          difference < 0 ? CACHE_KEEP_CAPS.maxBytes + difference : 0,
        )
        expect(prepared.status()).toEqual(legacy.status())
        const replayInput = chained ? [...prefix, ...input] : input
        const completedBytes = Buffer.byteLength(
          JSON.stringify({
            fields,
            head: { responseID: 'next', input: replayInput },
          }),
        )
        const expected =
          difference < 0 && completedBytes <= CACHE_KEEP_CAPS.maxBytes
            ? JSON.stringify({ ...fields, input: replayInput, stream: true })
            : undefined
        for (const mirror of [legacy, prepared]) {
          complete(mirror, 'ses', 'next')
          expect(mirror.replay('ses') === expected).toBe(true)
          mirror.forget('ses')
        }
      }
    },
  )

  test('ignores a prepared body if a later rewrite changes the frame text', () => {
    const mirror = new FrameMirror(true)
    const before = full([user('before')])
    const input = [user('after 雪\\"')]
    mirror.send('ses', full(input), undefined, {
      text: before,
      body: JSON.parse(before),
    })
    complete(mirror, 'ses', 'r1')
    expect(mirror.replay('ses')).toBe(
      JSON.stringify({ model: 'gpt-5.5', input, stream: true }),
    )
  })

  test('a legacy send can chain from a prepared frame with omitted tool fields', () => {
    const mirror = new FrameMirror(true)
    const prefix = [user('first')]
    const body = {
      type: 'response.create',
      model: 'gpt-5.5',
      input: prefix,
      tools: [{ type: 'function', name: 'read', description: undefined }],
    }
    const tools = [{ type: 'function', name: 'read' }]
    const frame = JSON.stringify(body)
    mirror.send('ses', frame, undefined, { text: frame, body })
    complete(mirror, 'ses', 'r1')
    const input = [user('next')]
    mirror.send('ses', delta('r1', input, { tools }))
    complete(mirror, 'ses', 'r2')
    expect(mirror.replay('ses')).toBe(
      JSON.stringify({
        model: 'gpt-5.5',
        tools,
        input: [...prefix, ...input],
        stream: true,
      }),
    )
  })

  test('total byte cap evicts the least recently used session including pending sends', () => {
    const mirror = new FrameMirror(true)
    const chunk = user('x'.repeat(Math.floor(CACHE_KEEP_CAPS.maxBytes / 3)))
    for (const id of ['old', 'recent']) {
      mirror.send(id, full([chunk]))
      complete(mirror, id, id)
    }
    expect(replay(mirror, 'old')).toBeDefined()
    mirror.send('pending', full([chunk]))
    expect(mirror.status().sessions.map((s) => s.sessionID)).toEqual([
      'old',
      'pending',
    ])
    expect(replay(mirror, 'recent')).toBeUndefined()
    expect(mirror.status().bytes).toBeLessThanOrEqual(CACHE_KEEP_CAPS.maxBytes)
  })

  test('session count cap is LRU and keeps only one head and one pending send', () => {
    const mirror = new FrameMirror(true)
    for (let i = 0; i < CACHE_KEEP_CAPS.maxTargets; i++) {
      mirror.send(String(i), full([user('first')]))
      complete(mirror, String(i), `r${i}`)
    }
    mirror.send('0', delta('r0', [user('pending one')]))
    mirror.send('0', delta('r0', [user('pending replacement')]))
    mirror.send('extra', full([user('extra')]))
    expect(mirror.status().sessions).toHaveLength(CACHE_KEEP_CAPS.maxTargets)
    expect(replay(mirror, '1')).toBeUndefined()
    complete(mirror, '0', 'next')
    expect(replay(mirror, '0')?.input).toEqual([
      user('first'),
      user('pending replacement'),
    ])
    mirror.send('1', delta('r1', [user('evicted')]))
    expect(replay(mirror, '1')).toBeUndefined()
  })

  test('process registry shares a mirror only for the same resolved store paths', () => {
    const root = `.frame-mirror-${randomUUID()}`
    const paths = { configPath: `${root}/c.json`, statePath: `${root}/s.json` }
    const mirror = acquireFrameMirror(paths)
    mirror.setEnabled(true)
    const same = acquireFrameMirror({
      configPath: resolve(paths.configPath),
      statePath: resolve(paths.statePath),
    })
    expect(same).toBe(mirror)
    expect(
      acquireFrameMirror({ ...paths, statePath: `${root}/other.json` }),
    ).not.toBe(mirror)
    mirror.send('ses', full([user('shared')]))
    complete(same, 'ses', 'r1')
    expect(replay(mirror)?.input).toEqual([user('shared')])
    same.forget('ses')
    expect(replay(mirror)).toBeUndefined()
  })

  test('an in-process upgrade applies the new replay rules to a store with a legacy mirror', async () => {
    const registryKey = Symbol.for(
      '@cortexkit/openai-auth/opencode2-frame-mirror',
    )
    const processState = globalThis as typeof globalThis & {
      [registryKey]?: Map<string, unknown>
    }
    const previous = processState[registryKey]
    const registry = previous ?? new Map<string, unknown>()
    const root = `.frame-mirror-${randomUUID()}`
    const paths = { configPath: `${root}/c.json`, statePath: `${root}/s.json` }
    const key = JSON.stringify([
      resolve(paths.configPath),
      resolve(paths.statePath),
    ])
    const baseline = new FrameMirror()
    let instructions: string | undefined
    const legacy = {
      registryShape: 2,
      setEnabled: baseline.setEnabled.bind(baseline),
      receive: baseline.receive.bind(baseline),
      replay: baseline.replay.bind(baseline),
      forget: baseline.forget.bind(baseline),
      send(sessionID: string, frame: string) {
        const body = JSON.parse(frame)
        // The v1.21.0 mirror keeps the initial fields on a linked request.
        if (body.previous_response_id) body.instructions = instructions
        else instructions = body.instructions
        baseline.send(sessionID, JSON.stringify(body))
      },
    }
    registry.set(key, legacy)
    processState[registryKey] = registry
    try {
      const liveSession = randomUUID()
      const liveResponse = randomUUID()
      legacy.setEnabled(true)
      legacy.send(liveSession, full([user('on the old socket')]))

      const reload = '../v2/frame-mirror.ts?legacy-registry-test'
      const upgraded: typeof import('../v2/frame-mirror') = await import(reload)
      const mirror = upgraded.acquireFrameMirror(paths)
      expect(acquireFrameMirror(paths)).toBe(mirror)
      const sessionId = randomUUID()
      const firstResponse = randomUUID()
      const nextResponse = randomUUID()
      mirror.setEnabled(true)
      mirror.send(sessionId, full([user('first')], { instructions: 'before' }))
      complete(mirror, sessionId, firstResponse)
      expect(replay(mirror, sessionId)?.instructions).toBe('before')

      mirror.send(
        sessionId,
        delta(firstResponse, [user('next')], { instructions: 'after' }),
      )
      const tracked: FrameMirrorCapture[] = []
      complete(mirror, sessionId, nextResponse, [], (capture) =>
        tracked.push(capture),
      )
      expect(
        tracked.map(({ body }) => JSON.parse(body.text()).instructions),
        'The upgraded mirror must not publish a warm replay for changed instructions',
      ).toEqual([])

      const liveCaptures: FrameMirrorCapture[] = []
      const track = (capture: FrameMirrorCapture) => liveCaptures.push(capture)
      complete(baseline, liveSession, liveResponse, [], track)
      complete(mirror, liveSession, liveResponse, [], track)
      mirror.send(liveSession, delta(liveResponse, [user('no full baseline')]))
      complete(mirror, liveSession, randomUUID(), [], track)
      expect(liveCaptures.map(({ responseID }) => responseID)).toEqual([
        liveResponse,
      ])
    } finally {
      registry.delete(key)
      if (previous === undefined) delete processState[registryKey]
    }
  })

  test('incremental bytes equal serialized payload bytes through every state transition and the exact cap boundary', () => {
    const mirror = new FrameMirror(true)
    const fields = { model: 'gpt-5.5', instructions: '密\\"' }
    const input = [user('雪'), user('escaped\\"')]
    const output = [
      text('🙂'),
      { type: 'reasoning', encrypted_content: '密文' },
    ]
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    mirror.send('ses', full(input, fields))
    expect(mirror.status().bytes).toBe(
      size({ fields, pending: { input, output: [] } }),
    )
    mirror.receive(
      'ses',
      JSON.stringify({ type: 'response.created', response: { id: 'r密' } }),
    )
    expect(mirror.status().bytes).toBe(
      size({ fields, pending: { input, output: [], responseID: 'r密' } }),
    )
    for (const [index, item] of output.entries())
      done(mirror, 'ses', item, index)
    expect(mirror.status().bytes).toBe(
      size({
        fields,
        pending: {
          input,
          output: output.map((item, index) => ({ index, item })),
          responseID: 'r密',
        },
      }),
    )
    complete(mirror, 'ses', 'r密')
    const head = { responseID: 'r密', input: [...input, ...output] }
    expect(mirror.status().bytes).toBe(size({ fields, head }))
    const added = [user('next')]
    mirror.send('ses', delta('r密', added, fields))
    expect(mirror.status().bytes).toBe(
      size({ fields, head, pending: { input: added, output: [] } }),
    )
    complete(mirror, 'ses', 'next')
    expect(mirror.status().bytes).toBe(
      size({
        fields,
        head: { responseID: 'next', input: [...head.input, ...added] },
      }),
    )
    mirror.forget('ses')
    expect(mirror.status().bytes).toBe(0)

    const overhead = size({
      fields: { model: 'gpt-5.5' },
      pending: { input: [user('')], output: [] },
    })
    mirror.send(
      'fits',
      full([user('x'.repeat(mirror.caps.maxBytes - overhead))]),
    )
    expect(mirror.status().bytes).toBe(mirror.caps.maxBytes)
    expect(mirror.status().sessions).toHaveLength(1)
    mirror.forget('fits')
    mirror.send(
      'over',
      full([user('x'.repeat(mirror.caps.maxBytes - overhead + 1))]),
    )
    expect(mirror.status()).toEqual({ bytes: 0, sessions: [] })
  })
})
