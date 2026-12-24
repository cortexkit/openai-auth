// A certificate the host program doesn't trust ends every request this plugin
// sends itself with one finished text, and never counts against an account.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PoolOperationError } from '@cortexkit/common-auth/store'
import {
  type AccountPaths,
  FallbackAccountManager,
  loadAccounts,
  mutateAccounts,
} from '../accounts'
import { isTransientQuotaError, isTransientRefreshError } from '../backoff'
import {
  CertificateError,
  certificateErrorOf,
  certificateTextIn,
  setCertificateProgram,
} from '../certificates'
import {
  menuLogin,
  quotaCheckFailureText,
  type ResetCreditsDeps,
  resetCreditsSection,
} from '../commands'
import { redactStrings } from '../logger'
import {
  beginAccountLogin,
  beginDeviceAuth,
  completeDeviceAuth,
  exchangeCodeForTokens,
} from '../oauth'
import { nextPoolRefreshBackoff } from '../pool-source-state'
import { codexRefreshFn, whamUsageFn } from '../provider'
import { QuotaManager } from '../quota-manager'
import {
  consumeResetCredit,
  listResetCredits,
  type RunResetCreditDeps,
  runResetCreditRedemption,
} from '../reset-credits'
import {
  redactCredentialError,
  redactCredentialText,
} from '../util/credential-redaction'
import {
  bunCertificateError,
  CERTIFICATE_CODE,
  CERTIFICATE_ERRORS,
  certificateText,
  connectionReset,
  failingFetch,
} from './fixtures/certificate-errors'
import { LOCALHOST_CERTIFICATE } from './fixtures/tls-certificates'

const TEXT = certificateText('OpenCode')
const silent = { debug() {}, warn() {} }
const errorOf = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error as Error,
  )

let dir: string
let paths: AccountPaths
let originalFetch: typeof fetch

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'core-certificates-'))
  paths = {
    configPath: join(dir, 'openai-auth.json'),
    statePath: join(dir, 'state.json'),
  }
  originalFetch = globalThis.fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  setCertificateProgram('OpenCode')
  rmSync(dir, { recursive: true, force: true })
})

/** Every request this package sends, given the fetch it goes out with. */
const SENDS: Array<[string, (fetchImpl: typeof fetch) => Promise<unknown>]> = [
  [
    'token refresh',
    (fetchImpl) =>
      codexRefreshFn({ refreshToken: 'refresh', fetchImpl, now: Date.now }),
  ],
  [
    'usage check',
    (fetchImpl) =>
      whamUsageFn({
        accessToken: 'token',
        fetchImpl,
        now: Date.now,
        logger: silent,
      }),
  ],
  [
    'code exchange of the browser sign-in',
    (fetchImpl) => {
      globalThis.fetch = fetchImpl
      return exchangeCodeForTokens('code', 'http://localhost', {
        verifier: 'v',
        challenge: 'c',
      })
    },
  ],
  [
    'start of the device sign-in',
    (fetchImpl) => {
      globalThis.fetch = fetchImpl
      return beginDeviceAuth('1.0.0')
    },
  ],
  [
    'poll of the device sign-in',
    (fetchImpl) => {
      globalThis.fetch = fetchImpl
      return completeDeviceAuth(
        { device_auth_id: 'd', user_code: 'u', interval: '1' },
        '1.0.0',
      )
    },
  ],
  ['reset credit list', (fetchImpl) => listResetCredits(fetchImpl, 'token')],
  [
    'reset credit redemption',
    (fetchImpl) =>
      consumeResetCredit(fetchImpl, 'token', undefined, 'credit', 'request'),
  ],
]

describe('requests of the shared package', () => {
  for (const [name, send] of SENDS)
    for (const [runtime, fail] of CERTIFICATE_ERRORS)
      test(`${name}: ${runtime}'s certificate error becomes the finished text, after one send`, async () => {
        const { impl, calls } = failingFetch(fail)
        const error = await errorOf(send(impl))
        expect(error).toBeInstanceOf(CertificateError)
        expect(error?.message).toBe(TEXT)
        expect((error as CertificateError).code).toBe(CERTIFICATE_CODE)
        expect(calls).toHaveLength(1)
      })

  for (const [name, send] of SENDS.slice(0, 5))
    test(`${name}: a broken connection stays the error it was`, async () => {
      const reset = connectionReset()
      expect(await errorOf(send(failingFetch(() => reset).impl))).toBe(reset)
    })

  test('the exchange after an approved device sign-in ends with the text, too', async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      if (calls++ === 0)
        return Response.json({ authorization_code: 'a', code_verifier: 'v' })
      throw bunCertificateError()
    }) as unknown as typeof fetch
    const error = await errorOf(
      completeDeviceAuth(
        { device_auth_id: 'd', user_code: 'u', interval: '1' },
        '1.0.0',
      ),
    )
    expect(error?.message).toBe(TEXT)
    expect(calls).toBe(2)
  })

  test('a real server with a self-made certificate gives the text', async () => {
    let requests = 0
    const server = createServer(LOCALHOST_CERTIFICATE, (_request, response) => {
      requests++
      response.end('{}')
    })
    server.on('tlsClientError', () => {})
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    const { port } = server.address() as { port: number }
    try {
      const error = await errorOf(
        codexRefreshFn({
          refreshToken: 'refresh',
          fetchImpl: ((_input: unknown, init?: RequestInit) =>
            fetch(`https://localhost:${port}/`, init)) as typeof fetch,
          now: Date.now,
        }),
      )
      expect(error?.message).toBe(
        TEXT.replace(CERTIFICATE_CODE, 'DEPTH_ZERO_SELF_SIGNED_CERT'),
      )
      expect(requests).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('the text', () => {
  test('names the program that has to be restarted', () => {
    setCertificateProgram('Pi')
    expect(certificateErrorOf(bunCertificateError())?.message).toBe(
      certificateText('Pi'),
    )
  })

  test('passes the redaction of errors, messages and log lines unchanged', () => {
    for (const [, fail] of CERTIFICATE_ERRORS) {
      const safe = redactCredentialError(fail(), 'account-token')
      expect(safe).toBeInstanceOf(CertificateError)
      expect(redactCredentialError(safe, 'account-token')).toBe(safe)
      expect(redactCredentialText(safe.message, 'account-token')).toBe(TEXT)
      expect(redactStrings(safe.message)).toBe(TEXT)
    }
    expect(redactCredentialError(connectionReset()).message).toBe(
      'read ECONNRESET',
    )
    const unverified = new Error('fetch failed', { cause: connectionReset() })
    expect(redactCredentialError(unverified).message).toBe('fetch failed')
  })

  test('is found behind the store error that hides it', () => {
    const wrapped = new PoolOperationError({
      operation: 'refresh',
      phase: 'before-first-write',
      retryable: true,
      kind: 'provider',
      message: 'the provider refresh failed',
      cause: certificateErrorOf(bunCertificateError()),
    })
    expect(certificateErrorOf(wrapped)?.message).toBe(TEXT)
    expect(certificateTextIn(`Error: ${TEXT}`)).toBe(TEXT)
    expect(certificateTextIn('fetch failed')).toBeUndefined()
  })

  test('is read without running code of the error', () => {
    let ran = 0
    const hostile = {
      get code() {
        ran++
        return CERTIFICATE_CODE
      },
      get cause() {
        ran++
        return undefined
      },
    }
    redactCredentialError(hostile)
    redactCredentialError(
      new Proxy(new Error('x'), {
        get() {
          ran++
          return undefined
        },
      }),
    )
    expect(ran).toBe(0)
  })
})

describe('no account is blamed', () => {
  test('a certificate failure is not a passing fault, a broken connection still is', () => {
    for (const [, fail] of CERTIFICATE_ERRORS) {
      expect(isTransientRefreshError(fail())).toBe(false)
      expect(isTransientQuotaError(fail())).toBe(false)
    }
    for (const error of [connectionReset(), new Error('fetch failed')]) {
      expect(isTransientRefreshError(error)).toBe(true)
      expect(isTransientQuotaError(error)).toBe(true)
    }
    expect(
      nextPoolRefreshBackoff('refresh', connectionReset(), 0, undefined)
        .nextRetryAt,
    ).toBe(5 * 60_000)
  })

  async function manager(fail: () => unknown) {
    writeFileSync(
      paths.configPath,
      JSON.stringify({
        version: 1,
        main: { type: 'opencode', provider: 'openai' },
        accounts: [
          {
            id: 'work',
            type: 'oauth',
            enabled: true,
            access: 'work-token',
            refresh: 'work-refresh',
            expires: Date.now() - 1_000,
          },
        ],
      }),
    )
    const { impl, calls } = failingFetch(fail)
    const accounts = new FallbackAccountManager({
      paths,
      fetchImpl: impl,
      refreshFn: codexRefreshFn,
    })
    const stored = async () => {
      const row = (await loadAccounts(paths))?.accounts[0]
      return row?.type === 'oauth' ? row.lastRefreshError : undefined
    }
    return { accounts, calls, stored }
  }

  for (const [runtime, fail] of CERTIFICATE_ERRORS)
    test(`${runtime}: a failed refresh is not stored on a legacy account, and the next one runs`, async () => {
      const { accounts, calls, stored } = await manager(fail)
      await accounts.refreshDueAccounts()
      expect(await accounts.getUsableFallbackAccounts()).toEqual([])
      expect(calls).toHaveLength(2)
      expect(await stored()).toBeUndefined()
      expect(accounts.certificateFailure()?.message).toBe(TEXT)
    })

  test('a refresh that waits for another process gets the text, too, and stores nothing', async () => {
    const second = await manager(bunCertificateError)
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const slow = new FallbackAccountManager({
      paths,
      refreshFn: async () => {
        started.resolve()
        await gate.promise
        throw certificateErrorOf(bunCertificateError())
      },
    })
    const other = errorOf(slow.refreshDueAccounts())
    await started.promise
    const waiting = second.accounts.getUsableFallbackAccounts()
    await Bun.sleep(150)
    expect(second.calls).toHaveLength(0)
    gate.resolve()
    await other
    expect(await waiting).toEqual([])
    expect(second.calls).toHaveLength(1)
    expect(second.accounts.certificateFailure()?.message).toBe(TEXT)
    expect(await second.stored()).toBeUndefined()
  })

  test('a broken connection is stored on a legacy account as before', async () => {
    const { accounts, calls, stored } = await manager(connectionReset)
    await accounts.refreshDueAccounts()
    expect(await accounts.getUsableFallbackAccounts()).toEqual([])
    expect(calls).toHaveLength(1)
    expect((await stored())?.message).toBe('read ECONNRESET')
    expect(accounts.certificateFailure()).toBeUndefined()
  })

  test('a failed usage check delays no later one', async () => {
    const quota = (fail: () => unknown) =>
      new QuotaManager({
        storage: null,
        configPath: paths.configPath,
        fetchImpl: failingFetch(fail).impl,
        fetchQuotaFn: (input) => whamUsageFn({ ...input, logger: silent }),
      })
    const refused = quota(bunCertificateError)
    expect((await errorOf(refused.refreshMain('token')))?.message).toBe(TEXT)
    expect(refused.isBackedOff()).toBe(false)
    await errorOf(refused.refreshFallback('work', 'token'))
    expect(refused.isFallbackBackedOff('work', 'token')).toBe(false)

    const dropped = quota(connectionReset)
    await errorOf(dropped.refreshMain('token'))
    expect(dropped.isBackedOff()).toBe(true)
  })
})

describe('reset credits', () => {
  const now = Date.parse('2026-07-17T12:00:00.000Z')
  const credits = {
    credits: [
      {
        id: 'credit-1',
        status: 'available',
        expires_at: '2026-08-01T00:00:00.000Z',
        reset_type: 'codex_rate_limits',
        is_supported_by_plan: true,
      },
    ],
    available_count: 1,
  }

  beforeEach(() => {
    writeFileSync(
      paths.configPath,
      JSON.stringify({
        version: 1,
        main: { type: 'opencode', provider: 'openai' },
        accounts: [],
      }),
    )
  })

  /** Deps whose listing works and whose redemption fails. */
  function deps(fail: () => unknown): RunResetCreditDeps & { sent: number } {
    const result = {
      ...paths,
      sent: 0,
      mutateAccountsFn: mutateAccounts,
      loadAccountsFn: loadAccounts,
      now: () => now,
      randomUUID: () => 'request-1',
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (!String(input).endsWith('/consume')) return Response.json(credits)
        result.sent++
        throw fail()
      }) as typeof fetch,
      resolveTarget: async (accountKey: string) => ({
        accountKey,
        label: accountKey,
        accessToken: 'token',
        chatgptAccountId: 'account',
      }),
      fetchUsage: async () => ({
        primary: { usedPercent: 100, remainingPercent: 0, checkedAt: now },
      }),
      hasActiveRateLimitMark: () => false,
    }
    return result
  }
  const input = (retry = false) => ({
    accountKey: 'main',
    expectedChatgptAccountId: 'account',
    retry,
  })
  const saved = async () => (await loadAccounts(paths))?.reset?.main

  for (const [runtime, fail] of CERTIFICATE_ERRORS)
    test(`${runtime}: a new redemption that was never sent leaves nothing open`, async () => {
      const attempt = deps(fail)
      const error = await errorOf(runResetCreditRedemption(attempt, input()))
      expect(error?.message).toBe(TEXT)
      expect(attempt.sent).toBe(1)
      expect((await saved())?.inFlight).toBeUndefined()
      expect((await saved())?.lastOutcome).toBeUndefined()
    })

  test('a redemption with an unknown outcome stays exactly as it was', async () => {
    const inFlight = {
      redeemRequestId: 'earlier',
      creditId: 'credit-1',
      startedAt: now - 60_000,
      chatgptAccountId: 'account',
      unknownAnswers: 1,
    }
    await mutateAccounts((current) => {
      current.reset = { main: { inFlight } }
      return current
    }, paths)
    for (const retry of [true, false]) {
      const error = await errorOf(
        runResetCreditRedemption(deps(bunCertificateError), input(retry)),
      )
      expect(error?.message).toBe(TEXT)
      expect(await saved()).toEqual({ inFlight })
    }
  })

  test('a broken connection still has an unknown outcome', async () => {
    const result = await runResetCreditRedemption(
      deps(connectionReset),
      input(),
    )
    expect(result.outcome.kind).toBe('ambiguous')
    expect((await saved())?.inFlight).toMatchObject({
      redeemRequestId: 'request-1',
      unknownAnswers: 1,
    })
  })

  test('the menu says that nothing was sent, and why', async () => {
    const attempt = deps(bunCertificateError)
    attempt.fetchImpl = failingFetch(bunCertificateError).impl
    const section = resetCreditsSection({
      ...paths,
      now: attempt.now,
      randomUUID: attempt.randomUUID,
      fetchImpl: attempt.fetchImpl,
      loadAccounts,
      mutateAccounts,
      resolveResetTarget: attempt.resolveTarget,
      refreshResetTargetQuota: async (account) => ({ account, ok: true }),
      quotaManager: {
        isRateLimited: () => false,
        getMain: () => null,
        getFallback: () => null,
      },
      accountKeys: async () => ['main'],
    } satisfies ResetCreditsDeps)
    const built = await section.build({ notify() {} } as never)
    const actions = built.items?.[0]?.actions ?? []
    for (const id of ['preview', 'spend']) {
      const action = actions.find((candidate) => candidate.id === id)
      const result = await action?.run({} as never)
      expect(result).toMatchObject({ ok: false })
      expect((result as { text: string }).text).toContain(TEXT)
    }
  })
})

describe('the /openai menu', () => {
  test('shows the text when a sign-in cannot start', async () => {
    globalThis.fetch = failingFetch(bunCertificateError).impl
    const login = menuLogin({
      begin: (options) => beginAccountLogin({ ...options, version: '1.0.0' }),
    })
    const error = await errorOf(
      Promise.resolve(login.run({ headless: true }, {} as never)),
    )
    // The menu shows the message of a CommandError only.
    expect(error?.name).toBe('CommandError')
    expect(error?.message).toBe(TEXT)
  })

  test('shows the text when a sign-in fails later', async () => {
    const login = menuLogin({
      begin: async () => ({
        url: 'https://example.test',
        instructions: '',
        completion: Promise.reject(certificateErrorOf(bunCertificateError())),
      }),
    })
    const outcome = await login.run({}, {} as never)
    if (outcome.status !== 'pending') throw new Error('expected a late login')
    const error = await errorOf(outcome.completion)
    expect(error?.name).toBe('CommandError')
    expect(error?.message).toBe(TEXT)
  })

  test('shows the text once for a check of several accounts', () => {
    certificateErrorOf(bunCertificateError())
    expect(
      quotaCheckFailureText(
        [
          { account: 'main', error: TEXT },
          { account: 'work', error: TEXT },
          { account: 'home', error: 'status 500' },
        ],
        ({ account }) => `${account}: fetch failed — check again to retry`,
      ),
    ).toBe(`${TEXT}\nhome: fetch failed — check again to retry`)
  })
})
