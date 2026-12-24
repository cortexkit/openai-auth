// On a network whose certificate authority OpenCode doesn't trust, each request
// the plugin sends or prepares ends with the certificate text: no resend, no
// other account, no mark on the account, and no advice to sign in again.

import { afterEach, beforeEach, describe, expect } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import {
  codexRefreshFn,
  loadAccounts,
  redactCredentialError,
} from '@cortexkit/openai-auth-core/internal'
import {
  CERTIFICATE_ERRORS,
  certificateText,
  connectionReset,
  failingFetch,
} from '../../../core/src/tests/fixtures/certificate-errors'
import { createAuthMethods } from '../auth/methods'
import { createOpenCodeMenu, type OpenCodeMenuContext } from '../commands'
import { PoolAccountSource } from '../core/pool-account-source'
import { CodexAuthPlugin } from '../index'
import { drainSidebarWrites } from '../sidebar-state'
import { createOpenAIAdapter } from '../v2/adapter'
import { SessionPins } from '../v2/pins'
import {
  createPoolQuotaPull,
  createPoolResetDeps,
  ResetCreditCounts,
} from '../v2/reset-credits'
import { installPoolHooks } from '../v2/setup'
import { createWebSocketFetch } from '../ws-pool'
import {
  loadHostPolicy,
  type Normalized,
} from './fixtures/opencode1-error-policy'
import {
  fakeOpenCode2Host,
  scope as hostScope,
} from './fixtures/opencode2-host'
import {
  installWire,
  mockPluginInput,
  type PoolRowSeed,
  quotaMap,
  seedPool,
  usageBody,
  type Wire,
} from './fixtures/pool-install'
import { createRequestTestScope } from './request-test-scope'
import { restoreEnv } from './setup-env'

const scope = createRequestTestScope()
const test = scope.it
const TEXT = certificateText('OpenCode')
const URL_RESPONSES = 'https://api.openai.com/v1/responses'
const PATH_ENV = [
  'OPENCODE_OPENAI_AUTH_FILE',
  'OPENCODE_OPENAI_AUTH_STATE_FILE',
  'OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE',
  'OPENCODE_CONFIG_DIR',
] as const

let dir: string
let paths: { configPath: string; statePath: string }
let wire: Wire
let originalFetch: typeof fetch
let cleanups: Array<() => unknown>

beforeEach(() => {
  scope.capturePluginWork()
  dir = mkdtempSync(join(tmpdir(), 'oc-certificates-'))
  paths = {
    configPath: join(dir, 'openai-auth.json'),
    statePath: join(dir, 'state.json'),
  }
  process.env.OPENCODE_OPENAI_AUTH_FILE = paths.configPath
  process.env.OPENCODE_OPENAI_AUTH_STATE_FILE = paths.statePath
  process.env.OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE = join(
    dir,
    'sidebar.json',
  )
  process.env.OPENCODE_CONFIG_DIR = dir
  originalFetch = globalThis.fetch
  wire = installWire()
  cleanups = []
})

afterEach(async () => {
  await scope.teardown(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    globalThis.fetch = originalFetch
    await drainSidebarWrites()
    for (const name of PATH_ENV) restoreEnv(name)
    rmSync(dir, { recursive: true, force: true })
  })
})

const errorOf = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error as Error,
  )

/** Lets requests whose address contains `part` fail until it is cleared. */
function breakRequests(parts: string[], fail: () => unknown) {
  const network = globalThis.fetch
  const broken = { parts, fail, calls: [] as string[] }
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const part = broken.parts.find((value) => String(input).includes(value))
    if (part) {
      broken.calls.push(part)
      throw broken.fail()
    }
    return network(input, init)
  }) as typeof fetch
  return broken
}

const pool = (rows: PoolRowSeed[]) =>
  seedPool({ configFile: paths.configPath, stateFile: paths.statePath }, rows)

function legacy(second: { expires: number }) {
  writeFileSync(
    paths.configPath,
    JSON.stringify({
      version: 1,
      main: { type: 'opencode', provider: 'openai' },
      routing: { mode: 'main-first' },
      refresh: { refreshBeforeExpiryMinutes: 5 },
      accounts: [
        {
          id: 'second',
          type: 'oauth',
          enabled: true,
          access: 'second-token',
          refresh: 'second-refresh',
          accountId: 'chatgpt-second',
          ...second,
        },
      ],
    }),
  )
}

/** Loads the OpenCode 1 plugin; `slot` is OpenCode's own login, a placeholder by default. */
async function load(slot?: Record<string, unknown>) {
  const hooks = await CodexAuthPlugin(mockPluginInput(), {
    experimentalWebSockets: false,
  })
  cleanups.push(() => hooks.dispose?.())
  const loaded = (await hooks.auth?.loader?.(
    (async () => slot ?? PLACEHOLDER_SLOT) as never,
    { models: {} } as never,
  )) as { fetch: typeof fetch }
  return () =>
    scope.wrap(loaded.fetch)(URL_RESPONSES, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'session-id': 's1' },
      body: JSON.stringify({ model: 'gpt-5.5', input: [] }),
    })
}
const PLACEHOLDER_SLOT = {
  type: 'oauth',
  access: '',
  refresh: 'common-auth-placeholder:v1:openai',
  expires: 0,
}
const HEALTHY = [
  { id: 'main', quota: quotaMap(10) },
  { id: 'second', quota: quotaMap(10) },
]
const EXPIRED = Date.now() - 60_000
const LATER = Date.now() + 24 * 3_600_000

describe('OpenCode 1 model requests', () => {
  for (const [runtime, fail] of CERTIFICATE_ERRORS) {
    for (const kind of ['pool', 'legacy'] as const)
      test(`${kind}, ${runtime}: one send, the text, and the account serves again afterwards`, async () => {
        if (kind === 'pool') pool(HEALTHY)
        else legacy({ expires: LATER })
        const send = await load(
          kind === 'pool'
            ? undefined
            : {
                type: 'oauth',
                access: 'main-token',
                refresh: 'main-refresh',
                expires: LATER,
              },
        )
        const broken = breakRequests(['/responses'], fail)
        expect((await errorOf(send()))?.message).toBe(TEXT)
        expect(broken.calls).toEqual(['/responses'])

        broken.parts = []
        expect((await send()).status).toBe(200)
        expect(wire.sends).toEqual(['Bearer main-token'])
      })
  }

  test('a broken connection keeps its own error', async () => {
    pool(HEALTHY)
    const send = await load()
    const broken = breakRequests(['/responses'], connectionReset)
    const error = await errorOf(send())
    expect(error?.message).toBe('read ECONNRESET')
    expect((error as { code?: string }).code).toBe('ECONNRESET')
    expect(broken.calls).toHaveLength(1)
  })

  test("OpenCode 1's own policy does not send the request again", () => {
    const { retryable } = loadHostPolicy()
    const unknown = (message: string) =>
      ({ name: 'UnknownError', data: { message } }) as Normalized
    expect(retryable(unknown('fetch failed'), 'openai')).toBeDefined()
    expect(retryable(unknown(TEXT), 'openai')).toBeUndefined()
  })

  test('the HTTP request after a failed WebSocket carries the text', async () => {
    for (const [, fail] of CERTIFICATE_ERRORS) {
      const { impl, calls } = failingFetch(fail)
      const send = createWebSocketFetch({ httpFetch: impl })
      try {
        const error = await errorOf(
          send(URL_RESPONSES, {
            method: 'POST',
            headers: { 'x-codex-title': '1' },
            body: JSON.stringify({ model: 'gpt-5.5', stream: true, input: [] }),
          }),
        )
        expect(redactCredentialError(error, 'main-token').message).toBe(TEXT)
        expect(calls).toHaveLength(1)
      } finally {
        send.close()
      }
    }
  })
})

describe('OpenCode 1 token refresh before a request', () => {
  for (const [runtime, fail] of CERTIFICATE_ERRORS)
    test(`pool, ${runtime}: a healthy account serves; without one the text is shown, and nothing is backed off`, async () => {
      pool([
        { id: 'main', quota: quotaMap(10), expires: EXPIRED },
        { id: 'second', quota: quotaMap(10) },
      ])
      const send = await load()
      const broken = breakRequests(['/oauth/token'], fail)
      expect((await send()).status).toBe(200)
      expect(wire.sends).toEqual(['Bearer second-token'])

      const stored = JSON.parse(readFileSync(paths.statePath, 'utf8'))
      stored.accounts.second.expires = EXPIRED
      writeFileSync(paths.statePath, JSON.stringify(stored))
      expect((await errorOf(send()))?.message).toBe(TEXT)
      const attempts = broken.calls.length
      expect((await errorOf(send()))?.message).toBe(TEXT)
      expect(broken.calls.length).toBeGreaterThan(attempts)
      expect(wire.sends).toHaveLength(1)

      broken.parts = []
      expect((await send()).status).toBe(200)
      expect(wire.sends[1]).toBe('Bearer refreshed-main-refresh')
    })

  test('pool: a broken connection keeps the old answer and the retry delay', async () => {
    pool([{ id: 'main', quota: quotaMap(10), expires: EXPIRED }])
    const send = await load()
    const broken = breakRequests(['/oauth/token'], connectionReset)
    const response = await send()
    expect(response.status).toBe(401)
    expect(await response.text()).toContain('no usable account credential')
    const attempts = broken.calls.length
    await send()
    expect(broken.calls).toHaveLength(attempts)
  })

  describe('legacy', () => {
    const slot = {
      type: 'oauth',
      access: 'main-token',
      refresh: 'main-refresh',
      expires: EXPIRED,
    }

    test('another account serves', async () => {
      legacy({ expires: LATER })
      const send = await load(slot)
      breakRequests(['/oauth/token'], CERTIFICATE_ERRORS[1][1])
      expect((await send()).status).toBe(200)
      expect(wire.sends).toEqual(['Bearer second-token'])
    })

    for (const [runtime, fail] of CERTIFICATE_ERRORS)
      test(`${runtime}: without another account the text is shown, and no login error is stored`, async () => {
        legacy({ expires: EXPIRED })
        // The plugin refreshes the other account in the background as it starts.
        const broken = breakRequests(['/oauth/token'], fail)
        const send = await load(slot)
        expect((await errorOf(send()))?.message).toBe(TEXT)
        const attempts = broken.calls.length
        expect((await errorOf(send()))?.message).toBe(TEXT)
        expect(broken.calls.length).toBeGreaterThan(attempts)
        expect(wire.sends).toEqual([])
        const storage = await loadAccounts(paths)
        expect(storage?.refresh?.mainLastRefreshError).toBeUndefined()
        expect(storage?.accounts).toHaveLength(1)
        expect(JSON.stringify(storage)).not.toContain('RefreshError')
      })
  })
})

test('an account whose first usage check failed shows the text, not a wait', async () => {
  pool([{ id: 'main' }])
  const broken = breakRequests(['/wham/usage'], CERTIFICATE_ERRORS[0][1])
  const send = await load()
  expect((await errorOf(send()))?.message).toBe(TEXT)
  expect(wire.sends).toEqual([])
  expect(broken.calls.length).toBeGreaterThan(0)
})

test('the device sign-in hands the text to OpenCode 1', async () => {
  const [method] = createAuthMethods({
    client: mockPluginInput().client,
    getPaths: () => paths,
  }).filter(({ label }) => label.toLowerCase().includes('headless'))
  let calls = 0
  globalThis.fetch = (async () => {
    if (calls++ === 0)
      return Response.json({
        device_auth_id: 'd',
        user_code: 'u',
        interval: '1',
      })
    throw CERTIFICATE_ERRORS[1][1]()
  }) as unknown as typeof fetch
  const flow = (await (
    method as { authorize(input?: unknown): Promise<unknown> }
  ).authorize()) as { callback(): Promise<unknown> }
  expect((await errorOf(flow.callback()))?.message).toBe(TEXT)
  expect(calls).toBe(2)
})

describe('OpenCode 2', () => {
  function source(fail: { current: (() => unknown) | undefined }) {
    const network = (async (input: RequestInfo | URL) => {
      if (fail.current) throw fail.current()
      return String(input).includes('/oauth/token')
        ? Response.json({
            access_token: 'fresh-token',
            refresh_token: 'fresh-refresh',
            expires_in: 3_600,
          })
        : new Response(usageBody(10))
    }) as typeof fetch
    const accounts = new PoolAccountSource({
      paths: () => paths,
      refreshProvider: ({ refresh }) =>
        codexRefreshFn({
          refreshToken: refresh,
          fetchImpl: network,
          now: Date.now,
        }),
      pullQuota: createPoolQuotaPull({
        fetchImpl: network,
        now: Date.now,
        counts: new ResetCreditCounts(),
        logger: { debug() {}, warn() {} },
      }),
    })
    cleanups.push(async () => {
      await accounts.settled()
      await accounts.dispose()
    })
    return accounts
  }

  async function host(accounts: PoolAccountSource) {
    const openai = createOpenAIAdapter({
      source: accounts,
      storage: () => loadAccounts(paths),
      pins: new SessionPins(),
    })
    cleanups.push(() => openai.dispose())
    const fake = fakeOpenCode2Host()
    const installed = await installPoolHooks(fake.ctx, openai.adapter, {
      warn() {},
      info() {},
    })
    cleanups.push(() => installed.dispose())
    openai.attach(installed)
    const request = async () => {
      const draft = await fake.fire('http.request', {
        ...hostScope(),
        request: new Request('https://codex.test/responses', {
          headers: { authorization: `Bearer ${placeholderSecret('openai')}` },
        }),
      })
      return draft.request.headers.get('authorization')
    }
    return { fake, request }
  }

  for (const [runtime, fail] of CERTIFICATE_ERRORS)
    for (const [name, row] of [
      ['token refresh', { quota: quotaMap(10), expires: EXPIRED }],
      ['first usage check', {}],
    ] as const)
      test(`${runtime}: a failed ${name} refuses the request with the text, and the host does not retry it`, async () => {
        pool([{ id: 'main', ...row }])
        const failure: { current: (() => unknown) | undefined } = {
          current: fail,
        }
        const { fake, request } = await host(source(failure))
        expect((await errorOf(request()))?.message).toBe(TEXT)
        const draft = {
          ...hostScope(),
          error: { type: 'unknown', message: TEXT },
          attempt: 1,
          decision: { retry: true, delay: 1_000 },
        }
        await fake.fire('retry', draft)
        expect(draft.decision as unknown).toEqual({ retry: false })
      })

  test('a healthy account serves while another cannot refresh, and the refresh is tried again', async () => {
    pool([
      { id: 'main', quota: quotaMap(10), expires: EXPIRED },
      { id: 'second', quota: quotaMap(10) },
    ])
    const failure: { current: (() => unknown) | undefined } = {
      current: CERTIFICATE_ERRORS[0][1],
    }
    const { request } = await host(source(failure))
    expect(await request()).toBe('Bearer second-token')
    failure.current = undefined
    expect(await request()).toBe('Bearer fresh-token')
  })

  test('a reset credit is refused with the text, not with a sign-in problem', async () => {
    pool([{ id: 'main', quota: quotaMap(10), expires: EXPIRED }])
    const accounts = source({ current: CERTIFICATE_ERRORS[1][1] })
    const deps = createPoolResetDeps({
      source: accounts,
      storage: () => loadAccounts(paths),
      counts: new ResetCreditCounts(),
      now: Date.now,
      rateLimitMarks: () => new Map(),
    })
    expect((await errorOf(deps.resolveResetTarget('main')))?.message).toBe(TEXT)
  })

  describe('the quota check in /openai', () => {
    async function check(account: string, fail: () => unknown) {
      pool([
        { id: 'main', quota: quotaMap(10) },
        { id: 'second', quota: quotaMap(10), expires: EXPIRED },
      ])
      const accounts = source({ current: fail })
      await accounts.load()
      const menu = createOpenCodeMenu({
        accountStoragePath: paths.configPath,
        accountStatePath: paths.statePath,
        configPath: paths.configPath,
        packageVersion: '1.0.0',
        loadAccounts,
        store: () => accounts.poolStore(),
        migration: async () => ({ migrated: true }),
        refreshAllQuota: async () =>
          (await accounts.pollRows(await loadAccounts(paths))).map((row) => ({
            ...row,
            account: row.id,
          })),
        quotaCheckFailure: (id) => accounts.certificateFailure('check', id),
      } as OpenCodeMenuContext)
      const { menu: view } = await menu.open({ notify() {} })
      const section = view.sections.find(({ id }) => id === 'quota')
      const action =
        account === '*'
          ? section?.actions?.[0]
          : section?.items.find(({ id }) => id === account)?.actions?.[0]
      return menu.apply(
        {
          command: 'openai',
          sectionId: 'quota',
          ...(account === '*' ? {} : { itemId: account }),
          actionId: action?.id ?? 'check',
          values: { account: '*' },
        },
        { notify() {} },
      )
    }

    for (const [runtime, fail] of CERTIFICATE_ERRORS)
      test(`${runtime}: shows the text once, for one account and for all`, async () => {
        for (const account of ['*', 'main'])
          expect(await check(account, fail)).toMatchObject({
            ok: false,
            code: 'quota-check-failed',
            text: TEXT,
          })
      })

    test('a broken connection keeps its lines', async () => {
      expect((await check('*', connectionReset)).text).toBe(
        'main: fetch failed — check again to retry\nsecond: fetch failed — check again to retry',
      )
    })
  })
})
