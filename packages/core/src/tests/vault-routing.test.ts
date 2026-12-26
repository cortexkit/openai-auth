import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import type { QuotaReceipt } from '@cortexkit/common-auth/claustrum'
import * as routingClient from '@cortexkit/common-auth/routing-accessor'
import type { AccountStorage } from '../accounts'
import {
  chooseVaultRouting,
  reportVaultRouting,
  reportVaultRoutingLimit,
  settleRoutedReading,
  startVaultRoutingWait,
} from '../vault-routing'

const key = Symbol.for('cortexkit.routing')
const original = Object.getOwnPropertyDescriptor(globalThis, key)
afterEach(() => {
  if (original) Object.defineProperty(globalThis, key, original)
  else Reflect.deleteProperty(globalThis, key)
})

function input() {
  const now = Date.now()
  return {
    vaultMode: true,
    fresh: true,
    sessionId: 'session',
    request: { modelId: 'gpt-6', kind: 'primary' },
    routes: ['a', 'b'].map((id) => ({
      id: `route-${id}`,
      identity: `account-${id}`,
      credentialId: `credential-${id}`,
    })),
    routing: {
      rows: ['a', 'b'].map((id) => ({
        id: `route-${id}`,
        kind: 'oauth' as const,
        quota: {
          limits: [
            {
              scope: 'all',
              label: 'primary',
              kind: 'reading' as const,
              checkedAt: now,
              usedPercent: 10,
            },
          ],
        },
      })),
      now,
      killswitch: new Map<string, boolean>(),
      rateLimitMarks: new Map<string, number>(),
      refreshBackoff: new Map<string, number>(),
      requestPull: () => {},
    },
  }
}

test('fleet selection uses an eligible vault identity, not a plugin route id', async () => {
  const calls: unknown[] = []
  Reflect.set(globalThis, key, (session: string) => ({
    accountFor: async (...args: unknown[]) => {
      calls.push([session, ...args])
      return { account_id: 'account-b', credential_id: 'credential-b' }
    },
  }))
  expect(await chooseVaultRouting(input())).toEqual({ id: 'route-b' })
  expect(calls).toEqual([
    [
      'session',
      {
        provider: 'openai',
        modelId: 'gpt-6',
        request_id: expect.any(String),
        hold_wait_max_s: 0,
        refusals: true,
        paid_credits: true,
        candidates: {
          view_digest: expect.any(String),
          accounts: [
            { account_id: 'account-a', credential_id: 'credential-a' },
            { account_id: 'account-b', credential_id: 'credential-b' },
          ],
        },
      },
      { deadlineMs: 1500 },
    ],
  ])
})

test.each([undefined, 'route-b'])(
  'fleet advice carries only an existing session warm credential (%s)',
  async (warmAccountId) => {
    const calls: unknown[] = []
    Reflect.set(globalThis, key, () => ({
      accountFor: async (request: unknown) => {
        calls.push(request)
      },
    }))
    await chooseVaultRouting({ ...input(), warmAccountId })
    expect(calls).toEqual([
      {
        provider: 'openai',
        modelId: 'gpt-6',
        request_id: expect.any(String),
        hold_wait_max_s: 0,
        refusals: true,
        paid_credits: true,
        candidates: expect.objectContaining({
          view_digest: expect.any(String),
        }),
        ...(warmAccountId ? { warm_credential: 'credential-b' } : {}),
      },
    ])
  },
)

const selectionRefusal = {
  refused: {
    code: 'account_selection_refused',
    routing_code: 'account_selection_unavailable',
    retry_after_secs: 2,
  },
}

function selectionAnswers(answers: readonly unknown[]) {
  const asks: Record<string, unknown>[] = []
  Reflect.set(globalThis, key, () => ({
    accountFor: async (request: Record<string, unknown>) => {
      asks.push(request)
      return answers[asks.length - 1]
    },
  }))
  const reasons: string[] = []
  const capacityWait = {
    sleep: async (
      _ms: number,
      _signal: AbortSignal | undefined,
      details: { reason: string },
    ) => {
      reasons.push(details.reason)
    },
  }
  return { asks, reasons, capacityWait }
}

test.each([
  ['a placement that waits for selection', true, true],
  ['a placement for a run that holds an account', false, false],
] as const)(
  'waits_for_selection is sent only on %s',
  async (_case, waitsForSelection, sent) => {
    const { asks, capacityWait } = selectionAnswers([
      { account_id: 'account-b' },
    ])
    expect(
      await chooseVaultRouting({ ...input(), capacityWait, waitsForSelection }),
    ).toEqual({ id: 'route-b' })
    expect(asks).toHaveLength(1)
    if (sent) expect(asks[0]).toHaveProperty('waits_for_selection', true)
    else expect(asks[0]).not.toHaveProperty('waits_for_selection')
  },
)

test('a continue never waits for selection', async () => {
  const { asks, capacityWait } = selectionAnswers([{ account_id: 'account-b' }])
  expect(
    await chooseVaultRouting({
      ...input(),
      fresh: false,
      capacityWait,
      waitsForSelection: true,
      continuation: {
        previousId: 'route-a',
        exhausted: {
          accountId: 'account-a',
          credentialId: 'credential-a',
          limitWindow: 'five_hour',
          observedAtMs: Date.now(),
        },
      },
    }),
  ).toEqual({ id: 'route-b' })
  expect(asks).toEqual([
    expect.objectContaining({
      mode: 'continue',
      request_id: expect.any(String),
    }),
  ])
  expect(asks[0]).not.toHaveProperty('waits_for_selection')
})

test('a selection wait sends on the account routing then selects', async () => {
  const { asks, reasons, capacityWait } = selectionAnswers([
    selectionRefusal,
    selectionRefusal,
    { account_id: 'account-b' },
  ])
  expect(
    await chooseVaultRouting({
      ...input(),
      capacityWait,
      waitsForSelection: true,
    }),
  ).toEqual({ id: 'route-b' })
  expect(reasons).toEqual(['selection', 'selection'])
  expect(asks).toHaveLength(3)
  for (const ask of asks) expect(ask).toEqual(asks[0]!)
})

test('silence after a selection wait is a refusal; silence from the start is not', async () => {
  const waited = selectionAnswers([selectionRefusal, undefined])
  expect(
    await chooseVaultRouting({
      ...input(),
      capacityWait: waited.capacityWait,
      waitsForSelection: true,
    }),
  ).toEqual({ refused: { code: 'account_selection_refused' } })
  expect(waited.reasons).toEqual(['selection'])

  const silent = selectionAnswers([undefined])
  expect(
    await chooseVaultRouting({
      ...input(),
      capacityWait: silent.capacityWait,
      waitsForSelection: true,
    }),
  ).toBeUndefined()
  expect(silent.reasons).toEqual([])
})

test('aborting a selection wait rejects without another ask', async () => {
  const { asks } = selectionAnswers([selectionRefusal, { account_id: 'a' }])
  const controller = new AbortController()
  const reason = new Error('stopped by the user')
  const outcome = chooseVaultRouting({
    ...input(),
    signal: controller.signal,
    waitsForSelection: true,
    capacityWait: {
      sleep: (_ms, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason))
          controller.abort(reason)
        }),
    },
  })
  await expect(outcome).rejects.toBe(reason)
  expect(asks).toHaveLength(1)
})

test('wait reporting skips absent accessors and waits planned below two seconds', () => {
  Reflect.deleteProperty(globalThis, key)
  const uuid = spyOn(crypto, 'randomUUID')
  try {
    expect(
      startVaultRoutingWait({
        sessionId: 'session',
        reason: 'account_limit',
        now: 1000,
        nextMs: 4000,
      }),
    ).toBeUndefined()
    const calls: unknown[] = []
    Reflect.set(globalThis, key, () => ({
      report: (payload: unknown) => calls.push(payload),
    }))
    expect(
      startVaultRoutingWait({
        sessionId: 'session',
        reason: 'account_limit',
        now: 1000,
        nextMs: 2999,
      }),
    ).toBeUndefined()
    expect(
      startVaultRoutingWait({
        sessionId: 'session',
        reason: 'quota_reading',
        now: 1000,
        boundMs: 1999,
      }),
    ).toBeUndefined()
    expect(
      startVaultRoutingWait({
        sessionId: 'session',
        reason: 'account_free',
        now: 1000,
        nextMs: 2999,
        boundMs: 5000,
      }),
    ).toBeUndefined()
    expect(calls).toEqual([])
    expect(uuid).not.toHaveBeenCalled()
  } finally {
    uuid.mockRestore()
  }
})

test.each([
  ['account_limit', 'Waiting for the account limit to reset'],
  ['account_free', 'Waiting for an account to come free'],
  ['quota_reading', 'Checking account quota'],
] as const)(
  'wait reports use fixed wire fields for %s without awaiting reports',
  (reason, message) => {
    const calls: unknown[] = []
    Reflect.set(globalThis, key, (sessionId: string) => ({
      report: (payload: unknown) => {
        calls.push([sessionId, payload])
        return new Promise(() => {})
      },
    }))
    const uuid = spyOn(crypto, 'randomUUID').mockReturnValue(
      '12345678-1234-4234-8234-123456789abc',
    )
    try {
      const end = startVaultRoutingWait({
        sessionId: 'session',
        reason,
        now: 1000,
        ...(reason === 'quota_reading' ? { boundMs: 2000 } : { nextMs: 3000 }),
        attempt: 2,
      })
      expect(end).toBeFunction()
      end?.('resumed')
      const base = {
        kind: 'wait',
        wait_id: '12345678-1234-4234-8234-123456789abc',
        reason,
        ...(reason === 'quota_reading' ? {} : { next_ms: 3000 }),
        attempt: 2,
        message,
      }
      expect(calls).toEqual([
        ['session', { ...base, phase: 'start' }],
        ['session', { ...base, phase: 'end', outcome: 'resumed' }],
      ])
    } finally {
      uuid.mockRestore()
    }
  },
)

test.each([
  { setting: 0, expected: 0 },
  { setting: 15, expected: 900 },
  { setting: 'max', expected: 1799 },
])(
  'fleet advice receives the activity account cap for $setting',
  async ({ setting, expected }) => {
    const calls: unknown[] = []
    Reflect.set(globalThis, key, () => ({
      accountFor: async (...args: unknown[]) => {
        calls.push(args)
        return {
          account_id: 'account-b',
          credential_id: 'credential-b',
          retry_after_ms: 999999999,
        }
      },
    }))
    const request = input()
    const accountKey = {
      namespace: 'vault',
      accountId: 'route-a',
      incarnation: '1',
    }
    expect(
      await chooseVaultRouting({
        ...request,
        wait: {
          activity: {
            accountKey,
            lastAcceptedAt: request.routing.now - 1,
            ttlMs: 1800000,
          },
          accountKey,
          maxSameAccountWait: setting,
        },
      }),
    ).toEqual({ id: 'route-b' })
    expect(calls).toEqual([
      [
        {
          provider: 'openai',
          modelId: 'gpt-6',
          request_id: expect.any(String),
          hold_wait_max_s: expected,
          candidates: expect.objectContaining({
            view_digest: expect.any(String),
          }),
          refusals: true,
          paid_credits: true,
        },
        { deadlineMs: 1500 },
      ],
    ])
  },
)

test('a continue hold beyond the remaining cache lifetime is refused', async () => {
  const request = input()
  const accountKey = {
    namespace: 'vault',
    accountId: 'route-a',
    incarnation: '1',
  }
  Reflect.set(globalThis, key, () => ({
    accountFor: async () => ({
      account_id: 'account-a',
      credential_id: 'credential-a',
      hold: { retry_after_ms: 300_000 },
    }),
  }))
  expect(
    await chooseVaultRouting({
      ...request,
      fresh: false,
      continuation: {
        previousId: 'route-a',
        exhausted: {
          accountId: 'account-a',
          credentialId: 'credential-a',
          limitWindow: 'seven_day',
          observedAtMs: request.routing.now,
        },
      },
      wait: {
        activity: {
          accountKey,
          lastAcceptedAt: request.routing.now - 1,
          ttlMs: 60_001,
        },
        accountKey,
        maxSameAccountWait: 'max',
      },
    }),
  ).toEqual({ refused: { code: 'account_selection_refused' } })
})

test('a cancelled continuation discards a late routing choice', async () => {
  const request = input()
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const late = Promise.withResolvers<{ account_id: string }>()
  const accountFor = mock(async () => {
    entered.resolve()
    return late.promise
  })
  Reflect.set(globalThis, key, () => ({ accountFor }))
  const outcome = chooseVaultRouting({
    ...request,
    fresh: false,
    signal: controller.signal,
    continuation: {
      previousId: 'route-a',
      exhausted: {
        accountId: 'account-a',
        credentialId: 'credential-a',
        limitWindow: 'five_hour',
        observedAtMs: request.routing.now,
      },
    },
  })
  await entered.promise
  controller.abort()
  late.resolve({ account_id: 'account-b' })
  await expect(outcome).rejects.toBe(controller.signal.reason)
  expect(accountFor).toHaveBeenCalledWith(
    expect.objectContaining({ mode: 'continue' }),
    { deadlineMs: 1500, signal: controller.signal },
  )
})

const continuation = (now: number) => ({
  previousId: 'route-a',
  after: 'earlier-question',
  exhausted: {
    accountId: 'account-a',
    credentialId: 'credential-a',
    limitWindow: 'five_hour' as const,
    observedAtMs: now,
  },
})

test('a continue offers accounts the plugin marked as used up, but none below the minimum', async () => {
  const request = input()
  const [first, second] = request.routes
  request.routes.push({
    id: 'route-c',
    identity: 'account-c',
    credentialId: 'credential-c',
  })
  request.routing.rateLimitMarks.set('route-b', request.routing.now + 60_000)
  Object.assign(request.routing.rows[1]!.quota.limits[0]!, {
    usedPercent: 100,
    resetsAt: new Date(request.routing.now + 60_000).toISOString(),
  })
  request.routing.killswitch.set('route-a', false).set('route-c', false)
  const { asks } = selectionAnswers([{ account_id: 'account-b' }])
  expect(
    await chooseVaultRouting({
      ...request,
      continuation: continuation(request.routing.now),
    }),
  ).toEqual({ id: 'route-b' })
  expect(asks[0]).toMatchObject({
    candidates: {
      // The exhausted account itself stays: routing has to be able to name it.
      accounts: [first, second].map((route) => ({
        account_id: route?.identity,
        credential_id: route?.credentialId,
      })),
    },
  })
})

test('a continue waits for a saved reset, reading the accounts again before each question', async () => {
  const request = input()
  const { now } = request.routing
  const saved = {
    refused: {
      code: 'concurrency_full',
      reason: 'saved_reset',
      resets_at_ms: now + 5_000,
    },
  }
  const { asks } = selectionAnswers([saved, saved, { account_id: 'account-a' }])
  const waits: unknown[] = []
  const offers = [
    [{ ...request.routes[0]!, credentialId: 'renewed' }, request.routes[1]!],
    [{ ...request.routes[0]!, credentialId: 'renewed' }],
  ]
  expect(
    await chooseVaultRouting({
      ...request,
      requestId: 'question',
      continuation: continuation(now),
      // No same-account wait is allowed; waiting for capacity ignores that.
      wait: { maxSameAccountWait: 0 },
      capacityWait: {
        now: () => now,
        sleep: async (ms, _signal, details) => {
          waits.push([ms, details])
        },
      },
      currentOffer: async () => ({
        routes: offers.shift()!,
        routing: request.routing,
      }),
    }),
  ).toEqual({ id: 'route-a' })
  expect(waits).toEqual(
    Array(2).fill([5_000, { reason: 'capacity', cause: 'saved_reset' }]),
  )
  expect(asks).toHaveLength(3)
  for (const ask of asks)
    expect(ask).toMatchObject({
      mode: 'continue',
      request_id: 'question',
      after: 'earlier-question',
      waits_for_capacity: true,
    })
  expect(
    asks.map((ask) =>
      (
        ask.candidates as { accounts: { credential_id: string }[] }
      ).accounts.map((account) => account.credential_id),
    ),
  ).toEqual([
    ['credential-a', 'credential-b'],
    ['renewed', 'credential-b'],
    ['renewed'],
  ])
})

test('a hold answered after a capacity wait is judged by the cache life left then', async () => {
  const request = input()
  let now = request.routing.now
  const accountKey = {
    namespace: 'vault',
    accountId: 'route-a',
    incarnation: '1',
  }
  selectionAnswers([
    { refused: { code: 'concurrency_full', resets_at_ms: now + 40_000 } },
    { account_id: 'account-a', hold: { retry_after_ms: 30_000 } },
  ])
  expect(
    await chooseVaultRouting({
      ...request,
      continuation: continuation(now),
      wait: {
        activity: { accountKey, lastAcceptedAt: now, ttlMs: 60_000 },
        accountKey,
        maxSameAccountWait: 'max',
      },
      capacityWait: {
        now: () => now,
        sleep: async (ms) => {
          now += ms
        },
      },
    }),
  ).toEqual({ refused: { code: 'account_selection_refused' } })
})

const usedUp = (now: number, credits = false) => ({
  limits: [
    {
      scope: 'all',
      label: 'primary',
      kind: 'reading' as const,
      checkedAt: now - 1_000,
      usedPercent: 100,
      windowMinutes: 300,
      resetsAt: new Date(now + 3_600_000).toISOString(),
    },
  ],
  ...(credits
    ? {
        credits: {
          kind: 'reading' as const,
          checkedAt: now - 1_000,
          hasCredits: true,
          unlimited: true,
        },
      }
    : {}),
})
const minimum = {
  version: 1,
  accounts: [],
  killswitch: {
    enabled: true,
    schema: 'floors-v1',
    defaults: { primary: 25, secondary: 0 },
  },
} as AccountStorage

test.each([
  ['below the minimum', minimum, false],
  ['served by prepaid credits', null, true],
] as const)(
  'a routed account that its old reading puts %s waits for the new reading',
  async (_case, settings, credits) => {
    const now = Date.now()
    const route = { id: 'route-a', quota: usedUp(now, credits) }
    const requested: string[] = []
    const ends: boolean[] = []
    await settleRoutedReading({
      route: () => route,
      settings: async () => settings,
      now: () => now,
      requestReading: async (id) => {
        requested.push(id)
        route.quota.limits[0]!.usedPercent = 0
      },
      startWait: () => (resumed) => ends.push(resumed),
    })
    expect(requested).toEqual(['route-a'])
    expect(ends).toEqual([true])
  },
)

test('a routed account whose reading blocks nothing is used at once', async () => {
  const now = Date.now()
  const requestReading = mock(() => {})
  await settleRoutedReading({
    route: () => ({ id: 'route-a', quota: usedUp(now) }),
    settings: async () => null,
    now: () => now,
    requestReading,
  })
  expect(requestReading).not.toHaveBeenCalled()
})

test('aborting ends the wait for a routed reading at once', async () => {
  const now = Date.now()
  const controller = new AbortController()
  const reason = new Error('stopped by the user')
  const ends: boolean[] = []
  await expect(
    settleRoutedReading({
      route: () => ({ id: 'route-a', quota: usedUp(now) }),
      settings: async () => minimum,
      now: () => now,
      requestReading: () => {
        controller.abort(reason)
        return new Promise(() => {})
      },
      signal: controller.signal,
      startWait: () => (resumed) => ends.push(resumed),
    }),
  ).rejects.toBe(reason)
  expect(ends).toEqual([false])
})

test.each([
  'account_limit_exhausted',
  'account_selection_refused',
  'account_selection_final',
])('routing refusal %s is returned instead of a route', async (code) => {
  Reflect.set(globalThis, key, () => ({
    accountFor: async () => ({
      refused: {
        code,
        routing_code: 'quota',
        retry_after_secs: 60,
        resets_at_ms: 2_000_000_000_000,
      },
    }),
  }))
  expect(await chooseVaultRouting(input())).toEqual({
    refused: {
      code,
      routingCode: 'quota',
      retryAfterSecs: 60,
      resetsAtMs: 2_000_000_000_000,
    },
  })
})

test.each([
  'absent',
  'none',
  'ineligible',
  'wrong-credential',
  'throw',
  'reject',
  'unreadable',
  'unknown-code',
  'timeout',
])('%s routing advice leaves the caller its own choice', async (kind) => {
  Reflect.deleteProperty(globalThis, key)
  if (kind !== 'absent')
    Reflect.set(globalThis, key, () => ({
      accountFor: () => {
        if (kind === 'throw') throw new Error('unavailable')
        if (kind === 'reject') return Promise.reject(new Error('unavailable'))
        if (kind === 'timeout') return new Promise(() => {})
        if (kind === 'none') return Promise.resolve(undefined)
        if (kind === 'unreadable')
          return Promise.resolve({
            get refused() {
              throw new Error('unreadable')
            },
          })
        if (kind === 'unknown-code')
          return Promise.resolve({ refused: { code: 'unknown' } })
        return Promise.resolve(
          kind === 'wrong-credential'
            ? { account_id: 'account-b', credential_id: 'credential-a' }
            : { account_id: 'outside-roster' },
        )
      },
    }))
  const start = performance.now()
  expect(await chooseVaultRouting(input())).toBeUndefined()
  if (kind === 'timeout') {
    expect(performance.now() - start).toBeGreaterThanOrEqual(1450)
    expect(performance.now() - start).toBeLessThan(2500)
  }
})

test.each(['killswitch', 'refused'])(
  '%s account cannot be admitted by fleet advice',
  async (kind) => {
    Reflect.set(globalThis, key, () => ({
      accountFor: async () => ({ account_id: 'account-b' }),
    }))
    const request = input()
    if (kind === 'killswitch') request.routing.killswitch.set('route-b', false)
    if (kind === 'refused') request.routes.pop()
    expect(await chooseVaultRouting(request)).toBeUndefined()
  },
)

test.each(['local', 'warm', 'retry', 'no-session', 'no-candidates', 'blocked'])(
  '%s request never asks the fleet',
  async (kind) => {
    let calls = 0
    Reflect.set(globalThis, key, () => {
      calls++
      return {
        accountFor: async () => ({
          refused: { code: 'account_selection_final' },
        }),
      }
    })
    const request = input()
    expect(
      await chooseVaultRouting({
        ...request,
        vaultMode: kind !== 'local',
        fresh: kind !== 'warm',
        sessionId: kind === 'no-session' ? undefined : request.sessionId,
        routes: kind === 'no-candidates' ? [] : request.routes,
        routing:
          kind === 'blocked'
            ? {
                ...request.routing,
                killswitch: new Map([
                  ['route-a', false],
                  ['route-b', false],
                ]),
              }
            : request.routing,
        request: {
          ...request.request,
          retry: kind === 'retry',
        },
      }),
    ).toBeUndefined()
    expect(calls).toBe(0)
  },
)

test('served reports filter headers and never wait for the engine', () => {
  const calls: unknown[] = []
  Reflect.set(globalThis, key, (sessionId: string) => ({
    report: (report: unknown) => {
      calls.push([sessionId, report])
      return new Promise(() => {})
    },
  }))
  const receipt: QuotaReceipt = {
    credentialId: 'credential-b',
    accountIdentity: 'account-b',
    accountIdentitySource: 'asserted',
  }
  expect(
    reportVaultRouting('session', receipt, {
      status: 200,
      headers: new Headers({
        'x-codex-primary-used-percent': '42',
        'retry-after': '10',
        authorization: 'Bearer secret',
        'set-cookie': 'secret',
        'x-codex-email': 'private@example.com',
      }),
    }),
  ).toBeUndefined()
  expect(calls).toEqual([
    [
      'session',
      {
        account_id: 'account-b',
        credential_id: 'credential-b',
        outcome: 'served',
        headers: { 'x-codex-primary-used-percent': '42', 'retry-after': '10' },
      },
    ],
  ])
})

test('routing report throws and rejections never escape', async () => {
  const receipt: QuotaReceipt = {
    credentialId: 'credential-b',
    accountIdentity: 'account-b',
    accountIdentitySource: 'asserted',
  }
  for (const reject of [true, false]) {
    Reflect.set(globalThis, key, () => ({
      report: () => {
        if (reject) return Promise.reject(new Error('report refused'))
        throw new Error('report unavailable')
      },
    }))
    expect(() =>
      reportVaultRouting('session', receipt, {
        status: 200,
        headers: new Headers(),
      }),
    ).not.toThrow()
    await Promise.resolve()
  }
})

const receipt: QuotaReceipt = {
  credentialId: 'credential-b',
  accountIdentity: 'account-b',
  accountIdentitySource: 'asserted',
}

function captureReports() {
  const reports: unknown[] = []
  Reflect.set(globalThis, key, () => ({
    report: (payload: unknown) => {
      reports.push(payload)
      return new Promise(() => {})
    },
  }))
  return reports
}

test('a proved seven-day usage limit reports exhaustion instead of backoff', () => {
  const reports = captureReports()
  const feedback = reportVaultRouting('session', receipt, {
    status: 429,
    body: {
      error: {
        type: 'usage_limit_reached',
        limit_window_minutes: 10080,
        resets_at: 1797653100,
      },
    },
    headers: new Headers({
      'X-Codex-Active-Limit': 'premium',
      'X-Codex-Primary-Used-Percent': '100',
      'X-Codex-Primary-Reset-At': '1797653101',
    }),
    backoff: true,
  })

  expect(reports).toEqual([
    {
      account_id: 'account-b',
      credential_id: 'credential-b',
      outcome: 'exhausted',
      window: '7d',
      resets_at: 1797653100000,
      observed_at_ms: expect.any(Number),
    },
  ])
  expect(feedback).toMatchObject({
    kind: 'exhausted',
    exhausted: { limitWindow: 'seven_day', resetsAtMs: 1797653100000 },
  })
})

test('body window minutes beat a named slot and use the relative provider reset', () => {
  const reports = captureReports()
  reportVaultRouting('session', receipt, {
    status: 429,
    headers: new Headers({
      'x-codex-primary-window-minutes': '10080',
      'x-codex-primary-reset-at': '1900000100',
    }),
    body: {
      type: 'response.failed',
      response: {
        failed: {
          rate_limit_reached_type: 'primary',
          limit_window_minutes: 300,
          resets_in_seconds: 30,
        },
      },
    },
    now: 1_900_000_000_000,
    backoff: true,
  })
  expect(reports).toEqual([
    {
      account_id: 'account-b',
      credential_id: 'credential-b',
      outcome: 'exhausted',
      window: '5h',
      resets_at: 1_900_000_030_000,
      observed_at_ms: 1_900_000_000_000,
    },
  ])
})

test.each([
  { minutes: undefined, primary: '99.9', window: '5h' },
  { minutes: 240, primary: '99.9' },
  { minutes: undefined, primary: '100' },
])(
  'a proved limit with body minutes $minutes and primary usage $primary',
  ({ minutes, primary, window }) => {
    const reports = captureReports()
    reportVaultRouting('session', receipt, {
      status: 429,
      headers: new Headers({
        'x-codex-primary-used-percent': primary,
        'x-codex-primary-window-minutes': '10080',
        'x-codex-primary-reset-at': '1900000400',
        'x-codex-secondary-used-percent': '100.0',
        'x-codex-secondary-window-minutes': '300',
        'x-codex-secondary-reset-at': '1900000100',
        'retry-after': '7',
      }),
      body: {
        error: { type: 'usage_limit_reached', limit_window_minutes: minutes },
      },
      now: 1_900_000_000_000,
      backoff: true,
    })
    expect(reports).toEqual([
      {
        account_id: 'account-b',
        credential_id: 'credential-b',
        ...(window
          ? {
              outcome: 'exhausted',
              window,
              resets_at: 1_900_000_100_000,
              observed_at_ms: 1_900_000_000_000,
            }
          : {
              kind: 'transient_backoff',
              provider_code: 'usage_limit_reached',
              retry_at_ms: 1_900_000_007_000,
            }),
      },
    ])
  },
)

test('classified exhaustion resolves slot minutes and keeps parsed-reset precedence', () => {
  const reports = captureReports()
  reportVaultRoutingLimit(
    'session',
    receipt,
    { window: 'primary', resetAt: 1_900_000_000_000 },
    {
      quota: {
        limits: [
          {
            scope: 'all',
            label: 'primary',
            kind: 'reading',
            usedPercent: 100,
            windowMinutes: 300,
            checkedAt: Date.now(),
          },
        ],
      },
      headers: new Headers({
        'x-codex-primary-reset-at': '1950000000',
        'retry-after': '20',
      }),
    },
  )
  expect(reports).toEqual([
    {
      account_id: 'account-b',
      credential_id: 'credential-b',
      outcome: 'exhausted',
      window: '5h',
      resets_at: 1_900_000_000_000,
      observed_at_ms: expect.any(Number),
    },
  ])
})

test.each([undefined, 1_900_000_000])(
  'classified named-frame reset %s never borrows quota bookkeeping',
  (reset) => {
    const reports = captureReports()
    reportVaultRoutingLimit(
      'session',
      receipt,
      { window: 'primary' },
      {
        body: {
          type: 'response.failed',
          response: {
            failed: {
              rate_limit_reached_type: 'primary',
              ...(reset !== undefined ? { resets_at: reset } : {}),
            },
          },
        },
        quota: {
          limits: [
            {
              scope: 'all',
              label: 'primary',
              kind: 'reading',
              usedPercent: 100,
              windowMinutes: 300,
              checkedAt: Date.now(),
              resetsAt: '2099-01-01T00:00:00Z',
            },
          ],
        },
      },
    )
    expect(reports).toEqual([
      {
        account_id: 'account-b',
        credential_id: 'credential-b',
        outcome: 'exhausted',
        window: '5h',
        observed_at_ms: expect.any(Number),
        ...(reset !== undefined ? { resets_at: 1_900_000_000_000 } : {}),
      },
    ])
  },
)

test.each([
  'rate_limit',
  'rate_limit_exceeded',
  'turn_rate_limit_exceeded',
  'message text',
])(
  'classified-limit reporting rejects %s even when the body names a quota window',
  (window) => {
    const reports = captureReports()
    reportVaultRoutingLimit(
      'session',
      receipt,
      { window },
      {
        body: { error: { window: '5h' } },
      },
    )
    expect(reports).toEqual([])
  },
)

test('without routing, classified-limit reporting does not inspect the signal or quota', () => {
  Reflect.deleteProperty(globalThis, key)
  const unexpected = () => {
    throw new Error('routing-only data inspected')
  }
  expect(() =>
    reportVaultRoutingLimit(
      'session',
      receipt,
      {
        get window(): string {
          return unexpected()
        },
      },
      {
        get body() {
          return unexpected()
        },
        get quota() {
          return unexpected()
        },
        get headers(): Headers {
          return unexpected()
        },
      },
    ),
  ).not.toThrow()
})

test.each(['usage_limit_reached', 'insufficient_quota', 'quota_exceeded'])(
  '%s 429 without a recognized window reports nothing, even with an explicit reset',
  (code) => {
    const reports = captureReports()
    const report = spyOn(routingClient, 'reportRouting')
    try {
      reportVaultRouting('session', receipt, {
        status: 429,
        headers: new Headers({ 'retry-after': '5' }),
        limit: { window: code, resetAt: 1_900_000_000_000 },
      })
      expect(reports).toEqual([])
      expect(report).not.toHaveBeenCalled()
    } finally {
      report.mockRestore()
    }
  },
)

test.each([
  { slot: 'primary', minutes: 300, window: '5h' },
  { slot: 'secondary', minutes: 10080, window: '7d' },
])(
  'named $slot with $minutes minutes reports $window and Retry-After',
  ({ slot, minutes, window }) => {
    const reports = captureReports()
    reportVaultRouting('session', receipt, {
      status: 429,
      headers: new Headers({
        [`x-codex-${slot}-window-minutes`]: String(minutes),
        'retry-after': '20',
      }),
      limit: { window: 'usage_limit_reached' },
      body: {
        error: { type: 'usage_limit_reached', rate_limit_reached_type: slot },
      },
      now: 1_800_000_000_000,
    })
    expect(reports).toEqual([
      {
        account_id: 'account-b',
        credential_id: 'credential-b',
        outcome: 'exhausted',
        window,
        resets_at: 1_800_000_020_000,
        observed_at_ms: 1_800_000_000_000,
      },
    ])
  },
)

test.each([undefined, 240])(
  'a named primary window with %s minutes reports nothing',
  (minutes) => {
    const reports = captureReports()
    reportVaultRouting('session', receipt, {
      status: 429,
      headers: new Headers({
        ...(minutes !== undefined
          ? { 'x-codex-primary-window-minutes': String(minutes) }
          : {}),
        'retry-after': '20',
      }),
      limit: { window: 'usage_limit_reached' },
      body: { error: { rate_limit_reached_type: 'primary' } },
    })
    expect(reports).toEqual([])
  },
)

test.each(['5h', '7d'])(
  'a usage-limit 429 naming %s reports account-wide exhaustion with the explicit reset',
  (window) => {
    const reports = captureReports()
    reportVaultRouting('session', receipt, {
      status: 429,
      headers: new Headers({ 'retry-after': '5' }),
      limit: { window: 'usage_limit_reached', resetAt: 1_900_000_000_000 },
      body: { error: { window, pool: 'model-budget' } },
    })
    expect(reports).toEqual([
      {
        account_id: 'account-b',
        credential_id: 'credential-b',
        outcome: 'exhausted',
        window,
        resets_at: 1_900_000_000_000,
        observed_at_ms: expect.any(Number),
      },
    ])
  },
)

test('cached window minutes can name exhaustion, but only an explicit reset header supplies its reset', () => {
  const reports = captureReports()
  reportVaultRouting('session', receipt, {
    status: 429,
    headers: new Headers({ 'x-codex-primary-reset-at': '1900000000' }),
    limit: { window: 'usage_limit_reached' },
    body: { error: { rate_limit_reached_type: 'primary' } },
    quota: {
      limits: [
        {
          scope: 'all',
          label: 'primary',
          kind: 'reading',
          usedPercent: 100,
          windowMinutes: 10080,
          checkedAt: Date.now(),
          resetsAt: '2099-01-01T00:00:00Z',
        },
      ],
    },
  })
  expect(reports).toEqual([
    {
      account_id: 'account-b',
      credential_id: 'credential-b',
      outcome: 'exhausted',
      window: '7d',
      resets_at: 1_900_000_000_000,
      observed_at_ms: expect.any(Number),
    },
  ])
})

test('a quota code with a model-scoped window reports nothing', () => {
  const reports = captureReports()
  reportVaultRouting('session', receipt, {
    status: 429,
    headers: new Headers({ 'retry-after': 'Fri, 01 Jan 2027 00:00:00 GMT' }),
    limit: { window: 'api_error' },
    body: {
      error: {
        type: 'api_error',
        code: 'insufficient_quota',
        window: 'model-budget',
      },
    },
  })
  expect(reports).toEqual([])
})

test('a quota code with a 7d window accepts an HTTP-date Retry-After', () => {
  const reports = captureReports()
  reportVaultRouting('session', receipt, {
    status: 429,
    headers: new Headers({ 'retry-after': 'Fri, 01 Jan 2027 00:00:00 GMT' }),
    limit: { window: 'api_error' },
    body: { error: { code: 'insufficient_quota', window: '7d' } },
  })
  expect(reports).toEqual([
    {
      account_id: 'account-b',
      credential_id: 'credential-b',
      outcome: 'exhausted',
      window: '7d',
      resets_at: 1_798_761_600_000,
      observed_at_ms: expect.any(Number),
    },
  ])
})

test.each([
  { status: 429, limit: { window: 'rate_limit_exceeded' } },
  { status: 429, limit: { window: 'turn_rate_limit_exceeded' } },
  { status: 429, limit: { window: 'rate_limit' } },
  { status: 401, limit: { window: 'usage_limit_reached' } },
  { status: 500, limit: { window: 'usage_limit_reached' } },
  { status: 200, failed: true },
])(
  '$status with $limit does not report a served or exhausted outcome',
  (response) => {
    const reports = captureReports()
    reportVaultRouting('session', receipt, {
      ...response,
      headers: new Headers({
        'x-codex-primary-used-percent': '100',
        'retry-after': '10',
      }),
    })
    expect(reports).toEqual([])
  },
)

test('exhaustion without an explicit reset never borrows the cached reset', () => {
  const reports = captureReports()
  reportVaultRouting('session', receipt, {
    status: 429,
    headers: new Headers(),
    limit: { window: 'usage_limit_reached' },
    body: { error: { rate_limit_reached_type: 'primary' } },
    quota: {
      limits: [
        {
          scope: 'all',
          label: 'primary',
          kind: 'reading',
          usedPercent: 100,
          windowMinutes: 300,
          checkedAt: Date.now(),
          resetsAt: '2099-01-01T00:00:00Z',
        },
      ],
    },
  })
  expect(reports).toEqual([
    {
      account_id: 'account-b',
      credential_id: 'credential-b',
      outcome: 'exhausted',
      window: '5h',
      observed_at_ms: expect.any(Number),
    },
  ])
})
