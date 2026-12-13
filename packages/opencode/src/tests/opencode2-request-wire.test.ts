import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  CodexHttpState,
  MidConversationEffort,
  rewriteCodexFrame,
  rewriteCodexHttpRequest,
} from '../v2/codex-wire'
import { type EditableModel, registerCodexModelRules } from '../v2/models'
import { fakeOpenCode2Host } from './fixtures/opencode2-host'
import { restoreEnv } from './setup-env'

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

test('hosted model facts leave Codex request bytes unchanged for the same model and efforts', async () => {
  const marker = 'CORTEXKIT_MODEL_FACTS'
  const previous = process.env[marker]
  async function send(catalogPath?: string) {
    restoreEnv(marker, catalogPath)
    const host = fakeOpenCode2Host()
    const registration = await registerCodexModelRules(host.ctx)
    const candidate: EditableModel & { providerID: string } = {
      id: 'gpt-6.1-terra',
      modelID: 'gpt-6.1-terra',
      providerID: 'openai',
      name: 'Platform model',
      enabled: true,
      limit: { context: 1_050_000, output: 128_000 },
      variants: ['low', 'xhigh'].map((id) => ({
        id,
        settings: { reasoningEffort: id },
      })),
    }
    try {
      host.transformModels([candidate])
      const registered = candidate
      const effort = start()
      const http: Buffer[] = []
      const ws: Buffer[] = []
      const wsEffort = start()
      const input = [{ role: 'system', content: 'Keep answers short.' }]
      for (const id of ['low', 'xhigh']) {
        input.push({ role: 'user', content: `Use ${id}.` })
        const variant = registered.variants?.find((entry) => entry.id === id)
        if (!variant) throw new Error(`Missing ${id} variant`)
        const settings = {
          ...registered.settings,
          ...(variant.settings as object),
        }
        const body = JSON.stringify({
          model: registered.modelID,
          input,
          reasoning: { effort: settings.reasoningEffort },
          max_output_tokens: 32_000,
          stream: true,
        })
        const request = new Request('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        })
        const sent = await rewriteCodexHttpRequest(
          request,
          scope,
          effort,
          false,
        )
        const frame = rewriteCodexFrame(
          `{"type":"response.create",${body.slice(1)}`,
          scope,
          wsEffort,
        )
        if (!sent || !frame)
          throw new Error('Expected HTTP and WebSocket requests')
        http.push(Buffer.from(await sent.arrayBuffer()))
        ws.push(Buffer.from(frame))
      }
      return { registered, http, ws }
    } finally {
      await registration.dispose()
    }
  }
  try {
    const standalone = await send()
    const hosted = await send(
      fileURLToPath(
        new URL(
          '../../../core/src/tests/fixtures/model-facts.json',
          import.meta.url,
        ),
      ),
    )
    expect(standalone.registered.name).toBe('Platform model')
    expect(hosted.registered.name).toBe('GPT-6.1 Terra')
    expect(hosted.registered.variants?.map(({ id }) => id)).toContain('none')
    expect(hosted.http).toEqual(standalone.http)
    expect(hosted.ws).toEqual(standalone.ws)
    for (const secondTurn of [hosted.http[1], hosted.ws[1]])
      expect(secondTurn?.toString()).toContain(
        '"type":"configuration_update","reasoning":{"effort":"xhigh"}',
      )
  } finally {
    restoreEnv(marker, previous)
  }
})
