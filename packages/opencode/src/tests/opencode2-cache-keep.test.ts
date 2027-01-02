// Keep-warm on OpenCode 2: the process-wide manager each location holds
// (`v2/cache-keep.ts`), driven with a fake clock and fake timers. The first
// half drives `acquireCacheKeep` with stand-in locations; the second half runs
// the real setup on the fake host, capturing at the post-installer seam.

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CacheKeepManager } from '@cortexkit/common-auth/cachekeep'
import {
  type Attempt,
  placeholderSecret,
} from '@cortexkit/common-auth/opencode2'
import { installCatalogTrust } from '../../../core/src/tests/fixtures/catalog-trust.ts'
import { CACHE_KEEP_CAPS } from '../core/cachekeep'
import { drainNotifications } from '../rpc/notifications'
import { createRpcClient } from '../rpc/rpc-client'
import { resolveRpcDir } from '../rpc/rpc-dir'
import { createOpenAIAdapter, type OpenAIAttemptData } from '../v2/adapter'
import {
  acquireCacheKeep,
  type CacheKeepCaptureInput,
  type CacheKeepLease,
  type CacheKeepLocation,
  type CacheKeepSettingsView,
  cacheKeepWarming,
} from '../v2/cache-keep'
import { CodexHttpState, prepareCodexReplayCapture } from '../v2/codex-wire'
import { acquireFrameMirror, FrameMirror } from '../v2/frame-mirror'
import { SessionPins } from '../v2/pins'
import { acquireSessionAccounts } from '../v2/session-accounts'
import { installPoolHooks, setupOpenAIAuth } from '../v2/setup'
import { expectedBaseInstructions } from './fixtures/codex-instructions'
import {
  fakeOpenCode2Host,
  poolFiles,
  scope,
  seedPool,
} from './fixtures/opencode2-host'
import { fixture as routingFixture } from './fixtures/opencode2-routing'

const MINUTE = 60_000
// Local noon, so a clock window can be put around it in any time zone.
const START = new Date(2026, 0, 5, 12, 0, 0).getTime()
const LIVE_TOKEN = 'secret-live-request-token'

const leases: CacheKeepLease[] = []
const cleanups: Array<() => unknown> = []
const routing = globalThis as Record<symbol, unknown>
const routingKey = Symbol.for('cortexkit.routing')
afterEach(async () => {
  for (const lease of leases.splice(0)) await lease.release()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  delete routing[routingKey]
})

type Sent = {
  url: string
  method: string | undefined
  headers: Headers
  body: Record<string, unknown>
}

/** Fake timers: counts how often an interval is armed and cleared. */
function fakeTimers() {
  const timers = {
    armed: [] as number[],
    cleared: 0,
    setIntervalImpl: ((_callback: () => void, ms: number) => {
      timers.armed.push(ms)
      return { unref() {} }
    }) as unknown as typeof setInterval,
    clearIntervalImpl: (() => {
      timers.cleared++
    }) as unknown as typeof clearInterval,
  }
  return timers
}

/** A stand-in location: pool rows, a vault, the account registry, settings. */
function fakeLocation() {
  const sent: Array<Sent & { bodyText: string }> = []
  const warnings: string[] = []
  const warningData: unknown[] = []
  const state = {
    authority: 'local' as 'host' | 'local' | 'vault' | 'unreadable',
    owned: new Set<string>(),
    routes: [] as ReturnType<CacheKeepLocation['vault']['routes']>,
    rows: new Map<string, { token: string; identity?: string }>(),
    receiptIdentity: new Map<string, string>(),
    receipts: 0,
    vaultSends: 0,
    accessReads: 0,
    accounts: new Map<string, string>(),
    parents: new Map<string, string>(),
    settings: {
      enabled: true,
      subagents: false,
      sustain: false,
      window: undefined,
    } as CacheKeepSettingsView,
    status: 200,
    replyHeaders: {} as Record<string, string>,
    usageReports: [] as Array<
      Parameters<CacheKeepLocation['vault']['reportUsage']>
    >,
    // When set, a send waits for it and ignores the abort signal.
    gate: undefined as Promise<void> | undefined,
    sending: 0,
  }
  const location: CacheKeepLocation = {
    source: {
      accessFor: async (id) => {
        state.accessReads++
        const row = state.rows.get(id)
        return row
          ? {
              row: { id, identity: row.identity } as never,
              token: row.token,
            }
          : undefined
      },
    },
    storage: async () => null,
    vault: {
      routes: () => state.routes,
      authority: async () => state.authority,
      reportUsage: (...args) => {
        state.usageReports.push(args)
      },
      owns: (routeId) => state.owned.has(routeId),
      send: async (routeId, dispatch) => {
        state.vaultSends++
        state.receipts++
        return dispatch(`receipt-token-${state.receipts}`, {
          credentialId: `credential-${routeId}`,
          accountIdentity: state.receiptIdentity.get(routeId),
          accountIdentitySource: 'asserted',
        } as never)
      },
    },
    accounts: { activeAccount: (id) => state.accounts.get(id) },
    settings: () => state.settings,
    parentOf: async (id) => state.parents.get(id),
    fetch: (async (url: string, init?: RequestInit) => {
      state.sending++
      if (state.gate) await state.gate
      const bodyText = String(init?.body)
      sent.push({
        url: String(url),
        method: init?.method,
        headers: new Headers(init?.headers),
        bodyText,
        body: JSON.parse(bodyText),
      })
      return new Response('{}', {
        status: state.status,
        headers: state.replyHeaders,
      })
    }) as unknown as typeof fetch,
    log: {
      debug() {},
      warn: (message, data) => {
        warnings.push(message)
        warningData.push(data)
      },
    },
  }
  return { location, state, sent, warnings, warningData }
}

test('successful OC2 keep-warm refreshes dispatch-time cache activity; failed replay does not', async () => {
  const { createSessionActivityStore } = await import(
    '@cortexkit/common-auth/limits'
  )
  const activity = createSessionActivityStore()
  const key = { namespace: 'keep-warm', accountId: 'A', incarnation: '1' }
  const fake = served()
  fake.location.limits = { activity, accountKey: () => key }
  const { lease, clock } = acquire(fake.location)
  activity.recordAccepted({
    sessionId: 'ses',
    accountKey: key,
    currentAccountKey: key,
    lastAcceptedAt: START - 1000,
    ttlMs: 300_000,
  })
  await lease.capture(captured('ses'))
  await advance(lease, clock, 4 * MINUTE)
  expect(fake.sent).toHaveLength(1)
  expect(activity.get('ses')).toEqual({
    accountKey: key,
    lastAcceptedAt: START + 4 * MINUTE,
    ttlMs: 300_000,
  })
  fake.state.status = 500
  await advance(lease, clock, 4 * MINUTE)
  expect(fake.sent).toHaveLength(2)
  expect(activity.get('ses')?.lastAcceptedAt).toBe(START + 4 * MINUTE)
})

function storePaths() {
  const dir = join(tmpdir(), `oc2-cache-keep-${randomUUID()}`)
  return { configPath: join(dir, 'c.json'), statePath: join(dir, 's.json') }
}

function acquire(
  location: CacheKeepLocation,
  options: {
    paths?: ReturnType<typeof storePaths>
    timers?: ReturnType<typeof fakeTimers>
    clock?: { now: number }
    joinTimeoutMs?: number
  } = {},
) {
  const timers = options.timers ?? fakeTimers()
  const clock = options.clock ?? { now: START }
  const paths = options.paths ?? storePaths()
  const lease = acquireCacheKeep(paths, location, {
    now: () => clock.now,
    codexResponsesUrl: 'https://fallback.invalid/responses',
    setIntervalImpl: timers.setIntervalImpl,
    clearIntervalImpl: timers.clearIntervalImpl,
    ...(options.joinTimeoutMs !== undefined
      ? { joinTimeoutMs: options.joinTimeoutMs }
      : {}),
  })
  leases.push(lease)
  return {
    paths,
    rawLease: lease,
    lease: {
      ...lease,
      capture: (input: CacheKeepCaptureInput) =>
        lease.capture(
          input,
          input.kind === 'primary'
            ? lease.beginPrimary(input.sessionID, 'http')
            : undefined,
        ),
    },
    timers,
    clock,
  }
}

/** One owned agent-loop request as it leaves the installer. */
function captured(
  sessionID: string,
  options: {
    accountId?: string
    mode?: 'local' | 'vault'
    model?: string
    identity?: string
    headers?: Record<string, string>
    kind?: string
    body?: string
  } = {},
): CacheKeepCaptureInput & { request: Request } {
  const accountId = options.accountId ?? 'A'
  const mode = options.mode ?? 'local'
  return {
    sessionID,
    kind: options.kind ?? 'primary',
    request: new Request('https://chatgpt.com/backend-api/codex/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LIVE_TOKEN}`,
        cookie: 'private-cookie',
        'content-type': 'application/json',
        'chatgpt-account-id': options.identity ?? `chatgpt-${accountId}`,
        'session-id': `thread-${sessionID}`,
        'thread-id': `thread-${sessionID}`,
        'x-codex-turn-metadata': '{"turn_id":"t1"}',
        ...options.headers,
      },
      body:
        options.body ??
        JSON.stringify({
          model: options.model ?? 'gpt-5.5',
          input: [{ role: 'user', content: 'hello' }],
          prompt_cache_key: `thread-${sessionID}`,
          stream: true,
          store: true,
          max_output_tokens: 100,
        }),
    }),
    attempt: {
      attemptId: randomUUID(),
      sessionID,
      accountId,
      data:
        mode === 'vault'
          ? { kind: 'vault', routeId: accountId, receipt: {} }
          : { kind: 'pool', token: LIVE_TOKEN, credentialEpoch: 1 },
    } as never,
  }
}

/** A location serving session `ses` on pool row A, signed in as chatgpt-A. */
function served(ses = 'ses') {
  const fake = fakeLocation()
  fake.state.rows.set('A', { token: 'A-token-1', identity: 'chatgpt-A' })
  fake.state.accounts.set(ses, 'A')
  return fake
}

test('HTTP keep-warm refuses URL credentials in both capture and send', async () => {
  const fake = served()
  const paths = storePaths()
  const { lease, clock } = acquire(fake.location, { paths })
  const input = captured('ses')
  const url = 'https://:pass@chatgpt.com/backend-api/codex/responses'
  await lease.capture({
    ...input,
    request: {
      url,
      headers: input.request.headers,
      bodyText: await input.request.clone().text(),
    },
  })
  expect(lease.manager.status().tracked).toBe(0)

  // A target registered before the capture check must still not reach fetch.
  const { entry, track } = spyOnCaptureTrack(paths)
  try {
    await lease.capture(input)
    const [valid] = track.mock.calls[0]!
    entry.track!({ ...valid, meta: { ...valid.meta, url } })
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    expect(lease.manager.status().tracked).toBe(0)
  } finally {
    track.mockRestore()
  }
})

async function advance(
  lease: Pick<CacheKeepLease, 'manager'>,
  clock: { now: number },
  ms: number,
) {
  clock.now += ms
  await lease.manager.tick()
}

describe('OpenCode 2 keep-warm caps', () => {
  test('CACHE_KEEP_CAPS equal the installed common-auth defaults', () => {
    const manager = new CacheKeepManager({
      adapter: { buildBody: () => '', send: async () => new Response() },
      now: () => START,
      setIntervalImpl: fakeTimers().setIntervalImpl,
    })
    try {
      for (let index = 0; index <= CACHE_KEEP_CAPS.maxTargets; index++)
        manager.track({ sessionKey: `s${index}`, bodyText: '{}' })
      expect(manager.status().tracked).toBe(CACHE_KEEP_CAPS.maxTargets)
      expect(
        manager.track({
          sessionKey: 'big',
          bodyText: 'x'.repeat(CACHE_KEEP_CAPS.maxBytes + 1),
        }),
      ).toEqual({ tracked: false, reason: 'body-exceeds-max-bytes' })
      expect(
        manager.track({
          sessionKey: 'fits',
          bodyText: 'x'.repeat(CACHE_KEEP_CAPS.maxBytes),
        }),
      ).toEqual({ tracked: true })
    } finally {
      manager.stop()
    }
  })

  test('the OpenCode 2 manager effective caps equal the frame mirror caps', async () => {
    const mirror = new FrameMirror()
    const fake = fakeLocation()
    const { lease } = acquire(fake.location)
    for (let i = 0; i <= mirror.caps.maxTargets; i++)
      await lease.capture(captured(`ses_${i}`))
    expect(lease.manager.status().tracked).toBe(mirror.caps.maxTargets)
    await lease.capture(
      captured('too-large', { body: 'x'.repeat(mirror.caps.maxBytes + 1) }),
    )
    expect(
      lease.manager.status().targets.some((t) => t.sessionKey === 'too-large'),
    ).toBe(false)
    await lease.capture(
      captured('fits', { body: 'x'.repeat(mirror.caps.maxBytes) }),
    )
    expect(lease.manager.status().targets.map((t) => t.sessionKey)).toEqual([
      'fits',
    ])
  })

  test('the OpenCode 2 manager evicts the least recently used session past maxTargets', async () => {
    const fake = fakeLocation()
    const { lease, clock } = acquire(fake.location)
    for (let index = 0; index <= CACHE_KEEP_CAPS.maxTargets; index++) {
      clock.now += 1
      await lease.capture(captured(`ses_${index}`))
    }
    const keys = lease.manager.status().targets.map((t) => t.sessionKey)
    expect(keys).toHaveLength(CACHE_KEEP_CAPS.maxTargets)
    expect(keys).not.toContain('ses_0')
    expect(keys).toContain(`ses_${CACHE_KEEP_CAPS.maxTargets}`)
  })

  test('the manager ticks once a minute, the shared default its warm lead is built on', async () => {
    const { lease, timers } = acquire(served().location)
    await lease.capture(captured('ses'))
    expect(timers.armed).toEqual([60_000])
  })
})

describe('OpenCode 2 keep-warm capture and replay', () => {
  test('a WebSocket replay source is read once, only when its hinted model is due', async () => {
    const fake = served()
    const { lease, clock } = acquire(fake.location)
    const input = captured('ses')
    const bodyText = '{"model":"gpt-5.6","input":[],"stream":true}'
    let reads = 0
    await lease.capture({
      ...input,
      request: {
        url: input.request.url,
        headers: input.request.headers,
        modelHint: 'gpt-5.6',
        body: {
          bytes: Buffer.byteLength(bodyText),
          text: () => {
            reads++
            return bodyText
          },
        },
      },
    })
    expect(lease.manager.status().targets).toMatchObject([
      { ttlMs: 30 * MINUTE },
    ])
    await advance(lease, clock, 4 * MINUTE)
    expect(reads).toBe(0)
    expect(fake.sent).toHaveLength(0)
    await advance(lease, clock, 25 * MINUTE)
    expect(reads).toBe(1)
    expect(fake.sent).toHaveLength(1)
    expect(fake.sent[0]!.body).toMatchObject({
      model: 'gpt-5.6',
      input: [],
      stream: true,
    })
  })

  for (const [model, ttl] of [
    ['gpt-5.5', 5 * MINUTE],
    ['gpt-5.6', 30 * MINUTE],
  ] as const) {
    test(`host keep-alive retires ${model} until a real capture, without leaking counters or backoff`, async () => {
      const fake = served()
      const { lease, clock } = acquire(fake.location)
      await lease.capture(captured('ses', { model }))
      await advance(lease, clock, ttl - MINUTE)
      expect(fake.sent).toHaveLength(1)
      fake.state.status = 503
      await advance(lease, clock, ttl - MINUTE)
      expect(lease.manager.status().targets[0]).toMatchObject({
        warmCount: 1,
        failures: 1,
      })
      await lease.capture(
        captured('ses', {
          kind: 'generate',
          body: JSON.stringify({
            model,
            input: [
              { role: 'user', content: 'previous real turn' },
              {
                role: 'user',
                content: [
                  {
                    type: 'input_text',
                    text: 'This is a keep-alive request. Stay warm.',
                  },
                ],
              },
            ],
          }),
        }),
      )
      expect(lease.manager.status().tracked).toBe(0)
      const sends = fake.sent.length
      await advance(lease, clock, ttl)
      expect(fake.sent).toHaveLength(sends)
      fake.state.status = 200
      await lease.capture(captured('ses', { model }))
      expect(lease.manager.status().targets[0]).toMatchObject({
        warmCount: 0,
        failures: 0,
      })
      expect(lease.manager.status().targets[0]?.backoffUntil).toBeUndefined()
      await advance(lease, clock, ttl - MINUTE)
      expect(fake.sent).toHaveLength(sends + 1)
      expect(fake.sent.at(-1)?.body.input).toEqual([
        { role: 'user', content: 'hello' },
      ])
    })
  }

  test('host keep-alive recognition requires generate, the same session and a final user prefix', async () => {
    const fake = served()
    const { lease } = acquire(fake.location)
    await lease.capture(captured('ses'))
    const body = (role: string, text: string) =>
      JSON.stringify({ input: [{ role, content: text }] })
    for (const input of [
      captured('other', {
        kind: 'generate',
        body: body('user', 'This is a keep-alive request.'),
      }),
      captured('ses', {
        kind: 'title',
        body: body('user', 'This is a keep-alive request.'),
      }),
      captured('ses', {
        kind: 'generate',
        body: body('assistant', 'This is a keep-alive request.'),
      }),
      captured('ses', {
        kind: 'generate',
        body: body('user', 'Not This is a keep-alive request.'),
      }),
      captured('ses', { kind: 'generate', body: '{invalid' }),
      captured('ses', {
        kind: 'generate',
        body: JSON.stringify({
          input: [
            { role: 'user', content: 'This is a keep-alive request.' },
            { role: 'assistant', content: 'done' },
          ],
        }),
      }),
    ]) {
      await lease.capture(input)
      expect(lease.manager.status().targets.map((t) => t.sessionKey)).toEqual([
        'ses',
      ])
    }
    await lease.capture(
      captured('ses', {
        kind: 'generate',
        body: body('user', 'This is a keep-alive request.'),
      }),
    )
    expect(lease.manager.status().tracked).toBe(0)
  })

  test('host keep-alive is never captured as user activity', async () => {
    const fake = served()
    const { lease } = acquire(fake.location)
    await lease.capture(
      captured('ses', {
        kind: 'generate',
        body: JSON.stringify({
          input: [{ role: 'user', content: 'This is a keep-alive request.' }],
        }),
      }),
    )
    expect(lease.manager.status().tracked).toBe(0)
    expect(lease.manager.status().running).toBe(false)
  })

  test('captures the final request keyed by the host session and holds no token', async () => {
    const fake = served('ses_host')
    const { lease } = acquire(fake.location)
    await lease.capture(captured('ses_host'))
    const [target] = lease.manager.status().targets
    expect(target).toMatchObject({ sessionKey: 'ses_host', accountId: 'A' })
    // The manager's own record, body and metadata included.
    const held = JSON.stringify([
      ...(lease.manager as unknown as { targets: Map<string, unknown> })
        .targets,
    ])
    expect(held).not.toContain(LIVE_TOKEN)
    expect(held).not.toContain('private-cookie')
    expect(held).toContain('chatgpt-A')
  })

  test('a 5-minute model warms just before 5 minutes with store:false, no caps and a fresh token', async () => {
    const fake = served()
    const { lease, clock } = acquire(fake.location)
    await lease.capture(
      captured('ses', { headers: { originator: 'codex-test' } }),
    )
    expect(lease.manager.status().targets[0]!.ttlMs).toBe(5 * MINUTE)
    await advance(lease, clock, 3 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    await advance(lease, clock, MINUTE)
    expect(fake.sent).toHaveLength(1)
    const [warm] = fake.sent
    expect(warm!.url).toBe('https://chatgpt.com/backend-api/codex/responses')
    expect(warm!.headers.get('authorization')).toBe('Bearer A-token-1')
    expect(warm!.headers.get('chatgpt-account-id')).toBe('chatgpt-A')
    expect(warm!.headers.get('originator')).toBe('codex-test')
    expect(warm!.headers.get('session-id')).toBe('thread-ses')
    expect(warm!.headers.get('x-codex-turn-metadata')).toBe('{"turn_id":"t1"}')
    expect(warm!.headers.has('cookie')).toBe(false)
    expect(warm!.bodyText).toBe(
      '{"model":"gpt-5.5","input":[{"role":"user","content":"hello"}],"store":false,"stream":true,"prompt_cache_key":"thread-ses"}',
    )
  })

  test('a 30-minute model warms just before 30 minutes', async () => {
    const fake = served()
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses', { model: 'gpt-5.6' }))
    expect(lease.manager.status().targets[0]!.ttlMs).toBe(30 * MINUTE)
    await advance(lease, clock, 25 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(1)
  })

  test('only owned agent-loop requests are captured, and only while keep-warm is on', async () => {
    const fake = served()
    const { lease } = acquire(fake.location)
    await lease.capture(captured('ses', { kind: 'title' }))
    await lease.capture({
      ...captured('ses'),
      attempt: { ...captured('ses').attempt, data: undefined } as never,
    })
    fake.state.settings.enabled = false
    await lease.capture(captured('ses'))
    expect(lease.manager.status().tracked).toBe(0)
  })

  test('a late primary capture does not overwrite the newer vault warm target', async () => {
    const sessionId = randomUUID()
    const accountId = randomUUID()
    const fake = served(sessionId)
    fake.state.authority = 'vault'
    fake.state.owned.add(accountId)
    fake.state.accounts.set(sessionId, accountId)
    fake.state.receiptIdentity.set(accountId, `chatgpt-${accountId}`)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<undefined>()
    let calls = 0
    fake.location.parentOf = async () => {
      if (++calls !== 1) return undefined
      entered.resolve()
      return resume.promise
    }
    const primary = (content: string) =>
      captured(sessionId, {
        accountId,
        mode: 'vault',
        body: JSON.stringify({
          model: 'gpt-5.5',
          input: [{ role: 'user', content }],
        }),
      })
    const { lease, clock } = acquire(fake.location)
    const older = lease.capture(primary('older turn'))
    try {
      await entered.promise
      await lease.capture(primary('newer turn'))
      expect(lease.manager.status().targets).toMatchObject([
        { sessionKey: sessionId, accountId },
      ])
    } finally {
      resume.resolve(undefined)
      await older
    }
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(1)
    expect(
      fake.sent[0]?.body.input,
      'The vault warm request must replay the newer primary body',
    ).toEqual([{ role: 'user', content: 'newer turn' }])
  })

  test('ordinary generate does not supersede a pending primary capture', async () => {
    const sessionId = randomUUID()
    const fake = served(sessionId)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<undefined>()
    fake.location.parentOf = async () => {
      entered.resolve()
      return resume.promise
    }
    const { lease } = acquire(fake.location)
    const primary = lease.capture(captured(sessionId))
    try {
      await entered.promise
      await lease.capture(captured(sessionId, { kind: 'generate' }))
      expect(lease.manager.status().tracked).toBe(0)
    } finally {
      resume.resolve(undefined)
      await primary
    }
    expect(lease.manager.status().targets).toMatchObject([
      { sessionKey: sessionId, accountId: 'A' },
    ])
  })

  test('a transient warm failure retries before cache expiry and then retires', async () => {
    const fake = served()
    fake.state.status = 500
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses', { model: 'gpt-5.6' }))
    await advance(lease, clock, 29 * MINUTE)
    expect(fake.sent).toHaveLength(1)
    expect(fake.warnings).toEqual(['cachekeep failed'])
    expect(fake.warningData).toEqual([
      {
        sessionKey: 'ses',
        accountId: 'A',
        failures: 1,
        backoffUntil: clock.now + 20_000,
        stage: 'response',
        class: 500,
        status: 500,
      },
    ])
    const [target] = lease.manager.status().targets
    expect(target!.failures).toBe(1)
    expect(target!.backoffUntil).toBe(clock.now + 20_000)
    await advance(lease, clock, 19_999)
    expect(fake.sent).toHaveLength(1)
    await advance(lease, clock, 1)
    expect(fake.sent).toHaveLength(2)
    // The next retry is clipped to expiry minus the 30-second send timeout
    // and five-second safety margin, with one second of timer slack.
    expect(lease.manager.status().targets[0]!.backoffUntil).toBe(
      START + 30 * MINUTE - 36_000,
    )
    await advance(lease, clock, 3_999)
    expect(fake.sent).toHaveLength(2)
    await advance(lease, clock, 1)
    expect(fake.sent).toHaveLength(3)
    await advance(lease, clock, 36_000)
    expect(fake.sent).toHaveLength(3)
    expect(lease.manager.status().tracked).toBe(0)
  })

  for (const status of [408, 429, 503, 401, 403]) {
    test(`a ${status} warm failure ${status === 401 || status === 403 ? 'keeps the ten-minute pause' : 'retries after twenty seconds'}`, async () => {
      const fake = served()
      fake.state.status = status
      const { lease, clock } = acquire(fake.location)
      await lease.capture(captured('ses', { model: 'gpt-5.6' }))
      await advance(lease, clock, 29 * MINUTE)
      const transient = status !== 401 && status !== 403
      expect(lease.manager.status().targets[0]!.backoffUntil).toBe(
        clock.now + (transient ? 20_000 : 10 * MINUTE),
      )
      fake.state.status = 200
      await advance(lease, clock, 20_000)
      expect(fake.sent).toHaveLength(transient ? 2 : 1)
      if (transient) {
        expect(lease.manager.status().targets[0]).toMatchObject({
          failures: 0,
          warmCount: 1,
          cacheExpiresAt: clock.now + 30 * MINUTE,
        })
        expect(lease.manager.status().targets[0]!.backoffUntil).toBeUndefined()
      }
    })
  }

  test('the clock window gates warming but not capture', async () => {
    const fake = served()
    const { lease, clock } = acquire(fake.location)
    fake.state.settings.window = { startHour: 1, endHour: 2 }
    await lease.capture(captured('ses'))
    expect(
      lease.manager.status().targets.map((target) => target.sessionKey),
    ).toEqual(['ses'])
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    fake.state.settings.window = { startHour: 9, endHour: 18 }
    await lease.manager.tick()
    expect(fake.sent).toHaveLength(1)
  })

  for (const sustain of [false, true]) {
    test(`a main session ${sustain ? 'keeps warming' : 'stops'} past the one-hour idle cap with sustain ${sustain ? 'on' : 'off'}`, async () => {
      const fake = served()
      fake.state.settings.sustain = sustain
      const { lease, clock } = acquire(fake.location)
      await lease.capture(captured('ses', { model: 'gpt-5.6' }))
      for (let minute = 1; minute <= 90; minute++)
        await advance(lease, clock, MINUTE)
      expect(lease.manager.status().tracked).toBe(sustain ? 1 : 0)
      expect(fake.sent).toHaveLength(sustain ? 3 : 2)
    })
  }
})

describe('OpenCode 2 keep-warm subagents', () => {
  const subagents = {
    'x-opencode-parent-session-id header': () =>
      captured('ses', {
        headers: { 'x-opencode-parent-session-id': 'ses_parent' },
      }),
    'x-parent-session-id header': () =>
      captured('ses', { headers: { 'x-parent-session-id': 'ses_parent' } }),
    'session parentID': (fake: ReturnType<typeof served>) => {
      fake.state.parents.set('ses', 'ses_parent')
      return captured('ses')
    },
  }
  for (const [how, request] of Object.entries(subagents)) {
    test(`a subagent named by its ${how} is tracked only while subagent warming is on`, async () => {
      const fake = served()
      const { lease } = acquire(fake.location)
      await lease.capture(request(fake))
      expect(lease.manager.status().tracked).toBe(0)
      fake.state.settings.subagents = true
      await lease.capture(request(fake))
      expect(lease.manager.status().targets[0]).toMatchObject({
        sessionKey: 'ses',
        isSubagent: true,
      })
    })
  }

  test('a 30-minute subagent retires after two warms', async () => {
    const fake = served()
    fake.state.settings.subagents = true
    fake.state.parents.set('ses', 'ses_parent')
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses', { model: 'gpt-5.6' }))
    await advance(lease, clock, 29 * MINUTE)
    expect(lease.manager.status().tracked).toBe(1)
    await advance(lease, clock, 29 * MINUTE)
    expect(fake.sent).toHaveLength(2)
    expect(lease.manager.status().tracked).toBe(0)
  })

  test('turning subagent warming off drops a subagent target unsent', async () => {
    const fake = served()
    fake.state.settings.subagents = true
    fake.state.parents.set('ses', 'ses_parent')
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    fake.state.settings.subagents = false
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    expect(lease.manager.status().tracked).toBe(0)
  })
})

describe('OpenCode 2 keep-warm active account', () => {
  test('a session with no recorded account sends nothing until its next capture, then warms', async () => {
    const fake = served()
    fake.state.accounts.delete('ses')
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    expect(lease.manager.status().tracked).toBe(0)
    fake.state.accounts.set('ses', 'A')
    await advance(lease, clock, 5 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    await lease.capture(captured('ses'))
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(1)
  })

  test('a session now served by another row sends to neither account', async () => {
    const fake = served()
    fake.state.rows.set('B', { token: 'B-token', identity: 'chatgpt-B' })
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    fake.state.accounts.set('ses', 'B')
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    expect(fake.state.accessReads).toBe(0)
    expect(lease.manager.status().tracked).toBe(0)
  })
})

describe('OpenCode 2 keep-warm credentials', () => {
  test('a refreshed token for the same login warms with the new token', async () => {
    const fake = served()
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    await advance(lease, clock, 4 * MINUTE)
    fake.state.rows.set('A', { token: 'A-token-2', identity: 'chatgpt-A' })
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent.map((s) => s.headers.get('authorization'))).toEqual([
      'Bearer A-token-1',
      'Bearer A-token-2',
    ])
  })

  test('another login under the same row sends nothing and drops the target', async () => {
    const fake = served()
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    fake.state.rows.set('A', { token: 'other-token', identity: 'chatgpt-Z' })
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    expect(lease.manager.status().tracked).toBe(0)
    expect(fake.warnings).toEqual([])
  })

  test('a vault keep-warm replay never asks the fleet to choose again', async () => {
    const key = Symbol.for('cortexkit.routing')
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    let asks = 0
    Reflect.set(globalThis, key, () => ({
      accountFor: async () => {
        asks++
        return { account_id: 'another-account' }
      },
    }))
    try {
      const fake = served()
      fake.state.authority = 'vault'
      fake.state.owned.add('V')
      fake.state.accounts.set('ses', 'V')
      fake.state.receiptIdentity.set('V', 'chatgpt-V')
      fake.state.replyHeaders = { 'x-codex-primary-used-percent': '42' }
      const { lease, clock } = acquire(fake.location)
      await lease.capture(captured('ses', { accountId: 'V', mode: 'vault' }))
      await advance(lease, clock, 4 * MINUTE)
      expect(fake.sent).toHaveLength(1)
      expect(asks).toBe(0)
      expect(fake.state.usageReports).toEqual([
        [
          'V',
          { headers: expect.any(Headers) },
          {
            credentialId: 'credential-V',
            accountIdentity: 'chatgpt-V',
            accountIdentitySource: 'asserted',
          },
        ],
      ])
      const metadata = fake.state.usageReports[0]![1]
      expect(
        'headers' in metadata &&
          metadata.headers.get('x-codex-primary-used-percent'),
      ).toBe('42')
    } finally {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  test('a vault receipt for another login sends nothing and drops the target', async () => {
    const fake = served()
    fake.state.authority = 'vault'
    fake.state.owned.add('V')
    fake.state.accounts.set('ses', 'V')
    fake.state.receiptIdentity.set('V', 'chatgpt-Z')
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses', { accountId: 'V', mode: 'vault' }))
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.state.vaultSends).toBe(1)
    expect(fake.sent).toHaveLength(0)
    expect(lease.manager.status().tracked).toBe(0)
  })

  for (const authority of ['vault', 'host'] as const)
    test(`after ${authority} authority, a local capture sends nothing and backs off; a vault capture warms with a fresh receipt each time`, async () => {
      const fake = served()
      const { lease, clock } = acquire(fake.location)
      await lease.capture(captured('ses'))
      fake.state.authority = authority
      fake.state.owned.add('V')
      fake.state.receiptIdentity.set('V', 'chatgpt-V')
      await advance(lease, clock, 4 * MINUTE)
      expect(fake.sent).toHaveLength(0)
      expect(fake.state.accessReads).toBe(0)
      expect(lease.manager.status().targets[0]!.failures).toBe(1)

      fake.state.accounts.set('ses', 'V')
      await lease.capture(captured('ses', { accountId: 'V', mode: 'vault' }))
      await advance(lease, clock, 4 * MINUTE)
      await advance(lease, clock, 4 * MINUTE)
      expect(fake.sent.map((s) => s.headers.get('authorization'))).toEqual([
        'Bearer receipt-token-1',
        'Bearer receipt-token-2',
      ])
      expect(fake.state.accessReads).toBe(0)
    })

  test('a local capture is never warmed with a vault receipt, even for a vault route with the same id', async () => {
    const fake = served()
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    fake.state.authority = 'vault'
    fake.state.owned.add('A')
    fake.state.receiptIdentity.set('A', 'chatgpt-A')
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
    expect(lease.manager.status().targets[0]!.failures).toBe(1)
  })

  for (const owned of [false, true]) {
    test(`after disconnecting, a vault capture sends nothing and backs off (route ${owned ? 'still' : 'no longer'} listed); a local capture warms`, async () => {
      const fake = served()
      fake.state.authority = 'vault'
      fake.state.owned.add('V')
      fake.state.receiptIdentity.set('V', 'chatgpt-V')
      fake.state.accounts.set('ses', 'V')
      // A pool row with the vault route's id must not be used for it.
      fake.state.rows.set('V', { token: 'V-pool-token', identity: 'chatgpt-V' })
      const { lease, clock } = acquire(fake.location)
      await lease.capture(captured('ses', { accountId: 'V', mode: 'vault' }))
      fake.state.authority = 'local'
      if (!owned) fake.state.owned.delete('V')
      await advance(lease, clock, 4 * MINUTE)
      expect(fake.sent).toHaveLength(0)
      expect(fake.state.vaultSends).toBe(0)
      expect(fake.state.accessReads).toBe(0)
      expect(lease.manager.status().targets[0]!.failures).toBe(1)

      fake.state.accounts.set('ses', 'A')
      await lease.capture(captured('ses'))
      await advance(lease, clock, 4 * MINUTE)
      expect(fake.sent.map((s) => s.headers.get('authorization'))).toEqual([
        'Bearer A-token-1',
      ])
    })
  }
})

describe('OpenCode 2 keep-warm holders', () => {
  test('a plugin upgrade uses the new manager for captures and session deletion', async () => {
    const fake = served()
    const paths = storePaths()
    const key = JSON.stringify([paths.configPath, paths.statePath])
    const timers = fakeTimers()
    let now = START
    let sends = 0
    const manager = new CacheKeepManager<unknown>({
      adapter: {
        buildBody: () => '{}',
        send: async () => {
          sends++
          return new Response()
        },
      },
      now: () => now,
      ttlMs: 5 * MINUTE,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    })
    manager.track({ sessionKey: 'ses', bodyText: '{}' })
    expect(timers.armed).toHaveLength(1)
    const track = spyOn(manager, 'track')
    const remove = spyOn(manager, 'remove')
    const legacy = {
      manager,
      settings: fake.state.settings,
      holders: [{ location: fake.location }],
      joinTimeoutMs: 100,
      captures: new Map<string, { count: number }>(),
    }
    registry.set(key, legacy)
    try {
      const { lease } = acquire(fake.location, { paths })
      track.mockClear()
      remove.mockClear()
      await lease.capture(captured('ses'))
      expect(lease.manager.status().tracked).toBe(1)
      lease.forget('ses')
      expect(lease.manager.status().tracked).toBe(0)
      expect({
        captures: track.mock.calls.map(([target]) => target.sessionKey),
        deletions: remove.mock.calls.map(([sessionID]) => sessionID),
      }).toEqual({ captures: [], deletions: [] })
      expect(timers.cleared).toBe(1)
      // An old lease can finish a body read after the replacement. Calling
      // track on that instance must not start its timer again.
      expect(manager.track({ sessionKey: 'ses', bodyText: '{}' }).tracked).toBe(
        false,
      )
      now += 4 * MINUTE
      await manager.tick()
      expect(timers.armed).toHaveLength(1)
      expect(sends).toBe(0)
    } finally {
      if (registry.get(key) === legacy) registry.delete(key)
      manager.stop()
      track.mockRestore()
      remove.mockRestore()
    }
  })

  test('different stores get different managers', () => {
    const a = acquire(fakeLocation().location)
    const b = acquire(fakeLocation().location)
    expect(a.lease.manager).not.toBe(b.lease.manager)
  })

  test('releasing an incompatible lease does not remove its replacement', async () => {
    const fake = served()
    const paths = storePaths()
    const key = JSON.stringify([paths.configPath, paths.statePath])
    const first = acquire(fake.location, { paths }).lease
    const olderEntry = registry.get(key)!
    Object.assign(olderEntry, { registryShape: 3 })
    const successor = acquire(fake.location, { paths }).lease
    expect(successor.manager).not.toBe(first.manager)
    const replacement = registry.get(key)!
    await successor.capture(captured('ses'))
    first.forget('ses')
    await first.release()
    expect(registry.get(key)).toBe(replacement)
    expect(successor.manager.status().tracked).toBe(1)
  })

  test('a forgotten session stops at once', async () => {
    const fake = served()
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    lease.forget('ses')
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
  })

  test('forgetting a session from another location invalidates a pending body capture', async () => {
    const fake = served()
    const paths = storePaths()
    const { lease, clock } = acquire(fake.location, { paths })
    const other = acquire(fake.location, { paths }).lease
    const input = captured('ses')
    const body = await input.request.clone().text()
    const reading = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<string>()
    spyOn(input.request, 'clone').mockImplementation(
      () =>
        ({
          text: () => {
            reading.resolve()
            return resume.promise
          },
        }) as Request,
    )
    const capturing = lease.capture(input)
    await reading.promise
    other.forget('ses')
    resume.resolve(body)
    await capturing
    await advance(lease, clock, 4 * MINUTE)
    expect(fake.sent).toHaveLength(0)
  })

  for (const change of [
    'session deletion',
    'target replacement',
    'last release',
  ] as const) {
    // The manager aborts a removed target's in-flight send, so a warm that is
    // still preparing when its target goes away must never reach the provider.
    test(`${change} drops a background request waiting on preparation`, async () => {
      const fake = served()
      fake.state.authority = 'vault'
      fake.state.owned.add('V')
      fake.state.accounts.set('ses', 'V')
      fake.state.receiptIdentity.set('V', 'chatgpt-V')
      const { lease, clock } = acquire(fake.location)
      const target = { accountId: 'V', mode: 'vault' } as const
      await lease.capture(captured('ses', target))

      const preparing = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<'vault'>()
      spyOn(fake.location.vault, 'authority').mockImplementationOnce(() => {
        preparing.resolve()
        return resume.promise
      })
      const tick = advance(lease, clock, 4 * MINUTE)
      let release: Promise<void> | undefined
      try {
        const entered = await Promise.race([
          preparing.promise.then(() => true),
          tick.then(() => false),
        ])
        expect(entered).toBe(true)
        expect(fake.state.vaultSends).toBe(0)
        if (change === 'session deletion') {
          lease.forget('ses')
          expect(lease.manager.status().tracked).toBe(0)
        } else if (change === 'target replacement') {
          await lease.capture(captured('ses', { ...target, model: 'gpt-5.6' }))
          expect(lease.manager.status().targets).toMatchObject([
            { sessionKey: 'ses', ttlMs: 30 * MINUTE },
          ])
        } else {
          release = lease.release()
        }
      } finally {
        resume.resolve('vault')
        await tick
        await release
      }
      expect(fake.sent).toHaveLength(0)
      expect(fake.state.vaultSends).toBe(0)
    })
  }

  test('the last release joins the warm in flight', async () => {
    const fake = served()
    const gate = Promise.withResolvers<void>()
    fake.state.gate = gate.promise
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    clock.now += 4 * MINUTE
    const tick = lease.manager.tick()
    while (fake.state.sending === 0) await Bun.sleep(1)
    let released = false
    const release = lease.release().then(() => {
      released = true
    })
    await Bun.sleep(20)
    expect(released).toBe(false)
    gate.resolve()
    await release
    await tick
    expect(released).toBe(true)
  })

  test('the last release stops waiting for a hung warm at the join limit', async () => {
    const fake = served()
    fake.state.gate = new Promise<void>(() => {})
    const { lease, clock } = acquire(fake.location, { joinTimeoutMs: 30 })
    await lease.capture(captured('ses'))
    clock.now += 4 * MINUTE
    void lease.manager.tick()
    while (fake.state.sending === 0) await Bun.sleep(1)
    const started = performance.now()
    await lease.release()
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

// ---------------------------------------------------------------------------
// The real setup on the fake host
// ---------------------------------------------------------------------------

const registry = (globalThis as Record<symbol, unknown>)[
  Symbol.for('@cortexkit/openai-auth/opencode2-cache-keep')
] as Map<
  string,
  {
    manager: CacheKeepManager<unknown>
    // Absent from the entries older bundles wrote.
    track?: CacheKeepLease['manager']['track']
  }
>

function managerOf(files: ReturnType<typeof poolFiles>) {
  const key = JSON.stringify([files.configPath, files.statePath])
  return registry.get(key)?.manager
}

/**
 * Captures track through the registry entry's own `track`: the manager's
 * `track` refuses other bundles. Spy on the one captures call.
 */
function spyOnCaptureTrack(paths: { configPath: string; statePath: string }) {
  const entry = registry.get(
    JSON.stringify([paths.configPath, paths.statePath]),
  )
  if (!entry?.track) throw new Error('no keep-warm entry for the store')
  return { entry, track: spyOn(entry as Required<typeof entry>, 'track') }
}

async function startLocation(
  files: ReturnType<typeof poolFiles>,
  shared: { clock: { now: number }; timers: ReturnType<typeof fakeTimers> },
  directory?: string,
  parents?: Map<string, string>,
  codex = new CodexHttpState({
    now: () => shared.clock.now,
    uuid: randomUUID,
  }),
) {
  const host = fakeOpenCode2Host({ directory, parents })
  const warms: Array<Sent & { bodyText: string }> = []
  const stop = await setupOpenAIAuth(host.ctx, {
    paths: files.paths,
    codex,
    heartbeat: false,
    now: () => shared.clock.now,
    sidebarStateFile: join(files.dir, 'sidebar.json'),
    cacheKeep: {
      setIntervalImpl: shared.timers.setIntervalImpl,
      clearIntervalImpl: shared.timers.clearIntervalImpl,
    },
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        if (!String(url).endsWith('/responses'))
          return new Response('{}', { status: 503 })
        const bodyText = String(init?.body)
        warms.push({
          url: String(url),
          method: init?.method,
          headers: new Headers(init?.headers),
          bodyText,
          body: JSON.parse(bodyText),
        })
        return new Response('{}', { status: 200 })
      },
      { preconnect: () => {} },
    ) as typeof fetch,
    vault: {
      stateDir: join(files.dir, 'vault'),
      connectionFile: () => join(files.dir, 'no-vault.json'),
      pollIntervalMs: 0,
    },
  })
  let stopped = false
  const dispose = async () => {
    if (stopped) return
    stopped = true
    await stop?.()
  }
  cleanups.push(dispose)
  const request = (
    sessionID: string,
    kind: 'primary' | 'title' = 'primary',
    headers: Record<string, string> = {},
    instructions?: string,
    signal?: AbortSignal,
  ) =>
    host.fire('http.request', {
      ...scope(sessionID, kind),
      request: new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        signal,
        headers: {
          authorization: `Bearer ${placeholderSecret('openai')}`,
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({
          model: 'gpt-5.5',
          instructions,
          input: [{ role: 'user', content: 'hi' }],
          max_output_tokens: 50,
        }),
      }),
    })
  const respond = (draft: Awaited<ReturnType<typeof request>>) =>
    host.fire('http.response', { ...draft, response: new Response(null) })
  const completedRequest = async (...args: Parameters<typeof request>) => {
    const draft = await request(...args)
    await respond(draft)
    return draft
  }
  return { host, warms, request, respond, completedRequest, dispose, codex }
}

async function websocket(
  location: Awaited<ReturnType<typeof startLocation>>,
  sessionID = 'ses_ws',
  headers: Record<string, string> = {},
) {
  await location.host.fire('experimental.ws.handshake', {
    ...scope(sessionID),
    url: 'wss://chatgpt.com/backend-api/codex/responses',
    headers: {
      authorization: `Bearer ${placeholderSecret('openai')}`,
      ...headers,
    },
  })
  const receive = (event: Record<string, unknown>) =>
    location.host.fire('experimental.ws.receive', {
      ...scope(sessionID),
      frame: JSON.stringify(event),
    })
  return {
    send: async (body: Record<string, unknown>) => {
      const draft = { ...scope(sessionID), frame: JSON.stringify(body) }
      await location.host.fire('experimental.ws.send', draft)
      return JSON.parse(draft.frame)
    },
    complete: async (
      id: string,
      output: unknown[] = [],
      done = output.map((item, output_index) => ({ item, output_index })),
      responseFields: Record<string, unknown> = {},
    ) => {
      for (const event of done)
        await receive({ type: 'response.output_item.done', ...event })
      await receive({
        type: 'response.completed',
        response: { id, output, ...responseFields },
      })
    },
  }
}

describe('OpenCode 2 WebSocket keep-warm', () => {
  test('keeps the newer HTTP request after a late WebSocket completion', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    const sessionID = 'ses_ws'
    const ws = await websocket(location, sessionID)
    const manager = managerOf(files)!
    await ws.send({
      type: 'response.create',
      model: 'gpt-5.5',
      input: [{ role: 'user', content: 'older turn' }],
    })
    expect(manager.status().tracked).toBe(0)
    const newer = await location.request(sessionID)
    await location.respond(newer)
    expect(manager.status().targets).toMatchObject([
      { sessionKey: sessionID, accountId: 'main' },
    ])

    await ws.complete('r1')
    shared.clock.now += 4 * MINUTE
    await manager.tick()
    expect(location.warms).toHaveLength(1)
    expect(location.warms[0]?.body.input).toEqual([
      { role: 'user', content: 'hi' },
    ])
  })

  test('does not warm a newer HTTP primary cancelled before dispatch', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    const sessionID = 'ses_ws'
    const ws = await websocket(location, sessionID)
    const manager = managerOf(files)!
    const input = [{ role: 'user', content: 'completed WebSocket turn' }]
    await ws.send({ type: 'response.create', model: 'gpt-5.5', input })

    const abort = new AbortController()
    const newer = await location.request(
      sessionID,
      'primary',
      {},
      undefined,
      abort.signal,
    )
    expect(newer.request.headers.get('chatgpt-account-id')).toBe('chatgpt-main')
    abort.abort()
    expect(newer.request.signal.aborted).toBe(true)
    await ws.complete('r1')

    shared.clock.now += 4 * MINUTE
    await manager.tick()
    expect(location.warms).toHaveLength(1)
    expect(location.warms[0]!.body.input).toEqual(input)
  })

  test('keeps the newest HTTP baseline when responses arrive out of order or not at all', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    const manager = managerOf(files)!
    const older = await location.request('ses', 'primary', {}, 'older')
    const newer = await location.request('ses', 'primary', {}, 'newer')
    expect(manager.status().tracked).toBe(0)
    const completed = await newer.request.json()
    await location.respond(newer)
    await location.respond(older)
    // A transport failure with no response hook leaves the accepted one alone.
    await location.request('ses', 'primary', {}, 'no response')
    await location.host.publish('session.execution.failed', {
      sessionID: 'ses',
    })

    shared.clock.now += 4 * MINUTE
    await manager.tick()
    expect(location.warms).toHaveLength(1)
    expect(location.warms[0]!.body.input).toEqual(completed.input)
  })

  test('frame mirror skips policy reads for deltas before considering capture', () => {
    let reads = 0
    routing[routingKey] = () => ({
      cache: () => {
        reads++
        return { keep_warm: 'always' }
      },
    })
    const mirror = new FrameMirror(false)
    mirror.send(
      'ses',
      JSON.stringify({ type: 'response.create', model: 'gpt-5.5', input: [] }),
    )
    reads = 0
    mirror.receive(
      'ses',
      '{"type":"response.output_text.delta","delta":"hello"}',
    )
    expect(reads).toBe(0)
    mirror.receive('ses', '{"type":"response.created","response":{"id":"r1"}}')
    expect(reads).toBe(1)
  })

  test('replay builds HTTP headers before the manager sanitizes the request', () => {
    const state = new CodexHttpState({ now: () => START, uuid: randomUUID })
    state.get('ses_ws')
    const input = [{ role: 'user', content: 'hello' }]
    state.advanceFrame('ses_ws', { type: 'response.create', input })
    const bodyText = JSON.stringify({ model: 'gpt-5.5', input, stream: true })
    const body = { bytes: Buffer.byteLength(bodyText), text: () => bodyText }
    const request = prepareCodexReplayCapture(
      { sessionID: 'ses_ws', responseID: 'r1', body },
      'wss://chatgpt.com/backend-api/codex/responses',
      new Headers({
        authorization: 'Bearer private',
        cookie: 'private',
        'chatgpt-account-id': 'chatgpt-main',
      }),
      state,
    )!
    expect(request.headers.get('accept')).toBe('text/event-stream')
    expect(request.headers.get('content-type')).toBe('application/json')
    expect(request.headers.has('authorization')).toBe(false)
    expect(request.headers.has('cookie')).toBe(false)
    expect(request.headers.get('chatgpt-account-id')).toBe('chatgpt-main')
    expect('body' in request && request.body).toBe(body)
  })

  test('WebSocket replay refuses a URL with credentials', () => {
    const state = new CodexHttpState({ now: () => START, uuid: randomUUID })
    state.get('ses_ws')
    state.advanceFrame('ses_ws', { type: 'response.create', input: [] })
    for (const userinfo of ['user', ':pass']) {
      expect(
        prepareCodexReplayCapture(
          {
            sessionID: 'ses_ws',
            responseID: 'r1',
            body: { bytes: 2, text: () => '{}' },
          },
          `wss://${userinfo}@codex.test/backend-api/codex/responses`,
          new Headers(),
          state,
        ),
      ).toBeUndefined()
    }
  })

  test('two HTTP warms preserve the WebSocket turn, history and next tool-output input', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    await location.completedRequest('ses_ws')
    const ws = await websocket(location)
    const input = [{ role: 'user', content: 'read café \\u0061 1.25' }]
    const first = await ws.send({
      type: 'response.create',
      model: 'gpt-5.5',
      input,
      instructions: 'help',
      tools: [],
      store: true,
      max_output_tokens: 12,
      max_tokens: 13,
    })
    const output = [
      { type: 'reasoning', encrypted_content: 'opaque' },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'read',
        arguments: '{}',
      },
    ]
    await ws.complete('r1', output)
    const metadata = location.codex.get('ses_ws')
    const before = structuredClone(metadata)
    const beforeTurn = structuredClone(location.codex.frameTurns.get('ses_ws')!)
    const manager = managerOf(files)!
    expect(manager.status().tracked).toBe(1)
    for (let n = 0; n < 2; n++) {
      shared.clock.now += 4 * MINUTE
      await manager.tick()
    }
    expect(location.warms).toHaveLength(2)
    expect(metadata).toEqual(before)
    expect(location.codex.frameTurns.get('ses_ws')).toEqual(beforeTurn)
    for (const warm of location.warms) {
      expect(warm.method).toBe('POST')
      expect(warm.url).toBe('https://chatgpt.com/backend-api/codex/responses')
      expect(warm.body).toMatchObject({
        model: 'gpt-5.5',
        instructions: 'help',
        input: [...input, ...output],
        stream: true,
        store: false,
        prompt_cache_key: metadata.threadID,
      })
      for (const key of [
        'type',
        'previous_response_id',
        'max_output_tokens',
        'max_tokens',
        'max_completion_tokens',
      ])
        expect(warm.body).not.toHaveProperty(key)
      expect(warm.headers.get('accept')).toBe('text/event-stream')
      expect(warm.headers.get('session-id')).toBe(metadata.threadID)
      expect(
        JSON.parse(warm.headers.get('x-codex-turn-metadata')!),
      ).toMatchObject({
        turn_id: beforeTurn.turnID,
        turn_started_at_unix_ms: beforeTurn.turnStartedAt,
      })
      expect(warm.body.client_metadata).not.toHaveProperty(
        'x-codex-turn-metadata',
      )
      expect(warm.body.client_metadata).not.toHaveProperty(
        'x-codex-ws-stream-request-start-ms',
      )
    }
    const delta = [
      { type: 'function_call_output', call_id: 'call_1', output: 'file' },
    ]
    const next = await ws.send({
      type: 'response.create',
      model: 'gpt-5.5',
      instructions: 'help',
      tools: [],
      store: true,
      previous_response_id: 'r1',
      input: delta,
    })
    const turn = (body: typeof next) =>
      JSON.parse(body.client_metadata['x-codex-turn-metadata'])
    expect(turn(next).turn_id).toBe(turn(first).turn_id)
    expect(turn(next).turn_started_at_unix_ms).toBe(
      turn(first).turn_started_at_unix_ms,
    )
    expect(next.input).toEqual(delta)
    const http = await location.request('ses_ws')
    expect(
      JSON.parse(http.request.headers.get('x-codex-turn-metadata')!),
    ).toMatchObject({
      turn_id: before.turnID,
      turn_started_at_unix_ms: before.turnStartedAt,
    })
    expect(location.host.turns).toEqual([])
  })

  test('an unavailable WebSocket baseline retires its warm until a full frame completes', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    const ws = await websocket(location)
    const full = {
      type: 'response.create',
      model: 'gpt-5.5',
      input: [{ role: 'user', content: 'hi' }],
    }
    await ws.send(full)
    await ws.complete('r1')
    expect(managerOf(files)!.status().tracked).toBe(1)
    await ws.send({ ...full, previous_response_id: 'missing' })
    await ws.complete('r2')
    shared.clock.now += 4 * MINUTE
    await managerOf(files)!.tick()
    expect(managerOf(files)!.status().tracked).toBe(0)
    expect(location.warms).toHaveLength(0)
    await ws.send(full)
    await ws.complete('r3')
    shared.clock.now += 4 * MINUTE
    await managerOf(files)!.tick()
    expect(location.warms).toHaveLength(1)
  })

  test('a replay is not sent once the model list is no longer trusted', async () => {
    const trust = installCatalogTrust()
    cleanups.push(() => trust.restore())
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    const warm = async () => {
      shared.clock.now += 4 * MINUTE
      await managerOf(files)!.tick()
      return location.warms.length
    }
    await location.completedRequest('ses_trust')
    expect(await warm()).toBe(1)
    await location.completedRequest('ses_trust')
    trust.set('withdrawn')
    expect(await warm()).toBe(1)
  })

  test.each([
    'native completion',
    'reordered done events',
    'completion-only reasoning',
    'different done call shape',
    're-encrypted completion reasoning',
    'changed chain fields',
    'provider-transformed input',
  ] as const)('WebSocket keep-warm prefix: %s', async (scenario) => {
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    const ws = await websocket(location)
    const reasoning = {
      id: 'rs_1',
      type: 'reasoning',
      summary: [],
      encrypted_content: 'opaque-original',
    }
    const message = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [
        { type: 'output_text', text: 'Reading files.', annotations: [] },
      ],
    }
    const read = {
      id: 'fc_1',
      type: 'function_call',
      call_id: 'call_read',
      name: 'read',
      arguments: '{"z": 1, "a":2}',
      status: 'completed',
    }
    const list = {
      ...read,
      id: 'fc_2',
      call_id: 'call_list',
      name: 'list',
      arguments: '{ "path": "." }',
    }
    const native = [reasoning, message, read, list]
    const done: { item: unknown; output_index: number }[] = native.map(
      (item, output_index) => ({ item, output_index }),
    )
    const completed = [...native]
    if (scenario === 'reordered done events') done.reverse()
    if (scenario === 'completion-only reasoning') done.shift()
    if (scenario === 'different done call shape') {
      const { status: _status, ...call } = read
      done[2] = {
        item: { ...call, arguments: '{"z":1,"a":2}' },
        output_index: 2,
      }
    }
    if (scenario === 're-encrypted completion reasoning') {
      completed[0] = { ...reasoning, encrypted_content: 'opaque-reencrypted' }
    }

    const { status: _status, ...historicalCall } = {
      ...read,
      id: 'fc_previous',
      call_id: 'call_previous',
    }
    const user = { role: 'user', content: 'Read the files' }
    const followup = { role: 'user', content: 'Summarize.' }
    const fields = {
      type: 'response.create',
      model: 'gpt-6.2-sol',
      instructions: 'help',
      tools: ['read', 'list'].map((name) => ({ type: 'function', name })),
      reasoning: { effort: 'medium', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
    }
    const first = await ws.send({ ...fields, input: [historicalCall, user] })
    expect(first.input).toEqual([
      { ...historicalCall, status: 'completed' },
      user,
    ])
    await ws.complete(
      'r1',
      completed,
      done,
      scenario === 'provider-transformed input'
        ? {
            input_transformations: [
              { action: 'removed', type: 'function_call' },
            ],
          }
        : {},
    )
    const toolOutputs = [read, list].map(({ call_id }) => ({
      type: 'function_call_output',
      call_id,
      output: 'ok',
    }))
    await ws.send({
      ...fields,
      tools:
        scenario === 'changed chain fields'
          ? [...fields.tools].reverse()
          : fields.tools,
      previous_response_id: 'r1',
      input: toolOutputs,
    })
    await ws.complete('r2')
    const next = await ws.send({
      ...fields,
      reasoning: { ...fields.reasoning, effort: 'high' },
      previous_response_id: 'r2',
      input: [followup],
    })
    expect(next.reasoning).toEqual(first.reasoning)
    expect(next.input).toEqual([
      { type: 'configuration_update', reasoning: { effort: 'high' } },
      followup,
    ])
    await ws.complete('r3')

    shared.clock.now += 29 * MINUTE
    const manager = managerOf(files)!
    await manager.tick()
    if (
      scenario === 'changed chain fields' ||
      scenario === 'provider-transformed input'
    ) {
      expect(location.warms).toHaveLength(0)
      expect(manager.status().tracked).toBe(0)
      await ws.send({ ...fields, input: [followup] })
      await ws.complete('r4')
      shared.clock.now += 29 * MINUTE
      await manager.tick()
      expect(location.warms).toHaveLength(1)
      expect(location.warms[0]?.body.input).toEqual([followup])
    } else {
      expect(location.warms).toHaveLength(1)
      const warm = location.warms[0]!.body
      expect(JSON.stringify(warm.input)).toBe(
        JSON.stringify([
          ...first.input,
          ...native,
          ...toolOutputs,
          ...next.input,
        ]),
      )
      expect(warm).toMatchObject({
        model: fields.model,
        instructions: fields.instructions,
        tools: first.tools,
        reasoning: first.reasoning,
        include: fields.include,
        prompt_cache_key: first.prompt_cache_key,
        stream: true,
        store: false,
      })
    }
  })

  test('a rerouted WebSocket session never warms the old captured account', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    const ws = await websocket(location)
    await ws.send({
      type: 'response.create',
      model: 'gpt-5.5',
      input: [{ role: 'user', content: 'hi' }],
    })
    await ws.complete('r1')
    expect(managerOf(files)!.status().tracked).toBe(1)
    acquireSessionAccounts(files.paths()).record('ses_ws', 'B')
    shared.clock.now += 4 * MINUTE
    await managerOf(files)!.tick()
    expect(location.warms).toHaveLength(0)
    expect(managerOf(files)!.status().tracked).toBe(0)
  })

  for (const parent of [
    'x-opencode-parent-session-id',
    'x-parent-session-id',
    'parentID',
  ]) {
    for (const optedIn of [false, true]) {
      test(`WebSocket subagent via ${parent} warms only with opt-in ${optedIn}`, async () => {
        const files = keepWarmPool()
        const config = JSON.parse(readFileSync(files.configPath, 'utf8'))
        config.cacheKeep.subagents = optedIn
        writeFileSync(files.configPath, JSON.stringify(config))
        const shared = { clock: { now: START }, timers: fakeTimers() }
        const location = await startLocation(
          files,
          shared,
          undefined,
          parent === 'parentID'
            ? new Map([['ses_child', 'parent']])
            : undefined,
        )
        const ws = await websocket(
          location,
          'ses_child',
          parent === 'parentID' ? {} : { [parent]: 'parent' },
        )
        await ws.send({
          type: 'response.create',
          model: 'gpt-5.5',
          input: [{ role: 'user', content: 'hi' }],
        })
        await ws.complete('r1')
        shared.clock.now += 4 * MINUTE
        await managerOf(files)!.tick()
        expect(location.warms).toHaveLength(optedIn ? 1 : 0)
        if (optedIn)
          expect(managerOf(files)!.status().targets[0]!.isSubagent).toBe(true)
      })
    }
  }
})

// Byte baselines recorded on v1.23.7's product code: compare the captured and
// warmed bytes against the committed fixture instead of a snapshot file, so
// the tests also pass on read-only checkouts where Bun cannot open a
// snapshot file for writing.
const keepWarmByteBaseline = JSON.parse(
  readFileSync(
    new URL('./fixtures/opencode2-cache-keep.json', import.meta.url),
    'utf8',
  ),
) as Record<string, unknown>

test('GPT-6.2 HTTP and WebSocket subagent captures and warms match the baseline', async () => {
  const results = []
  const sessionID = 'ses_child'
  const parent = { 'x-opencode-parent-session-id': 'ses_parent' }
  for (const transport of ['http', 'ws'] as const) {
    const files = keepWarmPool()
    const config = JSON.parse(readFileSync(files.configPath, 'utf8'))
    config.cacheKeep.subagents = true
    writeFileSync(files.configPath, JSON.stringify(config))
    const clock = { now: Date.UTC(2026, 0, 5, 12) }
    let id = 0
    const codex = new CodexHttpState(
      {
        now: () => clock.now,
        uuid: () => `00000000-0000-7000-8000-${String(++id).padStart(12, '0')}`,
      },
      'golden-installation',
    )
    const location = await startLocation(
      files,
      { clock, timers: fakeTimers() },
      undefined,
      new Map([[sessionID, 'ses_parent']]),
      codex,
    )
    const manager = managerOf(files)!
    const { track } = spyOnCaptureTrack(files)
    const body = {
      model: 'gpt-6.2-sol',
      instructions: 'Read the file.',
      input: [{ role: 'user', content: 'Compare café and \\u0061.' }],
      reasoning: { effort: 'medium' },
      max_output_tokens: 120,
      store: true,
    }
    try {
      if (transport === 'http') {
        const draft = await location.host.fire('http.request', {
          ...scope(sessionID),
          request: new Request('https://api.openai.com/v1/responses', {
            method: 'POST',
            headers: {
              ...parent,
              authorization: `Bearer ${placeholderSecret('openai')}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(body),
          }),
        })
        await location.respond(draft)
      } else {
        const ws = await websocket(location, sessionID, parent)
        await ws.send({ type: 'response.create', ...body })
        await ws.complete('r1', [
          { type: 'reasoning', encrypted_content: 'opaque' },
        ])
      }
      expect(track).toHaveBeenCalledTimes(1)
      const [capture] = track.mock.calls[0]!
      expect(manager.status().targets).toMatchObject([
        { sessionKey: sessionID, ttlMs: 30 * MINUTE, isSubagent: true },
      ])
      clock.now += 29 * MINUTE
      await manager.tick()
      expect(location.warms).toHaveLength(1)
      const warm = location.warms[0]!
      const meta = capture.meta as { url: string; replayHeaders: unknown }
      results.push({
        transport,
        capture: {
          url: meta.url,
          headers: meta.replayHeaders,
          bodyText: capture.bodyText ?? capture.body?.text(),
        },
        warm: {
          url: warm.url,
          method: warm.method,
          headers: Object.fromEntries(warm.headers),
          bodyText: warm.bodyText,
        },
      })
    } finally {
      track.mockRestore()
    }
  }
  expect<unknown>(results).toEqual(
    keepWarmByteBaseline[
      'GPT-6.2 HTTP and WebSocket subagent captures and warms match the baseline'
    ],
  )
})

test('replaced, Lite, and oversized HTTP keep-warm bytes match the baseline', async () => {
  const results = []
  for (const variant of ['replaced', 'lite', 'oversized'] as const) {
    const sessionID = `ses_${variant}`
    const fake = fakeLocation()
    fake.state.rows.set('main', {
      token: 'local-token',
      identity: 'local-account',
    })
    fake.state.accounts.set(sessionID, 'main')
    const clock = { now: Date.UTC(2026, 0, 5, 12) }
    const { rawLease: lease, paths } = acquire(fake.location, { clock })
    let id = 0
    const codex = new CodexHttpState(
      {
        now: () => clock.now,
        uuid: () => `00000000-0000-7000-8000-${String(++id).padStart(12, '0')}`,
      },
      'golden-installation',
    )
    const { openai } = routingFixture(false, 'ordered', () => clock.now, {
      codex,
      responsesLite: () => variant === 'lite',
    })
    const host = fakeOpenCode2Host()
    const adapter = openai.adapter
    const installation = await installPoolHooks(
      host.ctx,
      variant === 'replaced'
        ? {
            ...adapter,
            async rewriteRequest(input) {
              const shaped = (await adapter.rewriteRequest?.(input)) as Request
              const body = await shaped.clone().json()
              expect(body.model).toBe('gpt-6.2-sol')
              body.model = 'gpt-5.5'
              body.input = [{ role: 'user', content: 'Replaced café \\u0061.' }]
              return new Request(shaped, { body: JSON.stringify(body) })
            },
          }
        : adapter,
      { warn() {}, info() {} },
      codex,
      lease.capture,
      undefined,
      lease.beginPrimary,
    )
    openai.attach(installation)
    const send = async (model: string, content: string) => {
      const draft = await host.fire('http.request', {
        ...scope(sessionID),
        request: new Request(
          'https://chatgpt.com/backend-api/codex/responses',
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${placeholderSecret('openai')}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model,
              instructions: 'Read the file.',
              input: [{ role: 'user', content }],
            }),
          },
        ),
      })
      await host.fire('http.response', {
        ...scope(sessionID),
        request: draft.request,
        response: new Response(null),
      })
    }
    const track = spyOnCaptureTrack(paths).track
    try {
      if (variant === 'oversized') {
        await send('gpt-5.5', 'Previous baseline.')
        expect(lease.manager.status().tracked).toBe(1)
        track.mockClear()
      }
      await send(
        variant === 'lite' ? 'gpt-5.6-luna' : 'gpt-6.2-sol',
        variant === 'oversized'
          ? 'é'.repeat(4 * 1024 * 1024)
          : 'Read café \\u0061.',
      )
      expect(track).toHaveBeenCalledTimes(1)
      const [capture] = track.mock.calls[0]!
      expect(capture.body).toBeUndefined()
      const bodyText = capture.bodyText!
      const targets = lease.manager.status().targets
      if (variant === 'oversized') {
        expect(targets).toHaveLength(0)
        await advance(lease, clock, 29 * MINUTE)
        expect(fake.sent).toHaveLength(0)
        results.push({
          variant,
          candidateBytes: Buffer.byteLength(bodyText),
          candidateSha256: createHash('sha256').update(bodyText).digest('hex'),
          tracked: targets.length,
          warmed: fake.sent.length,
        })
        continue
      }
      const ttlMs = targets[0]!.ttlMs
      if (variant === 'replaced') expect(ttlMs).toBe(5 * MINUTE)
      await advance(lease, clock, ttlMs - MINUTE)
      expect(fake.sent).toHaveLength(1)
      const { body: _parsed, headers, ...warm } = fake.sent[0]!
      results.push({
        variant,
        ttlMs,
        capture: {
          bodyText,
          url: capture.meta?.url,
          headers: capture.meta?.replayHeaders,
        },
        warm: { ...warm, headers: Object.fromEntries(headers) },
      })
    } finally {
      track.mockRestore()
      await installation.dispose()
      openai.dispose()
    }
  }
  expect<unknown>(results).toEqual(
    keepWarmByteBaseline[
      'replaced, Lite, and oversized HTTP keep-warm bytes match the baseline'
    ],
  )
})

function keepWarmPool() {
  const files = poolFiles()
  cleanups.push(() => rmSync(files.dir, { recursive: true, force: true }))
  seedPool(files, 'main-first', [{ id: 'main', access: 'main-pool-token' }])
  const config = JSON.parse(readFileSync(files.configPath, 'utf8'))
  config.cacheKeep = { enabled: true }
  writeFileSync(files.configPath, JSON.stringify(config))
  return files
}

describe('OpenCode 2 keep-warm in setup', () => {
  for (const [accessor, type, expectedParses] of [
    [false, 'response.incomplete', 2],
    [true, 'response.output_text.delta', 0],
    [true, 'response.incomplete', 2],
  ] as const) {
    test(`OC2 cache reporting parser: accessor ${accessor}, frame ${type}`, async () => {
      if (accessor) routing[routingKey] = () => ({})
      const files = keepWarmPool()
      const location = await startLocation(files, {
        clock: { now: START },
        timers: fakeTimers(),
      })
      const ws = await websocket(location)
      await ws.send({ type: 'response.create', model: 'gpt-5.5', input: [] })
      const frame = JSON.stringify({ type, delta: 'hello' })
      const parse = JSON.parse
      let parses = 0
      const parser = spyOn(JSON, 'parse').mockImplementation(
        (...args: Parameters<typeof JSON.parse>) => {
          if (args[0] === frame) parses++
          return parse(...args)
        },
      )
      try {
        await location.host.fire('experimental.ws.receive', {
          ...scope('ses_ws'),
          frame,
        })
        // Usage inspection and keep-warm skip response.output_text.delta.
        // response.incomplete ends the primary even without a routing accessor.
        expect(parses).toBe(expectedParses)
      } finally {
        parser.mockRestore()
      }
    })
  }

  for (const [plan, enabled, tracked] of [
    ['off', true, 0],
    ['always', false, 1],
  ] as const) {
    for (const transport of ['http', 'ws'] as const) {
      test(`OC2 ${transport} plan ${plan} with setting ${enabled} captures and warms ${tracked} sessions`, async () => {
        const sessions: string[] = []
        routing[routingKey] = (id: string) => {
          sessions.push(id)
          return { cache: () => ({ keep_warm: plan }) }
        }
        const files = keepWarmPool()
        const config = JSON.parse(readFileSync(files.configPath, 'utf8'))
        config.cacheKeep.enabled = enabled
        writeFileSync(files.configPath, JSON.stringify(config))
        const shared = { clock: { now: START }, timers: fakeTimers() }
        const location = await startLocation(files, shared)
        if (transport === 'http')
          await location.completedRequest('runner-session')
        else {
          const ws = await websocket(location, 'runner-session')
          await ws.send({
            type: 'response.create',
            model: 'gpt-5.5',
            input: [{ role: 'user', content: 'hello' }],
          })
          await ws.complete('r1')
        }
        expect(managerOf(files)!.status().tracked).toBe(tracked)
        shared.clock.now += 270_000
        await managerOf(files)!.tick()
        expect(location.warms).toHaveLength(tracked)
        expect(sessions.length).toBeGreaterThan(0)
        // Same check as every-id-is-the-runner's, but a failure names the
        // stray session ids (macOS CI once saw one).
        expect(sessions.filter((id) => id !== 'runner-session')).toEqual([])
      })
    }
  }

  test('OC2 reports only owned primary replies after host handoff, including WebSocket completion', async () => {
    const reports: Array<[string, any]> = []
    routing[routingKey] = (id: string) => ({
      report: (value: unknown) => reports.push([id, value]),
    })
    const files = keepWarmPool()
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    for (const kind of ['primary', 'title'] as const) {
      const request = await location.request('ses', kind)
      const result = await location.host.fire('http.response', {
        ...scope('ses', kind),
        request: request.request,
        response: new Response('reply'),
      })
      await Bun.sleep(5)
      expect(reports).toHaveLength(kind === 'primary' ? 0 : 1)
      await result.response.text()
      expect(reports).toHaveLength(kind === 'primary' ? 0 : 1)
      await Bun.sleep(5)
      expect(reports).toHaveLength(1)
    }
    expect(reports[0]).toEqual([
      'ses',
      {
        kind: 'cache_touch',
        at: expect.any(Number),
        ttl_ms: 'implicit',
        source: 'response',
      },
    ])
    const foreign = await location.request('foreign', 'primary', {
      authorization: 'Bearer not-ours',
    })
    const result = await location.host.fire('http.response', {
      ...scope('foreign'),
      request: foreign.request,
      response: new Response('foreign'),
    })
    await result.response.text()
    const ws = await websocket(location)
    await ws.send({ type: 'response.create', model: 'gpt-5.5', input: [] })
    await ws.complete('r1')
    expect(reports).toHaveLength(1)
    await Bun.sleep(5)
    expect(reports).toHaveLength(2)
    expect(reports[1]).toEqual([
      'ses_ws',
      {
        kind: 'cache_touch',
        at: expect.any(Number),
        ttl_ms: 'implicit',
        source: 'response',
      },
    ])
  })

  test('OC2 warm and retired plan reports reach the fresh routing handle', async () => {
    let policy: unknown = { keep_warm: 'always' }
    const reports: Array<[string, unknown]> = []
    routing[routingKey] = (id: string) => ({
      cache: () => policy,
      report: (value: unknown) => reports.push([id, value]),
    })
    const fake = served()
    fake.state.settings.enabled = false
    const { lease, clock } = acquire(fake.location)
    await lease.capture(captured('ses'))
    await advance(lease, clock, 270_000)
    expect(fake.sent).toHaveLength(1)
    expect(reports).toEqual([
      [
        'ses',
        {
          kind: 'cache_touch',
          at: clock.now,
          ttl_ms: 'implicit',
          source: 'warm',
        },
      ],
    ])
    policy = null
    await advance(lease, clock, 270_000)
    expect(fake.sent).toHaveLength(1)
    expect(lease.manager.status().tracked).toBe(0)
    expect(reports.at(-1)).toEqual([
      'ses',
      {
        kind: 'cache_warm_stopped',
        at: clock.now,
        reason: 'session-ended',
      },
    ])
  })

  test.each(['tool_waits', 'no wait', 'auto'] as const)(
    'OC2 cache plan %s warms and stops only as requested by the routing handle',
    async (scenario) => {
      const reports: Array<[string, unknown]> = []
      const reads: string[] = []
      let wait = scenario === 'tool_waits' ? { since: START } : null
      routing[routingKey] = (id: string) => ({
        cache: () => ({
          keep_warm: scenario === 'auto' ? 'auto' : 'tool_waits',
        }),
        tool_wait: () => {
          reads.push(id)
          return wait
        },
        report: (value: unknown) => reports.push([id, value]),
      })
      const fake = served()
      fake.state.settings.enabled = false
      const { lease, clock } = acquire(fake.location)
      await lease.capture(captured('ses'))
      await advance(lease, clock, 270_000)
      const warmed = scenario !== 'no wait'
      expect(fake.sent).toHaveLength(warmed ? 1 : 0)
      expect(reports).toEqual(
        warmed
          ? [
              [
                'ses',
                {
                  kind: 'cache_touch',
                  at: clock.now,
                  ttl_ms: 'implicit',
                  source: 'warm',
                },
              ],
            ]
          : [],
      )
      if (scenario === 'no wait') expect(lease.manager.status().tracked).toBe(0)
      if (scenario === 'tool_waits') {
        wait = null
        await advance(lease, clock, 270_000)
        expect(fake.sent).toHaveLength(1)
        expect(lease.manager.status().tracked).toBe(0)
        expect(reports.at(-1)).toEqual([
          'ses',
          { kind: 'cache_warm_stopped', at: clock.now, reason: 'run-ended' },
        ])
      }
      expect([...new Set(reads)]).toEqual(scenario === 'auto' ? [] : ['ses'])
    },
  )

  test.each(['reply', 'abort'] as const)(
    'OC2 tool_waits defers during HTTP routing and resumes after %s',
    async (ending) => {
      const reads: string[] = []
      routing[routingKey] = (id: string) => ({
        cache: () => ({ keep_warm: 'tool_waits' }),
        tool_wait: () => {
          reads.push(id)
          return { since: START }
        },
      })
      const fake = served()
      const { lease, clock, paths } = acquire(fake.location)
      // Another location holds the same store and has to see the in-flight turn.
      const { lease: other } = acquire(fake.location, { clock, paths })
      await lease.capture(captured('ses'))
      const { openai } = routingFixture(false, 'ordered', () => clock.now)
      const host = fakeOpenCode2Host()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const installation = await installPoolHooks(
        host.ctx,
        {
          ...openai.adapter,
          async chooseAccount(input) {
            entered.resolve()
            await release.promise
            return openai.adapter.chooseAccount(input)
          },
        },
        { warn() {}, info() {} },
        undefined,
        undefined,
        undefined,
        undefined,
        other,
      )
      openai.attach(installation)
      const abort = new AbortController()
      const foreground = host.fire('http.request', {
        ...scope('ses'),
        request: new Request('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: { authorization: `Bearer ${placeholderSecret('openai')}` },
          body: JSON.stringify({ model: 'gpt-5.5', input: [] }),
          signal: abort.signal,
        }),
      })
      try {
        await entered.promise
        await advance(lease, clock, 270_000)
        expect(reads).toEqual([])
        expect(fake.sent).toEqual([])
        release.resolve()
        const request = await foreground
        if (ending === 'abort') abort.abort()
        else {
          let stream!: ReadableStreamDefaultController<Uint8Array>
          const result = await host.fire('http.response', {
            ...request,
            response: new Response(
              new ReadableStream({
                start(controller) {
                  stream = controller
                },
              }),
            ),
          })
          await lease.manager.tick()
          expect(reads).toEqual([])
          expect(fake.sent).toEqual([])
          stream.enqueue(new TextEncoder().encode('streamed body'))
          stream.close()
          expect(await result.response.text()).toBe('streamed body')
        }
        await lease.manager.tick()
        expect([...new Set(reads)]).toEqual(['ses'])
        expect(fake.sent).toHaveLength(1)
      } finally {
        release.resolve()
        await foreground.catch(() => {})
        await installation.dispose()
        openai.dispose()
      }
    },
  )

  test.each(['terminal frame', 'socket drop', 'interrupted'] as const)(
    'OC2 tool_waits keeps the capture during a WebSocket reply until %s',
    async (ending) => {
      const session = 'ses_ws'
      const stops: unknown[] = []
      const reads: string[] = []
      let wait: { since: number } | null = null
      routing[routingKey] = (id: string) => ({
        cache: () => ({ keep_warm: 'tool_waits' }),
        tool_wait: () => {
          reads.push(id)
          return wait
        },
        report: (value: { kind: string }) => {
          if (value.kind === 'cache_warm_stopped') stops.push(value)
        },
      })
      const files = keepWarmPool()
      const shared = { clock: { now: START }, timers: fakeTimers() }
      const location = await startLocation(files, shared)
      const other = await startLocation(files, shared, join(files.dir, 'other'))
      const manager = managerOf(files)!
      const ws = await websocket(location, session)
      const frame = { type: 'response.create', model: 'gpt-5.5', input: [] }
      if (ending !== 'socket drop') {
        await ws.send(frame)
        await ws.complete('first')
      }
      await ws.send(frame)

      // Another live location captures an HTTP reply for this session while
      // the socket replies. The WS send has already retired its own old capture.
      await other.completedRequest(session)
      expect(manager.status().tracked).toBe(1)
      shared.clock.now += 270_000
      await manager.tick()
      expect(reads).toEqual([])
      expect(stops).toEqual([])
      expect(manager.status().tracked).toBe(1)
      wait = { since: START }

      if (ending === 'terminal frame') {
        await location.host.fire('experimental.ws.receive', {
          ...scope(session),
          frame: JSON.stringify({ type: 'response.incomplete' }),
        })
      } else if (ending === 'interrupted') {
        await location.host.publish('session.execution.interrupted', {
          sessionID: session,
          reason: 'user',
        })
      } else {
        await location.host.fire('experimental.ws.receive', {
          ...scope(session),
          frame: JSON.stringify({
            type: 'response.output_text.delta',
            delta: 'hi',
          }),
        })
        await location.host.fire('retry', {
          sessionID: session,
          model: { providerID: 'openai', id: 'gpt-5.5' },
          attempt: 1,
          error: { type: 'provider.transport', message: 'socket closed' },
          decision: { retry: false },
        })
      }
      await manager.tick()
      expect([...new Set(reads)]).toEqual([session])
      expect(other.warms).toHaveLength(1)
      expect(stops).toEqual([])
    },
  )

  test('Cache menu settings reach the shared manager and captures in both live locations', async () => {
    const files = keepWarmPool()
    const config = JSON.parse(readFileSync(files.configPath, 'utf8'))
    config.cacheKeep.enabled = false
    writeFileSync(files.configPath, JSON.stringify(config))
    const shared = { clock: { now: START }, timers: fakeTimers() }
    const directory = join(files.dir, 'A')
    const a = await startLocation(files, shared, directory)
    const b = await startLocation(files, shared, join(files.dir, 'B'))
    const mirror = acquireFrameMirror(files.paths())
    const frame = JSON.stringify({
      type: 'response.create',
      model: 'gpt-5.5',
      input: [{ role: 'user', content: 'mirror' }],
    })
    mirror.send('ws_off', frame)
    expect(mirror.status()).toEqual({ bytes: 0, sessions: [] })
    const client = createRpcClient(
      (await resolveRpcDir(directory)).dir,
      process.pid,
    )
    const apply = (
      actionId: string,
      values: Record<string, boolean | string>,
    ) =>
      client.apply({ command: 'openai', sectionId: 'cache', actionId, values })
    await client.pending(0, 'ses_on')
    await a.host.commands[0]!.execute({ sessionID: 'ses_on' })
    const opened = drainNotifications(0, 'ses_on').at(-1)!.payload
    if (!('menu' in opened)) throw new Error('expected the OpenAI menu')
    const section = opened.menu.sections.find((s) => s.id === 'cache')!
    expect(section.actions.map((a) => a.id)).toEqual([
      'enabled',
      'subagents',
      'sustain',
      'window',
    ])
    expect(section.lines).not.toContain(
      "Sessions using OpenCode 2's WebSocket are not warmed yet.",
    )
    expect((await apply('unknown', {})).ok).toBe(false)
    expect(
      (
        await client.apply({
          command: 'openai',
          sectionId: 'cache',
          actionId: 'enabled',
          itemId: 'ses_on',
          values: { enabled: true },
        })
      ).ok,
    ).toBe(false)
    await b.completedRequest('ses_off')
    const manager = managerOf(files)!
    expect(manager.status().tracked).toBe(0)
    expect((await apply('enabled', { enabled: true })).ok).toBe(true)
    mirror.send('ws_on', frame)
    mirror.receive(
      'ws_on',
      JSON.stringify({ type: 'response.completed', response: { id: 'r1' } }),
    )
    mirror.send('ws_pending', frame)
    expect(mirror.status().sessions).toHaveLength(2)
    await b.completedRequest('ses_on')
    expect(manager.status().tracked).toBe(1)
    expect((await apply('subagents', { subagents: true })).ok).toBe(true)
    await b.completedRequest('child', 'primary', {
      'x-opencode-parent-session-id': 'ses_on',
    })
    expect(
      manager.status().targets.find((t) => t.sessionKey === 'child')
        ?.isSubagent,
    ).toBe(true)
    expect((await apply('subagents', { subagents: false })).ok).toBe(true)
    manager.remove('child')
    await b.completedRequest('child_off', 'primary', {
      'x-opencode-parent-session-id': 'ses_on',
    })
    expect(manager.status().targets.map((t) => t.sessionKey)).toEqual([
      'ses_on',
    ])
    expect((await apply('sustain', { sustain: true })).ok).toBe(true)
    expect(manager.status().sustain).toBe(true)
    expect((await apply('window', { window: '22-6' })).ok).toBe(true)
    expect(manager.status().window).toEqual({ startHour: 22, endHour: 6 })
    await a.completedRequest('ses_outside')
    shared.clock.now += 4 * MINUTE
    await manager.tick()
    expect(a.warms).toHaveLength(0)
    expect(b.warms).toHaveLength(0)
    expect(
      manager
        .status()
        .targets.map((target) => target.sessionKey)
        .sort(),
    ).toEqual(['ses_on', 'ses_outside'])
    expect((await apply('window', { window: '' })).ok).toBe(true)
    await manager.tick()
    expect(b.warms).toHaveLength(2)
    expect(manager.status().targets.map((target) => target.warmCount)).toEqual([
      1, 1,
    ])
    expect(
      JSON.parse(readFileSync(files.configPath, 'utf8')).cacheKeep,
    ).toMatchObject({ enabled: true, subagents: false, sustain: true })
    expect((await apply('enabled', { enabled: false })).ok).toBe(true)
    expect(mirror.status()).toEqual({ bytes: 0, sessions: [] })
    mirror.send('ws_off_again', frame)
    expect(mirror.status()).toEqual({ bytes: 0, sessions: [] })
    expect(manager.status().running).toBe(false)
    await b.completedRequest('ses_off_again')
    expect(manager.status().tracked).toBe(0)
  })

  test('captures the final owned agent-loop request at the post-installer seam and warms it with the pool token', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: Date.now() }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    const primary = await location.request('ses_1', 'primary', {}, 'help')
    const sent = await primary.request.json()
    await location.respond(primary)
    await location.request('ses_title', 'title')
    await location.host.fire('http.request', {
      ...scope('ses_key'),
      request: new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer sk-user-api-key' },
        body: '{"model":"gpt-5.5","input":[]}',
      }),
    })
    const manager = managerOf(files)!
    expect(manager.status().targets.map((t) => t.sessionKey)).toEqual(['ses_1'])
    expect(manager.status().targets[0]!.accountId).toBe('main')
    const held = JSON.stringify([
      ...(manager as unknown as { targets: Map<string, unknown> }).targets,
    ])
    expect(held).not.toContain('main-pool-token')
    expect(held).not.toContain(placeholderSecret('openai'))

    shared.clock.now += 4 * MINUTE
    await manager.tick()
    expect(location.warms).toHaveLength(1)
    const [warm] = location.warms
    expect(warm!.headers.get('authorization')).toBe('Bearer main-pool-token')
    expect(warm!.headers.get('chatgpt-account-id')).toBe('chatgpt-main')
    expect(warm!.body).toMatchObject({ store: false })
    expect(warm!.body).not.toHaveProperty('instructions')
    expect(warm!.body.input).toEqual(sent.input)
    expect(warm!.body.input).toEqual([
      expectedBaseInstructions('help'),
      { role: 'user', content: 'hi' },
    ])
    expect(warm!.body).not.toHaveProperty('max_output_tokens')
    expect(shared.timers.armed).toHaveLength(1)
  })

  test('a session deleted by the host stops warming at once', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: Date.now() }, timers: fakeTimers() }
    const location = await startLocation(files, shared)
    await location.completedRequest('ses_1')
    await location.host.publish('session.deleted', { sessionID: 'ses_1' })
    expect(managerOf(files)!.status().tracked).toBe(0)
  })

  test('two locations hold one manager with one timer; disposing one leaves the other warming', async () => {
    const files = keepWarmPool()
    const shared = { clock: { now: Date.now() }, timers: fakeTimers() }
    const a = await startLocation(files, shared)
    const b = await startLocation(files, shared)
    await a.completedRequest('ses_1')
    const manager = managerOf(files)!
    await a.dispose()
    expect(managerOf(files)).toBe(manager)
    // A disposed location's requests are no longer captured for warming.
    await a.completedRequest('ses_late')
    expect(manager.status().tracked).toBe(1)
    shared.clock.now += 4 * MINUTE
    await manager.tick()
    expect(a.warms).toHaveLength(0)
    expect(b.warms).toHaveLength(1)
    expect(shared.timers.armed).toHaveLength(1)
    expect(shared.timers.cleared).toBe(0)
    await b.dispose()
    expect(shared.timers.cleared).toBe(1)
    expect(managerOf(files)).toBeUndefined()
  })
})

test.each(['free', 'credits', 'unknown', 'last-path'] as const)(
  'billing keep-warm %s quota reports a vault send with measured usage',
  async (tier) => {
    const key = Symbol.for('cortexkit.routing')
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    const reports: Record<string, unknown>[] = []
    Reflect.set(globalThis, key, () => ({
      report: (value: Record<string, unknown>) => {
        if (value.kind === 'billing') reports.push(value)
      },
    }))
    try {
      const fake = served()
      fake.state.authority = 'vault'
      fake.state.owned.add('V')
      fake.state.accounts.set('ses', 'V')
      fake.state.receiptIdentity.set('V', 'chatgpt-V')
      const warmRoutes: ReturnType<CacheKeepLocation['vault']['routes']> = [
        {
          id: 'V',
          kind: 'oauth',
          ...(tier === 'unknown'
            ? {}
            : {
                quota: {
                  limits: [
                    {
                      scope: 'all',
                      label: 'primary',
                      kind: 'reading',
                      usedPercent: tier === 'free' ? 10 : 100,
                      checkedAt: START,
                      resetsAt: new Date(START + 3600_000).toISOString(),
                      windowMinutes: 300,
                    },
                  ],
                  ...(tier === 'credits'
                    ? {
                        credits: {
                          hasCredits: true,
                          unlimited: false,
                          balance: 50,
                          checkedAt: START,
                        },
                      }
                    : {}),
                  ...(tier === 'last-path'
                    ? {
                        budget: {
                          kind: 'reading',
                          reached: false,
                          remainingPercent: 50,
                          checkedAt: START,
                        },
                      }
                    : {}),
                },
              }),
        },
      ]
      fake.location.fetch = (async () =>
        new Response(
          `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'warm-response', usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 5 }, output_tokens: 2 } } })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        )) as unknown as typeof fetch
      const { lease, clock } = acquire(fake.location)
      await lease.capture(captured('ses', { accountId: 'V', mode: 'vault' }))
      // A reading arriving after capture must govern the next physical warm.
      fake.state.routes = warmRoutes
      await advance(lease, clock, 4 * MINUTE)
      expect(reports).toEqual([
        {
          kind: 'billing',
          cache: {
            implicit: true,
            warming: { on: true },
            chain: { continued: false, reason: 'not_chained' },
          },
          attempt_id: expect.any(String),
          request_kind: 'keep_warm',
          credential_id: 'credential-V',
          account_id: 'chatgpt-V',
          provider: 'openai',
          model: 'gpt-5.5',
          ...(tier === 'free' ? { charge_basis: 'subscription_included' } : {}),
          outcome: 'completed',
          status: 200,
          attempt: 1,
          provider_response_id: 'warm-response',
          usage: {
            input: 35,
            cache_read: 60,
            cache_write: 5,
            output: 2,
            reasoning_included_in_output: true,
          },
        },
      ])
    } finally {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    }
  },
)

test('billing cache facts follow tracked, count-cap and internal idle manager states', async () => {
  const reports: Record<string, unknown>[] = []
  routing[routingKey] = () => ({
    report: (value: Record<string, unknown>) => {
      if (value.kind === 'billing') reports.push(value)
    },
  })
  const fake = served()
  fake.state.settings.subagents = true
  fake.state.parents.set('ses', 'parent')
  const paths = storePaths()
  const { lease, clock } = acquire(fake.location, { paths })
  expect(cacheKeepWarming(storePaths(), 'ses')).toEqual({ on: false })
  const openai = createOpenAIAdapter({
    cacheWarming: (sessionId) => cacheKeepWarming(paths, sessionId),
    pins: new SessionPins(),
    storage: async () => null,
    source: {
      current: async () => ({ active: true, rows: [] }),
      peek: () => ({ active: true, rows: [] }),
      prepareTokens: async () => {},
      usableToken: () => undefined,
      refreshBackoffFor: () => new Map(),
      requestReading: () => {},
      recordSnapshot: () => {},
    },
  })
  const begin = async () => {
    const attempt: Attempt<OpenAIAttemptData> = {
      providerID: 'openai',
      modelID: 'gpt-5.6',
      sessionID: 'ses',
      agent: 'build',
      kind: 'primary',
      accountId: 'A',
      attemptId: randomUUID(),
      transport: 'ws',
      data: {
        kind: 'vault',
        routeId: 'A',
        receipt: {
          credentialId: 'credential-A',
          credentialType: 'oauth',
          accountIdentity: 'chatgpt-A',
          accountIdentitySource: 'asserted',
          accessToken: 'vault-test-token',
          recordVersion: 1,
          expiresAtMs: null,
        },
      },
    }
    await openai.adapter.rewriteWebSocketFrame!({
      ...attempt,
      frame: JSON.stringify({
        type: 'response.create',
        model: 'gpt-5.6',
        input: [],
      }),
      attempt,
    })
    return async () => {
      openai.adapter.inspectEvent!({
        attempt,
        transport: 'ws',
        data: JSON.stringify({
          type: 'response.completed',
          response: { id: 'cache-facts' },
        }),
      })
      await openai.adapter.onAttemptEnd!(attempt, { outputStarted: true })
    }
  }
  try {
    await lease.capture(captured('ses', { model: 'gpt-5.6' }))
    expect(lease.manager.warming('ses')).toEqual({ on: true })
    await (await begin())()
    // Read warming state at request end, after two keep-warm sends reach the count cap.
    const capped = await begin()
    await advance(lease, clock, 29 * MINUTE)
    await advance(lease, clock, 29 * MINUTE)
    expect(lease.manager.warming('ses')).toEqual({
      on: false,
      stopReason: 'count-cap',
    })
    await capped()
    fake.state.parents.delete('ses')
    await lease.capture(captured('ses'))
    const idle = await begin()
    for (let index = 0; index < 16; index++)
      await advance(lease, clock, 4 * MINUTE)
    expect(lease.manager.warming('ses')).toEqual({
      on: false,
      stopReason: 'idle',
    })
    await idle()
    expect(reports.map((report) => report.cache)).toEqual([
      {
        implicit: true,
        warming: { on: true },
        chain: { continued: false, reason: 'first' },
      },
      {
        implicit: true,
        warming: { on: false, stop_reason: 'count-cap' },
        chain: { continued: false, reason: 'host_resent' },
      },
      {
        implicit: true,
        warming: { on: false },
        chain: { continued: false, reason: 'host_resent' },
      },
    ])
  } finally {
    openai.dispose()
  }
})
