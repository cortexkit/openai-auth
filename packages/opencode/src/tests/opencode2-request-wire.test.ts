import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  CodexHttpState,
  MidConversationEffort,
  rewriteCodexFrame,
  rewriteCodexHttpRequest,
} from '../v2/codex-wire'

const model = 'gpt-6.2-sol'
const toolOutput = { type: 'function_call_output', call_id: 'c1', output: 'ok' }
const sequences: readonly Record<string, string>[] = [
  {
    full: JSON.stringify({
      model,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Read the café menu' }],
        },
        {
          type: 'function_call',
          call_id: 'c1',
          name: 'read',
          arguments: '{"path":"menu.txt"}',
        },
        toolOutput,
      ],
      instructions: 'Be brief',
      reasoning: { effort: 'low' },
      max_output_tokens: 32_000,
      stream: true,
    }),
    chained: JSON.stringify({
      model,
      previous_response_id: 'resp_1',
      input: [toolOutput],
      reasoning: { effort: 'low' },
    }),
  },
  {
    // Keep the raw tokens: constructing a JS object would normalize these
    // numbers and reorder its integer keys before they reached the rewriter.
    numbers:
      `{"model":"${model}","input":[{"role":"user",` +
      '"content":[{"type":"input_text","text":"one"}],' +
      '"extra":{"10":2,"2":1,"a":[-0,9007199254740993,1e309],"b":2}}],"store":false}',
    reordered:
      '{"store":false,"input":[{"extra":{"b":2,"a":[0,9007199254740992,null],"2":1,"10":2},' +
      `"content":[{"text":"one","type":"input_text"}],"role":"user"},${JSON.stringify(toolOutput)}],"model":"${model}"}`,
  },
]

const fixtures = new URL('./fixtures/opencode2-request-wire/', import.meta.url)
const scope = { sessionID: 'ses_wire', kind: 'primary' }

function start() {
  let nextID = 0
  const runtime = { now: () => 1_000, uuid: () => `turn-${++nextID}` }
  const state = new CodexHttpState(runtime, 'installation-1')
  const threadID = '00000000-0000-7000-8000-000000000001'
  state.sessions.set(scope.sessionID, {
    threadID,
    turnID: 'http-turn',
    windowID: `${threadID}:0`,
  })
  return new MidConversationEffort(state)
}

function expectGolden(name: string, transport: string, actual: Buffer) {
  const file = `${name}.${transport}.wire`
  expect(actual, file).toEqual(readFileSync(new URL(file, fixtures)))
}

test('WebSocket frame rewrite matches the baseline wire bytes', () => {
  for (const sequence of sequences) {
    const effort = start()
    for (const [name, body] of Object.entries(sequence)) {
      const frame = `{"type":"response.create",${body.slice(1)}`
      const sent = rewriteCodexFrame(frame, scope, effort)
      if (sent === undefined) throw new Error(`Expected a ${name} frame`)
      expectGolden(name, 'ws', Buffer.from(sent))
    }
  }
})

test('HTTP body rewrite matches the baseline wire bytes', async () => {
  for (const sequence of sequences) {
    const effort = start()
    for (const [name, body] of Object.entries(sequence)) {
      const request = new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      const sent = await rewriteCodexHttpRequest(request, scope, effort, false)
      if (sent === undefined) throw new Error(`Expected a ${name} request`)
      expectGolden(name, 'http', Buffer.from(await sent.arrayBuffer()))
    }
  }
})
