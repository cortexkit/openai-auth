// The OpenCode 2 entry (`./server`) on a fake host: the hooks recipe from
// `@cortexkit/common-auth/opencode2` wired to openai-auth's pool. Each test
// runs the real setup over real pool files and drives the hooks the way
// OpenCode 2 fires them.

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'
import {
  isPlaceholderCredential,
  OpenCode2AuthError,
  placeholderSecret,
} from '@cortexkit/common-auth/opencode2'
import { OpenAiVault, vaultPaths } from '@cortexkit/openai-auth-core/internal'
import type { Credential } from '@opencode/plugin'
import { PoolAccountSource } from '../core/pool-account-source'
import { POOL_PLACEHOLDER } from '../core/pool-migration'
import {
  createOpenAIAdapter,
  inspectCodexEvent,
  NO_ACCOUNT_REFUSAL,
  quotaFromCodexHeaders,
} from '../v2/adapter'
import { codexRequestURL } from '../v2/endpoint'
import { opencode1HostSlot } from '../v2/host-slot'
import { applyCodexModelRules, type EditableModel } from '../v2/models'
import { SessionPins } from '../v2/pins'
import { acquireSessionAccounts, SessionAccounts } from '../v2/session-accounts'
import { type OpenAIAuthV2Options, setupOpenAIAuth } from '../v2/setup'
import { acquireSessionPins } from '../v2/shared-pins'
import {
  type FakeModel,
  fakeOpenCode2Host,
  type PoolFiles,
  type PoolSeedRow,
  poolFiles,
  quotaMap,
  type RequestKind,
  type RoutingModeSeed,
  scope,
  seedPool,
} from './fixtures/opencode2-host'

const PLACEHOLDER = placeholderSecret('openai')
const LOGIN_REQUIRED_MESSAGE =
  'This setup has no OpenAI login in its account store. Sign in for this setup with opencode auth login, or point OPENCODE_OPENAI_AUTH_FILE and OPENCODE_OPENAI_AUTH_STATE_FILE at the store that holds the login.'
const offline: typeof fetch = Object.assign(
  async () => {
    throw new Error('offline in tests')
  },
  { preconnect: () => {} },
) as typeof fetch

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Host = ReturnType<typeof fakeOpenCode2Host>

async function start(
  files: PoolFiles,
  options: Partial<OpenAIAuthV2Options> & {
    activeCredential?: Credential.Value
  } = {},
): Promise<{ host: Host; stop: () => Promise<void> }> {
  const { activeCredential, ...rest } = options
  const host = fakeOpenCode2Host(activeCredential ? { activeCredential } : {})
  const cleanup = await setupOpenAIAuth(host.ctx, {
    paths: files.paths,
    sidebarStateFile: join(files.dir, 'sidebar.json'),
    slot: opencode1HostSlot(join(files.dir, 'auth.json')),
    fence: async () => ({ open: true }),
    heartbeat: false,
    fetch: offline,
    ...rest,
  })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await cleanup?.()
  }
  // Cleanup runs in reverse: drain the host before removing its account files.
  cleanups.push(() => rmSync(files.dir, { recursive: true, force: true }))
  cleanups.push(stop)
  return { host, stop }
}

async function startPool(
  mode: RoutingModeSeed,
  rows: PoolSeedRow[],
  options: Partial<OpenAIAuthV2Options> = {},
) {
  const files = poolFiles()
  seedPool(files, mode, rows)
  return { files, ...(await start(files, options)) }
}

describe('OpenCode 2 separate account store', () => {
  it('a real slot login behind a closed version fence keeps the generic refusal', async () => {
    const files = poolFiles()
    writeFileSync(
      files.configPath,
      JSON.stringify({
        version: 1,
        main: { type: 'opencode', provider: 'openai' },
        accounts: [],
      }),
    )
    writeFileSync(
      join(files.dir, 'auth.json'),
      JSON.stringify({
        openai: {
          type: 'oauth',
          access: 'real-slot-access',
          refresh: 'real-slot-refresh',
          expires: Date.now() + 3600_000,
        },
      }),
    )
    const before = readFileSync(files.configPath, 'utf8')
    const { host, stop } = await start(files, {
      activeCredential: {
        type: 'oauth',
        methodID: 'chatgpt-browser',
        access: PLACEHOLDER,
        refresh: PLACEHOLDER,
        expires: 0,
      } as unknown as Credential.Value,
      fence: async () => ({
        open: false,
        blockers: [{ pid: 123, version: '0.11.0', detail: 'older heartbeat' }],
      }),
    })
    for (const request of [() => httpRequest(host), () => wsHandshake(host)]) {
      const error = await request().then(
        () => undefined,
        (reason: unknown) => reason,
      )
      expect(error).toBeInstanceOf(OpenCode2AuthError)
      expect((error as OpenCode2AuthError).kind).toBe('no-account')
      expect((error as OpenCode2AuthError).message).toBe(
        'openai primary request refused (no-account)',
      )
      expect((error as OpenCode2AuthError).message).not.toBe(
        LOGIN_REQUIRED_MESSAGE,
      )
    }
    await stop()
    expect(readFileSync(files.configPath, 'utf8')).toBe(before)
  })

  it('main-first still serves another pool row when main is missing', async () => {
    const files = poolFiles()
    seedPool(files, 'main-first', [{ id: 'fb' }])
    writeFileSync(
      join(files.dir, 'auth.json'),
      JSON.stringify({ openai: POOL_PLACEHOLDER }),
    )
    const { host } = await start(files)
    const request = await httpRequest(host)
    expect(request.headers.get('authorization')).toBe('Bearer fb-token')
  })

  for (const migrated of [false, true]) {
    it(`refuses an empty ${migrated ? 'wrongly migrated' : 'unmigrated'} store with a shared placeholder`, async () => {
      const files = poolFiles()
      seedPool(files, 'main-first', [])
      if (!migrated) {
        writeFileSync(
          files.configPath,
          JSON.stringify({
            version: 1,
            main: { type: 'opencode', provider: 'openai' },
            accounts: [],
          }),
        )
      }
      writeFileSync(
        join(files.dir, 'auth.json'),
        JSON.stringify({ openai: POOL_PLACEHOLDER }),
      )
      const before = readFileSync(files.configPath, 'utf8')
      const { host, stop } = await start(files, {
        activeCredential: {
          type: 'oauth',
          methodID: 'chatgpt-browser',
          access: PLACEHOLDER,
          refresh: PLACEHOLDER,
          expires: 0,
        } as unknown as Credential.Value,
      })
      await expect(httpRequest(host)).rejects.toThrow(LOGIN_REQUIRED_MESSAGE)
      await expect(wsHandshake(host)).rejects.toThrow(LOGIN_REQUIRED_MESSAGE)
      await stop()
      expect(readFileSync(files.configPath, 'utf8')).toBe(before)
    })
  }
})

async function poolRequestHeaders(
  host: Host,
  sessionID = 'ses_1',
  kind: RequestKind = 'primary',
) {
  const draft = {
    ...scope(sessionID, kind),
    headers: {
      Authorization: `Bearer ${PLACEHOLDER}`,
      'chatgpt-account-id': 'acct-HOST',
    } as Record<string, string>,
  }
  await host.fire('model.request', draft)
  const request = await httpRequest(host, sessionID, kind)
  return Object.fromEntries(request.headers)
}

async function httpRequest(
  host: Host,
  sessionID = 'ses_1',
  kind: RequestKind = 'primary',
) {
  const draft = {
    ...scope(sessionID, kind),
    request: new Request('http://codex.test/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
      body: '{}',
    }),
  }
  await host.fire('http.request', draft)
  return draft.request
}

async function httpResponse(
  host: Host,
  request: Request,
  response: Response,
  sessionID = 'ses_1',
  kind: RequestKind = 'primary',
) {
  const draft = { ...scope(sessionID, kind), request, response }
  await host.fire('http.response', draft)
  return draft.response
}

async function wsHandshake(host: Host, sessionID = 'ses_1') {
  const draft = {
    ...scope(sessionID),
    url: 'ws://codex.test/v1/responses',
    headers: { authorization: `Bearer ${PLACEHOLDER}` } as Record<
      string,
      string
    >,
  }
  await host.fire('experimental.ws.handshake', draft)
  return draft.headers
}

async function wsReceive(host: Host, frame: unknown, sessionID = 'ses_1') {
  await host.fire('experimental.ws.receive', {
    ...scope(sessionID),
    frame: JSON.stringify(frame),
  })
}

async function retry(
  host: Host,
  error: { type: string; message: string; status?: number },
  decision: { retry: boolean; delay?: number } = { retry: false },
  sessionID = 'ses_1',
) {
  const draft = {
    sessionID,
    model: { providerID: 'openai', id: 'gpt-5.5' },
    attempt: 1,
    error,
    decision,
  }
  await host.fire('retry', draft)
  return draft.decision
}

const bearer = (headers: Record<string, string>) =>
  Object.entries(headers).find(
    ([name]) => name.toLowerCase() === 'authorization',
  )?.[1]

describe('OpenCode 2 entry: the chosen row on the wire', () => {
  it('carries the chosen row bearer and chatgpt-account-id on both transports, never the placeholder', async () => {
    const { host } = await startPool('main-first', [
      { id: 'main' },
      { id: 'fb' },
    ])
    const headers = await poolRequestHeaders(host)
    expect(bearer(headers)).toBe('Bearer main-token')
    expect(headers['chatgpt-account-id']).toBe('chatgpt-main')

    const request = await httpRequest(host)
    expect(request.headers.get('authorization')).toBe('Bearer main-token')
    expect(request.headers.get('chatgpt-account-id')).toBe('chatgpt-main')

    const handshake = await wsHandshake(host)
    expect(bearer(handshake)).toBe('Bearer main-token')
    expect(handshake['chatgpt-account-id']).toBe('chatgpt-main')
    for (const value of [
      ...Object.values(headers),
      ...request.headers.values(),
      ...Object.values(handshake),
    ])
      expect(value).not.toContain(PLACEHOLDER)
  })

  it('keeps a sticky session on its row and sends its title request there too', async () => {
    const { host, files } = await startPool('sticky-balanced', [
      { id: 'a', usedPercent: 10 },
      { id: 'b', usedPercent: 90 },
    ])
    expect(bearer(await poolRequestHeaders(host, 'ses_1'))).toBe(
      'Bearer a-token',
    )
    // Row b now has far more room: a new session goes there, but ses_1 keeps
    // its pin on a while a can serve, and its title follows it.
    seedPool(files, 'sticky-balanced', [
      { id: 'a', usedPercent: 80 },
      { id: 'b', usedPercent: 5 },
    ])
    expect(bearer(await poolRequestHeaders(host, 'ses_2'))).toBe(
      'Bearer b-token',
    )
    expect(bearer(await poolRequestHeaders(host, 'ses_1'))).toBe(
      'Bearer a-token',
    )
    expect(bearer(await poolRequestHeaders(host, 'ses_1', 'title'))).toBe(
      'Bearer a-token',
    )
    expect(bearer(await poolRequestHeaders(host, 'ses_2', 'title'))).toBe(
      'Bearer b-token',
    )
  })
})

describe('OpenCode 2 shared session pins', () => {
  it('starts fresh session account and send histories without touching the old release', async () => {
    const files = poolFiles()
    const stateKey = Symbol.for(
      '@cortexkit/openai-auth/opencode2-session-accounts',
    )
    const sendsKey = Symbol.for(
      '@cortexkit/openai-auth/opencode2-primary-sends',
    )
    const globals = globalThis as typeof globalThis & Record<symbol, unknown>
    const savedState = globals[stateKey] as
      | Map<string, SessionAccounts>
      | undefined
    const savedSends = globals[sendsKey] as
      | WeakMap<SessionAccounts, SessionAccounts>
      | undefined
    const oldState = savedState ?? new Map<string, SessionAccounts>()
    const oldSends =
      savedSends ?? new WeakMap<SessionAccounts, SessionAccounts>()
    const store = JSON.stringify([
      resolve(files.configPath),
      resolve(files.statePath),
    ])
    const oldAccounts = new SessionAccounts()
    const oldHistory = new SessionAccounts()
    oldAccounts.record('ses', 'old-selection')
    oldHistory.record('ses', 'old-send')
    oldState.set(store, oldAccounts)
    oldSends.set(oldAccounts, oldHistory)
    globals[stateKey] = oldState
    globals[sendsKey] = oldSends
    try {
      const url = `${new URL('../v2/session-accounts.ts', import.meta.url).href}?legacy-reload`
      const current: typeof import('../v2/session-accounts') = await import(url)
      const accounts = current.acquireSessionAccounts(files)
      expect(accounts).not.toBe(oldAccounts)
      expect(accounts.activeAccount('ses')).toBeUndefined()
      expect(
        current.observeSessionSend(oldAccounts, 'ses', 'new', false),
      ).toBeUndefined()
      expect(
        current.observeSessionSend(accounts, 'ses', 'new', true),
      ).toBeUndefined()
      expect(current.observeSessionSend(accounts, 'ses', 'other', false)).toBe(
        'new',
      )
      expect(oldState.get(store)?.activeAccount('ses')).toBe('old-selection')
      expect(oldSends.get(oldAccounts)?.activeAccount('ses')).toBe('old-send')
    } finally {
      oldState.delete(store)
      oldSends.delete(oldAccounts)
      if (!savedState) delete globals[stateKey]
      if (!savedSends) delete globals[sendsKey]
      rmSync(files.dir, { recursive: true, force: true })
    }
  })

  it('gives each account store its own pin ledger and session-account registry, one of each per store', () => {
    const files = poolFiles()
    const other = poolFiles()
    const relativeFiles = {
      configPath: relative(process.cwd(), files.configPath),
      statePath: relative(process.cwd(), files.statePath),
    }
    const ledger = acquireSessionPins(files)
    expect(acquireSessionPins(relativeFiles)).toBe(ledger)
    expect(acquireSessionPins(other)).not.toBe(ledger)
    const registry = acquireSessionAccounts(files)
    expect(acquireSessionAccounts(relativeFiles)).toBe(registry)
    expect(acquireSessionAccounts(other)).not.toBe(registry)
    expect(
      acquireSessionPins({
        configPath: files.configPath,
        statePath: other.statePath,
      }),
    ).not.toBe(ledger)
  })

  const rows = [
    { id: 'a', usedPercent: 10 },
    { id: 'b', usedPercent: 10 },
  ]

  it('two locations spread cold sessions across equal rows', async () => {
    const files = poolFiles()
    seedPool(files, 'sticky-balanced', rows)
    const one = await start(files)
    const two = await start(files)
    const first = bearer(await poolRequestHeaders(one.host, 'ses_1'))
    const second = bearer(await poolRequestHeaders(two.host, 'ses_2'))
    expect(first).toBe('Bearer a-token')
    expect(second).toBe('Bearer b-token')
  })

  it('relative and absolute paths to the same store share pins', async () => {
    const files = poolFiles()
    seedPool(files, 'sticky-balanced', rows)
    const one = await start(files)
    const two = await start(files, {
      paths: () => ({
        configPath: relative(process.cwd(), files.configPath),
        statePath: relative(process.cwd(), files.statePath),
      }),
    })
    expect(bearer(await poolRequestHeaders(one.host, 'ses_1'))).toBe(
      'Bearer a-token',
    )
    expect(bearer(await poolRequestHeaders(two.host, 'ses_2'))).toBe(
      'Bearer b-token',
    )
  })

  for (const different of ['configPath', 'statePath', 'both'] as const) {
    it(`does not share pins across stores differing in ${different}`, async () => {
      const files = poolFiles()
      const other = poolFiles()
      seedPool(files, 'sticky-balanced', rows)
      seedPool(other, 'sticky-balanced', rows)
      const one = await start(files)
      const two = await start(other, {
        paths: () => ({
          configPath:
            different === 'statePath' ? files.configPath : other.configPath,
          statePath:
            different === 'configPath' ? files.statePath : other.statePath,
        }),
      })
      expect(bearer(await poolRequestHeaders(one.host, 'ses_1'))).toBe(
        'Bearer a-token',
      )
      expect(bearer(await poolRequestHeaders(two.host, 'ses_2'))).toBe(
        'Bearer a-token',
      )
    })
  }

  it('keeps a pin after its location and then every location disposes', async () => {
    const files = poolFiles()
    seedPool(files, 'sticky-balanced', [
      { id: 'a', usedPercent: 10 },
      { id: 'b', usedPercent: 90 },
    ])
    const one = await start(files)
    const two = await start(files)
    expect(bearer(await poolRequestHeaders(one.host, 'ses_live'))).toBe(
      'Bearer a-token',
    )
    await one.stop()
    seedPool(files, 'sticky-balanced', [
      { id: 'a', usedPercent: 80 },
      { id: 'b', usedPercent: 5 },
    ])
    expect(bearer(await poolRequestHeaders(two.host, 'ses_live'))).toBe(
      'Bearer a-token',
    )
    await two.stop()
    const three = await start(files)
    expect(bearer(await poolRequestHeaders(three.host, 'ses_new'))).toBe(
      'Bearer b-token',
    )
    expect(bearer(await poolRequestHeaders(three.host, 'ses_live'))).toBe(
      'Bearer a-token',
    )
  })

  it('session deletion in one location forgets the pin in every location', async () => {
    const files = poolFiles()
    seedPool(files, 'sticky-balanced', [
      { id: 'a', usedPercent: 10 },
      { id: 'b', usedPercent: 90 },
    ])
    const one = await start(files)
    const two = await start(files)
    expect(bearer(await poolRequestHeaders(one.host, 'ses_deleted'))).toBe(
      'Bearer a-token',
    )
    expect(bearer(await poolRequestHeaders(two.host, 'ses_deleted'))).toBe(
      'Bearer a-token',
    )
    seedPool(files, 'sticky-balanced', [
      { id: 'a', usedPercent: 80 },
      { id: 'b', usedPercent: 5 },
    ])
    await one.host.publish('session.deleted', { sessionID: 'ses_deleted' })
    expect(bearer(await poolRequestHeaders(two.host, 'ses_deleted'))).toBe(
      'Bearer b-token',
    )
    expect(bearer(await poolRequestHeaders(one.host, 'ses_deleted'))).toBe(
      'Bearer b-token',
    )
  })
})

describe('OpenCode 2 session-account registry', () => {
  const ordered = [{ id: 'main' }, { id: 'fb' }]

  it('remembers each session account until the cap, then evicts the least recently recorded', () => {
    const accounts = new SessionAccounts(2)
    accounts.record('ses_1', 'a')
    accounts.record('ses_2', 'b')
    // Recording again makes ses_1 the most recent; reading does not count.
    accounts.record('ses_1', 'c')
    expect(accounts.activeAccount('ses_2')).toBe('b')
    accounts.record('ses_3', 'd')
    expect(accounts.activeAccount('ses_2')).toBeUndefined()
    expect(accounts.activeAccount('ses_1')).toBe('c')
    expect(accounts.activeAccount('ses_3')).toBe('d')
    expect(accounts.size).toBe(2)
    accounts.forget('ses_1')
    expect(accounts.activeAccount('ses_1')).toBeUndefined()
    expect(accounts.size).toBe(1)
  })

  it("adapters sharing a registry read one another's choices and deletions through activeAccount", async () => {
    const row = {
      id: 'main',
      type: 'oauth',
      enabled: true,
      candidate: true,
      hasEntry: true,
      needsFirstReading: false,
      credentialEpoch: 1,
      identity: 'chatgpt-main',
      credential: {
        type: 'oauth',
        access: 'main-token',
        refresh: 'main-refresh',
        expires: Date.now() + 3_600_000,
      },
      quota: quotaMap(10),
    }
    const view = { active: true, rows: [row] }
    const source = {
      current: async () => view,
      peek: () => view,
      prepareTokens: async () => {},
      usableToken: () => 'main-token',
      rateLimitMarks: () => new Map(),
      refreshBackoffFor: () => new Map(),
      requestReading: () => {},
    } as never
    const registry = new SessionAccounts()
    const adapter = () =>
      createOpenAIAdapter({
        source,
        storage: async () => null,
        pins: new SessionPins(),
        sessionAccounts: registry,
      })
    const one = adapter()
    const two = adapter()
    expect(
      await one.adapter.chooseAccount({
        ...scope('ses_1'),
        providerID: 'openai',
        modelID: 'gpt-5.5',
      } as never),
    ).toBe('main')
    expect(two.activeAccount('ses_1')).toBe('main')
    expect(registry.activeAccount('ses_1')).toBe('main')
    two.forgetSession('ses_1')
    expect(one.activeAccount('ses_1')).toBeUndefined()
  })

  for (const mode of [
    'ordered',
    'main-first',
    'fallback-first',
    'sticky-balanced',
  ] as const) {
    it(`records every agent-loop choice in ${mode} mode`, async () => {
      const { host, files } = await startPool(mode, ordered)
      const chosen = bearer(await poolRequestHeaders(host, 'ses_1'))
      expect(chosen).toMatch(/^Bearer (main|fb)-token$/)
      expect(acquireSessionAccounts(files).activeAccount('ses_1')).toBe(
        chosen?.replace(/^Bearer (.*)-token$/, '$1'),
      )
      // A title request follows the session's account; it records nothing.
      await poolRequestHeaders(host, 'ses_title_only', 'title')
      expect(
        acquireSessionAccounts(files).activeAccount('ses_title_only'),
      ).toBeUndefined()
    })
  }

  it("every location's title request follows the account another location recorded", async () => {
    const files = poolFiles()
    seedPool(files, 'main-first', ordered)
    const one = await start(files)
    const two = await start(files)
    expect(bearer(await poolRequestHeaders(one.host, 'ses_1'))).toBe(
      'Bearer main-token',
    )
    // Fallback first now puts fb at the head of the order; the title still
    // follows main, the account the session's agent loop is on.
    seedPool(files, 'fallback-first', ordered)
    expect(bearer(await poolRequestHeaders(two.host, 'ses_1', 'title'))).toBe(
      'Bearer main-token',
    )
    expect(bearer(await poolRequestHeaders(two.host, 'ses_2', 'title'))).toBe(
      'Bearer fb-token',
    )
  })

  it("still resolves a session's account after its location reloads", async () => {
    const files = poolFiles()
    seedPool(files, 'main-first', ordered)
    const one = await start(files)
    expect(bearer(await poolRequestHeaders(one.host, 'ses_1'))).toBe(
      'Bearer main-token',
    )
    await one.stop()
    seedPool(files, 'fallback-first', ordered)
    const reloaded = await start(files)
    expect(acquireSessionAccounts(files).activeAccount('ses_1')).toBe('main')
    expect(
      bearer(await poolRequestHeaders(reloaded.host, 'ses_1', 'compaction')),
    ).toBe('Bearer main-token')
  })

  it('a session deleted in one location loses its account in every location', async () => {
    const files = poolFiles()
    seedPool(files, 'main-first', ordered)
    const one = await start(files)
    const two = await start(files)
    expect(bearer(await poolRequestHeaders(one.host, 'ses_deleted'))).toBe(
      'Bearer main-token',
    )
    seedPool(files, 'fallback-first', ordered)
    await one.host.publish('session.deleted', { sessionID: 'ses_deleted' })
    expect(
      acquireSessionAccounts(files).activeAccount('ses_deleted'),
    ).toBeUndefined()
    expect(
      bearer(await poolRequestHeaders(two.host, 'ses_deleted', 'title')),
    ).toBe('Bearer fb-token')
  })
})

describe('OpenCode 2 entry: refusals', () => {
  it('moves an HTTP usage-limit refusal before output to the other row', async () => {
    const { host } = await startPool('main-first', [
      { id: 'main' },
      { id: 'fb' },
    ])
    await poolRequestHeaders(host)
    const request = await httpRequest(host)
    expect(request.headers.get('authorization')).toBe('Bearer main-token')
    await httpResponse(
      host,
      request,
      Response.json(
        { error: { type: 'usage_limit_reached', resets_in_seconds: 600 } },
        { status: 429 },
      ),
    )
    const decision = await retry(host, {
      type: 'api',
      message: 'usage limit',
      status: 429,
    })
    expect(decision).toEqual({ retry: true, delay: 0 })
    expect(bearer(await poolRequestHeaders(host))).toBe('Bearer fb-token')
    // The refused row stays marked: a new session goes to fb as well.
    expect(bearer(await poolRequestHeaders(host, 'ses_2'))).toBe(
      'Bearer fb-token',
    )
  })

  it('moves a WebSocket rate-limit refusal before output, and never retries one after output', async () => {
    const { host } = await startPool('sticky-balanced', [
      { id: 'a', usedPercent: 10 },
      { id: 'b', usedPercent: 50 },
    ])
    expect(bearer(await poolRequestHeaders(host))).toBe('Bearer a-token')
    await wsHandshake(host)
    await wsReceive(host, { type: 'response.created', response: {} })
    await wsReceive(host, {
      type: 'response.failed',
      response: { failed: { rate_limit_reached_type: 'primary' } },
    })
    expect(
      await retry(host, { type: 'stream', message: 'rate limit' }),
    ).toEqual({ retry: true, delay: 0 })
    expect(bearer(await poolRequestHeaders(host))).toBe('Bearer b-token')
    await wsHandshake(host)
    await wsReceive(host, { type: 'response.output_text.delta', delta: 'hi' })
    await wsReceive(host, {
      type: 'response.failed',
      response: { failed: { rate_limit_reached_type: 'primary' } },
    })
    expect(
      await retry(
        host,
        { type: 'stream', message: 'rate limit' },
        {
          retry: true,
        },
      ),
    ).toEqual({ retry: false })
  })
})

describe('OpenCode 2 entry: quota', () => {
  it('records HTTP header and WebSocket frame quota on the row that served', async () => {
    const { host, files, stop } = await startPool('main-first', [
      { id: 'main', usedPercent: 10 },
      { id: 'fb', usedPercent: 10 },
    ])
    await poolRequestHeaders(host, 'ses_1')
    const request = await httpRequest(host, 'ses_1')
    await httpResponse(
      host,
      request,
      new Response('', {
        headers: {
          'x-codex-primary-used-percent': '37',
          'x-codex-primary-window-minutes': '300',
        },
      }),
    )
    // A second session goes to fb once main is refused.
    await poolRequestHeaders(host, 'ses_2')
    await wsHandshake(host, 'ses_2')
    await wsReceive(
      host,
      { type: 'error', status: 429, error: { type: 'usage_limit_reached' } },
      'ses_2',
    )
    await retry(host, { type: 'x', message: 'x' }, { retry: false }, 'ses_2')
    expect(bearer(await poolRequestHeaders(host, 'ses_2'))).toBe(
      'Bearer fb-token',
    )
    await wsHandshake(host, 'ses_2')
    await wsReceive(
      host,
      {
        type: 'codex.rate_limits',
        rate_limits: {
          primary: { used_percent: 64, window_minutes: 300 },
          secondary: null,
        },
      },
      'ses_2',
    )
    await stop()
    const rows = files.readConfig().commonAuthPool.rows
    const used = (id: string) =>
      rows[id]?.quota?.limits?.find((limit) => limit.usedPercent !== undefined)
        ?.usedPercent
    expect(used('main')).toBe(37)
    expect(used('fb')).toBe(64)
  })
})

describe('OpenCode 2 entry: logins', () => {
  it('cleanup joins a running adoption before releasing its source', async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const drained = Promise.withResolvers<void>()
    const realSettled = PoolAccountSource.prototype.settled
    const settled = spyOn(
      PoolAccountSource.prototype,
      'settled',
    ).mockImplementation(async function (this: PoolAccountSource) {
      await realSettled.call(this)
      drained.resolve()
    })
    let stopping: Promise<void> | undefined
    try {
      const { stop } = await startPool('main-first', [{ id: 'main' }], {
        fence: async () => {
          entered.resolve()
          await resume.promise
          return { open: true }
        },
      })
      await entered.promise
      let returned = false
      stopping = stop().then(() => {
        returned = true
      })
      await drained.promise
      // Let cleanup's ready promises finish while the version fence stays blocked.
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(returned).toBe(false)
      resume.resolve()
      await stopping
      expect(returned).toBe(true)
    } finally {
      resume.resolve()
      await stopping
      settled.mockRestore()
    }
  })

  it('setup releases its vault lease when loading the source throws', async () => {
    const files = poolFiles()
    const close = spyOn(OpenAiVault.prototype, 'close')
    const load = spyOn(
      PoolAccountSource.prototype,
      'load',
    ).mockRejectedValueOnce(new Error('source load failed'))
    try {
      await expect(
        start(files, {
          vault: { stateDir: join(files.dir, 'vault'), pollIntervalMs: 0 },
        }),
      ).rejects.toThrow('source load failed')
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      load.mockRestore()
      close.mockRestore()
      rmSync(files.dir, { recursive: true, force: true })
    }
  })
  const login = (accountId: string, token = `${accountId}-new`) =>
    (async () => ({
      url: 'https://auth.test/authorize',
      instructions: 'sign in',
      completion: Promise.resolve({
        id: accountId,
        type: 'oauth' as const,
        access: `${token}-access`,
        refresh: `${token}-refresh`,
        expires: Date.now() + 3600_000,
        enabled: true,
        addedAt: Date.now(),
        lastUsed: Date.now(),
        accountId,
      }),
    })) as OpenAIAuthV2Options['beginLogin']

  async function signIn(host: Host, methodID = 'openai-auth-pool-browser') {
    const method = host.methods.find(
      (entry) =>
        entry.integrationID === 'openai' && entry.method.id === methodID,
    )
    if (!method) throw new Error(`no ${methodID} method registered`)
    const authorization = await method.authorize({})
    expect(authorization.mode).toBe('auto')
    return (await authorization.callback) as Credential.OAuth
  }

  it('a migrated pool refuses an ordinary login completed after enrollment without changing pool bytes', async () => {
    const files = poolFiles()
    seedPool(files, 'main-first', [{ id: 'main' }])
    const stateDir = join(files.dir, 'vault')
    mkdirSync(stateDir, { mode: 0o700 })
    const pending =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<OpenAIAuthV2Options['beginLogin']>>>
      >()
    const started = Promise.withResolvers<void>()
    const { host } = await start(files, {
      vault: { stateDir, pollIntervalMs: 0 },
      beginLogin: () => {
        started.resolve()
        return pending.promise
      },
    })
    const before = [files.configPath, files.statePath].map((path) =>
      readFileSync(path),
    )
    const method = host.methods.find(
      (entry) => entry.method.id === 'openai-auth-pool-browser',
    )!
    const authorization = method.authorize({})
    await started.promise
    writeFileSync(
      vaultPaths(stateDir, 'opencode').tokenPath,
      JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
      { mode: 0o600 },
    )
    pending.resolve(await login('chatgpt-new')!({} as never))
    await expect((await authorization).callback).rejects.toThrow(
      'connected to the credential vault',
    )
    expect(
      [files.configPath, files.statePath].map((path) => readFileSync(path)),
    ).toEqual(before)
  })

  it('an enrolled migrated host refuses ordinary authorization before OAuth starts', async () => {
    const files = poolFiles()
    seedPool(files, 'main-first', [{ id: 'main' }])
    const stateDir = join(files.dir, 'vault')
    mkdirSync(stateDir, { mode: 0o700 })
    writeFileSync(
      vaultPaths(stateDir, 'opencode').tokenPath,
      JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
      { mode: 0o600 },
    )
    let logins = 0
    const { host } = await start(files, {
      vault: { stateDir, pollIntervalMs: 0 },
      beginLogin: async () => {
        logins++
        throw new Error('local OAuth started')
      },
    })
    const before = [files.configPath, files.statePath].map((path) =>
      readFileSync(path),
    )
    await expect(signIn(host)).rejects.toThrow(
      'connected to the credential vault',
    )
    expect(logins).toBe(0)
    expect(
      [files.configPath, files.statePath].map((path) => readFileSync(path)),
    ).toEqual(before)
  })

  it('registers distinct pool and vault login methods and labels on integration openai', async () => {
    const { host } = await startPool('main-first', [{ id: 'main' }])
    expect(
      host.methods.map((entry) => [entry.integrationID, entry.method.id]),
    ).toEqual([
      ['openai', 'openai-auth-pool-browser'],
      ['openai', 'openai-auth-pool-headless'],
      ['openai', 'openai-auth-vault'],
    ])
    expect(host.methods.map((entry) => entry.method.label)).toEqual([
      'ChatGPT (openai-auth pool, browser)',
      'ChatGPT (openai-auth pool, headless)',
      'ChatGPT accounts in the vault',
    ])
  })

  it('writes a new account into the pool and leaves the host a placeholder', async () => {
    const { host, files } = await startPool('main-first', [{ id: 'main' }], {
      beginLogin: login('chatgpt-new'),
    })
    const credential = await signIn(host, 'openai-auth-pool-headless')
    expect(isPlaceholderCredential(credential, 'openai')).toBe(true)
    expect(credential.access).not.toContain('chatgpt-new')
    const accounts = files.readConfig().accounts
    expect(accounts.map((account) => account.accountId)).toContain(
      'chatgpt-new',
    )
    const id = accounts.find(
      (account) => account.accountId === 'chatgpt-new',
    )?.id
    expect(id).toBeDefined()
    expect(files.readState().accounts[id ?? '']?.refresh).toBe(
      'chatgpt-new-new-refresh',
    )
    // The new row serves at once.
    await poolRequestHeaders(host, 'ses_x')
  })

  it("replaces the credential of the row that already holds the login's account, main included", async () => {
    const { host, files } = await startPool(
      'main-first',
      [{ id: 'main' }, { id: 'fb' }],
      { beginLogin: login('chatgpt-main', 'relogin') },
    )
    await signIn(host)
    expect(files.readConfig().accounts.map((account) => account.id)).toEqual([
      'main',
      'fb',
    ])
    expect(files.readState().accounts.main?.refresh).toBe('relogin-refresh')
  })

  it('makes the first login of a pool with no main row the main account', async () => {
    const { host, files } = await startPool('main-first', [{ id: 'fb' }], {
      beginLogin: login('chatgpt-first'),
    })
    await signIn(host)
    const main = files
      .readConfig()
      .accounts.find((account) => account.id === 'main')
    expect(main?.accountId).toBe('chatgpt-first')
  })

  it('signing in for a separate setup unblocks its refused migration', async () => {
    const files = poolFiles()
    writeFileSync(
      files.configPath,
      JSON.stringify({
        version: 1,
        main: { type: 'opencode', provider: 'openai' },
        accounts: [],
      }),
    )
    writeFileSync(
      join(files.dir, 'auth.json'),
      JSON.stringify({ openai: POOL_PLACEHOLDER }),
    )
    const { host } = await start(files, {
      beginLogin: login('chatgpt-separate'),
    })
    await signIn(host)
    expect(files.readConfig().openaiAuthPool?.migratedAt).toBeNumber()
    expect(files.readState().accounts.main?.refresh).toBe(
      'chatgpt-separate-new-refresh',
    )
    expect(
      JSON.parse(readFileSync(join(files.dir, 'auth.json'), 'utf8')),
    ).toEqual({
      openai: POOL_PLACEHOLDER,
    })
  })
})

describe('OpenCode 2 entry: the pool migration', () => {
  it("moves OpenCode 1's login slot into row main on the first start and leaves the slot a placeholder", async () => {
    const files = poolFiles()
    writeFileSync(
      files.configPath,
      JSON.stringify({
        version: 1,
        main: { type: 'opencode', provider: 'openai' },
        routing: { mode: 'main-first' },
        accounts: [],
      }),
    )
    const authPath = join(files.dir, 'auth.json')
    writeFileSync(
      authPath,
      JSON.stringify({
        openai: {
          type: 'oauth',
          access: 'slot-access',
          refresh: 'slot-refresh',
          expires: Date.now() + 3600_000,
        },
      }),
    )
    // The migrated row has no quota reading yet, and unknown quota blocks
    // admission; this answers the first quota poll.
    const usage: typeof fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        if (!String(input).includes('/wham/usage'))
          throw new Error('offline in tests')
        return Response.json({
          rate_limit: {
            primary_window: {
              used_percent: 5,
              limit_window_seconds: 18_000,
              reset_at: Math.floor(Date.now() / 1000) + 3600,
            },
            secondary_window: null,
          },
        })
      },
      { preconnect: () => {} },
    ) as typeof fetch
    const { host } = await start(files, { fetch: usage, poolMigration: true })
    let deadline = Date.now() + 15_000
    while (
      Date.now() < deadline &&
      files.readConfig().openaiAuthPool?.migratedAt === undefined
    )
      await Bun.sleep(50)
    expect(files.readConfig().openaiAuthPool?.migratedAt).toBeNumber()
    expect(files.readState().accounts.main?.refresh).toBe('slot-refresh')
    const placeholder = JSON.parse(readFileSync(authPath, 'utf8')).openai
    expect(placeholder).toMatchObject(POOL_PLACEHOLDER)
    expect(placeholder.accountId).toMatch(/^openai-auth-pool:[a-f0-9]{64}$/)
    // The migrated row serves; its token goes on the wire, the slot's
    // placeholder never does.
    deadline = Date.now() + 15_000
    const request = await (async () => {
      for (;;) {
        try {
          await poolRequestHeaders(host)
          return await httpRequest(host)
        } catch (error) {
          if (Date.now() > deadline) throw error
          await Bun.sleep(50)
        }
      }
    })()
    expect(request.headers.get('authorization')).toBe('Bearer slot-access')
  }, 30_000)
})

it('defaults the OpenAI chunkTimeout without overriding explicit values', async () => {
  const { host, stop } = await start(poolFiles(), { poolMigration: false })
  expect(host.transformProviders([{ id: 'openai' }, { id: 'other' }])).toEqual([
    { id: 'openai', settings: { chunkTimeout: 300_000 } },
    { id: 'other' },
  ])
  const baseURL = 'https://example.com/v1'
  for (const chunkTimeout of [120_000, false] as const) {
    expect(
      host.transformProviders([
        { id: 'openai', settings: { baseURL, chunkTimeout } },
      ]),
    ).toEqual([{ id: 'openai', settings: { baseURL, chunkTimeout } }])
  }
  expect(
    host.transformProviders([{ id: 'openai', settings: { baseURL } }]),
  ).toEqual([{ id: 'openai', settings: { baseURL, chunkTimeout: 300_000 } }])
  await stop()
  expect(host.transformProviders([{ id: 'openai' }])).toEqual([
    { id: 'openai' },
  ])
})

describe('OpenCode 2 entry: models', () => {
  it('inherits Sol variants for Terra without replacing Terra overrides', async () => {
    const { host } = await startPool('main-first', [{ id: 'main' }])
    const models = host.transformModels([
      {
        id: 'gpt-6.1-sol',
        providerID: 'openai',
        enabled: true,
        limit: { context: 1, output: 1 },
        variants: [
          { id: 'low', settings: { reasoning: { effort: 'low' } } },
          { id: 'xhigh', settings: { reasoning: { effort: 'xhigh' } } },
          { id: 'future', body: { custom: true } },
        ],
      },
      {
        id: 'gpt-6.1-terra',
        providerID: 'openai',
        enabled: true,
        limit: { context: 1, output: 1 },
        variants: [
          {
            id: 'low',
            settings: { reasoning: { effort: 'low', summary: 'detailed' } },
          },
          { id: 'custom', headers: { custom: 'value' } },
        ],
      },
      {
        id: 'gpt-6.1-terra',
        providerID: 'other',
        enabled: true,
        limit: { context: 1, output: 1 },
        variants: [],
      },
    ])
    expect(models[1]?.variants).toEqual([
      {
        id: 'low',
        settings: { reasoning: { effort: 'low', summary: 'detailed' } },
      },
      { id: 'xhigh', settings: { reasoning: { effort: 'xhigh' } } },
      { id: 'future', body: { custom: true } },
      { id: 'custom', headers: { custom: 'value' } },
    ])
    expect(models[0]?.variants).toHaveLength(3)
    expect(models[2]?.variants).toEqual([])
  })

  it('applies the OpenCode 1 allow and deny lists and context caps', () => {
    const model = (id: string, modelID = id): FakeModel => ({
      id,
      modelID,
      providerID: 'openai',
      enabled: true,
      limit: { context: 1_000_000, output: 100_000 },
    })
    const models = [
      model('gpt-5.5'),
      model('gpt-5.6'),
      model('gpt-5.6-sol'),
      model('gpt-5.6-terra'),
      model('gpt-5.6-luna'),
      model('gpt-6-astra'),
      model('gpt-6-sol'),
      model('gpt-6-luna'),
      model('gpt-6.1-sol'),
      model('gpt-6.1-terra'),
      model('gpt-6.2-sol'),
      model('gpt-6.2-astra'),
      model('gpt-6.2'),
      model('gpt-6.3'),
      model('gpt-6.3-astra'),
      model('gpt-6'),
      model('gpt-4.1'),
      model('gpt-5.4-mini'),
    ]
    for (const entry of models) applyCodexModelRules(entry)
    const view = Object.fromEntries(
      models.map((entry) => [
        entry.id,
        entry.enabled ? entry.limit.context : 'off',
      ]),
    )
    expect(view).toEqual({
      'gpt-5.5': 400_000,
      'gpt-5.6': 'off',
      'gpt-5.6-sol': 872_000,
      'gpt-5.6-terra': 872_000,
      'gpt-5.6-luna': 872_000,
      'gpt-6-astra': 872_000,
      'gpt-6-sol': 872_000,
      'gpt-6-luna': 872_000,
      'gpt-6.1-sol': 500_000,
      'gpt-6.1-terra': 500_000,
      'gpt-6.2-sol': 500_000,
      'gpt-6.2-astra': 872_000,
      'gpt-6.2': 'off',
      'gpt-6.3': 'off',
      'gpt-6.3-astra': 872_000,
      'gpt-6': 'off',
      'gpt-4.1': 'off',
      'gpt-5.4-mini': 1_000_000,
    })
    for (const id of [
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-6.2-astra',
      'gpt-6.3-astra',
    ]) {
      expect(models.find((entry) => entry.id === id)?.limit).toEqual({
        context: 872_000,
        input: 744_000,
        output: 128_000,
      })
    }
    for (const id of ['gpt-6.1-sol', 'gpt-6.1-terra']) {
      expect(models.find((entry) => entry.id === id)?.limit).toEqual({
        context: 500_000,
        input: 372_000,
        output: 128_000,
      })
    }
  })

  it('uses the hosted offered set but falls back to the legacy model record or individual facts', () => {
    const model = (id: string): EditableModel => ({
      id,
      modelID: id,
      enabled: true,
      name: 'Platform model',
      capabilities: { input: ['text', 'image'] },
      limit: { context: 1_050_000, output: 100_000 },
      variants: [{ id: 'low' }],
    })
    const catalog = new Map([
      ['gpt-6.1-sol', undefined],
      ['gpt-6.3-astra', { name: 'Catalog model', limit: { output: 75_000 } }],
      // The hosted catalog, not the standalone denylist, decides availability.
      ['gpt-6', undefined],
    ])
    const noRow = model('gpt-6.1-sol')
    const legacy = { ...noRow }
    applyCodexModelRules(legacy)
    applyCodexModelRules(noRow, undefined, catalog)
    expect(noRow).toEqual(legacy)

    const partial = model('gpt-6.3-astra')
    applyCodexModelRules(partial, undefined, catalog)
    expect(partial).toMatchObject({
      name: 'Catalog model',
      limit: { context: 872_000, input: 744_000, output: 75_000 },
      capabilities: { input: ['text', 'image', 'audio'] },
      variants: [{ id: 'low' }],
    })

    const offered = model('gpt-6')
    const notOffered = model('gpt-5.5')
    applyCodexModelRules(offered, undefined, catalog)
    applyCodexModelRules(notOffered, undefined, catalog)
    expect(offered.enabled).toBe(true)
    expect(notOffered.enabled).toBe(false)
  })

  it('deprecates GPT-6.2 Astra without disabling it and gives GPT-6.3 Astra audio', async () => {
    const { host } = await startPool('main-first', [{ id: 'main' }])
    const model = (id: string, variants: string[]): FakeModel => ({
      id,
      providerID: 'openai',
      enabled: true,
      status: 'active',
      capabilities: { input: ['text', 'image'] },
      limit: { context: 272_000, output: 128_000 },
      variants: variants.map((id) => ({ id })),
    })
    const supported = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
    const [old, replacement, sol] = host.transformModels([
      model('gpt-6.2-astra', supported),
      model('gpt-6.3-astra', ['medium', 'persistent']),
      model('gpt-6.2-sol', ['medium']),
    ])
    expect(old).toMatchObject({
      status: 'deprecated',
      enabled: true,
      capabilities: { input: ['text', 'image'] },
    })
    expect(replacement).toMatchObject({
      status: 'active',
      enabled: true,
      capabilities: { input: ['text', 'image', 'audio'] },
      variants: supported.map((id) => ({ id })),
    })
    expect(sol).toMatchObject({
      status: 'active',
      capabilities: { input: ['text', 'image'] },
    })
  })

  it('offers a model from hosted facts replaced while OpenCode runs', async () => {
    const marker = 'CORTEXKIT_MODEL_FACTS'
    const previous = process.env[marker]
    cleanups.push(() => {
      if (previous === undefined) delete process.env[marker]
      else process.env[marker] = previous
    })
    const { host, files } = await startPool('main-first', [{ id: 'main' }])
    const file = join(files.dir, 'hosted-model-facts.json')
    const write = (path: string, ids: string[]) =>
      writeFileSync(
        path,
        JSON.stringify({
          schema: 1,
          models: Object.fromEntries(
            ids.map((id) => [`openai/${id}`, { name: `Hosted ${id}` }]),
          ),
          sign_ins: {
            chatgpt: Object.fromEntries(ids.map((id) => [`openai/${id}`, {}])),
          },
        }),
      )
    const offered = () =>
      host
        .transformModels(
          ['gpt-6.3-astra', 'gpt-6.4-astra'].map((id) => ({
            id,
            providerID: 'openai',
            enabled: true,
            limit: { context: 1, output: 1 },
          })),
        )
        .filter(({ enabled }) => enabled)
        .map((model: EditableModel) => model.name)

    write(file, ['gpt-6.3-astra'])
    process.env[marker] = file
    expect(offered()).toEqual(['Hosted gpt-6.3-astra'])
    write(`${file}.next`, ['gpt-6.3-astra', 'gpt-6.4-astra'])
    renameSync(`${file}.next`, file)
    expect(offered()).toEqual(['Hosted gpt-6.3-astra', 'Hosted gpt-6.4-astra'])
  })

  it('registers the rules as a model transform for provider openai only', async () => {
    const { host } = await startPool('main-first', [{ id: 'main' }])
    const models = host.transformModels([
      {
        id: 'gpt-6',
        providerID: 'openai',
        enabled: true,
        limit: { context: 1, output: 1 },
      },
      {
        id: 'gpt-6',
        providerID: 'other',
        enabled: true,
        limit: { context: 1, output: 1 },
      },
    ])
    expect(models.map((model) => model.enabled)).toEqual([false, true])
  })
})

describe('OpenCode 2 adapter: event rules', () => {
  it("counts output by openai-auth's rule", () => {
    const verdict = (event: unknown) =>
      inspectCodexEvent(JSON.stringify(event), Date.now())
    expect(verdict({ type: 'response.created' })).toBeUndefined()
    expect(verdict({ type: 'response.in_progress' })).toBeUndefined()
    expect(verdict({ type: 'codex.something' })).toBeUndefined()
    expect(verdict({ type: 'error', error: { type: 'other' } })).toBeUndefined()
    expect(verdict({ type: 'response.output_item.added' })).toEqual({
      outputStarted: true,
    })
    expect(verdict('not json')).toBeUndefined()
  })

  it('reads refusals and quota frames', () => {
    const now = Date.now()
    expect(
      inspectCodexEvent(
        JSON.stringify({
          type: 'error',
          status: 429,
          error: { type: 'usage_limit_reached', resets_in_seconds: 30 },
        }),
        now,
      ),
    ).toEqual({
      limit: {
        reason: 'usage_limit_reached',
        status: 429,
        retryAfterMs: expect.any(Number),
        resetAt: expect.any(Number),
        resetSource: 'provider',
        observedAt: now,
        windows: [
          {
            window: 'usage',
            confirmed: true,
            confirmedByReading: false,
            observedAt: now,
            provenance: 'provider',
            resetAt: expect.any(Number),
          },
        ],
      },
    })
    const limited = inspectCodexEvent(
      JSON.stringify({
        type: 'error',
        status: 429,
        error: { type: 'usage_limit_reached', resets_in_seconds: 30 },
      }),
      now,
    )
    expect(limited?.limit?.retryAfterMs).toBeGreaterThan(29_000)
    expect(limited?.limit?.retryAfterMs).toBeLessThanOrEqual(31_000)
    expect(
      inspectCodexEvent(
        JSON.stringify({
          type: 'response.failed',
          response: { error: { code: 'rate_limit_exceeded' } },
        }),
        now,
      ),
    ).toEqual({
      limit: {
        reason: 'rate_limit_exceeded',
        observedAt: now,
        windows: [
          {
            window: 'rate_limit_exceeded',
            confirmed: false,
            confirmedByReading: false,
            observedAt: now,
            provenance: 'unproven',
          },
        ],
      },
    })
    const quota = inspectCodexEvent(
      JSON.stringify({
        type: 'codex.rate_limits',
        rate_limits: { primary: { used_percent: 12, window_minutes: 300 } },
      }),
      now,
    )
    expect(quota?.quota?.complete).toBe(true)
    const primary = quota?.quota?.snapshot.primary as
      | { usedPercent: number }
      | undefined
    expect(primary?.usedPercent).toBe(12)
    expect(quotaFromCodexHeaders(new Headers({ 'x-other': '1' }))).toBe(
      undefined,
    )
  })

  it('refuses a row without a usable token locally rather than sending it without a credential or with the placeholder', async () => {
    const row = {
      id: 'main',
      type: 'oauth' as const,
      candidate: true,
      enabled: true,
    }
    const openai = createOpenAIAdapter({
      source: {
        peek: () => ({ active: true, rows: [row] }),
        usableToken: () => undefined,
      } as never,
      storage: async () => null,
      pins: new SessionPins(),
    })
    // The installer's no-account refusal: the host stops before sending, so
    // nothing reaches the provider without the row's credential.
    const error = await Promise.resolve(
      openai.adapter.accountHeaders({
        ...scope(),
        providerID: 'openai',
        modelID: 'gpt-5.5',
        accountId: 'main',
      }),
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(OpenCode2AuthError)
    expect((error as OpenCode2AuthError).kind).toBe('no-account')
    expect((error as OpenCode2AuthError).message).toBe(NO_ACCOUNT_REFUSAL)
  })
})

describe('Codex destination after transport ownership', () => {
  it('rewrites the default origin only on owned HTTP and WebSocket sends', async () => {
    const { host } = await startPool('main-first', [
      { id: 'main', identity: 'acct-A', usedPercent: 5 },
    ])
    const model = {
      ...scope('ses_endpoint'),
      baseURL: 'https://api.openai.com/v1',
      headers: {},
    }
    await host.fire('model.request', model)
    expect(model.baseURL).toBe('https://api.openai.com/v1')
    expect(model.headers).toEqual({})
    const draft = {
      ...scope('ses_endpoint'),
      request: new Request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${PLACEHOLDER}` },
        body: '{}',
      }),
    }
    await host.fire('http.request', draft)
    expect(draft.request.url).toBe(
      'https://chatgpt.com/backend-api/codex/responses',
    )
    expect(draft.request.headers.get('session-id')).toBe(
      draft.request.headers.get('thread-id'),
    )
    expect(draft.request.headers.get('session-id')).toMatch(/^[\da-f-]{36}$/)
    const handshake = {
      ...scope('ses_endpoint'),
      url: 'wss://api.openai.com/v1/responses',
      headers: { authorization: `Bearer ${PLACEHOLDER}` } as Record<
        string,
        string
      >,
    }
    await host.fire('experimental.ws.handshake', handshake)
    expect(handshake.url).toBe('wss://chatgpt.com/backend-api/codex/responses')
    expect(handshake.headers['session-id']).toBe(
      draft.request.headers.get('thread-id')!,
    )
  })

  it('uses the configured Codex base and preserves custom transport destinations', () => {
    expect(
      codexRequestURL(
        'https://api.openai.com:8443/v1/responses',
        'https://codex.example/responses',
      ),
    ).toBe('https://api.openai.com:8443/v1/responses')
    expect(
      codexRequestURL(
        'https://api.openai.com/v1/responses?trace=1',
        'https://codex.example/custom/responses',
      ),
    ).toBe('https://codex.example/custom/responses?trace=1')
    expect(
      codexRequestURL(
        'wss://api.openai.com/v1/responses',
        'http://codex.example/custom/responses',
      ),
    ).toBe('ws://codex.example/custom/responses')
    expect(
      codexRequestURL(
        'https://api.openai.com.example/v1/responses',
        'https://codex.example/responses',
      ),
    ).toBe('https://api.openai.com.example/v1/responses')
  })

  it('keeps context options unchanged and removes output caps only from owned sends', async () => {
    const { host } = await startPool('main-first', [
      { id: 'main', identity: 'acct-A', usedPercent: 5 },
    ])
    for (const hook of ['context', 'compaction']) {
      const draft = {
        ...scope('ses_options'),
        options: { maxTokens: 1024, temperature: 0.5 },
      }
      await host.fire(hook, draft)
      expect(draft.options).toEqual({ maxTokens: 1024, temperature: 0.5 })
    }
    const http = {
      ...scope('ses_options'),
      request: new Request('http://codex.test/v1/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${PLACEHOLDER}` },
        body: JSON.stringify({ max_output_tokens: 1024, temperature: 0.5 }),
      }),
    }
    await host.fire('http.request', http)
    const threadID = http.request.headers.get('thread-id')
    expect(await http.request.json()).toEqual({
      temperature: 0.5,
      parallel_tool_calls: true,
      prompt_cache_key: threadID,
      client_metadata: {
        'x-codex-installation-id': expect.any(String),
        'x-codex-window-id': `${threadID}:0`,
      },
    })
    await wsHandshake(host, 'ses_options')
    const ws = {
      ...scope('ses_options'),
      frame: JSON.stringify({
        type: 'response.create',
        max_output_tokens: 1024,
        temperature: 0.5,
      }),
    }
    await host.fire('experimental.ws.send', ws)
    // The frame is shaped as OpenCode 1 shapes a WebSocket request: the
    // context option stays, the cap goes.
    expect(JSON.parse(ws.frame)).toEqual({
      type: 'response.create',
      temperature: 0.5,
      parallel_tool_calls: true,
      prompt_cache_key: threadID,
      client_metadata: {
        'x-codex-installation-id': expect.any(String),
        'x-codex-window-id': `${threadID}:0`,
        'x-codex-turn-metadata': expect.any(String),
        'x-codex-ws-stream-request-start-ms': expect.stringMatching(/^\d+$/),
      },
    })
  })
})
