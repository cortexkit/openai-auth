import { afterEach, expect, spyOn, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import {
  EFFORT,
  HISTORY_GROUPS,
  installJsonProbe,
  type JsonCall,
  largeRequest,
  MIB,
  MODEL,
  user,
} from '../../../core/src/tests/fixtures/request-cpu'
import { cacheKeepWarming } from '../v2/cache-keep'
import { CodexHttpState } from '../v2/codex-wire'
import { acquireFrameMirror } from '../v2/frame-mirror'
import { opencode1HostSlot } from '../v2/host-slot'
import { setupOpenAIAuth } from '../v2/setup'
import {
  fakeOpenCode2Host,
  poolFiles,
  scope,
  seedPool,
} from './fixtures/opencode2-host'
import { restoreEnv } from './setup-env'

const SESSION = 'ses_request_cpu'
const INSTALLATION = 'request-cpu-fixture'
const cleanups: Array<() => void | Promise<void>> = []
let probe: ReturnType<typeof installJsonProbe> | undefined
afterEach(async () => {
  probe?.restore()
  probe = undefined
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(keepWarm = false) {
  const files = poolFiles()
  cleanups.push(() => rmSync(files.dir, { recursive: true, force: true }))
  seedPool(files, 'main-first', [{ id: 'main' }])
  const config = JSON.parse(readFileSync(files.configPath, 'utf8'))
  config.cacheKeep = { enabled: keepWarm }
  writeFileSync(files.configPath, JSON.stringify(config))
  const dump = 'CORTEXKIT_OPENAI_AUTH_DUMP'
  const previous = process.env[dump]
  process.env[dump] = '0'
  cleanups.push(() => restoreEnv(dump, previous))

  const host = fakeOpenCode2Host()
  const stop = await setupOpenAIAuth(host.ctx, {
    paths: files.paths,
    codex: new CodexHttpState(undefined, INSTALLATION),
    sidebarStateFile: join(files.dir, 'sidebar.json'),
    slot: opencode1HostSlot(join(files.dir, 'auth.json')),
    fence: async () => ({ open: true }),
    heartbeat: false,
    fetch: (async () => {
      throw new Error('offline in tests')
    }) as unknown as typeof fetch,
    vault: {
      stateDir: join(files.dir, 'vault'),
      connectionFile: () => join(files.dir, 'no-vault.json'),
      pollIntervalMs: 0,
    },
  })
  cleanups.push(async () => {
    await stop?.()
  })
  return { host, files }
}

function requestScope() {
  const draft = scope(SESSION)
  return { ...draft, model: { ...draft.model, id: MODEL } }
}

function httpDraft(body: string) {
  return {
    ...requestScope(),
    request: new Request('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${placeholderSecret('openai')}`,
        'content-type': 'application/json',
      },
      body,
    }),
  }
}

async function openSocket(host: ReturnType<typeof fakeOpenCode2Host>) {
  const handshake = await host.fire('experimental.ws.handshake', {
    ...requestScope(),
    url: 'wss://api.openai.com/v1/responses',
    headers: { authorization: `Bearer ${placeholderSecret('openai')}` },
  })
  expect(new Headers(handshake.headers).get('chatgpt-account-id')).toBe(
    'chatgpt-main',
  )
}

function wholeRequestCounts(calls: readonly JsonCall[]) {
  const whole = calls.filter(({ request, length }) => request && length > MIB)
  return {
    parses: whole.filter(({ operation }) => operation === 'parse').length,
    stringifies: whole.filter(({ operation }) => operation === 'stringify')
      .length,
  }
}

test('WebSocket send mirrors a shaped 4 MiB request without another parse or input serialization', async () => {
  const { host: noWarm } = await start()
  const { host, files } = await start(true)
  const frame = largeRequest('ws')
  expect(frame.length).toBe(4 * MIB)
  await openSocket(noWarm)
  await openSocket(host)

  probe = installJsonProbe(true)
  const control = await probe.measure(() =>
    noWarm.fire('experimental.ws.send', { ...requestScope(), frame }),
  )
  const { value, calls } = await probe.measure(() =>
    host.fire('experimental.ws.send', { ...requestScope(), frame }),
  )
  await host.fire('experimental.ws.receive', {
    ...requestScope(),
    frame: '{"type":"response.completed","response":{"id":"r1","output":[]}}',
  })
  const { type: _, input, ...fields } = JSON.parse(value.frame)
  expect(input[1].status).toBe('completed')
  expect(acquireFrameMirror(files.paths()).replay(SESSION)).toBe(
    JSON.stringify({ ...fields, input, stream: true }),
  )
  const counts = (calls: readonly JsonCall[]) => ({
    ...wholeRequestCounts(calls),
    inputArrays: calls.filter(
      ({ operation, arrayItems }) =>
        operation === 'stringify' && arrayItems === input.length,
    ).length,
    inputItems: calls.filter(({ inputItem }) => inputItem).length,
  })
  const off = counts(control.calls)
  const on = counts(calls)
  expect(off).toEqual({
    parses: 1,
    stringifies: 1,
    inputArrays: 0,
    inputItems: 1,
  })
  expect({
    parses: on.parses - off.parses,
    stringifies: on.stringifies - off.stringifies,
    inputArrays: on.inputArrays - off.inputArrays,
    inputItems: on.inputItems - off.inputItems,
  }).toEqual({ parses: 0, stringifies: 0, inputArrays: 0, inputItems: 0 })
})

test('WebSocket completion captures a 4 MiB request without parsing or reading its replay body', async () => {
  const { host, files } = await start(true)
  const frame = largeRequest('ws')
  expect(frame.length).toBe(4 * MIB)
  await openSocket(host)
  await host.fire('experimental.ws.send', { ...requestScope(), frame })
  expect(cacheKeepWarming(files.paths(), SESSION).on).toBe(false)
  const completion = {
    ...requestScope(),
    frame: '{"type":"response.completed","response":{"id":"r1","output":[]}}',
  }

  probe = installJsonProbe()
  const read = spyOn(Request.prototype, 'text')
  try {
    const { calls } = await probe.measure(() =>
      host.fire('experimental.ws.receive', completion),
    )
    expect(cacheKeepWarming(files.paths(), SESSION).on).toBe(true)
    expect({
      ...wholeRequestCounts(calls),
      requestText: read.mock.calls.length,
    }).toEqual({ parses: 0, stringifies: 1, requestText: 0 })
  } finally {
    read.mockRestore()
  }
})

test('HTTP shaping and keep-warm capture parse a 4 MiB request only once', async () => {
  const { host, files } = await start(true)
  const body = largeRequest('http')
  expect(body.length).toBe(4 * MIB)
  const draft = httpDraft(body)
  expect(cacheKeepWarming(files.paths(), SESSION).on).toBe(false)

  probe = installJsonProbe()
  const read = spyOn(Request.prototype, 'text')
  try {
    const { calls } = await probe.measure(async () => {
      await host.fire('http.request', draft)
      expect(cacheKeepWarming(files.paths(), SESSION).on).toBe(false)
      await host.fire('http.response', {
        ...draft,
        response: new Response(null),
      })
    })
    expect(cacheKeepWarming(files.paths(), SESSION).on).toBe(true)
    expect({
      ...wholeRequestCounts(calls),
      requestText: read.mock.calls.length,
    }).toEqual({ parses: 1, stringifies: 1, requestText: 1 })
  } finally {
    read.mockRestore()
  }
})

// Count whole-request JSON calls for this shaping fixture with keep-warm and
// dumps off, not every JSON call an enabled transport hook might make.
test('HTTP and full WebSocket shaping each parse and stringify the whole request exactly once', async () => {
  const { host } = await start()
  const body = largeRequest('http')
  const frame = largeRequest('ws')
  expect([body.length, frame.length]).toEqual([4 * MIB, 4 * MIB])
  const http = httpDraft(body)
  const ws = { ...requestScope(), frame }
  await openSocket(host)

  probe = installJsonProbe()
  const httpSend = await probe.measure(() => host.fire('http.request', http))
  const wsSend = await probe.measure(() =>
    host.fire('experimental.ws.send', ws),
  )

  expect(httpSend.value.request.headers.get('thread-id')).toBeTruthy()
  const sent = JSON.parse(wsSend.value.frame)
  expect(sent.client_metadata['x-codex-installation-id']).toBe(INSTALLATION)
  expect({
    http: wholeRequestCounts(httpSend.calls),
    websocket: wholeRequestCounts(wsSend.calls),
  }).toEqual({
    http: { parses: 1, stringifies: 1 },
    websocket: { parses: 1, stringifies: 1 },
  })
})

test('full GPT-6.2 WebSocket replay restores call status without stringifying its whole input array', async () => {
  const { host } = await start()
  await openSocket(host)
  await host.fire('experimental.ws.send', {
    ...requestScope(),
    frame: JSON.stringify({
      type: 'response.create',
      model: MODEL,
      input: [user('opening')],
      reasoning: { effort: EFFORT },
    }),
  })
  const frame = largeRequest('ws')
  expect(frame.length).toBe(4 * MIB)
  const draft = { ...requestScope(), frame }

  probe = installJsonProbe()
  const { value, calls } = await probe.measure(() =>
    host.fire('experimental.ws.send', draft),
  )

  const sent = JSON.parse(value.frame)
  expect(sent.previous_response_id).toBeUndefined()
  expect(sent.reasoning.effort).toBe(EFFORT)
  expect(sent.input).toHaveLength(HISTORY_GROUPS * 3 + 1)
  expect(sent.input[1]).toMatchObject({
    type: 'function_call',
    call_id: 'call_0',
    status: 'completed',
  })
  expect(wholeRequestCounts(calls)).toEqual({ parses: 1, stringifies: 1 })
  expect(
    calls.filter(
      ({ operation, arrayItems }) =>
        operation === 'stringify' && arrayItems === HISTORY_GROUPS * 3 + 1,
    ).length,
  ).toBe(0)
})
