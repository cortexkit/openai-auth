// After a confirmed limit, routing may ask the turn to wait while Thalamus
// spends a saved reset. The wait runs inside OpenCode 2's retry hook.
import { afterEach, expect, mock, test } from 'bun:test'
import { VAULT_MODE_REFUSALS } from '@cortexkit/openai-auth-core/internal'
import { SIGN_IN_REQUIRED_MESSAGE } from '../v2/adapter'
import { scope } from './fixtures/opencode2-host'
import {
  placementRequest,
  quotaMap,
  restoreRoutingAccessor,
} from './fixtures/opencode2-routing'

afterEach(restoreRoutingAccessor)

const start = Date.UTC(2026, 6, 16)
const DECLINED = 'Thalamus routing declined this request, so it was not sent.'
const UPPER_LIMIT_MS = 600_000
const saved = {
  refused: {
    code: 'concurrency_full',
    reason: 'saved_reset',
    resets_at_ms: start + 6_000,
  },
}
type Ask = {
  mode?: string
  request_id: string
  waits_for_capacity?: boolean
  candidates: { accounts: { account_id: string }[] }
}

/** A turn on account b, whose replies can be refused with a proved limit. */
async function limitedTurn(
  answers: readonly unknown[],
  options: Parameters<typeof placementRequest>[1] = {},
) {
  const ends: unknown[] = []
  const warn = mock((_message: string) => {})
  const env = await placementRequest(
    [{ account_id: 'account-b' }, ...answers],
    {
      mode: 'ordered',
      now: () => start,
      log: { debug() {}, warn },
      report: (payload) => {
        if (payload.kind === 'wait') ends.push(payload.outcome ?? payload.phase)
      },
      extraTimerDelays: [UPPER_LIMIT_MS],
      ...options,
    },
  )
  const session = env.request.sessionID
  env.openai.beginTurn(session)
  return {
    ...env,
    warn,
    ends,
    asks: () =>
      env.accountFor.mock.calls
        .map(([ask]) => ask as Ask)
        .filter((ask) => ask.mode === 'continue'),
    /** Refuses the latest send, then lets the host ask whether to retry. */
    async refuse() {
      const request = env.providerFetch.mock.calls.at(-1)?.[0]
      if (!request) throw new Error('nothing was sent')
      const body = {
        error: {
          code: 'usage_limit_reached',
          window: '5h',
          resets_in_seconds: 1800,
        },
      }
      await env.host.fire('http.response', {
        ...scope(session),
        request,
        response: Response.json(body, { status: 429 }),
      })
      const { decision } = await env.host.fire('retry', {
        ...scope(session),
        attempt: 2,
        decision: { retry: true, delay: 1234 },
        error: { type: 'api', message: JSON.stringify(body), status: 429 },
      })
      return decision as { retry: boolean; delay?: number }
    },
    /** Lets `count` waits for routing pass, one after the other. */
    async pass(count: number) {
      for (let done = 0; done < count; done++) {
        await until(() => this.sleeps().length > done)
        this.sleeps()[done]!.wake()
      }
    },
    sleeps: () => env.waits.filter((wait) => wait.delay === 6_000),
  }
}

async function until(done: () => boolean) {
  while (!done()) await Bun.sleep(1)
}

/** Every account carries a limit mark that ends long after the wait. */
const marked = {
  activity: { get: () => undefined, forget() {} },
  bindings: () => [],
  accountKey: () => undefined,
  marks: () =>
    new Map([
      ['vault:a', start + 1_800_000],
      ['vault:b', start + 1_800_000],
    ]),
  owner: () => undefined,
  forRequest: async () => undefined,
  forget() {},
} as unknown as NonNullable<Parameters<typeof placementRequest>[1]>['limits']

test('the used-up account serves again once routing names it, despite its limit mark', async () => {
  const env = await limitedTurn([saved, saved, { account_id: 'account-b' }], {
    limits: marked,
  })
  try {
    expect(await env.send()).toBe('Bearer vault:b-token')
    // The person allows no same-account wait; this wait does not depend on it.
    env.storage.routing = { mode: 'ordered', maxSameAccountWait: 0 }
    const decision = env.refuse()
    await env.pass(2)
    expect(await decision).toEqual({ retry: true, delay: 0 })
    expect(env.providerFetch).toHaveBeenCalledTimes(1)
    expect(await env.send()).toBe('Bearer vault:b-token')
    const asks = env.asks()
    expect(asks).toHaveLength(3)
    for (const ask of asks) {
      expect(ask.request_id).toBe(asks[0]!.request_id)
      expect(ask.waits_for_capacity).toBe(true)
      expect(ask.candidates.accounts).toHaveLength(2)
    }
    expect(env.ends).toEqual(['start', 'resumed', 'start', 'resumed'])
  } finally {
    await env.dispose()
  }
})

test('an account this turn already tried is offered and used again', async () => {
  const env = await limitedTurn(
    [{ account_id: 'account-a' }, saved, { account_id: 'account-b' }],
    { limits: marked },
  )
  try {
    expect(await env.send()).toBe('Bearer vault:b-token')
    expect(await env.refuse()).toEqual({ retry: true, delay: 0 })
    expect(await env.send()).toBe('Bearer vault:a-token')
    const decision = env.refuse()
    await env.pass(1)
    expect(await decision).toEqual({ retry: true, delay: 0 })
    expect(await env.send()).toBe('Bearer vault:b-token')
    expect(env.openai.activeAccount(env.request.sessionID)).toBe('vault:b')
  } finally {
    await env.dispose()
  }
})

test.each([
  ['routing gives up', { code: 'account_limit_exhausted' }, DECLINED],
  [
    'the account needs a sign-in',
    { code: 'account_selection_refused', routing_code: 'auth_required' },
    SIGN_IN_REQUIRED_MESSAGE,
  ],
] as const)(
  'when %s after the wait, the turn ends once with its text',
  async (_case, refused, text) => {
    const env = await limitedTurn([saved, { refused }])
    try {
      await env.send()
      const decision = env.refuse()
      await env.pass(1)
      expect((await decision).retry).toBe(false)
      expect(env.warn.mock.calls).toEqual([[text]])
      expect(env.asks()).toHaveLength(2)
      expect(env.providerFetch).toHaveBeenCalledTimes(1)
    } finally {
      await env.dispose()
    }
  },
)

test('the whole wait has an upper limit, which refuses the turn', async () => {
  const env = await limitedTurn([saved, saved])
  try {
    await env.send()
    const decision = env.refuse()
    await until(() => env.sleeps().length === 1)
    env.waits
      .filter((wait) => wait.delay === UPPER_LIMIT_MS)
      .at(-1)
      ?.wake()
    expect((await decision).retry).toBe(false)
    expect(env.warn.mock.calls).toEqual([[DECLINED]])
    expect(env.ends).toEqual(['start', 'abandoned'])
  } finally {
    await env.dispose()
  }
})

test.each([
  ['an interruption', 'cancelled'],
  ['a new prompt', 'abandoned'],
  ['a deleted session', 'abandoned'],
  ['shutdown', 'abandoned'],
] as const)(
  '%s ends the wait at once and sends nothing',
  async (event, outcome) => {
    const env = await limitedTurn([saved, { account_id: 'account-b' }])
    const session = env.request.sessionID
    try {
      await env.send()
      const decision = env.refuse()
      await until(() => env.sleeps().length === 1)
      if (event === 'an interruption') env.openai.interruptSession(session)
      else if (event === 'a new prompt') env.openai.beginTurn(session)
      else if (event === 'a deleted session') env.openai.forgetSession(session)
      else env.openai.dispose()
      expect((await decision).retry).toBe(false)
      // A late timer must not bring the question back.
      env.sleeps()[0]!.wake()
      await Bun.sleep(5)
      expect(env.asks()).toHaveLength(1)
      expect(env.ends).toEqual(['start', outcome])
      expect(env.warn).not.toHaveBeenCalled()
      expect(env.providerFetch).toHaveBeenCalledTimes(1)
    } finally {
      await env.dispose()
    }
  },
)

test.each(['arrives', 'stays away'] as const)(
  'below the minimum, the named account waits for its new reading, which %s',
  async (reading) => {
    const env = await limitedTurn([saved, { account_id: 'account-b' }])
    try {
      await env.send()
      env.storage.killswitch = {
        enabled: true,
        schema: 'floors-v1',
        defaults: { primary: 25, secondary: 0 },
      }
      env.routes[1]!.quota = quotaMap(100, start - 1_000)
      env.requestReading.mockImplementation(async () => {
        // Nothing may be sent on the old reading.
        expect(env.providerFetch).toHaveBeenCalledTimes(1)
        if (reading === 'arrives') env.routes[1]!.quota = quotaMap(0, start + 1)
      })
      const decision = env.refuse()
      await env.pass(1)
      if (reading === 'stays away') {
        await until(() => env.waits.some((wait) => wait.delay === 5_000))
        await until(() => env.requestReading.mock.calls.length > 0)
        env.waits.find((wait) => wait.delay === 5_000)?.wake()
        expect((await decision).retry).toBe(false)
        expect(env.warn.mock.calls).toEqual([
          [VAULT_MODE_REFUSALS['vault-refused']],
        ])
        expect(env.ends.slice(2)).toEqual(['start', 'abandoned'])
        return
      }
      expect(await decision).toEqual({ retry: true, delay: 0 })
      expect(await env.send()).toBe('Bearer vault:b-token')
      expect(env.requestReading.mock.calls).toEqual([['vault:b']])
    } finally {
      await env.dispose()
    }
  },
)

test('a login replaced during the wait is offered under its new credential', async () => {
  const env = await limitedTurn([
    saved,
    { account_id: 'account-a', credential_id: 'renewed' },
  ])
  try {
    await env.send()
    const decision = env.refuse()
    await until(() => env.sleeps().length === 1)
    env.routes[0]!.credentialId = 'renewed'
    await env.pass(1)
    expect(await decision).toEqual({ retry: true, delay: 0 })
    expect(await env.send()).toBe('Bearer vault:a-token')
  } finally {
    await env.dispose()
  }
})
