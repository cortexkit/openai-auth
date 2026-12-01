// openai-auth on the real OpenCode 1 host: runs the `opencode` binary (the
// npm package `opencode-ai`) with the plugin loaded from this checkout's build
// through a `file://` URL, over an install that has not moved into the
// account pool yet, and checks that the move happens on OpenCode 1's own
// plugin client: the login in OpenCode 1's `auth.json` lands in pool row
// `main`, its `auth.json` entry holds the pool placeholder instead of real
// credentials, and a request afterwards is served from the row.
//
// It needs the build (`bun run build`) and the binary, so it runs only with
// OPENAI_AUTH_OPENCODE1_E2E=1 (its own CI job, after the build). The binary is
// supplied by the locked fixture's platform package, without lifecycle scripts.
// Install both hosts locally from the repository root with this one command:
// for host in opencode1 opencode2; do npm ci --ignore-scripts --prefix packages/opencode/src/tests/fixtures/$host-host || exit; done

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  loadAccounts,
  mutateAccounts,
  vaultPaths,
  vaultStateDir,
} from '@cortexkit/openai-auth-core/internal'
import {
  startMockDaemon,
  vaultLogin,
} from '../../../core/src/tests/fixtures/mock-claustrum'
import { authDoctorChecks, readStoreIds } from '../auth/doctor'
import { VAULT_LOGIN_LABEL } from '../auth/methods'
import {
  isPoolPlaceholder,
  POOL_MIGRATION_KEY,
  POOL_PLACEHOLDER,
} from '../core/pool-migration'
import { expectedBaseInstructions } from './fixtures/codex-instructions'
import { hostBinary, runtimeStateDir } from './fixtures/opencode-host'
import { runLimitAcceptance } from './fixtures/opencode-limit-acceptance'
import {
  MOCK_ACCOUNTS,
  type MockCodex,
  startMockCodex,
  type WireRecord,
  type WireSample,
} from './fixtures/opencode2-mock-codex'

const ENABLED = process.env.OPENAI_AUTH_OPENCODE1_E2E === '1'
export const OPENCODE1_VERSION = '1.18.30'
const HOUR = 3600_000
// The login OpenCode 1 holds before the move: the mock backend's account V,
// the one whose access token is a JWT naming its ChatGPT account, as a real
// login's is (the plugin reads the account id from that token).
const ACCOUNT = MOCK_ACCOUNTS.V
const BUILT_PLUGIN = resolve(import.meta.dir, '..', '..', 'dist', 'index.js')

let scratch = ''
let binary = ''
let configDependencyCache = ''

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer()
    probe.once('error', fail)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => done(port))
    })
  })
}

function isolatedEnv(root: string) {
  const dirs = {
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'xdg-config'),
    XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_STATE_HOME: join(root, 'xdg-state'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'),
    TMPDIR: join(root, 'tmp'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  return {
    PATH: process.env.PATH ?? '',
    ...dirs,
    // Anything that is not the loopback mock goes to a dead proxy, so a
    // misrouted request (a token refresh, a model catalog fetch) fails
    // instead of reaching the internet. The npm registry is the exception:
    // OpenCode 1 installs `@opencode-ai/plugin` into its config directory
    // before it loads any plugin, and waits for that install.
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    http_proxy: 'http://127.0.0.1:9',
    https_proxy: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost,registry.npmjs.org',
    no_proxy: '127.0.0.1,localhost,registry.npmjs.org',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_OPENAI_AUTH_LOG_FILE: join(root, 'openai-auth.log'),
    OPENCODE_OPENAI_AUTH_LOG_LEVEL: 'debug',
  }
}

// OpenCode 1 waits for its config-dependency install before loading any plugin.
// A cold install takes minutes; these tests exercise the plugin, not the installer.
function preseedConfigDependencies(configDir: string) {
  cpSync(configDependencyCache, configDir, {
    recursive: true,
    verbatimSymlinks: true,
  })
}

/**
 * The plugin as OpenCode 1 loads it: this checkout's build, behind a module
 * that first sends what the plugin addresses to chatgpt.com (its requests and
 * its quota polls) to the mock instead. The build is imported only after
 * that, so nothing in it can hold the unredirected `fetch`.
 */
function writePluginEntry(dir: string, mockURL: string, vault = false): string {
  mkdirSync(dir, { recursive: true })
  const entry = join(dir, 'openai-auth-e2e.js')
  writeFileSync(
    entry,
    [
      'const realFetch = globalThis.fetch',
      `const mock = ${JSON.stringify(mockURL)}`,
      'globalThis.fetch = Object.assign((input, init) => {',
      '  const url = input instanceof Request ? input.url : String(input)',
      "  if (!url.startsWith('https://chatgpt.com/')) return realFetch(input, init)",
      "  const target = url.replace('https://chatgpt.com', mock)",
      '  return realFetch(input instanceof Request ? new Request(target, input) : target, init)',
      '}, realFetch)',
      `const plugin = await import(${JSON.stringify(pathToFileURL(BUILT_PLUGIN).href)})`,
      vault
        ? 'export default { ...plugin.default, server: (input) => plugin.CodexAuthPlugin(input, { vault: { connectionFile: () => process.env.OPENAI_AUTH_E2E_CLAUSTRUM, pollIntervalMs: 0 } }) }'
        : 'export default plugin.default',
      '',
    ].join('\n'),
  )
  return pathToFileURL(entry).href
}

/** An install from before the account pool: main lives in OpenCode's slot. */
function seedLegacyInstall(configDir: string, dataDir: string) {
  mkdirSync(configDir, { recursive: true })
  writeFileSync(
    join(configDir, 'openai-auth.json'),
    JSON.stringify({
      version: 1,
      main: { type: 'opencode', provider: 'openai' },
      accounts: [],
      // Older builds record the slot login's account here; the migration
      // drops it once the login has moved.
      mainAccountId: ACCOUNT.id,
    }),
  )
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(
    join(dataDir, 'auth.json'),
    `${JSON.stringify(
      {
        openai: {
          type: 'oauth',
          access: ACCOUNT.token,
          refresh: 'refresh-V',
          expires: Date.now() + 24 * HOUR,
          accountId: ACCOUNT.id,
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
}

async function collect(
  stream: ReadableStream<Uint8Array> | null | undefined,
  into: string[],
) {
  if (!stream) return
  const decoder = new TextDecoder()
  for await (const chunk of stream)
    into.push(decoder.decode(chunk, { stream: true }))
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  child: Bun.Subprocess,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`host exited (${child.exitCode}) waiting for ${what}`)
    try {
      if (await check()) return
    } catch {}
    await Bun.sleep(250)
  }
  throw new Error(`timed out waiting for ${what}`)
}

const readJson = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

interface ScenarioResult {
  /** What stopped the scenario before its end, if anything did. */
  readonly failure?: unknown
  readonly wire: WireRecord[]
  readonly samples: WireSample[]
  readonly runExit: number | null
  readonly runStdout: string
  readonly config: Record<string, any>
  readonly state: { accounts?: Record<string, Record<string, unknown>> }
  readonly slot: unknown
  readonly authFileMode: number
  readonly doctorFindings: unknown[]
  /**
   * Where the runtime files ended up: the state folder's layout marker, the
   * bytes of each seeded old-layout file at its new path, and the runtime
   * files still in OpenCode's config folder.
   */
  readonly runtime: {
    marker: Record<string, unknown>
    moved: Record<string, string | null>
    leftInConfig: string[]
  }
  readonly diagnostics: string
}

/**
 * Runtime files as versions before the move left them in OpenCode's config
 * folder, relative to it: an empty account state, the vault enrollment, and
 * a saved Codex session.
 */
const OLD_LAYOUT: Record<string, string> = {
  'openai-auth-state.json': '{"version":1,"accounts":{}}\n',
  'openai-auth-vault/opencode-enrollment.json': JSON.stringify({
    token: '01'.repeat(32),
    token_generation: 1,
  }),
  'openai-auth-sessions.json': `${JSON.stringify({ version: 1, sessions: { ses_old: { threadID: 'thread-before-the-move' } } })}\n`,
}

async function runScenario(
  vaultActivation = false,
  reject?: 'stream-error-missing-type' | 'stream-error-plain-type',
  effort?: { model: string; variants: string[]; webSockets: boolean },
): Promise<ScenarioResult> {
  const root = mkdtempSync(join(tmpdir(), 'oai-oc1-e2e-'))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  spawnSync('git', ['init', '-q'], { cwd: project })
  const env = isolatedEnv(root)
  const configDir = join(env.XDG_CONFIG_HOME, 'opencode')
  preseedConfigDependencies(configDir)
  const mock: MockCodex = startMockCodex([])
  const dataDir = join(env.XDG_DATA_HOME, 'opencode')
  const configFile = join(configDir, 'openai-auth.json')
  // The plugin keeps its runtime files in the state home once it has moved
  // them there (or on a fresh install).
  const runtimeDir = runtimeStateDir(env.XDG_STATE_HOME, configDir)
  const stateFile = join(runtimeDir, 'openai-auth-state.json')
  const authFile = join(dataDir, 'auth.json')
  const daemon = vaultActivation
    ? await startMockDaemon({
        directory: root,
        credentials: { 'oauth:openai:work': vaultLogin(ACCOUNT.id) },
      })
    : undefined
  let rosterPath = ''
  if (daemon) {
    Object.assign(env, { OPENAI_AUTH_E2E_CLAUSTRUM: daemon.connectionFile })
    mkdirSync(configDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(authFile, '{}\n', { mode: 0o600 })
    rosterPath = vaultPaths(vaultStateDir(stateFile), 'opencode').rosterPath
    // An approved enrollment, a state file and a sessions file where an
    // older version kept them: the first plugin start moves them.
    for (const [relative, text] of Object.entries(OLD_LAYOUT)) {
      const path = join(configDir, relative)
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(path, text, { mode: 0o600 })
    }
  } else seedLegacyInstall(configDir, dataDir)
  if (effort) {
    writeFileSync(
      configFile,
      JSON.stringify({
        ...readJson(configFile),
        webSockets: effort.webSockets,
        responsesLite: false,
        codexApiEndpoint: `${mock.url}/backend-api/codex/responses`,
      }),
    )
    // Config-only models arrive after provider.models. Seed a catalog so the
    // real model hook must fill Terra's missing variants before host selection.
    const catalogPath = join(root, 'models.json')
    writeFileSync(
      catalogPath,
      JSON.stringify({
        openai: {
          id: 'openai',
          name: 'OpenAI',
          env: ['OPENAI_API_KEY'],
          npm: '@ai-sdk/openai',
          api: 'https://api.openai.com/v1',
          models: Object.fromEntries(
            (
              [
                ['gpt-6.1-sol', ['low', 'medium', 'high', 'xhigh', 'max']],
                ['gpt-6.1-terra', ['low', 'medium', 'high']],
              ] as const
            ).map(([id, values]) => [
              id,
              {
                id,
                name: id,
                release_date: '2026-10-26',
                attachment: false,
                reasoning: true,
                temperature: false,
                tool_call: true,
                reasoning_options: [{ type: 'effort', values }],
                limit: { context: 1_050_000, output: 128_000 },
              },
            ]),
          ),
        },
      }),
    )
    Object.assign(env, { OPENCODE_MODELS_PATH: catalogPath })
  }
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        plugin: [
          writePluginEntry(join(root, 'plugin'), mock.url, vaultActivation),
        ],
        autoupdate: false,
        share: 'disabled',
      },
      null,
      2,
    ),
  )

  if (vaultActivation) {
    const login = Bun.spawn(
      [
        binary,
        'auth',
        'login',
        '--provider',
        'openai',
        '--method',
        VAULT_LOGIN_LABEL,
      ],
      { cwd: project, env, stdout: 'pipe', stderr: 'pipe' },
    )
    const timer = setTimeout(() => login.kill('SIGKILL'), 180_000)
    const output = await Promise.all([
      new Response(login.stdout).text(),
      new Response(login.stderr).text(),
      login.exited,
    ])
    clearTimeout(timer)
    if (login.exitCode !== 0 || !isPoolPlaceholder(readJson(authFile).openai)) {
      await daemon?.stop()
      await mock.stop()
      throw new Error(
        `vault login did not activate OpenCode 1: ${output.join('\n')}`,
      )
    }
  }

  const port = await freePort()
  const serverURL = `http://127.0.0.1:${port}`
  const serverLog: string[] = []
  const server = Bun.spawn(
    [
      binary,
      'serve',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port),
      '--print-logs',
      '--log-level',
      'INFO',
    ],
    { cwd: project, env, stdout: 'pipe', stderr: 'pipe' },
  )
  const serverOutput = Promise.all([
    collect(server.stdout, serverLog),
    collect(server.stderr, serverLog),
  ])
  let run = { exit: null as number | null, stdout: '', stderr: '' }
  let wireBeforeRun: WireRecord[] = []
  let hostModel: unknown
  let failure: unknown
  try {
    await waitFor(
      async () => {
        const response = await fetch(
          `${serverURL}/config/providers?directory=${encodeURIComponent(project)}`,
          { signal: AbortSignal.timeout(30_000) },
        )
        return response.ok
      },
      'the host to serve',
      server,
      // The first start includes OpenCode 1's install into its config dir.
      180_000,
    )
    // Listing the providers starts the `openai` provider, whose auth loader
    // starts the migration in the background.
    if (!vaultActivation)
      await waitFor(
        () =>
          readJson(configFile)[POOL_MIGRATION_KEY]?.migratedAt > 0 &&
          isPoolPlaceholder(readJson(authFile).openai),
        'the migration to finish',
        server,
      )
    // A migrated install refuses an account until its first quota reading
    // is in; the migration starts that poll itself.
    await waitFor(
      () =>
        vaultActivation
          ? readJson(rosterPath).rows?.some(
              (row: { quota?: unknown }) => row.quota,
            )
          : readJson(configFile).commonAuthPool?.rows?.main?.quota !==
            undefined,
      "the serving account's first quota reading",
      server,
    )
    wireBeforeRun = [...mock.records]
    if (effort) {
      const providerView = (await (
        await fetch(
          `${serverURL}/config/providers?directory=${encodeURIComponent(project)}`,
        )
      ).json()) as {
        providers: Array<{ id: string; models: Record<string, unknown> }>
      }
      hostModel = providerView.providers.find(
        (provider) => provider.id === 'openai',
      )?.models[effort.model]
    }
    if (reject) mock.reject('V', reject)
    const session = effort
      ? ((await (
          await fetch(
            `${serverURL}/session?directory=${encodeURIComponent(project)}`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            },
          )
        ).json()) as { id: string })
      : undefined
    for (const variant of effort?.variants ?? [undefined]) {
      const child = Bun.spawn(
        [
          binary,
          'run',
          '--attach',
          serverURL,
          '--dir',
          project,
          '--format',
          'json',
          '--model',
          `openai/${effort?.model ?? 'gpt-5.5'}`,
          ...(variant ? ['--variant', variant] : []),
          ...(session ? ['--session', session.id] : []),
          'Say hello.',
        ],
        { cwd: project, env, stdout: 'pipe', stderr: 'pipe' },
      )
      const out: string[] = []
      const err: string[] = []
      const timer = setTimeout(() => child.kill('SIGKILL'), 90_000)
      await Promise.all([
        collect(child.stdout, out),
        collect(child.stderr, err),
        child.exited,
      ])
      clearTimeout(timer)
      run = { exit: child.exitCode, stdout: out.join(''), stderr: err.join('') }
      if (child.exitCode !== 0) break
    }
  } catch (error) {
    failure = error
  } finally {
    server.kill('SIGTERM')
    const timer = setTimeout(() => server.kill('SIGKILL'), 15_000)
    await server.exited
    clearTimeout(timer)
    await serverOutput
    await mock.stop()
    await daemon?.stop()
  }

  const config = readJson(configFile)
  const slot = readJson(authFile).openai
  // The auth doctor's checks, built the way the account menu builds them, run
  // over the files the host left behind.
  const paths = { configPath: configFile, statePath: stateFile }
  const doctor = authDoctorChecks({
    paths,
    migrated: true,
    readAuth: async () => slot ?? { type: 'missing' },
    loadAccounts,
    readStoreIds,
    mutateAccounts,
    setMainAuth: async () => {
      throw new Error('the doctor offered a repair')
    },
    now: Date.now,
  })
  const doctorFindings = (
    await Promise.all(doctor.map((check) => check.run()))
  ).flat()
  let pluginLog = ''
  try {
    pluginLog = readFileSync(env.OPENCODE_OPENAI_AUTH_LOG_FILE, 'utf8')
  } catch {}
  const readText = (path: string) =>
    existsSync(path) ? readFileSync(path, 'utf8') : null
  const runtime = {
    marker: readJson(join(runtimeDir, 'layout.json')),
    moved: Object.fromEntries(
      Object.keys(OLD_LAYOUT).map((relative) => [
        relative,
        readText(join(runtimeDir, relative)),
      ]),
    ),
    leftInConfig: [
      'openai-auth-state.json',
      'openai-auth-vault',
      'openai-auth-sessions.json',
    ].filter((name) => existsSync(join(configDir, name))),
  }
  const result: ScenarioResult = {
    ...(failure !== undefined ? { failure } : {}),
    wire: [...mock.records],
    samples: [...mock.samples],
    runExit: run.exit,
    runStdout: run.stdout,
    config,
    state: readJson(stateFile),
    slot,
    authFileMode: existsSync(authFile) ? statSync(authFile).mode & 0o777 : 0,
    doctorFindings,
    runtime,
    diagnostics: [
      `wire before the run: ${JSON.stringify(wireBeforeRun)}`,
      `wire: ${JSON.stringify(mock.records)}`,
      `samples: ${JSON.stringify(mock.samples)}`,
      `host model: ${JSON.stringify(hostModel)}`,
      `config: ${JSON.stringify(config)}`,
      `slot: ${JSON.stringify(slot)}`,
      `runtime files: ${JSON.stringify(runtime)}`,
      `--- run (exit ${run.exit}) ---\n${run.stdout}\n${run.stderr}`,
      `--- plugin log (tail) ---\n${pluginLog.slice(-8000)}`,
      `--- host log (tail) ---\n${serverLog.join('').slice(-8000)}`,
    ].join('\n'),
  }
  rmSync(root, { recursive: true, force: true })
  return result
}

function verify(result: ScenarioResult, assertions: () => void) {
  // OPENAI_AUTH_OPENCODE1_E2E_VERBOSE=1 prints the evidence of passing runs too.
  if (process.env.OPENAI_AUTH_OPENCODE1_E2E_VERBOSE === '1')
    console.error(result.diagnostics)
  try {
    if (result.failure !== undefined) throw result.failure
    assertions()
  } catch (error) {
    console.error(result.diagnostics)
    throw error
  }
}

describe.skipIf(!ENABLED)('openai-auth on OpenCode 1 (real host)', () => {
  const acceptance = (
    options: Omit<
      Parameters<typeof runLimitAcceptance>[0],
      'host' | 'binary' | 'plugin' | 'wrapperRoot' | 'prepareConfig'
    >,
  ) =>
    runLimitAcceptance({
      host: 1,
      binary,
      plugin: pathToFileURL(BUILT_PLUGIN).href,
      wrapperRoot: scratch,
      prepareConfig: preseedConfigDependencies,
      ...options,
    })
  const checkAcceptance = (
    result: Awaited<ReturnType<typeof acceptance>>,
    assertions: () => void,
  ) => {
    try {
      expect(result.error).toBeUndefined()
      assertions()
    } catch (error) {
      throw new Error(`${String(error)}\n${result.diagnostics}`)
    }
  }

  for (const vault of [false, true]) {
    test(`first owned ${vault ? 'delayed vault' : 'local pool'} request reaches the sentinel without warm-up`, async () => {
      const result = await acceptance({
        vault,
        delayedRoster: vault,
        turns: [{}],
      })
      checkAcceptance(result, () => {
        expect(result.pids).toHaveLength(1)
        expect(result.results[0]?.stdout).toContain('MOCK-HTTP-REPLY')
        const primary = result.wire.filter((row) => row.kind === 'primary')
        expect(primary).toHaveLength(1)
        expect(primary[0]).toMatchObject({
          identity: 'V',
          accountHeader: MOCK_ACCOUNTS.V.id,
          forbiddenSeen: false,
        })
        expect(result.samples[0]?.headers.authorization).toBe(
          `Bearer ${MOCK_ACCOUNTS.V.token}`,
        )
        expect(result.wireBeforeRoster).toEqual([])
      })
    }, 240_000)
  }

  test('a pre-output A limit routes to B without replaying output', async () => {
    const result = await acceptance({
      setting: 0,
      turns: [{ reject: 'usage-limit' }],
    })
    checkAcceptance(result, () => {
      expect(
        result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V', 'B'])
      expect(result.results[0]?.stdout).toContain('-B')
      expect(result.results[0]?.stdout).not.toContain('-V')
    })
  }, 240_000)

  test('a short confirmed hold wakes on A rather than sending B', async () => {
    const result = await acceptance({ turns: [{}, { reject: 'short-limit' }] })
    checkAcceptance(result, () => {
      expect(
        result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V', 'V', 'V'])
      expect(
        result.trace.filter((event) => event.status === 429),
      ).toMatchObject([{ retryAfter: '1' }])
      expect(result.results[1]?.stdout).toContain('MOCK-HTTP-REPLY')
    })
  }, 240_000)

  test('setting zero makes exhausted alternatives terminal without a retry timer', async () => {
    const result = await acceptance({
      setting: 0,
      allExhausted: true,
      turns: [{}],
    })
    checkAcceptance(result, () => {
      expect(result.wire.filter((row) => row.kind === 'primary')).toEqual([])
      expect(
        result.trace.filter((event) => event.kind === 'primary'),
      ).toMatchObject([{ status: 412, retryAfter: null }])
      expect(result.results[0]?.stdout).not.toContain('MOCK-HTTP-REPLY')
    })
  }, 240_000)

  test('WebSocket limit marks survive a host restart', async () => {
    const result = await acceptance({
      setting: 0,
      transport: 'websocket',
      turns: [{ reject: 'usage-limit' }, { restart: true }],
    })
    checkAcceptance(result, () => {
      expect(new Set(result.pids).size).toBe(2)
      expect(
        result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V', 'B', 'B'])
      expect(result.limits?.marks.length).toBeGreaterThan(0)
    })
  }, 240_000)

  for (const mode of ['failed-after-text', 'failed-after-tool'] as const) {
    test(`${mode} does not replay output or duplicate completed tools`, async () => {
      const result = await acceptance({
        transport: 'websocket',
        setting: 0,
        turns: [{ reject: mode }],
      })
      checkAcceptance(result, () => {
        const rejected = result.wire.filter(
          (row) => row.kind === 'primary' && row.rejected,
        )
        expect(rejected).toHaveLength(1)
        expect(
          result.wire.filter(
            (row) => row.kind === 'primary' && row.identity === 'B',
          ),
        ).toEqual([])
        const output = result.results[0]?.stdout ?? ''
        if (mode === 'failed-after-text')
          expect(output.match(/DO-NOT-REPLAY/g)).toHaveLength(1)
        else expect(output.match(/"type":"tool_use"/g)).toHaveLength(1)
      })
    }, 240_000)
  }

  for (const model of ['gpt-6.1-terra', 'gpt-6.1-sol']) {
    for (const webSockets of [false, true]) {
      for (const variants of [['low', 'xhigh'], ['xhigh']]) {
        test(`${model} sends ${variants.join(' then ')} effort over ${webSockets ? 'WebSocket' : 'HTTP'}`, async () => {
          const result = await runScenario(false, undefined, {
            model,
            variants,
            webSockets,
          })
          verify(result, () => {
            expect(result.runExit).toBe(0)
            // Prewarm frames deliberately do not generate an answer.
            const samples = result.samples.filter((sample) => {
              const body = sample.body as Record<string, unknown>
              return body.model === model && body.generate !== false
            })
            expect(
              samples.every(
                (sample) => sample.transport === (webSockets ? 'ws' : 'http'),
              ),
            ).toBe(true)
            const bodies = samples.map(
              (sample) => sample.body as Record<string, any>,
            )
            expect(bodies).toHaveLength(variants.length)
            expect(bodies[0]).not.toHaveProperty('instructions')
            expect(bodies[0]?.input[0]).toEqual(
              expectedBaseInstructions(expect.any(String)),
            )
            for (const body of bodies)
              expect(body).not.toHaveProperty('instructions')
            expect(bodies[0]?.reasoning).toMatchObject({ effort: variants[0] })
            expect(
              bodies[0]?.input.some(
                (item: Record<string, unknown>) =>
                  item.type === 'configuration_update',
              ),
            ).toBe(false)
            if (variants.length === 1) return
            // GPT-6 and later keep their opening effort and carry the change
            // as an input item, so the cached prefix survives the change.
            expect(bodies[1]?.reasoning).toMatchObject({ effort: 'low' })
            expect(
              bodies[1]?.input.filter(
                (item: Record<string, unknown>) =>
                  item.type === 'configuration_update',
              ),
            ).toEqual([
              { type: 'configuration_update', reasoning: { effort: 'xhigh' } },
            ])
            expect(bodies[1]?.input.at(-2)).toEqual({
              type: 'configuration_update',
              reasoning: { effort: 'xhigh' },
            })
            expect(bodies[1]?.input.at(-1)?.role).toBe('user')
          })
        }, 240_000)
      }
    }
  }
  for (const mode of [
    'stream-error-missing-type',
    'stream-error-plain-type',
  ] as const) {
    test(`parses ${mode} as a streamed provider error`, async () => {
      const result = await runScenario(false, mode)
      verify(result, () => {
        expect(result.wire.some((record) => record.rejected === mode)).toBe(
          true,
        )
        expect(result.runStdout).toContain('Stream refused key')
        expect(result.runStdout).toContain(
          'Stream refused key [credential]; [credential]',
        )
        expect(result.runStdout).not.toContain(ACCOUNT.token)
      })
    }, 180_000)
  }
  beforeAll(() => {
    if (!existsSync(BUILT_PLUGIN))
      throw new Error(`no plugin build at ${BUILT_PLUGIN}; run bun run build`)
    scratch = mkdtempSync(join(tmpdir(), 'oai-oc1-cli-'))
    binary = hostBinary(1)
    const version = spawnSync(binary, ['--version'], {
      encoding: 'utf8',
    }).stdout.trim()
    if (version !== OPENCODE1_VERSION)
      throw new Error(
        `expected opencode ${OPENCODE1_VERSION}, found "${version}" at ${binary}`,
      )
    configDependencyCache = join(scratch, 'config-dependencies')
    mkdirSync(configDependencyCache)
    const dependency = `@opencode-ai/plugin@${version}`
    const install = spawnSync(
      'npm',
      ['install', '--ignore-scripts', '--save-exact', dependency],
      {
        cwd: configDependencyCache,
        env: isolatedEnv(scratch),
        encoding: 'utf8',
        shell: process.platform === 'win32',
      },
    )
    if (install.status !== 0 || install.error)
      throw new Error(
        `could not preseed OpenCode 1 config dependencies (${dependency}): ${
          install.error?.message ||
          install.stderr?.trim() ||
          `npm exited with ${install.signal ?? install.status}`
        }`,
      )
  }, 300_000)

  afterAll(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  })

  test('the login in auth.json moves into the pool, and a request is served from row main', async () => {
    const result = await runScenario()
    verify(result, () => {
      // The move: row main holds the login, the slot the placeholder, and
      // the record of the slot login's account is gone.
      expect(result.config[POOL_MIGRATION_KEY]?.migratedAt).toBeGreaterThan(0)
      expect(result.config.commonAuthPool).toBeDefined()
      expect('mainAccountId' in result.config).toBe(false)
      expect(result.state.accounts?.main).toMatchObject({
        access: ACCOUNT.token,
        refresh: 'refresh-V',
      })
      expect(isPoolPlaceholder(result.slot)).toBe(true)
      // The placeholder went through OpenCode 1's own writer, which keeps
      // `auth.json` readable by its owner only.
      expect(result.authFileMode).toBe(0o600)
      // A fresh install keeps its runtime files in the state home from the
      // start, and none in OpenCode's config folder.
      expect(result.runtime.marker).toMatchObject({
        version: 1,
        oldFilesRemoved: true,
      })
      expect(result.runtime.leftInConfig).toEqual([])

      // The turn after the move, with the slot holding the placeholder, went
      // out under the row's login and account.
      expect(result.runExit).toBe(0)
      const primaries = result.wire.filter(
        (record) => record.action === 'request' && record.kind === 'primary',
      )
      expect(primaries.length).toBeGreaterThan(0)
      expect(
        result.wire.filter((record) => record.identity === 'none'),
      ).toEqual([])
      for (const record of primaries) {
        expect(record.identity).toBe('V')
        expect(record.accountHeader).toBe(ACCOUNT.id)
      }

      expect(result.doctorFindings).toEqual([])
    })
  }, 240_000)

  test('vault login moves the old runtime files, activates an empty host slot and requests route only to the vault', async () => {
    const result = await runScenario(true)
    verify(result, () => {
      // The first plugin start (the login) moved the state file, the vault
      // enrollment and the sessions file out of OpenCode's config folder,
      // byte for byte, and the host still served from the vault after it.
      expect(result.runtime.marker).toMatchObject({
        version: 1,
        oldFilesRemoved: true,
      })
      expect(result.runtime.leftInConfig).toEqual([])
      expect(
        result.runtime.moved['openai-auth-vault/opencode-enrollment.json'],
      ).toBe(OLD_LAYOUT['openai-auth-vault/opencode-enrollment.json'])
      // The request saved its own session beside the moved one.
      expect(
        JSON.parse(result.runtime.moved['openai-auth-sessions.json'] ?? '{}')
          .sessions?.ses_old,
      ).toEqual({ threadID: 'thread-before-the-move' })
      expect(result.runtime.moved['openai-auth-state.json']).not.toBeNull()
      expect(isPoolPlaceholder(result.slot)).toBe(true)
      expect(result.slot).toEqual(POOL_PLACEHOLDER)
      expect(result.config.commonAuthPool?.rows ?? {}).toEqual({})
      expect(result.state.accounts ?? {}).toEqual({})
      expect(result.runExit).toBe(0)
      const primaries = result.wire.filter(
        (record) => record.action === 'request' && record.kind === 'primary',
      )
      expect(primaries.length).toBeGreaterThan(0)
      for (const record of primaries) {
        expect(record.identity).toBe('V')
        expect(record.accountHeader).toBe(ACCOUNT.id)
      }
      expect(result.wire.filter((record) => record.identity !== 'V')).toEqual(
        [],
      )
    })
  }, 240_000)
})
