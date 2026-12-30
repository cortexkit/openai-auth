import { describe, expect, test } from 'bun:test'
import type { ClaustrumScopedAttempt } from '@cortexkit/common-auth/claustrum'
import { createSessionActivityStore } from '@cortexkit/common-auth/limits'
import {
  type AttemptOutcome,
  type ChooseAccountInput,
  installOpenCode2Auth,
  OpenCode2AuthError,
  type SameAccountRetryInput,
} from '@cortexkit/common-auth/opencode2'
import type { PoolRow } from '@cortexkit/common-auth/store'
import type { AccountStorage } from '@cortexkit/openai-auth-core/internal'
import type { OpenCodeLimitSource } from '../core/limit-source'
import {
  createOpenAIAdapter,
  type PoolAccess,
  type VaultAccess,
} from '../v2/adapter'
import { SessionPins } from '../v2/pins'
import { fakeOpenCode2Host, quotaMap, scope } from './fixtures/opencode2-host'

async function fixture(
  ids = ['a', 'b'],
  vault?: VaultAccess,
  withLimits = true,
) {
  const rows = ids.map((id) => ({
    id,
    type: 'oauth',
    enabled: true,
    candidate: true,
    hasEntry: true,
    needsFirstReading: false,
    credentialEpoch: 1,
    identity: `chatgpt-${id}`,
    credential: { type: 'oauth', access: `${id}-token` },
    quota: quotaMap(id === 'a' ? 10 : 50),
  })) as PoolRow[]
  let usable = true
  const marks = new Map<string, number>()
  const view = { active: true, rows }
  const reads = { current: 0, peek: 0, token: 0 }
  const source = {
    current: async () => {
      reads.current++
      return view
    },
    peek: () => {
      reads.peek++
      return view
    },
    prepareTokens: async () => {},
    usableToken: (row: PoolRow) => {
      reads.token++
      return usable
        ? row.credential?.type === 'oauth'
          ? row.credential.access
          : undefined
        : undefined
    },
    refreshBackoffFor: () => new Map(),
    requestReading: () => {},
    recordSnapshot: () => {},
  } as unknown as PoolAccess
  const pins = new SessionPins()
  const routes: Array<[string, string]> = []
  const storage = {
    version: 1,
    accounts: [],
    routing: { mode: 'sticky-balanced' },
  } as AccountStorage
  const bindings = () =>
    rows.map((row) => ({
      account: {
        namespace: 'retry-test',
        accountId: row.id,
        incarnation: String(row.credentialEpoch),
      },
      credentialEpoch: row.credentialEpoch,
    }))
  const registry = {}
  const owner = {
    registry,
    observe: (binding: unknown) => ({ binding, baseRevision: 0, registry }),
    enqueue: (command: {
      binding: { account: { accountId: string } }
      until: number
    }) => marks.set(command.binding.account.accountId, command.until),
    snapshot: () => undefined,
    afterProbe() {},
    dropSignal() {},
  }
  const limits = {
    activity: createSessionActivityStore(),
    bindings,
    ownershipBindings: bindings,
    accountKey: (id: string) =>
      bindings().find((binding) => binding.account.accountId === id)?.account,
    marks: () => new Map(marks),
    owner: () => owner,
    forRequest: async () => ({
      beforeDispatch: async () => ({ status: 'ready' }),
    }),
  } as unknown as OpenCodeLimitSource
  const openai = createOpenAIAdapter({
    limits: withLimits ? limits : undefined,
    onRoute: (sessionId, accountId) => routes.push([sessionId, accountId]),
    source,
    pins,
    vault,
    storage: async () => storage,
  })
  const choices: ChooseAccountInput[] = []
  const choiceStarts: Array<ReturnType<SessionPins['placementSnapshot']>> = []
  const drops: string[] = []
  const sameAccount: SameAccountRetryInput[] = []
  const retryReasons: string[] = []
  const attemptEnds: AttemptOutcome[] = []
  const host = fakeOpenCode2Host()
  const installation = await installOpenCode2Auth(host.ctx, {
    ...openai.adapter,
    chooseAccount: (input) => {
      choices.push(input)
      choiceStarts.push(pins.placementSnapshot())
      return openai.adapter.chooseAccount(input)
    },
    dropChoice: async (input) => {
      drops.push(input.accountId)
      await openai.adapter.dropChoice?.(input)
    },
    retrySameAccount: (input) => {
      sameAccount.push(input)
      return openai.adapter.retrySameAccount?.(input)
    },
    onAttemptEnd: (attempt, outcome) => {
      attemptEnds.push(outcome)
      return openai.adapter.onAttemptEnd?.(attempt, outcome)
    },
  })
  openai.attach(installation)
  installation.on('retry', (event) => {
    retryReasons.push(event.reason)
  })
  const request = async (sessionID = 'ses_1', modelID = 'gpt-5.5') => {
    const model = {
      ...scope(sessionID),
      model: { providerID: 'openai', id: modelID },
      headers: {} as Record<string, string>,
    }
    await host.fire('model.request', model)
    const draft = {
      ...scope(sessionID),
      model: model.model,
      request: new Request('http://codex.test/responses', {
        headers: model.headers,
      }),
    }
    await host.fire('http.request', draft)
    return draft
  }
  const refuse = async (
    draft: Awaited<ReturnType<typeof request>>,
    frame?: object,
    reply?: Response,
  ) => {
    const response = {
      ...scope(),
      request: draft.request,
      response: reply
        ? reply
        : frame
          ? new Response(
              `data: {"type":"response.created","response":{}}\n\ndata: ${JSON.stringify(frame)}\n\n`,
              { headers: { 'content-type': 'text/event-stream' } },
            )
          : Response.json(
              { error: { type: 'usage_limit_reached' } },
              { status: 429 },
            ),
    }
    await host.fire('http.response', response)
    if (frame) await response.response.text()
    const retry = {
      sessionID: 'ses_1',
      model: { providerID: 'openai', id: 'gpt-5.5' },
      attempt: 1,
      error: frame
        ? { type: 'stream', message: 'usage limit' }
        : { type: 'api', message: 'usage limit', status: reply?.status ?? 429 },
      decision: { retry: true, delay: 1234 } as
        | { retry: true; delay: number }
        | { retry: false },
    }
    await host.fire('retry', retry)
    return retry.decision
  }
  const interrupt = async (
    draft: Awaited<ReturnType<typeof request>>,
    terminalFrame?: { type: string },
  ) => {
    let fail: (error: Error) => void = () => {}
    const response = {
      ...scope(),
      request: draft.request,
      response: new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"type":"response.output_text.delta","delta":"hello"}\n\n' +
                  (terminalFrame
                    ? `data: ${JSON.stringify(terminalFrame)}\n\n`
                    : ''),
              ),
            )
            fail = (error) => controller.error(error)
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    }
    await host.fire('http.response', response)
    const reader = response.response.body!.getReader()
    const decoder = new TextDecoder()
    let seen = decoder.decode((await reader.read()).value)
    if (terminalFrame) {
      while (!seen.includes(terminalFrame.type)) {
        const chunk = await reader.read()
        if (chunk.done) break
        seen += decoder.decode(chunk.value, { stream: true })
      }
      expect(seen).toContain(terminalFrame.type)
    }
    expect(seen).toContain('hello')
    fail(new TypeError('connection reset'))
    await expect(reader.read()).rejects.toThrow('connection reset')
  }
  const continueStep = async () => {
    const retry = {
      sessionID: 'ses_1',
      model: { providerID: 'openai', id: 'gpt-5.5' },
      attempt: 1,
      error: { type: 'provider.transport', message: 'body read failed' },
      decision: { retry: true, delay: 1234 } as
        | { retry: true; delay: number }
        | { retry: false },
    }
    await host.fire('retry', retry)
    return retry.decision
  }
  return {
    host,
    rows,
    reads,
    view,
    storage,
    pins,
    openai,
    choices,
    choiceStarts,
    marks,
    drops,
    routes,
    request,
    refuse,
    interrupt,
    continueStep,
    sameAccount,
    retryReasons,
    attemptEnds,
    installation,
    setUsable(value: boolean) {
      usable = value
    },
  }
}

describe('OpenCode 2 interrupted-read continuation', () => {
  for (const mode of ['main-first', 'fallback-first', 'ordered'] as const) {
    test(`ordered-mode continuation rechecks admission without reselecting: ${mode}`, async () => {
      const f = await fixture()
      try {
        f.storage.routing = { mode }
        await f.interrupt(await f.request())
        expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
        expect(
          (await f.request()).request.headers.get('chatgpt-account-id'),
        ).toBe('chatgpt-a')
        expect(f.choices).toHaveLength(1)
      } finally {
        await f.installation.dispose()
      }
    })
  }

  test('after output a witnessed HTTP body read failure continues on the same account', async () => {
    const f = await fixture()
    try {
      const first = await f.request()
      await f.interrupt(first)
      const before = f.pins.snapshot()
      expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
      expect(f.sameAccount).toHaveLength(1)
      expect(f.sameAccount[0]).toMatchObject({
        accountId: 'a',
        modelID: 'gpt-5.5',
        continuation: 'interrupted-read',
      })
      expect(f.sameAccount[0]).not.toHaveProperty('limit')
      expect(f.retryReasons).toEqual(['continue-same-account'])
      const next = await f.request()
      expect(next.request.headers.get('authorization')).toBe('Bearer a-token')
      expect(next.request.headers.get('chatgpt-account-id')).toBe('chatgpt-a')
      expect(f.choices).toHaveLength(1)
      expect(f.pins.snapshot()).toEqual(before)
      expect(f.pins.placementSnapshot()).toEqual(before)
      expect(f.drops).toEqual([])
      // The continuation showed output too, so its own lost read continues.
      await f.interrupt(next)
      expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
      expect(f.sameAccount).toHaveLength(2)
      expect(f.choices).toHaveLength(1)
    } finally {
      await f.installation.dispose()
    }
  })

  for (const change of [
    'disabled',
    'removed',
    'identity',
    'quota',
    'killswitch',
    'credits',
    'token',
    'inactive',
  ]) {
    test(`declines continuation when the live pool account changes: ${change}`, async () => {
      const f = await fixture()
      try {
        await f.interrupt(await f.request())
        const before = f.pins.snapshot()
        if (change === 'disabled') f.rows[0]!.enabled = false
        if (change === 'removed') f.rows.splice(0, 1)
        if (change === 'identity')
          f.rows[0]!.identity = 'another-chatgpt-account'
        if (change === 'quota')
          f.storage.quota = { minimumRemaining: { primary: 95 } }
        if (change === 'killswitch')
          f.storage.killswitch = {
            enabled: true,
            schema: 'floors-v1',
            defaults: { primary: 95, secondary: 0 },
          }
        if (change === 'credits')
          f.rows[0]!.quota = {
            ...quotaMap(100),
            credits: {
              checkedAt: Date.now(),
              hasCredits: true,
              unlimited: false,
              balance: 100,
              overageLimitReached: true,
            },
          }
        if (change === 'token') f.setUsable(false)
        if (change === 'inactive') f.view.active = false
        expect(await f.continueStep()).toEqual({ retry: false })
        expect(f.sameAccount).toHaveLength(1)
        expect(f.retryReasons).toEqual(['output-started'])
        expect(f.choices).toHaveLength(1)
        expect(f.pins.snapshot()).toEqual(before)
      } finally {
        await f.installation.dispose()
      }
    })
  }

  test('without continuation the same-account callback declines even after an interrupted read', async () => {
    const f = await fixture()
    try {
      await f.interrupt(await f.request())
      expect(f.openai.adapter.retrySameAccount).toBeFunction()
      expect(
        await f.openai.adapter.retrySameAccount!({
          ...scope(),
          providerID: 'openai',
          modelID: 'gpt-5.5',
          accountId: 'a',
          error: { type: 'provider.transport', message: 'body read failed' },
          attempt: 1,
        }),
      ).toBeUndefined()
    } finally {
      await f.installation.dispose()
    }
  })

  test('a refreshed local token for the same ChatGPT identity may continue', async () => {
    const f = await fixture()
    try {
      await f.interrupt(await f.request())
      f.rows[0]!.credential = {
        type: 'oauth',
        access: 'refreshed-a-token',
        refresh: 'refresh-a',
      }
      f.rows[0]!.credentialEpoch = 2
      expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
      expect((await f.request()).request.headers.get('authorization')).toBe(
        'Bearer refreshed-a-token',
      )
      expect(f.choices).toHaveLength(1)
      expect(f.reads.current).toBe(2)
    } finally {
      await f.installation.dispose()
    }
  })
})

describe('OpenCode 2 continuation at a usage limit', () => {
  const usedUp = {
    type: 'usage_limit_reached',
    limit_window_minutes: 300,
    resets_in_seconds: 7200,
  }
  for (const mode of [
    'main-first',
    'fallback-first',
    'ordered',
    'sticky-balanced',
  ] as const) {
    for (const via of ['response', 'frame'] as const) {
      test(`${mode}: a proved limit in a ${via} moves the cut reply to the next account`, async () => {
        const f = await fixture()
        try {
          f.storage.routing = { mode }
          await f.interrupt(await f.request())
          expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
          const continuation = await f.request()
          expect(continuation.request.headers.get('authorization')).toBe(
            'Bearer a-token',
          )
          expect(
            await (via === 'frame'
              ? f.refuse(continuation, {
                  type: 'response.failed',
                  response: { error: { ...usedUp, code: usedUp.type } },
                })
              : f.refuse(
                  continuation,
                  undefined,
                  Response.json({ error: usedUp }, { status: 429 }),
                )),
          ).toEqual({ retry: true, delay: 0 })
          expect(f.choices.at(-1)).toMatchObject({
            phase: 'retry',
            rerouteFrom: { accountId: 'a', limit: { exhausted: true } },
          })
          expect(f.choices.at(-1)).not.toHaveProperty('pinnedAccountId')
          expect((await f.request()).request.headers.get('authorization')).toBe(
            'Bearer b-token',
          )
          expect(f.openai.activeAccount('ses_1')).toBe('b')
          if (mode === 'sticky-balanced') expect(f.pins.get('ses_1')).toBe('b')
        } finally {
          await f.installation.dispose()
        }
      })
    }
  }

  test.each([
    ['a short rate limit', 429, { type: 'rate_limit_exceeded' }],
    ['a usage limit without a window', 429, { type: 'usage_limit_reached' }],
    ['a payment refusal', 402, usedUp],
    ['a refused account', 403, usedUp],
  ])(
    '%s ends the cut reply on its own account',
    async (_name, status, error) => {
      const f = await fixture()
      try {
        await f.interrupt(await f.request())
        expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
        const before = f.pins.snapshot()
        expect(
          await f.refuse(
            await f.request(),
            undefined,
            Response.json({ error }, { status }),
          ),
        ).toEqual({ retry: false })
        expect(f.retryReasons.at(-1)).toBe('output-started')
        expect(f.choices.at(-1)).toMatchObject({
          phase: 'retry',
          pinnedAccountId: 'a',
        })
        expect(f.choices.at(-1)?.rerouteFrom?.limit).not.toHaveProperty(
          'exhausted',
        )
        expect(f.pins.snapshot()).toEqual(before)
      } finally {
        await f.installation.dispose()
      }
    },
  )
})

const terminalFrames = {
  completed: {
    type: 'response.completed',
    response: {
      id: 'resp_1',
      status: 'completed',
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  },
  'failed-overloaded': {
    type: 'response.failed',
    response: {
      id: 'resp_1',
      status: 'failed',
      error: { code: 'server_is_overloaded', message: 'overloaded' },
    },
  },
  error: {
    type: 'error',
    error: { code: 'server_error', message: 'internal error' },
  },
  incomplete: {
    type: 'response.incomplete',
    response: {
      id: 'resp_1',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    },
  },
} as const

async function receiveWebSocketFrames(
  host: Awaited<ReturnType<typeof fixture>>['host'],
  ...frames: object[]
) {
  const requestScope = scope()
  const model = {
    ...requestScope,
    model: { providerID: 'openai', id: 'gpt-5.5' },
    headers: {} as Record<string, string>,
  }
  await host.fire('model.request', model)
  await host.fire('experimental.ws.handshake', {
    ...requestScope,
    model: model.model,
    url: 'wss://codex.test/v1/responses',
    headers: { ...model.headers },
  })
  await host.fire('experimental.ws.send', {
    ...requestScope,
    model: model.model,
    frame: '{"type":"response.create","input":[]}',
  })
  for (const frame of frames)
    await host.fire('experimental.ws.receive', {
      ...requestScope,
      model: model.model,
      frame: JSON.stringify(frame),
    })
}

describe('An overloaded answer before output', () => {
  const overloaded = {
    type: 'error',
    error: { code: 'server_is_overloaded', message: 'overloaded' },
  }
  const created = { type: 'response.created', response: { id: 'resp_1' } }
  for (const [name, frames, retried] of [
    ['response.queued', [created, { type: 'response.queued' }], true],
    ['response.metadata', [created, { type: 'response.metadata' }], true],
    ['a keepalive', [created, { type: 'keepalive' }], true],
    ['only response.created', [created], true],
    [
      'an opened reasoning item',
      [
        created,
        {
          type: 'response.output_item.added',
          item: { id: 'rs_1', type: 'reasoning' },
        },
      ],
      false,
    ],
  ] as const) {
    for (const end of ['failed-overloaded', 'error'] as const) {
      test(`${name}, then ${end}: the host's retry is ${retried ? 'kept' : 'stopped'}`, async () => {
        const f = await fixture()
        try {
          await receiveWebSocketFrames(
            f.host,
            ...frames,
            end === 'error' ? overloaded : terminalFrames[end],
          )
          const retry = {
            sessionID: 'ses_1',
            model: { providerID: 'openai', id: 'gpt-5.5' },
            attempt: 1,
            error: { type: 'provider.internal', message: 'overloaded' },
            decision: { retry: true, delay: 2_000 } as {
              retry: boolean
              delay?: number
            },
          }
          await f.host.fire('retry', retry)
          expect(retry.decision).toEqual(
            retried ? { retry: true, delay: 2_000 } : { retry: false },
          )
        } finally {
          await f.installation.dispose()
        }
      })
    }
  }
})

describe('A terminal or error frame after output blocks continuation', () => {
  for (const [name, frame] of Object.entries(terminalFrames)) {
    test(`HTTP pool: ${name} then body read failure is not continued`, async () => {
      const f = await fixture()
      try {
        await f.interrupt(await f.request(), frame)
        expect(await f.continueStep()).toEqual({ retry: false })
        expect(f.retryReasons).toEqual(['output-started'])
        expect(f.sameAccount).toEqual([])
        // HTTP attempts end with the body reader, not the completed frame,
        // so billing still reports a body cut after it as cut.
        if (frame.type === 'response.completed')
          expect(f.attemptEnds).toEqual([
            {
              status: 200,
              outputStarted: true,
              error: { message: 'connection reset', reason: 'failed' },
            },
          ])
      } finally {
        await f.installation.dispose()
      }
    })

    test(`WS pool (no vault billing record): ${name} after output is not continued`, async () => {
      const f = await fixture()
      try {
        await receiveWebSocketFrames(
          f.host,
          { type: 'response.output_text.delta', delta: 'hello' },
          frame,
        )
        expect(await f.continueStep()).toEqual({ retry: false })
        expect(f.retryReasons).toEqual(['output-started'])
        expect(f.sameAccount).toEqual([])
      } finally {
        await f.installation.dispose()
      }
    })
  }

  test('control: WS pool delta only, then transport failure, is continued', async () => {
    const f = await fixture()
    try {
      await receiveWebSocketFrames(f.host, {
        type: 'response.output_text.delta',
        delta: 'hello',
      })
      expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
      expect(f.retryReasons).toEqual(['continue-same-account'])
    } finally {
      await f.installation.dispose()
    }
  })

  test('a later HTTP attempt in the same session can still continue', async () => {
    const f = await fixture()
    try {
      await f.interrupt(await f.request(), terminalFrames['failed-overloaded'])
      expect(await f.continueStep()).toEqual({ retry: false })
      // The veto must also leave no interrupted-read entry for the ended attempt.
      expect(
        await f.openai.adapter.retrySameAccount!({
          ...scope(),
          providerID: 'openai',
          modelID: 'gpt-5.5',
          accountId: 'a',
          error: { type: 'provider.transport', message: 'body read failed' },
          attempt: 1,
          continuation: 'interrupted-read',
        }),
      ).toBeUndefined()
      await f.interrupt(await f.request())
      expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
      expect(f.retryReasons).toEqual([
        'output-started',
        'continue-same-account',
      ])
    } finally {
      await f.installation.dispose()
    }
  })
})

async function vaultFixture(withLimits = true) {
  const routes = [
    {
      id: 'vault:a',
      credentialId: 'credential-a',
      kind: 'oauth' as const,
      identity: 'chatgpt-vault-a',
      quota: quotaMap(10),
    },
  ]
  const state = {
    enabled: true,
    refused: false,
    credentialId: 'credential-a',
    identity: 'chatgpt-vault-a',
    version: 1,
  }
  const vault = {
    authority: async () => 'vault',
    routes: () => (state.enabled ? routes : []),
    identities: () => new Set([state.identity]),
    authorize: async (): Promise<ClaustrumScopedAttempt | undefined> =>
      state.refused
        ? undefined
        : {
            credentialId: state.credentialId,
            accountIdentity: state.identity,
            accountIdentitySource: 'asserted',
            accessToken: `vault-token-${state.version}`,
            recordVersion: state.version,
            credentialType: 'oauth',
            expiresAtMs: null,
          },
    reportFailure: async () => {},
    reportUsage: () => {},
    recordSnapshot: async () => {},
    requestReading: () => {},
  } as unknown as VaultAccess
  return {
    ...(await fixture(['a', 'b'], vault, withLimits)),
    state,
    vaultRoutes: routes,
  }
}

describe('OpenCode 2 vault interrupted-read continuation', () => {
  for (const frame of [
    terminalFrames.completed,
    terminalFrames['failed-overloaded'],
  ]) {
    test(`HTTP vault without limits: ${frame.type} then body read failure is not continued`, async () => {
      const f = await vaultFixture(false)
      try {
        const first = await f.request()
        expect(first.request.headers.get('authorization')).toBe(
          'Bearer vault-token-1',
        )
        await f.interrupt(first, frame)
        expect(await f.continueStep()).toEqual({ retry: false })
        expect(f.retryReasons).toEqual(['output-started'])
        expect(f.sameAccount).toEqual([])
        expect(f.reads).toEqual({ current: 0, peek: 0, token: 0 })
      } finally {
        await f.installation.dispose()
      }
    })
  }

  test('continues with a newer receipt for the same vault identity without reading the local pool', async () => {
    const f = await vaultFixture()
    try {
      const first = await f.request()
      expect(first.request.headers.get('authorization')).toBe(
        'Bearer vault-token-1',
      )
      await f.interrupt(first)
      f.state.version++
      expect(await f.continueStep()).toEqual({ retry: true, delay: 1234 })
      const next = await f.request()
      expect(next.request.headers.get('authorization')).toBe(
        'Bearer vault-token-2',
      )
      expect(next.request.headers.get('chatgpt-account-id')).toBe(
        'chatgpt-vault-a',
      )
      expect(f.sameAccount[0]!.accountId).toBe('vault:a')
      expect(f.choices).toHaveLength(1)
      expect(f.reads).toEqual({ current: 0, peek: 0, token: 0 })
    } finally {
      await f.installation.dispose()
    }
  })

  for (const change of [
    'disabled',
    'removed',
    'identity',
    'route-identity',
    'credential',
    'quota',
    'killswitch',
    'refused',
  ]) {
    test(`declines continuation instead of falling back to the pool when the vault account changes: ${change}`, async () => {
      const f = await vaultFixture()
      try {
        await f.interrupt(await f.request())
        if (change === 'disabled') f.state.enabled = false
        if (change === 'removed') f.vaultRoutes.splice(0, 1)
        if (change === 'identity') f.state.identity = 'another-vault-identity'
        if (change === 'route-identity')
          f.vaultRoutes[0]!.identity = 'another-route-identity'
        if (change === 'credential')
          f.state.credentialId = 'another-vault-credential'
        if (change === 'quota')
          f.storage.quota = { minimumRemaining: { primary: 95 } }
        if (change === 'killswitch')
          f.storage.killswitch = {
            enabled: true,
            schema: 'floors-v1',
            defaults: { primary: 95, secondary: 0 },
          }
        if (change === 'refused') f.state.refused = true
        expect(await f.continueStep()).toEqual({ retry: false })
        expect(f.retryReasons).toEqual(['output-started'])
        expect(f.choices).toHaveLength(1)
        expect(f.reads).toEqual({ current: 0, peek: 0, token: 0 })
      } finally {
        await f.installation.dispose()
      }
    })
  }
})

describe('OpenCode 2 kept retry choice', () => {
  test('an HTTP response.failed limit before output still reroutes', async () => {
    const f = await fixture()
    try {
      const first = await f.request()
      expect(first.request.headers.get('authorization')).toBe('Bearer a-token')
      expect(
        await f.refuse(first, {
          type: 'response.failed',
          response: { error: { code: 'usage_limit_reached' } },
        }),
      ).toEqual({ retry: true, delay: 0 })
      expect((await f.request()).request.headers.get('authorization')).toBe(
        'Bearer b-token',
      )
    } finally {
      await f.installation.dispose()
    }
  })

  test('reroute chooses once per attempt and consumes the chosen account', async () => {
    const f = await fixture()
    try {
      const first = await f.request()
      expect(first.request.headers.get('authorization')).toBe('Bearer a-token')
      expect(await f.refuse(first)).toEqual({ retry: true, delay: 0 })
      expect(f.choices.map((input) => input.phase)).toEqual([
        'request',
        'retry',
      ])
      expect(f.choices.at(-1)).toMatchObject({
        previousAccountId: 'a',
        rerouteFrom: { accountId: 'a' },
      })
      expect((await f.request()).request.headers.get('authorization')).toBe(
        'Bearer b-token',
      )
      expect(f.choices).toHaveLength(2)
      expect(f.drops).toEqual([])
    } finally {
      await f.installation.dispose()
    }
  })

  test('last account keeps the host wait and is not chosen twice', async () => {
    const f = await fixture(['a'])
    try {
      expect(await f.refuse(await f.request())).toEqual({
        retry: true,
        delay: 1234,
      })
      expect(f.choices.map((input) => input.phase)).toEqual([
        'request',
        'retry',
      ])
      expect((await f.request()).request.headers.get('authorization')).toBe(
        'Bearer a-token',
      )
      expect(f.choices).toHaveLength(2)
      expect(f.drops).toEqual([])
      const mark = f.marks.get('a')
      expect(mark).toBeGreaterThan(Date.now())
      // A new session is still sent on the only account: a mark steers
      // requests to other accounts but never leaves one with none to try.
      // The mark itself stays for the requests after it.
      expect(
        (await f.request('new-session')).request.headers.get('authorization'),
      ).toBe('Bearer a-token')
      expect(f.marks.get('a')).toBe(mark)
    } finally {
      await f.installation.dispose()
    }
  })

  test('undefined after token refusals leaves pins pending bytes and active accounts untouched', async () => {
    const f = await fixture()
    try {
      await f.request('other')
      const before = f.pins.snapshot()
      f.setUsable(false)
      await expect(f.request()).rejects.toBeInstanceOf(OpenCode2AuthError)
      expect(f.pins.snapshot()).toEqual(before)
      expect(f.pins.placementSnapshot()).toEqual(before)
      expect(f.openai.activeAccount('ses_1')).toBeUndefined()
      f.setUsable(true)
      await f.request()
      expect(f.choices.map((input) => input.phase)).toEqual([
        'request',
        'request',
        'request',
      ])
    } finally {
      await f.installation.dispose()
    }
  })

  test('adapter disposal releases a reserved retry choice without a drop hook', async () => {
    const f = await fixture()
    try {
      const first = await f.request()
      await f.request('other')
      const before = f.pins.snapshot()
      expect(await f.refuse(first)).toEqual({ retry: true, delay: 0 })
      expect(f.pins.placementSnapshot().get('ses_1')?.accountId).toBe('b')

      await f.installation.dispose()
      expect(f.drops).toEqual([])
      f.openai.dispose()
      expect(f.pins.placementSnapshot()).toEqual(before)
    } finally {
      await f.installation.dispose()
      f.openai.dispose()
    }
  })

  test('dropChoice discards a model-change placement without touching another session', async () => {
    const f = await fixture()
    try {
      const first = await f.request()
      await f.request('other')
      const before = f.pins.snapshot()
      expect(await f.refuse(first)).toEqual({ retry: true, delay: 0 })
      expect(f.openai.activeAccount('ses_1')).toBe('a')
      expect(f.pins.placementSnapshot().get('ses_1')?.accountId).toBe('b')
      // The changed model releases the kept placement even when its fresh
      // account choice cannot find a usable token.
      f.setUsable(false)
      await expect(f.request('ses_1', 'gpt-5.4')).rejects.toBeInstanceOf(
        OpenCode2AuthError,
      )
      expect(f.drops).toEqual(['b'])
      expect(f.choiceStarts[3]).toEqual(before)
      expect(f.pins.placementSnapshot()).toEqual(before)
      expect(f.pins.snapshot().get('other')).toEqual(before.get('other'))
      expect(f.choices.map((input) => input.phase)).toEqual([
        'request',
        'request',
        'retry',
        'request',
      ])
      expect(f.pins.snapshot()).toEqual(before)
      // The next real request commits its placement once. A discarded callback
      // must not replay when the same account's headers are used again.
      f.setUsable(true)
      const next = await f.request('ses_1', 'gpt-5.4')
      expect(next.request.headers.get('authorization')).toBe('Bearer b-token')
      expect(f.routes).toEqual([
        ['ses_1', 'a'],
        ['other', 'b'],
        ['ses_1', 'b'],
      ])
      expect(f.pins.snapshot().get('other')).toEqual(before.get('other'))
      expect(f.openai.activeAccount('ses_1')).toBe('b')
    } finally {
      await f.installation.dispose()
    }
  })
})
