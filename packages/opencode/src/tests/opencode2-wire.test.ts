// What openai-auth changes in OpenCode 2's own OpenAI requests: the Codex
// client identity, the mid-conversation effort rule on HTTP bodies and
// WebSocket frames, and Responses Lite on HTTP (`v2/codex-wire.ts`), checked
// on the rewrite functions and through the real setup on a fake host.

import { afterEach, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  ATTEMPT_HEADER,
  placeholderSecret,
} from '@cortexkit/common-auth/opencode2'
import { CODEX_USER_AGENT, CODEX_VERSION } from '../index'
import {
  CODEX_CLIENT_HEADERS,
  CodexHttpState,
  frameInputKept,
  MidConversationEffort,
  RESPONSES_LITE_HEADER,
  rewriteCodexFrame,
  rewriteCodexHttpRequest,
} from '../v2/codex-wire'
import { opencode1HostSlot } from '../v2/host-slot'
import { setupOpenAIAuth } from '../v2/setup'
import { expectedBaseInstructions } from './fixtures/codex-instructions'
import {
  fakeOpenCode2Host,
  poolFiles,
  type RequestKind,
  scope,
  seedPool,
} from './fixtures/opencode2-host'

const PLACEHOLDER = placeholderSecret('openai')
const SESSION = { sessionID: 'ses_1', kind: 'primary' }
const THREAD = '00000000-0000-7000-8000-000000000001'
const BRIEF_ID = 'msg_ae9f4650-7e56-5c38-aec4-c458158d31ac'

function testEffort() {
  const state = new CodexHttpState()
  state.sessions.set(SESSION.sessionID, {
    threadID: THREAD,
    turnID: 'turn',
    windowID: `${THREAD}:0`,
  })
  return new MidConversationEffort(state)
}

const user = (text: string) => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
})
const assistant = (text: string) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text }],
})
const call = {
  type: 'function_call',
  call_id: 'c1',
  name: 'x',
  arguments: '{}',
}
const output = { type: 'function_call_output', call_id: 'c1', output: 'ok' }
const update = (effort: string) => ({
  type: 'configuration_update',
  reasoning: { effort },
})

function frame(
  effort: string,
  input: unknown[],
  extra: Record<string, unknown> = {},
) {
  return JSON.stringify({
    type: 'response.create',
    model: 'gpt-6.1-sol',
    input,
    instructions: 'be brief',
    tools: [{ type: 'function', name: 'x' }],
    reasoning: { effort, summary: 'auto' },
    prompt_cache_key: THREAD,
    ...extra,
  })
}

function httpBody(
  effort: string,
  input: unknown[] | string,
  extra: Record<string, unknown> = {},
) {
  return new Request('https://codex.test/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-6.1-sol',
      input,
      instructions: 'be brief',
      tools: [{ type: 'function', name: 'x' }],
      reasoning: { effort, summary: 'auto' },
      ...extra,
    }),
  })
}

/**
 * A shaped frame without the fields OpenCode 1's WebSocket builder adds or
 * normalizes (`client_metadata`, `parallel_tool_calls`, `tools`), so an effort
 * test compares only what the effort rule may change.
 */
function effortView(text: string | undefined) {
  const {
    client_metadata: _metadata,
    parallel_tool_calls: _parallel,
    tools: _tools,
    ...rest
  } = JSON.parse(text ?? 'null')
  return rest
}

/**
 * What the effort rule changed in a frame: undefined when the frame went out
 * with the effort and input the host gave it, else the effort and input sent.
 */
function effortEdit(
  text: string,
  scope: typeof SESSION,
  effort: MidConversationEffort,
) {
  const host = JSON.parse(text)
  const sent = JSON.parse(rewriteCodexFrame(text, scope, effort) ?? 'null')
  return JSON.stringify([sent.reasoning, sent.input]) ===
    JSON.stringify([host.reasoning, host.input])
    ? undefined
    : { reasoning: sent.reasoning, input: sent.input }
}

it('compares frame input in key order and skips a later getter after a mismatch', () => {
  const reads: string[] = []
  const host = [
    {
      get a() {
        reads.push('a')
        return 1
      },
      get z() {
        reads.push('z')
        return 2
      },
    },
  ]
  expect(frameInputKept(host, [{ a: 0, z: 2 }])).toBe(false)
  expect(reads).toEqual(['a'])
  reads.length = 0
  expect(frameInputKept(host, [{ a: 1, z: 2 }])).toBe(true)
  expect(reads).toEqual(['a', 'z'])
})

describe('mid-conversation effort on WebSocket frames', () => {
  it('pins the first effort, then adds the update before the new user message of an incremental frame and changes nothing else', () => {
    const effort = testEffort()
    const first = frame('low', [user('one')])
    expect(effortEdit(first, SESSION, effort)).toBe(undefined)
    const incremental = frame('high', [user('two')], {
      previous_response_id: 'resp_1',
    })
    const rewritten = rewriteCodexFrame(incremental, SESSION, effort)
    const { tools: _tools, ...host } = JSON.parse(incremental)
    expect(effortView(rewritten)).toEqual({
      ...host,
      reasoning: { effort: 'low', summary: 'auto' },
      input: [update('high'), user('two')],
    })
    // Codex's field order, as OpenCode 1 sends it.
    expect(Object.keys(JSON.parse(rewritten ?? 'null'))).toEqual([
      'type',
      'model',
      'instructions',
      'previous_response_id',
      'input',
      'tools',
      'parallel_tool_calls',
      'reasoning',
      'prompt_cache_key',
      'client_metadata',
    ])
  })

  it('keeps the pinned effort on a tool-output frame without adding the update again', () => {
    const effort = testEffort()
    rewriteCodexFrame(frame('low', [user('one')]), SESSION, effort)
    const toolStep = frame('high', [output], { previous_response_id: 'resp_2' })
    const { tools: _tools, ...host } = JSON.parse(toolStep)
    expect(effortView(rewriteCodexFrame(toolStep, SESSION, effort))).toEqual({
      ...host,
      reasoning: { effort: 'low', summary: 'auto' },
    })
  })

  it('puts the update before the last user message of a full frame', () => {
    const effort = testEffort()
    rewriteCodexFrame(frame('low', [user('one')]), SESSION, effort)
    const full = frame('high', [
      user('one'),
      assistant('a'),
      user('two'),
      call,
      output,
    ])
    expect(
      JSON.parse(rewriteCodexFrame(full, SESSION, effort) ?? 'null').input,
    ).toEqual([
      user('one'),
      assistant('a'),
      update('high'),
      user('two'),
      call,
      output,
    ])
  })

  it('never places an update right after another one', () => {
    const effort = testEffort()
    rewriteCodexFrame(frame('low', [user('one')]), SESSION, effort)
    const already = frame('high', [update('xhigh'), user('two')])
    expect(
      JSON.parse(rewriteCodexFrame(already, SESSION, effort) ?? 'null').input,
    ).toEqual([update('xhigh'), user('two')])
  })

  it('leaves frames of other models, other request kinds and an unchanged effort alone', () => {
    const effort = testEffort()
    rewriteCodexFrame(frame('low', [user('one')]), SESSION, effort)
    expect(effortEdit(frame('low', [user('two')]), SESSION, effort)).toBe(
      undefined,
    )
    expect(
      effortEdit(
        frame('high', [user('two')], { model: 'gpt-5.5' }),
        SESSION,
        effort,
      ),
    ).toBe(undefined)
    // OpenCode 2 carries an effort change for the gpt-6 models itself.
    for (const model of ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'])
      expect(
        effortEdit(frame('high', [user('two')], { model }), SESSION, effort),
      ).toBe(undefined)
    // A title request neither pins nor changes effort.
    const title = { sessionID: 'ses_2', kind: 'title' }
    expect(effortEdit(frame('low', [user('t')]), title, effort)).toBe(undefined)
    expect(effortEdit(frame('high', [user('t')]), title, effort)).toBe(
      undefined,
    )
    expect(effortEdit(frame('high', [user('one')]), SESSION, effort)).not.toBe(
      undefined,
    )
  })

  it('starts over for a forgotten session', () => {
    const effort = testEffort()
    rewriteCodexFrame(frame('low', [user('one')]), SESSION, effort)
    effort.forget(SESSION.sessionID)
    const restarted = JSON.parse(
      rewriteCodexFrame(frame('high', [user('two')]), SESSION, effort)!,
    )
    expect(restarted.reasoning.effort).toBe('high')
    expect(restarted.input).toEqual([user('two')])
    expect(restarted.prompt_cache_key).not.toBe(THREAD)
  })

  it('keeps the WebSocket opening pin and single-update rule after HTTP effort replays', async () => {
    const effort = testEffort()
    const one = user('one')
    const two = user('two')
    const three = user('three')
    const opening = await rewriteCodexHttpRequest(
      httpBody('low', [one]),
      SESSION,
      effort,
      false,
    )
    expect((await opening!.json()).reasoning.effort).toBe('low')
    await rewriteCodexHttpRequest(
      httpBody('high', [one, two]),
      SESSION,
      effort,
      false,
    )
    // Shortening HTTP history removes the user message that carried the
    // change. HTTP starts a new pin without changing the WebSocket pin.
    const rebased = await rewriteCodexHttpRequest(
      httpBody('xhigh', [three]),
      SESSION,
      effort,
      false,
    )
    expect((await rebased!.json()).reasoning.effort).toBe('xhigh')

    expect(
      effortEdit(frame('xhigh', [one, two, three]), SESSION, effort),
    ).toEqual({
      reasoning: { effort: 'low', summary: 'auto' },
      input: [one, two, update('xhigh'), three],
    })
  })
})

describe('mid-conversation effort and Responses Lite on HTTP', () => {
  it('moves the exact system prompt after existing additional_tools on a standard HTTP request', async () => {
    const instructions = '  Be brief.\r\nUse café 🌱.\n'
    const tools = { type: 'additional_tools', role: 'developer', tools: [] }
    const request = httpBody('low', [tools, user('one')], {
      instructions,
      model: 'gpt-5.5',
    })
    const sent = await rewriteCodexHttpRequest(
      request,
      SESSION,
      testEffort(),
      false,
    )
    const body = await sent?.json()
    expect(body).not.toHaveProperty('instructions')
    expect(body.input).toEqual([
      tools,
      expectedBaseInstructions(instructions, {
        id: 'msg_866c57e8-f59a-5b93-83f8-c778d4181e63',
      }),
      user('one'),
    ])
  })

  it('keeps the OpenCode 2.3.2 HTTP input unchanged when it already carries the system prompt', async () => {
    const input = [
      { type: 'additional_tools', role: 'developer', tools: [] },
      { type: 'message', role: 'developer', content: 'be brief' },
      user('one'),
    ]
    const request = httpBody('low', input, { instructions: undefined })
    const sent = await rewriteCodexHttpRequest(
      request,
      SESSION,
      testEffort(),
      false,
    )
    const body = await sent?.json()
    expect(body).not.toHaveProperty('instructions')
    expect(body.input).toEqual(input)
  })

  it('keeps shorthand user input when moving the system prompt', async () => {
    const request = httpBody('low', 'one')
    const sent = await rewriteCodexHttpRequest(
      request,
      SESSION,
      testEffort(),
      false,
    )
    const body = await sent?.json()
    expect(body).not.toHaveProperty('instructions')
    expect(body.input).toEqual([
      expectedBaseInstructions('be brief', { id: BRIEF_ID }),
      user('one'),
    ])
  })

  it('carries the update on every request after a change, before the turn user message', async () => {
    const effort = testEffort()
    const first = await rewriteCodexHttpRequest(
      httpBody('low', [user('one')]),
      SESSION,
      effort,
      false,
    )
    const firstBody = await first!.json()
    expect(firstBody.reasoning.effort).toBe('low')
    const base = expectedBaseInstructions('be brief', { id: BRIEF_ID })
    expect(firstBody.input).toEqual([base, user('one')])
    const turn = await rewriteCodexHttpRequest(
      httpBody('high', [user('one'), assistant('a'), user('two')]),
      SESSION,
      effort,
      false,
    )
    const step = await rewriteCodexHttpRequest(
      httpBody('high', [
        user('one'),
        assistant('a'),
        user('two'),
        call,
        output,
      ]),
      SESSION,
      effort,
      false,
    )
    const turnBody = await turn?.json()
    const stepBody = await step?.json()
    expect(turnBody.reasoning).toEqual({ effort: 'low', summary: 'auto' })
    expect(turnBody.input).toEqual([
      base,
      user('one'),
      assistant('a'),
      update('high'),
      user('two'),
    ])
    expect(stepBody.reasoning).toEqual({ effort: 'low', summary: 'auto' })
    expect(stepBody.input).toEqual([
      base,
      user('one'),
      assistant('a'),
      update('high'),
      user('two'),
      call,
      output,
    ])
    expect(turn?.headers.get(RESPONSES_LITE_HEADER)).toBe(null)
  })

  it.each(['gpt-5.6-luna', 'gpt-6.1-terra'])(
    'sends a Lite model in the Lite shape with its header when the setting is on (%s)',
    async (model) => {
      const request = () =>
        httpBody('low', [user('one')], {
          model,
          parallel_tool_calls: true,
        })
      const effort = testEffort()
      const standard = await rewriteCodexHttpRequest(
        request(),
        SESSION,
        effort,
        false,
      )
      expect(standard?.headers.get(RESPONSES_LITE_HEADER)).toBeNull()
      const lite = await rewriteCodexHttpRequest(
        request(),
        SESSION,
        effort,
        true,
      )
      expect(lite?.headers.get(RESPONSES_LITE_HEADER)).toBe('true')
      const body = await lite?.json()
      expect(body.tools).toBe(undefined)
      expect(body.instructions).toBe(undefined)
      expect(body.parallel_tool_calls).toBe(false)
      expect(body.reasoning.context).toBe('all_turns')
      const base = expectedBaseInstructions('be brief', {
        id: BRIEF_ID,
        lite: true,
      })
      expect(body.input).toEqual([
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'function', name: 'x', strict: false }],
        },
        base,
        user('one'),
      ])
      expect(JSON.stringify(body.input[1])).toBe(JSON.stringify(base))
      // A model not marked Lite keeps the standard shape.
      const nonLite = await rewriteCodexHttpRequest(
        httpBody('low', [user('one')], { model: 'gpt-5.5' }),
        SESSION,
        effort,
        true,
      )
      expect(nonLite?.headers.get(RESPONSES_LITE_HEADER)).toBeNull()
      expect((await nonLite!.json()).tools).toEqual([
        { type: 'function', name: 'x', strict: false },
      ])
    },
  )

  it('leaves requests to other endpoints alone', async () => {
    const effort = testEffort()
    const other = new Request('https://codex.test/v1/models', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5.6-luna' }),
    })
    expect(await rewriteCodexHttpRequest(other, SESSION, effort, true)).toBe(
      undefined,
    )
  })
})

describe('through the OpenCode 2 entry', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  async function start() {
    const files = poolFiles()
    seedPool(files, 'main-first', [{ id: 'main' }])
    const host = fakeOpenCode2Host()
    const stop = await setupOpenAIAuth(host.ctx, {
      paths: files.paths,
      sidebarStateFile: join(files.dir, 'sidebar.json'),
      slot: opencode1HostSlot(join(files.dir, 'auth.json')),
      fence: async () => ({ open: true }),
      heartbeat: false,
      fetch: (async () => {
        throw new Error('offline in tests')
      }) as unknown as typeof fetch,
    })
    cleanups.push(() => rmSync(files.dir, { recursive: true, force: true }))
    cleanups.push(async () => {
      await stop?.()
    })
    return host
  }

  const draftScope = (kind: RequestKind = 'primary') => ({
    ...scope('ses_1', kind),
    model: { providerID: 'openai', id: 'gpt-6.1-sol' },
  })

  for (const contentType of [undefined, 'text/plain']) {
    it(`scrubs streaming errors with ${contentType ?? 'missing'} content-type through the response hook`, async () => {
      const host = await start()
      const draft = { ...draftScope(), request: httpBody('low', [user('one')]) }
      draft.request.headers.set('authorization', `Bearer ${PLACEHOLDER}`)
      await host.fire('http.request', draft)
      const token = draft.request.headers
        .get('authorization')!
        .slice('Bearer '.length)
      expect(token).toBe('main-token')
      const jwt = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.signature'
      const received = {
        ...draftScope(),
        request: draft.request,
        response: new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: {"type":"error","message":"Stream refused key ${token}; ${jwt}"}\n\n`,
                ),
              )
              controller.close()
            },
          }),
          { headers: contentType ? { 'content-type': contentType } : {} },
        ),
      }
      await host.fire('http.response', received)
      expect(await received.response.text()).toBe(
        'data: {"type":"error","message":"Stream refused key [credential]; [credential]"}\n\n',
      )
    })
  }

  it('sends the Codex client identity with the credential, the same on every request', async () => {
    expect(CODEX_CLIENT_HEADERS).toEqual({
      version: CODEX_VERSION,
      'user-agent': CODEX_USER_AGENT,
      originator: 'codex_exec',
    })
    const host = await start()
    const seen: Array<Record<string, string>> = []
    for (let turn = 0; turn < 2; turn++) {
      const draft = {
        ...draftScope(),
        url: 'wss://codex.test/v1/responses',
        headers: {
          authorization: `Bearer ${PLACEHOLDER}`,
          'User-Agent': 'opencode/latest/2.0.21/cli',
        } as Record<string, string>,
      }
      await host.fire('experimental.ws.handshake', draft)
      seen.push(draft.headers)
    }
    for (const headers of seen) {
      expect(headers.authorization).toBe('Bearer main-token')
      expect(headers.version).toBe(CODEX_VERSION)
      expect(headers.originator).toBe('codex_exec')
      // The host's own spelling of the name is replaced, not doubled.
      expect(headers['user-agent']).toBe(CODEX_USER_AGENT)
      expect(headers['User-Agent']).toBe(undefined)
    }
    // Account choice happens at the transport, so no attempt mark needs to
    // travel in the model headers. Stable headers let the host reuse a socket.
    expect(seen[0]?.[ATTEMPT_HEADER]).toBeUndefined()
    expect(seen[1]).toEqual(seen[0])
  })

  it('rewrites WebSocket frames and HTTP bodies through the hooks', async () => {
    const host = await start()
    await host.fire('experimental.ws.handshake', {
      ...draftScope(),
      url: 'wss://codex.test/v1/responses',
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
    })
    const send = async (text: string) => {
      const draft = { ...draftScope(), frame: text }
      await host.fire('experimental.ws.send', draft)
      return draft.frame
    }
    const first = JSON.parse(await send(frame('low', [user('one')])))
    const { tools: _tools, ...hostBody } = JSON.parse(
      frame('low', [user('one')]),
    )
    expect(effortView(JSON.stringify(first))).toEqual({
      ...hostBody,
      prompt_cache_key: expect.stringMatching(/^[\da-f-]{36}$/),
    })
    expect(first.client_metadata['x-codex-window-id']).toBe(
      `${first.prompt_cache_key}:0`,
    )
    expect(
      JSON.parse(
        await send(frame('high', [user('two')], { previous_response_id: 'r' })),
      ).input,
    ).toEqual([update('high'), user('two')])

    await host.fire('model.request', {
      ...draftScope(),
      headers: {} as Record<string, string>,
    })
    const draft = {
      ...draftScope(),
      request: httpBody('high', [user('one'), assistant('a'), user('three')]),
    }
    draft.request.headers.set('authorization', `Bearer ${PLACEHOLDER}`)
    await host.fire('http.request', draft)
    const body = await draft.request.json()
    expect(body.reasoning.effort).toBe('low')
    expect(body.input).toContainEqual(update('high'))
    expect(draft.request.headers.get('authorization')).toBe('Bearer main-token')
    expect(draft.request.headers.get('originator')).toBe('codex_exec')
  })
})
