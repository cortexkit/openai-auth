import { expect, test } from 'bun:test'
import { supportsResponsesLite } from '../codex-lite'
import {
  type CodexSessionMetadata,
  prepareCodexRequest,
  shapeCodexRequest,
  stampCodexSession,
  updateHttpTurnMetadata,
} from '../codex-request'

test('GPT-6.3 Astra supports Responses Lite alongside GPT-6.2 Astra', () => {
  expect(supportsResponsesLite('gpt-6.3-astra')).toBe(true)
  expect(supportsResponsesLite('gpt-6.2-astra')).toBe(true)
})

function httpSession() {
  const metadata: CodexSessionMetadata = {
    threadID: 'thread',
    turnID: '',
    windowID: 'thread:0',
  }
  let nextTurn = 0
  const runtime = {
    now: () => nextTurn * 1_000,
    uuid: () => `turn-${++nextTurn}`,
  }
  return { metadata, runtime }
}

test('HTTP compares nested history exactly beyond the old item cap', () => {
  const { metadata, runtime } = httpSession()
  const history = (item: string) => [
    ...Array.from({ length: 512 }, () => null),
    JSON.parse(item),
  ]
  const original = history('{"id":"same","content":[{"a":1,"b":2},3]}')
  const reordered = history('{"content":[{"b":2,"a":1},3],"id":"same"}')
  const edited = history('{"content":[3,{"b":2,"a":1}],"id":"same"}')
  const tool = { type: 'function_call_output', output: 'ok' }
  const developer = { role: 'developer', content: 'new instruction' }
  const user = { role: 'user', content: 'new question' }

  for (const [input, turn] of [
    [original, 'turn-1'],
    [[...reordered, tool], 'turn-1'],
    [[...edited, tool], 'turn-2'],
    [[...edited, tool, developer], 'turn-3'],
    [[...edited, tool, developer, user], 'turn-4'],
    [[user], 'turn-5'],
  ] as const) {
    updateHttpTurnMetadata(metadata, { input }, runtime)
    expect(metadata.turnID).toBe(turn)
  }
})

test('recording HTTP input clears the canonical copy an older plugin generation left', () => {
  const { metadata, runtime } = httpSession()
  // Older plugin generations in the same process share this record and
  // prefer `canonicalInput` over `input`; a stale copy would make them see
  // a new turn after this generation records different history.
  metadata.canonicalInput = { stale: true }
  updateHttpTurnMetadata(
    metadata,
    { input: [{ role: 'user', content: 'question' }] },
    runtime,
  )
  expect('canonicalInput' in metadata).toBe(false)
  expect(metadata.input).toEqual([{ role: 'user', content: 'question' }])
})

test('HTTP turn comparison preserves canonical equality for numbers outside the finite range', () => {
  const { metadata, runtime } = httpSession()
  updateHttpTurnMetadata(
    metadata,
    JSON.parse('{"input":[{"content":[1e309,-0]}]}'),
    runtime,
  )
  updateHttpTurnMetadata(metadata, { input: [{ content: [null, 0] }] }, runtime)

  expect(metadata.turnID).toBe('turn-1')
})

test('Lite shaping and restored call status leave the HTTP baseline intact for tool continuation', () => {
  const { metadata, runtime } = httpSession()
  const history = [
    {
      role: 'user',
      content: [
        { type: 'input_image', image_url: 'fixture.jpg', detail: 'high' },
      ],
    },
    { type: 'function_call', name: 'read', call_id: 'c1', arguments: '{}' },
  ]
  const send = (input: unknown[]) => {
    const { init } = prepareCodexRequest({
      init: {
        body: JSON.stringify({
          model: 'gpt-6.2-sol',
          instructions: 'brief',
          input,
        }),
      },
      headers: new Headers(),
      metadata,
      installationID: 'installation',
      websocket: false,
      responsesLite: true,
      runtime,
    })
    return JSON.parse(String(init?.body)).input
  }

  const first = send(history)
  expect(first[1].role).toBe('developer')
  expect(first[2].content[0]).not.toHaveProperty('detail')
  expect(first[3].status).toBe('completed')
  expect(metadata.input).toEqual(history)

  const continued = [
    ...history,
    { type: 'function_call_output', call_id: 'c1', output: 'ok' },
  ]
  expect(send(continued).slice(0, -1)).toEqual(first)
  expect(metadata.turnID).toBe('turn-1')
  expect(metadata.turnStartedAt).toBe(1_000)
  expect(metadata.input).toEqual(continued)
})

test('a sessionless HTTP helper shapes replayed calls, tools and instructions without a session stamp', () => {
  const body = {
    extension: 'kept',
    text: { verbosity: 'medium' },
    tools: [
      {
        name: 'read',
        parameters: { $schema: 'dialect', type: 'object' },
        type: 'function',
      },
      { name: 'list', type: 'function', strict: true },
      { name: 'custom', type: 'custom', format: { type: 'text' } },
    ],
    stream: true,
    model: 'gpt-6.2-sol',
    input: [
      { type: 'function_call', name: 'read', call_id: 'c1', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
      {
        type: 'function_call',
        name: 'list',
        call_id: 'c2',
        arguments: '{}',
        status: 'incomplete',
      },
    ],
    tool_choice: 'required',
    instructions: 'be brief',
  }
  const headers = new Headers({
    'content-type': 'application/json',
    'content-length': '300',
  })
  const sent = shapeCodexRequest({
    body,
    headers,
    accountId: 'selected-account',
  })

  expect(JSON.stringify(sent)).toBe(
    JSON.stringify({
      model: 'gpt-6.2-sol',
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'be brief' }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['model.base_instructions'],
          },
        },
        {
          type: 'function_call',
          name: 'read',
          call_id: 'c1',
          arguments: '{}',
          status: 'completed',
        },
        { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        {
          type: 'function_call',
          name: 'list',
          call_id: 'c2',
          arguments: '{}',
          status: 'incomplete',
        },
      ],
      tools: [
        {
          type: 'function',
          name: 'read',
          strict: false,
          parameters: { type: 'object' },
        },
        { type: 'function', name: 'list', strict: true },
        { name: 'custom', type: 'custom', format: { type: 'text' } },
      ],
      tool_choice: 'required',
      parallel_tool_calls: true,
      stream: true,
      text: { verbosity: 'medium' },
      extension: 'kept',
    }),
  )
  expect(Object.fromEntries(headers)).toEqual({
    accept: 'text/event-stream',
    'chatgpt-account-id': 'selected-account',
    'content-type': 'application/json',
    originator: 'codex_exec',
    'user-agent':
      'codex_exec/0.177.1 (Debian 12.0.0; aarch64) unknown (codex_exec; 0.177.1)',
    version: '0.177.1',
    'x-codex-beta-features': 'terminal_resize_reflow',
  })
})

test('stamping before Lite placement identifies the developer message by the selected thread', () => {
  const body = {
    instructions: 'be brief',
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'fixture.jpg', detail: 'high' },
        ],
      },
    ],
    client_metadata: { opaque: 'kept' },
    model: 'gpt-6.2-sol',
    tools: [{ type: 'web_search' }],
    reasoning: { effort: 'low' },
  }
  const headers = new Headers({
    'x-session-id': 'old',
    'x-session-affinity': 'old',
  })
  stampCodexSession({
    body,
    headers,
    metadata: Object.freeze({
      threadID: '00000000-0000-7000-8000-000000000001',
      turnID: 'chosen-turn',
      windowID: 'chosen-window',
      turnStartedAt: 100,
    }),
    installationID: 'installation',
  })
  const sent = shapeCodexRequest({ body, headers, responsesLite: true })

  expect(JSON.stringify(sent)).toBe(
    JSON.stringify({
      model: 'gpt-6.2-sol',
      input: [
        { type: 'additional_tools', role: 'developer', tools: [] },
        {
          type: 'message',
          id: 'msg_ae9f4650-7e56-5c38-aec4-c458158d31ac',
          role: 'developer',
          content: [{ type: 'input_text', text: 'be brief' }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['model.base_instructions'],
            content_item_metadata: [
              { provenance: { type: 'harness', hook: false } },
            ],
          },
        },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: 'fixture.jpg' }],
        },
      ],
      parallel_tool_calls: false,
      reasoning: { effort: 'low', context: 'all_turns' },
      prompt_cache_key: '00000000-0000-7000-8000-000000000001',
      client_metadata: {
        opaque: 'kept',
        'x-codex-installation-id': 'installation',
        'x-codex-window-id': 'chosen-window',
      },
    }),
  )
  expect(headers.get('session-id')).toBe('00000000-0000-7000-8000-000000000001')
  expect(headers.get('thread-id')).toBe('00000000-0000-7000-8000-000000000001')
  expect(headers.get('x-client-request-id')).toBe(
    '00000000-0000-7000-8000-000000000001',
  )
  expect(headers.get('x-codex-window-id')).toBe('chosen-window')
  expect(headers.get('x-codex-turn-metadata')).toBe(
    '{"session_id":"00000000-0000-7000-8000-000000000001","thread_id":"00000000-0000-7000-8000-000000000001","thread_source":"user","turn_id":"chosen-turn","sandbox":"seccomp","turn_started_at_unix_ms":100,"request_kind":"turn","window_id":"chosen-window"}',
  )
  expect(headers.get('x-openai-internal-codex-responses-lite')).toBe('true')
  expect(headers.has('x-session-id')).toBe(false)
  expect(headers.has('x-session-affinity')).toBe(false)
})

test('a chained WebSocket frame gets neither instructions nor a Lite rewrite', () => {
  const headers = new Headers({
    accept: 'text/event-stream',
    'content-type': 'application/json',
  })
  const sent = shapeCodexRequest({
    body: {
      input: [
        { type: 'function_call', name: 'read', call_id: 'c1', arguments: '{}' },
      ],
      model: 'gpt-6.2-sol',
      type: 'response.create',
      instructions: 'not repeated on the chain',
      previous_response_id: 'resp_previous',
    },
    headers,
    websocket: true,
    responsesLite: true,
    accountId: 'selected-account',
  })

  expect(JSON.stringify(sent)).toBe(
    JSON.stringify({
      type: 'response.create',
      model: 'gpt-6.2-sol',
      previous_response_id: 'resp_previous',
      input: [
        { type: 'function_call', name: 'read', call_id: 'c1', arguments: '{}' },
      ],
      parallel_tool_calls: true,
    }),
  )
  expect(Object.fromEntries(headers)).toEqual({
    'chatgpt-account-id': 'selected-account',
    originator: 'codex_exec',
    'user-agent':
      'codex_exec/0.177.1 (Debian 12.0.0; aarch64) unknown (codex_exec; 0.177.1)',
    version: '0.177.1',
    'x-codex-beta-features': 'terminal_resize_reflow',
  })
})

test('a stamped full WebSocket frame stays standard when Lite is configured', () => {
  const body = {
    model: 'gpt-6.2-sol',
    type: 'response.create',
    instructions: 'be brief',
    input: [
      { type: 'function_call', name: 'read', call_id: 'c1', arguments: '{}' },
    ],
  }
  const headers = new Headers()
  const turn =
    '{"session_id":"00000000-0000-7000-8000-000000000001","thread_id":"00000000-0000-7000-8000-000000000001","thread_source":"user","turn_id":"chosen-turn","sandbox":"seccomp","turn_started_at_unix_ms":100,"request_kind":"turn","window_id":"chosen-window"}'
  stampCodexSession({
    body,
    headers,
    websocket: true,
    metadata: {
      threadID: '00000000-0000-7000-8000-000000000001',
      turnID: 'chosen-turn',
      windowID: 'chosen-window',
      turnStartedAt: 100,
    },
    installationID: 'installation',
    now: () => 219,
  })

  expect(
    JSON.stringify(
      shapeCodexRequest({
        body,
        headers,
        websocket: true,
        responsesLite: true,
      }),
    ),
  ).toBe(
    JSON.stringify({
      type: 'response.create',
      model: 'gpt-6.2-sol',
      input: [
        {
          type: 'message',
          id: 'msg_ae9f4650-7e56-5c38-aec4-c458158d31ac',
          role: 'developer',
          content: [{ type: 'input_text', text: 'be brief' }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['model.base_instructions'],
          },
        },
        {
          type: 'function_call',
          name: 'read',
          call_id: 'c1',
          arguments: '{}',
          status: 'completed',
        },
      ],
      parallel_tool_calls: true,
      prompt_cache_key: '00000000-0000-7000-8000-000000000001',
      client_metadata: {
        'x-codex-installation-id': 'installation',
        'x-codex-window-id': 'chosen-window',
        'x-codex-turn-metadata': turn,
        'x-codex-ws-stream-request-start-ms': '219',
      },
    }),
  )
  expect(headers.has('x-openai-internal-codex-responses-lite')).toBe(false)
})
