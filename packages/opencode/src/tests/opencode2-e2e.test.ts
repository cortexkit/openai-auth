// openai-auth on the real OpenCode 2 host: runs `@opencode/cli` against a
// loopback mock of the Codex backend with two pool accounts, the plugin
// loaded from the packed package's `./server` entry, and checks what reached
// the wire and what landed in the pool. It runs only with
// OPENAI_AUTH_OPENCODE2_E2E=1 (its own CI job, after the build). The binary is
// supplied by the locked fixture's platform package, without lifecycle scripts.
// Install both hosts locally from the repository root with this one command:
// for host in opencode1 opencode2; do npm ci --ignore-scripts --prefix packages/opencode/src/tests/fixtures/$host-host || exit; done

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CATALOG_TRUST_REFUSED_MESSAGE } from '@cortexkit/common-auth/catalog-trust'
import {
  placeholderCredential,
  placeholderSecret,
} from '@cortexkit/common-auth/opencode2'
import { vaultPaths, vaultStateDir } from '@cortexkit/openai-auth-core/internal'
import {
  type MockDaemon,
  startMockDaemon,
  vaultLogin,
  vaultSeatLogin,
} from '../../../core/src/tests/fixtures/mock-claustrum.ts'
import modelFacts from '../../../core/src/tests/fixtures/model-facts.json'
import { POOL_PLACEHOLDER } from '../core/pool-migration'
import { CODEX_USER_AGENT, CODEX_VERSION } from '../index'
import { POOL_BROWSER_METHOD } from '../v2/login'
import type { EditableModel } from '../v2/models'
import { hostBinary, runtimeStateDir } from './fixtures/opencode-host'
import {
  POLICY_NOW,
  runLimitAcceptance,
  waitForHostReady,
} from './fixtures/opencode-limit-acceptance'
import {
  controlPlaneProbe,
  openCodeHostLogTail,
} from './fixtures/opencode2-control-plane'
import {
  encryptedReasoningOf,
  MOCK_ACCOUNTS,
  type MockAccount,
  type MockCodex,
  type RejectMode,
  startMockCodex,
  type WireRecord,
  type WireSample,
} from './fixtures/opencode2-mock-codex'
import { installPackedPlugin, PACKAGE_NAME } from './fixtures/opencode2-pack'

const ENABLED = process.env.OPENAI_AUTH_OPENCODE2_E2E === '1'
export const OPENCODE_CLI_VERSION = '2.7.0'
const PLACEHOLDER = placeholderSecret('openai')
const PASSWORD = 'openai-auth-e2e-loopback-only'
const HOUR = 3600_000

type Transport = 'http' | 'websocket'
type Turn = {
  reject?: { account: MockAccount; mode: RejectMode }
  /** Several scripted replies, each used by the account's next request. */
  replies?: Array<{ account: MockAccount; mode: RejectMode }>
  /** The model variant (reasoning effort) this turn is sent with. */
  variant?: string
  /** Withdraw the model list the host was started with just before this turn. */
  withdrawModelList?: boolean
}

let scratch = ''
let cli = ''
let serverPlugin = ''
let loginPlugin = ''
let vaultPlugin = ''
let upgradePlugin = ''
let reloadPlugin = ''
let packedConsumer = ''

/** The vault account's record version, which a 401 must be reported with. */
const VAULT_RECORD_VERSION = 7

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => resolve(port))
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
    // misrouted request (a quota poll, a token refresh) fails instead of
    // reaching the internet.
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    http_proxy: 'http://127.0.0.1:9',
    https_proxy: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    OPENCODE_SERVER_PASSWORD: PASSWORD,
    OPENCODE_PASSWORD: PASSWORD,
    OPENCODE_OPENAI_AUTH_LOG_FILE: join(root, 'openai-auth.log'),
    OPENCODE_OPENAI_AUTH_LOG_LEVEL: 'debug',
  }
}

/** The pool in its migrated layout under the host's config directory. */
function seedPool(
  configDir: string,
  accounts: MockAccount[],
  mode: 'sticky-balanced' | 'fallback-first' = 'sticky-balanced',
) {
  mkdirSync(configDir, { recursive: true })
  const checkedAt = Date.now()
  const quota = (used: number) => ({
    limits: [
      {
        scope: 'all',
        label: 'primary',
        kind: 'reading',
        checkedAt,
        usedPercent: used,
        resetsAt: new Date(checkedAt + 2 * HOUR).toISOString(),
        windowMinutes: 300,
      },
    ],
  })
  // Row ids: A (or S1, the first seat) is `main`, the others are named by
  // their account id. Main starts with the most room so sticky placement puts
  // a session there.
  const isMain = (account: MockAccount) => account === 'A' || account === 'S1'
  const rowId = (account: MockAccount) => (isMain(account) ? 'main' : account)
  // A seat row records the seat; every other row its workspace id.
  const identity = (account: MockAccount) => {
    const entry: { id: string; seat?: string } = MOCK_ACCOUNTS[account]
    return entry.seat ?? entry.id
  }
  writeFileSync(
    join(configDir, 'openai-auth.json'),
    JSON.stringify({
      version: 1,
      main: { type: 'opencode', provider: 'openai' },
      routing: { mode },
      accounts: accounts.map((account) => ({
        id: rowId(account),
        type: 'oauth',
        label: account,
        enabled: true,
        accountId: identity(account),
        addedAt: 1,
      })),
      commonAuthPool: {
        schemaVersion: 1,
        rows: Object.fromEntries(
          accounts.map((account) => [
            rowId(account),
            {
              credentialEpoch: 1,
              needsFirstReading: false,
              quota: quota(isMain(account) ? 5 : 40),
            },
          ]),
        ),
      },
      openaiAuthPool: { migratedAt: Date.now() - 60_000 },
    }),
  )
  writeFileSync(
    join(configDir, 'openai-auth-state.json'),
    JSON.stringify({
      version: 1,
      accounts: Object.fromEntries(
        accounts.map((account) => [
          rowId(account),
          {
            access: MOCK_ACCOUNTS[account].token,
            refresh: `refresh-${account}`,
            expires: Date.now() + 24 * HOUR,
          },
        ]),
      ),
    }),
  )
}

// The host serves its web shell at `/` with 200 before its background service
// is ready, and answers every other route 503 service_starting until then. Only
// the authenticated `/api/info` reports readiness: 200 ready, 503 still
// starting or stopping, 500 failed (@opencode/cli 2.0.22, server process).
async function waitForServer(url: string, child: Bun.Subprocess) {
  await waitForHostReady(url, 2, {
    authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}`,
    checkRunning: () => {
      if (child.exitCode !== null)
        throw new Error(`host exited early with ${child.exitCode}`)
    },
    timeoutMs: 60_000,
    requestTimeoutMs: 1000,
    pollIntervalMs: 250,
  })
}

async function collect(
  stream: ReadableStream<Uint8Array> | null | undefined,
  into: string[],
  onLine?: (line: string) => Promise<void>,
) {
  if (!stream) return
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true })
    into.push(text)
    if (!onLine) continue
    pending += text
    let newline = pending.indexOf('\n')
    while (newline >= 0) {
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      await onLine(line)
      newline = pending.indexOf('\n')
    }
  }
}

async function runCli(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  onLine?: (line: string) => Promise<void>,
) {
  const child = Bun.spawn([cli, ...args], {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out: string[] = []
  const err: string[] = []
  const timer = setTimeout(() => child.kill('SIGKILL'), 90_000)
  await Promise.all([
    collect(child.stdout, out, onLine),
    collect(child.stderr, err),
    child.exited,
  ])
  clearTimeout(timer)
  return { exit: child.exitCode, stdout: out.join(''), stderr: err.join('') }
}

type SavedResetTrace = {
  at: number
  sessionID: string
  /** Set on a question. */
  ask?: Record<string, unknown> & {
    mode?: string
    exhausted?: { account?: string }
    candidates?: { accounts: Array<{ account_id: string }> }
  }
  /** Set on a wait report. */
  wait?: { phase: 'start' | 'end'; reason: string; outcome?: string }
}

type ChoiceTrace =
  | { event: 'change'; choice: string }
  | { event: 'ask'; choice: string; step?: string }
  | { event: 'send'; identity: WireRecord['identity']; rejected?: RejectMode }

interface ScenarioResult {
  readonly reportedModels: EditableModel[]
  readonly reportedChunkTimeout?: number | false
  readonly configDiagnostics: string[]
  readonly routingAsks: Array<Record<string, unknown>>
  /** What the saved-reset stand-in for routing was asked and told, in order. */
  readonly savedReset: SavedResetTrace[]
  readonly choiceTrace: ChoiceTrace[]
  readonly billingReports: Array<Record<string, unknown>>
  readonly httpStreams: MockCodex['httpStreams']
  readonly destinations: string[]
  readonly wire: WireRecord[]
  /** Agent-loop requests and frames as sent, with their headers. */
  readonly samples: WireSample[]
  /** How many wire records existed when a turn withdrew the model list. */
  readonly wireAtWithdrawal?: number
  /** What the mock vault was told: one entry per 401 report. */
  readonly vaultReports: MockDaemon['reports']
  readonly stdout: string[]
  readonly retries: unknown[]
  readonly exits: Array<number | null>
  readonly config: {
    accounts: Array<{ id: string; accountId?: string }>
    commonAuthPool: {
      rows: Record<
        string,
        { quota?: { limits?: Array<{ usedPercent?: number }> } }
      >
    }
  }
  readonly state: { accounts: Record<string, { refresh?: string }> }
  readonly exported: string
  /**
   * Where the runtime files ended up: the state folder's layout marker, the
   * bytes of the seeded vault enrollment and sessions file at their new
   * paths, and the runtime files still in OpenCode's config folder.
   */
  readonly runtime: {
    marker: Record<string, unknown>
    moved: Record<string, string | null>
    leftInConfig: string[]
  }
  readonly diagnostics: string
  readonly reloadTrace: Array<{ event: string }>
  readonly heartbeatLayouts: Record<string, string>
}

/** The vault enrollment `seedPool`'s vault scenarios add to the old layout. */
const OLD_VAULT_TOKEN = 'openai-auth-vault/opencode-enrollment.json'
/** A saved Codex session where versions before the move kept it. */
const OLD_SESSIONS = 'openai-auth-sessions-opencode2.json'
const OLD_SESSIONS_TEXT = `${JSON.stringify({ version: 1, sessions: { ses_old: { threadID: 'thread-before-the-move' } } })}\n`

async function runScenario(input: {
  transport: Transport
  upgrade?: 'default' | 'custom'
  accounts: MockAccount[]
  turns: Turn[]
  plugin?: string
  login?: boolean | 'vault'
  /** Select the pool's browser sign-in through the host's credential API. */
  poolLogin?: boolean
  /** The API key the host prepares instead of the account pool's placeholder bearer. */
  apiKey?: string
  /** Omit the pool bearer to show that importing legacy auth.json does not activate pool routing. */
  preparePoolCredential?: boolean
  /** An independent project config, layered over the fixture's global config. */
  projectConfig?: string
  inspectProvider?: boolean
  inspectModels?: boolean
  mode?: 'sticky-balanced' | 'fallback-first'
  /** The model every turn uses; `gpt-5.5` by default. */
  model?: string
  /** Use the catalog's platform model list and its separate ChatGPT facts. */
  modelFacts?: boolean
  /** Serve account V from a mock Claustrum vault this host is enrolled in. */
  vault?: boolean
  /**
   * With `vault`, serve the two seats S1 and S2 of one workspace instead of
   * V. The vault names each seat's person; S1 is the vault's main login.
   */
  vaultSeats?: boolean
  /** Use the host relay instead of a plugin enrollment. */
  hostedVault?: boolean
  /** Install a stand-in Thalamus routing accessor in the host process to capture billing reports. */
  billing?: boolean
  /** Refuse primary requests through a stand-in Thalamus accessor. */
  routingRefusal?: boolean
  /**
   * Serve accounts V and B from the hosted vault, with a stand-in for routing
   * that starts the first turn on B and moves it to V when B is used up. When
   * V is used up too, routing answers `concurrency_full` with
   * `reason: "saved_reset"` `waits` times, then reopens B and names it.
   */
  savedReset?: { waits: number; waitMs: number; interrupt?: boolean }
  /** Stream HTTP events separately and gate either the terminal event or EOF. */
  httpStream?: {
    terminalDelayMs: number
    abortBeforeTerminal?: boolean
    eofAfterBilling?: boolean
  }
  accountChoice?: { retry: boolean }
  /**
   * Seed an old vault registry and command locations without abort controllers,
   * then edit the live entry to load the current server code.
   */
  reload?: boolean
  /** Start the host with a trusted model list, as Thalamus does. */
  modelListTrust?: boolean
}): Promise<ScenarioResult> {
  const root = mkdtempSync(join(tmpdir(), 'oai-oc2-e2e-'))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  spawnSync('git', ['init', '-q'], { cwd: project })
  const quota: Partial<Record<MockAccount, number>> = {}
  if (input.savedReset || input.accountChoice) {
    writeFileSync(join(project, 'sentinel.txt'), 'TOOL-SENTINEL\n')
  }
  if (input.savedReset) quota.B = 100
  const choiceTracePath = join(root, 'account-choice.jsonl')
  const mock: MockCodex = startMockCodex([PLACEHOLDER], {
    quota,
    ...(input.accountChoice && {
      onPrimary: ({ identity, rejected }) =>
        appendFileSync(
          choiceTracePath,
          `${JSON.stringify({ event: 'send', identity, rejected })}\n`,
        ),
    }),
    ...(input.httpStream
      ? {
          httpStream: {
            terminalDelayMs: input.httpStream.terminalDelayMs,
            holdBeforeTerminal: input.httpStream.abortBeforeTerminal,
            eofAfterBilling: input.httpStream.eofAfterBilling,
          },
        }
      : {}),
  })
  const isolated = isolatedEnv(root)
  const env: Record<string, string> = {
    ...isolated,
    // Read by the vault plugin entry, which sends its quota polls to the mock.
    OPENAI_AUTH_E2E_MOCK_URL: mock.url,
    OPENAI_AUTH_E2E_RETRIES: join(root, 'retries.jsonl'),
    OPENAI_AUTH_E2E_RELOAD_TRACE: join(root, 'reload.jsonl'),
  }
  const trustFile = join(root, 'model-list-trust.json')
  const writeTrust = (state: 'verified' | 'withdrawn') =>
    writeFileSync(
      trustFile,
      JSON.stringify({
        format: 'cortexkit-catalog-trust/v1',
        state,
        id: 'list-at-launch',
      }),
    )
  if (input.modelListTrust) {
    env.CORTEXKIT_MODEL_FACTS_TRUST = trustFile
    env.CORTEXKIT_MODEL_FACTS_TRUST_ID = 'list-at-launch'
    writeTrust('verified')
  }
  let wireAtWithdrawal: number | undefined
  const configDir = join(isolated.XDG_CONFIG_HOME, 'opencode')
  if (input.modelFacts) {
    env.OPENCODE_DISABLE_MODELS_FETCH = '1'
    env.CORTEXKIT_MODEL_FACTS = fileURLToPath(
      new URL(
        '../../../core/src/tests/fixtures/model-facts.json',
        import.meta.url,
      ),
    )
    env.OPENCODE_MODELS_PATH = join(root, 'models.json')
    // ChatGPT must still offer an ID missing from the platform catalog.
    const { 'openai/gpt-5.6-sol': _missingModel, ...platformModels } =
      modelFacts.models
    writeFileSync(
      env.OPENCODE_MODELS_PATH,
      JSON.stringify({
        openai: {
          id: 'openai',
          name: 'OpenAI',
          env: ['OPENAI_API_KEY'],
          npm: '@ai-sdk/openai',
          models: Object.fromEntries(
            Object.entries(platformModels).map(([key, row]) => {
              const id = key.slice('openai/'.length)
              return [
                id,
                {
                  id,
                  name: `${row.name} (platform)`,
                  release_date: '2026-10-26',
                  attachment: true,
                  reasoning: true,
                  temperature: false,
                  tool_call: true,
                  reasoning_options: [
                    {
                      type: 'effort',
                      values: row.reasoning_options.filter(
                        (effort) => effort !== 'none',
                      ),
                    },
                  ],
                  modalities: { input: ['text', 'image'], output: ['text'] },
                  limit: row.limit,
                },
              ]
            }),
          ),
        },
      }),
    )
  }
  if (input.billing) env.OPENAI_AUTH_E2E_BILLING = join(root, 'billing.jsonl')
  if (input.httpStream?.eofAfterBilling)
    env.OPENAI_AUTH_E2E_EOF_AFTER_BILLING = '1'
  if (input.routingRefusal)
    env.OPENAI_AUTH_E2E_ROUTING_REFUSAL = join(root, 'routing-refusal.jsonl')
  const savedResetTrace = join(root, 'saved-reset.jsonl')
  const readSavedReset = () =>
    existsSync(savedResetTrace)
      ? readFileSync(savedResetTrace, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as SavedResetTrace)
      : []
  if (input.savedReset) {
    const { waits, waitMs } = input.savedReset
    env.OPENAI_AUTH_E2E_SAVED_RESET = JSON.stringify({
      trace: savedResetTrace,
      waits,
      waitMs,
      first: MOCK_ACCOUNTS.B.id,
      second: MOCK_ACCOUNTS.V.id,
    })
  }
  if (input.accountChoice) {
    env.OPENAI_AUTH_E2E_ACCOUNT_CHOICE = JSON.stringify({
      ...input.accountChoice,
      trace: choiceTracePath,
      first: MOCK_ACCOUNTS.B.id,
      second: MOCK_ACCOUNTS.V.id,
    })
  }
  // The pool is seeded where versions before the move kept it; the plugin
  // moves its runtime files into the state home at its first start.
  seedPool(configDir, input.accounts, input.mode)
  const runtimeDir = runtimeStateDir(isolated.XDG_STATE_HOME, configDir)
  if (input.upgrade) {
    const dataDir = join(isolated.XDG_DATA_HOME, 'opencode')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      join(dataDir, 'auth.json'),
      JSON.stringify({ openai: POOL_PLACEHOLDER }),
    )
    env.OPENAI_AUTH_E2E_DESTINATIONS = join(root, 'destinations.jsonl')
  }
  let daemon: MockDaemon | undefined
  if (input.vault) {
    daemon = await startMockDaemon({
      directory: root,
      credentials: input.vaultSeats
        ? {
            'chatgpt:openai': vaultSeatLogin('user-s1', MOCK_ACCOUNTS.S1.id, {
              payload: JSON.stringify({ access_token: MOCK_ACCOUNTS.S1.token }),
            }),
            'chatgpt:openai:s2': vaultSeatLogin(
              'user-s2',
              MOCK_ACCOUNTS.S2.id,
              {
                payload: JSON.stringify({
                  access_token: MOCK_ACCOUNTS.S2.token,
                }),
              },
            ),
          }
        : {
            'oauth:openai:work': vaultLogin(MOCK_ACCOUNTS.V.id, {
              record_version: VAULT_RECORD_VERSION,
            }),
            ...(input.savedReset || input.accountChoice
              ? {
                  'oauth:openai:other': vaultLogin(MOCK_ACCOUNTS.B.id, {
                    payload: JSON.stringify({
                      access_token: MOCK_ACCOUNTS.B.token,
                    }),
                  }),
                }
              : {}),
          },
    })
    env.OPENAI_AUTH_E2E_CLAUSTRUM = daemon.connectionFile
    if (input.hostedVault) env.CORTEXKIT_VAULT_HOST = 'thalamus'
    // An approved enrollment, as Connect in `opencode auth login` leaves it.
    const paths = vaultPaths(
      vaultStateDir(join(configDir, 'openai-auth-state.json')),
      'opencode',
    )
    mkdirSync(join(paths.tokenPath, '..'), { recursive: true, mode: 0o700 })
    if (!input.hostedVault)
      writeFileSync(
        paths.tokenPath,
        JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
        { mode: 0o600 },
      )
    writeFileSync(join(configDir, OLD_SESSIONS), OLD_SESSIONS_TEXT, {
      mode: 0o600,
    })
  }
  const model = input.model ?? 'gpt-5.5'
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify(
      {
        plugins: [
          input.reload
            ? reloadPlugin
            : input.upgrade
              ? upgradePlugin
              : (input.plugin ?? serverPlugin),
        ],
        providers: {
          openai: {
            settings: {
              // Prepare exactly the credential selected for this scenario.
              // An old auth.json alone must not activate pool routing.
              ...(input.preparePoolCredential === false || input.poolLogin
                ? {}
                : { apiKey: input.apiKey ?? PLACEHOLDER }),
              ...(input.upgrade === 'default'
                ? {}
                : { baseURL: `${mock.url}/v1` }),
              transport: input.transport,
            },
            models: {
              'gpt-5.5': { name: 'GPT-5.5 (mock)' },
              ...(input.modelFacts
                ? {}
                : {
                    'gpt-6-sol': { name: 'GPT-6 Sol (mock)' },
                    'gpt-6.1-sol': { name: 'GPT-6.1 Sol (mock)' },
                    'gpt-6.1-terra': { name: 'GPT-6.1 Terra (mock)' },
                  }),
            },
          },
        },
      },
      null,
      2,
    ),
  )
  if (input.projectConfig !== undefined)
    writeFileSync(join(project, 'opencode.json'), input.projectConfig)

  const port = await freePort()
  const serverURL = `http://127.0.0.1:${port}`
  const serverLog: string[] = []
  const server = Bun.spawn(
    [
      cli,
      'serve',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port),
      '--print-logs',
      '--log-level',
      input.projectConfig === undefined ? 'info' : 'debug',
    ],
    { cwd: project, env, stdout: 'pipe', stderr: 'pipe' },
  )
  const serverOutput = Promise.all([
    collect(server.stdout, serverLog),
    collect(server.stderr, serverLog),
  ])
  const stdout: string[] = []
  const clientLog: string[] = []
  const exits: Array<number | null> = []
  let exported = ''
  let reportedModels: EditableModel[] = []
  let reportedChunkTimeout: number | false | undefined
  try {
    await waitForServer(serverURL, server)
    if (input.poolLogin) {
      // Select the plugin's sign-in after bootstrap imports the legacy login;
      // a config API key does not replace the imported active credential.
      const response = await fetch(`${serverURL}/api/credential`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          integrationID: 'openai',
          label: 'openai-auth upgrade pool',
          value: placeholderCredential({
            integrationID: 'openai',
            methodID: POOL_BROWSER_METHOD,
            now: POLICY_NOW,
          }),
          activate: true,
        }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok)
        throw new Error(
          `pool credential creation failed (${response.status}): ${await response.text()}`,
        )
      const created = (await response.json()) as { data?: { active?: boolean } }
      if (!created.data?.active)
        throw new Error('the host did not activate the pool credential')
    }
    if (input.reload) {
      const response = await fetch(`${serverURL}/api/location`, {
        headers: { authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}` },
      })
      if (!response.ok)
        throw new Error(`location setup answered ${response.status}`)
      await response.body?.cancel()
      const trace = () =>
        existsSync(env.OPENAI_AUTH_E2E_RELOAD_TRACE ?? '')
          ? readFileSync(env.OPENAI_AUTH_E2E_RELOAD_TRACE ?? '', 'utf8')
          : ''
      const waitForSetup = async (event: string) => {
        const deadline = Date.now() + 30_000
        while (!trace().includes(`"event":"${event}"`)) {
          if (Date.now() >= deadline)
            throw new Error(
              `plugin reload never reached ${event}: ${trace()}\n${serverLog.join('')}`,
            )
          await Bun.sleep(50)
        }
      }
      await waitForSetup('old-setup')
      writeFileSync(
        join(reloadPlugin, 'index.js'),
        [
          `import plugin from '${PACKAGE_NAME}/server'`,
          "import { appendFileSync } from 'node:fs'",
          "export default { id: 'openai-auth-reload-probe', async setup(ctx) {",
          '  const dispose = await plugin.setup(ctx)',
          '  appendFileSync(process.env.OPENAI_AUTH_E2E_RELOAD_TRACE, JSON.stringify({event:"new-setup"}) + "\\n")',
          '  return dispose',
          '} }',
        ].join('\n'),
      )
      await waitForSetup('new-setup')
      // Bare timers are not owned by the host's plugin scope. Observe the old
      // generation after replacement, not just while its cleanup was pending.
      await Bun.sleep(100)
    }
    if (input.login) {
      const login = await runCli(
        [
          'auth',
          'login',
          'openai',
          '--server',
          serverURL,
          '--method',
          input.login === 'vault'
            ? 'openai-auth-vault'
            : 'openai-auth-pool-browser',
        ],
        project,
        env,
      )
      exits.push(login.exit)
      clientLog.push(`--- login ---\n${login.stdout}\n${login.stderr}`)
      const dump = await runCli(
        ['auth', 'export', '--server', serverURL],
        project,
        env,
      )
      exported = dump.stdout
      clientLog.push(`--- export ---\n${dump.stdout}\n${dump.stderr}`)
    }
    for (const [index, turn] of input.turns.entries()) {
      if (turn.reject) mock.reject(turn.reject.account, turn.reject.mode)
      for (const reply of turn.replies ?? [])
        mock.reject(reply.account, reply.mode)
      if (turn.withdrawModelList) {
        writeTrust('withdrawn')
        // A trusted answer may be reused for one second.
        await Bun.sleep(1_100)
        wireAtWithdrawal = mock.records.length
      }
      const args = [
        'run',
        '--server',
        serverURL,
        '--format',
        'json',
        '--model',
        `openai/${model}${turn.variant ? `#${turn.variant}` : ''}`,
        ...(index > 0 ? ['--continue'] : []),
        `Turn ${index + 1}: say hello.`,
      ]
      let aborted = false
      const interrupted =
        input.savedReset?.interrupt && index === input.turns.length - 1
          ? interruptSavedReset(readSavedReset, serverURL)
          : undefined
      const result = await runCli(args, project, env, async (line) => {
        if (!input.httpStream?.abortBeforeTerminal || aborted || !line.trim())
          return
        const event = JSON.parse(line)
        if (event.type !== 'text') return
        aborted = true
        const response = await fetch(
          `${serverURL}/api/session/${event.sessionID}/interrupt`,
          {
            method: 'POST',
            headers: { authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}` },
          },
        )
        if (!response.ok)
          throw new Error(`session interrupt answered ${response.status}`)
        await response.body?.cancel()
      })
      if (interrupted) {
        await interrupted
        // Long enough for several more questions, had the wait gone on.
        await Bun.sleep(3 * (input.savedReset?.waitMs ?? 0))
      }
      exits.push(result.exit)
      stdout.push(result.stdout)
      clientLog.push(`--- turn ${index + 1} stderr ---\n${result.stderr}`)
    }
    if (input.modelFacts || input.inspectModels) {
      // Serve can report an empty catalog during startup, so inspect it only
      // after the host has attempted a turn with the transformed catalog.
      const response = await fetch(`${serverURL}/api/model`, {
        headers: { authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}` },
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok)
        throw new Error(
          `/api/model answered ${response.status}: ${await response.text()}`,
        )
      const { data } = (await response.json()) as {
        data: Array<EditableModel & { providerID: string }>
      }
      clientLog.push(
        `host model list: ${JSON.stringify(data.map(({ id, providerID, enabled }) => ({ id, providerID, enabled })))}`,
      )
      reportedModels = data.filter(({ providerID }) => providerID === 'openai')
    }
    if (input.inspectProvider) {
      const response = await fetch(`${serverURL}/api/provider/openai`, {
        headers: { authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}` },
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok)
        throw new Error(`/api/provider/openai answered ${response.status}`)
      const { data } = (await response.json()) as {
        data: { settings?: { chunkTimeout?: number | false } }
      }
      reportedChunkTimeout = data.settings?.chunkTimeout
    }
  } finally {
    server.kill('SIGTERM')
    const timer = setTimeout(() => server.kill('SIGKILL'), 15_000)
    await server.exited
    clearTimeout(timer)
    await serverOutput
    await mock.stop()
    await daemon?.stop()
  }
  const read = (path: string) => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return {}
    }
  }
  const config = read(join(configDir, 'openai-auth.json'))
  const state = read(join(runtimeDir, 'openai-auth-state.json'))
  const readText = (path: string) =>
    existsSync(path) ? readFileSync(path, 'utf8') : null
  const runtime = {
    marker: read(join(runtimeDir, 'layout.json')),
    moved: Object.fromEntries(
      [OLD_VAULT_TOKEN, OLD_SESSIONS].map((relative) => [
        relative,
        readText(join(runtimeDir, relative)),
      ]),
    ),
    leftInConfig: [
      'openai-auth-state.json',
      'openai-auth-vault',
      'openai-auth-sessions.json',
      OLD_SESSIONS,
    ].filter((name) => existsSync(join(configDir, name))),
  }
  let pluginLog = ''
  try {
    pluginLog = readFileSync(isolated.OPENCODE_OPENAI_AUTH_LOG_FILE, 'utf8')
  } catch {}
  const destinations =
    input.upgrade && existsSync(env.OPENAI_AUTH_E2E_DESTINATIONS!)
      ? readFileSync(env.OPENAI_AUTH_E2E_DESTINATIONS!, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string)
      : []
  const retries = existsSync(env.OPENAI_AUTH_E2E_RETRIES!)
    ? readFileSync(env.OPENAI_AUTH_E2E_RETRIES!, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : []
  const billingReports =
    input.billing && existsSync(env.OPENAI_AUTH_E2E_BILLING!)
      ? readFileSync(env.OPENAI_AUTH_E2E_BILLING!, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
  const routingAsks =
    input.routingRefusal && existsSync(env.OPENAI_AUTH_E2E_ROUTING_REFUSAL!)
      ? readFileSync(env.OPENAI_AUTH_E2E_ROUTING_REFUSAL!, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
  const savedReset = readSavedReset()
  const choiceTrace = existsSync(choiceTracePath)
    ? readFileSync(choiceTracePath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChoiceTrace)
    : []
  const diagnostics = [
    `saved reset: ${JSON.stringify(savedReset)}`,
    `account choice: ${JSON.stringify(choiceTrace)}`,
    `exported credential: ${exported}`,
    `destinations: ${JSON.stringify(destinations)}`,
    `runtime files: ${JSON.stringify(runtime)}`,
    `vault reports: ${JSON.stringify(daemon?.reports ?? [])}`,
    `wire: ${JSON.stringify(mock.records)}`,
    `samples: ${JSON.stringify(mock.samples)}`,
    `stdout: ${JSON.stringify(stdout)}`,
    `retries: ${JSON.stringify(retries)}`,
    `HTTP streams: ${JSON.stringify(mock.httpStreams)}`,
    `billing: ${JSON.stringify(billingReports)}`,
    `routing asks: ${JSON.stringify(routingAsks)}`,
    ...clientLog,
    `--- plugin log (tail) ---\n${pluginLog.slice(-6000)}`,
    `--- host log (tail) ---\n${serverLog.join('').slice(-6000)}`,
  ].join('\n')
  const reloadTrace = existsSync(env.OPENAI_AUTH_E2E_RELOAD_TRACE ?? '')
    ? readFileSync(env.OPENAI_AUTH_E2E_RELOAD_TRACE ?? '', 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : []
  const heartbeatLayouts =
    read(
      join(
        isolated.XDG_STATE_HOME,
        'cortexkit',
        'openai-auth',
        'processes',
        `${server.pid}.json`,
      ),
    ).layouts ?? {}
  rmSync(root, { recursive: true, force: true })
  return {
    reportedModels,
    reportedChunkTimeout,
    configDiagnostics: serverLog.filter((line) =>
      line.includes('configuration normalization diagnostic'),
    ),
    routingAsks,
    savedReset,
    choiceTrace,
    billingReports,
    httpStreams: mock.httpStreams,
    destinations,
    wire: [...mock.records],
    samples: [...mock.samples],
    ...(wireAtWithdrawal === undefined ? {} : { wireAtWithdrawal }),
    vaultReports: [...(daemon?.reports ?? [])],
    stdout,
    retries,
    exits,
    config,
    state,
    exported,
    runtime,
    diagnostics,
    reloadTrace,
    heartbeatLayouts,
  }
}

/** Interrupts the session once routing has made its request wait twice. */
async function interruptSavedReset(
  read: () => SavedResetTrace[],
  serverURL: string,
) {
  const deadline = Date.now() + 60_000
  for (;;) {
    const waits = read().filter(
      ({ ask }) => ask?.exhausted?.account === MOCK_ACCOUNTS.V.id,
    )
    const [, second] = waits
    if (second) {
      const response = await fetch(
        `${serverURL}/api/session/${second.sessionID}/interrupt`,
        {
          method: 'POST',
          headers: { authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}` },
        },
      )
      await response.body?.cancel()
      if (!response.ok)
        throw new Error(`session interrupt answered ${response.status}`)
      return
    }
    if (Date.now() > deadline)
      throw new Error('routing never made the request wait')
    await Bun.sleep(50)
  }
}

/** Runs the assertions and prints the scenario's evidence when one fails. */
function verify(result: ScenarioResult, assertions: () => void) {
  // OPENAI_AUTH_OPENCODE2_E2E_VERBOSE=1 prints the evidence of passing runs too.
  if (process.env.OPENAI_AUTH_OPENCODE2_E2E_VERBOSE === '1')
    console.error(result.diagnostics)
  try {
    assertions()
  } catch (error) {
    console.error(result.diagnostics)
    throw error
  }
}

/** Agent-loop requests: HTTP requests with tools, WebSocket frames. */
const primaries = (wire: WireRecord[]) =>
  wire.filter((record) =>
    record.transport === 'http'
      ? record.action === 'request' && record.kind === 'primary'
      : record.action === 'frame',
  )
const pick = (entries: readonly object[], ...keys: string[]) =>
  entries.map((entry) =>
    keys.map((key) => (entry as Record<string, unknown>)[key] ?? '').join(':'),
  )
/** The agent-loop samples of one transport, in order. */
const samplesOn = (result: ScenarioResult, transport: 'http' | 'ws') =>
  result.samples.filter((sample) => sample.transport === transport)
type SentBody = {
  previous_response_id?: string
  reasoning?: { effort?: string }
  input: Array<{
    type?: string
    role?: string
    content?: unknown
    reasoning?: unknown
  }>
}
const bodyOf = (sample: WireSample | undefined) =>
  (sample?.body ?? { input: [] }) as SentBody
const EFFORT_UPDATE_HIGH = {
  type: 'configuration_update',
  reasoning: { effort: 'high' },
}

/** The Codex client identity, as OpenCode 1 sends it. */
function expectCodexClient(headers: Record<string, string>) {
  expect(headers.version).toBe(CODEX_VERSION)
  expect(headers['user-agent']).toBe(CODEX_USER_AGENT)
  expect(headers.originator).toBe('codex_exec')
  expect(headers['session-id']).toBeTruthy()
}

const usedOn = (result: ScenarioResult, row: string) =>
  result.config.commonAuthPool?.rows?.[row]?.quota?.limits?.find(
    (limit) => limit.usedPercent !== undefined,
  )?.usedPercent

/**
 * Holds for every scenario: every request on the wire carried a pool
 * account's bearer with that account's `chatgpt-account-id`, and none
 * carried the host's placeholder.
 */
function expectOnlyPoolAccountsOnWire(result: ScenarioResult) {
  expect(result.wire.length).toBeGreaterThan(0)
  expect(result.wire.filter((record) => record.forbiddenSeen)).toEqual([])
  expect(result.wire.filter((record) => record.identity === 'none')).toEqual([])
  for (const record of result.wire) {
    if (record.identity === 'none') continue
    expect(record.accountHeader).toBe(MOCK_ACCOUNTS[record.identity].id)
  }
}

describe('limit host readiness', () => {
  test('OpenCode 2 waits through startup 503s until authenticated /api/info is ready', async () => {
    const requests: { path: string; authorization: string | null }[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        requests.push({
          path: new URL(request.url).pathname,
          authorization: request.headers.get('authorization'),
        })
        return new Response('info', {
          status: requests.length <= 3 ? 503 : 200,
        })
      },
    })
    try {
      await waitForHostReady(server.url.origin, 2, {
        authorization: 'Basic unit-test',
      })
      expect(requests).toEqual(
        Array.from({ length: 4 }, () => ({
          path: '/api/info',
          authorization: 'Basic unit-test',
        })),
      )
    } finally {
      await server.stop(true)
    }
  })

  test('OpenCode 1 keeps its listening-socket readiness behavior', async () => {
    let requests = 0
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        requests++
        return new Response('not a health endpoint', { status: 404 })
      },
    })
    try {
      await waitForHostReady(server.url.origin, 1)
      expect(requests).toBe(1)
    } finally {
      await server.stop(true)
    }
  })
})

describe.skipIf(!ENABLED)('openai-auth on OpenCode 2 (real host)', () => {
  test('legacy OpenAI chunkTimeout config overrides the default without changing native WebSocket request bytes', async () => {
    const scenario = {
      transport: 'websocket',
      accounts: ['A'],
      turns: [{}],
      inspectProvider: true,
    } satisfies Parameters<typeof runScenario>[0]
    const baseline = await runScenario(scenario)
    const configured = await runScenario({
      ...scenario,
      projectConfig:
        '{"provider":{"openai":{"options":{"chunkTimeout":120000}}}}',
    })
    const wireBytes = (result: ScenarioResult) =>
      samplesOn(result, 'ws').map(({ bodyText }) =>
        // Two separate sessions have different local paths, IDs and timestamps.
        // Normalize only their values, leaving the rest of the wire bytes intact.
        bodyText
          .replaceAll(/oai-oc2-e2e-[\w-]+/g, 'oai-oc2-e2e-ROOT')
          .replaceAll(
            /("(?:prompt_cache_key|x-codex-installation-id|x-codex-window-id|x-codex-ws-stream-request-start-ms)":")[^"]+/g,
            '$1value',
          )
          .replaceAll(
            /(\\"(?:session_id|thread_id|turn_id|window_id)\\":\\")[^\\]+/g,
            '$1value',
          )
          .replaceAll(/(\\"turn_started_at_unix_ms\\":)\d+/g, '$1time'),
      )

    verify(baseline, () => {
      expect(baseline.exits).toEqual([0])
      expect(baseline.reportedChunkTimeout).toBe(300_000)
      expect(samplesOn(baseline, 'ws')).toHaveLength(1)
      expectOnlyPoolAccountsOnWire(baseline)
    })
    verify(configured, () => {
      expect(configured.exits).toEqual([0])
      expect(configured.configDiagnostics).toEqual([])
      expect(configured.reportedChunkTimeout).toBe(120_000)
      expectOnlyPoolAccountsOnWire(configured)
      expect(wireBytes(configured)).toEqual(wireBytes(baseline))
    })
  }, 240_000)

  test('Thalamus routing refuses both the cold primary and title without a send or retry', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: [],
      turns: [{}],
      vault: true,
      plugin: vaultPlugin,
      routingRefusal: true,
      inspectModels: true,
    })
    try {
      // OpenCode picks the first eligible Luna model for titles. Without
      // the filter it used gpt-6-luna-healthcare, which ChatGPT refuses.
      const titleModel = 'gpt-6-luna'
      expect(result.routingAsks.map((ask) => ask.modelId).sort()).toEqual([
        'gpt-5.5',
        titleModel,
      ])
      expect(
        result.reportedModels.find(({ id }) => id === titleModel)?.enabled,
      ).toBe(true)
      expect(result.routingAsks.every((ask) => ask.refusals === true)).toBe(
        true,
      )
      expect(primaries(result.wire)).toEqual([])
      expect(result.samples).toEqual([])
      expect(result.vaultReports).toEqual([])
      expect(result.stdout.join('')).toContain(
        'Thalamus routing declined this request, so it was not sent.',
      )
      expect(result.retries).toEqual([])
    } catch (error) {
      throw new Error(`${String(error)}\n${result.diagnostics}`)
    }
  }, 240_000)

  // Counts only the questions after V was used up: the feature's own wait.
  const savedResetAsks = (result: ScenarioResult) =>
    result.savedReset.filter(
      ({ ask }) => ask?.exhausted?.account === MOCK_ACCOUNTS.V.id,
    )
  const savedResetWaits = (result: ScenarioResult) =>
    result.savedReset.flatMap(({ wait }) =>
      wait?.reason === 'account_free' ? wait : [],
    )
  const savedResetTurns: Turn[] = [
    { reject: { account: 'B', mode: 'proved-limit' } },
    {
      replies: [
        { account: 'V', mode: 'tool-call' },
        { account: 'V', mode: 'proved-limit' },
      ],
    },
  ]
  for (const transport of ['http', 'websocket'] as const) {
    test.each([{ retry: false }, { retry: true }])(
      `${transport}: account choice after a tool (retry=$retry)`,
      async ({ retry }) => {
        const afterChange: Turn['replies'] = retry
          ? [
              { account: 'V', mode: 'service-unavailable' },
              { account: 'B', mode: 'tool-call' },
            ]
          : [{ account: 'V', mode: 'tool-call' }]
        const result = await runScenario({
          transport,
          accounts: [],
          turns: [
            { replies: [{ account: 'B', mode: 'tool-call' }, ...afterChange] },
          ],
          vault: true,
          hostedVault: true,
          plugin: vaultPlugin,
          accountChoice: { retry },
        })
        verify(result, () => {
          expect(result.exits).toEqual([0])
          expectOnlyPoolAccountsOnWire(result)
          const expected: ChoiceTrace[] = [
            { event: 'ask', step: 'main', choice: 'first' },
            { event: 'send', identity: 'B', rejected: 'tool-call' },
            { event: 'change', choice: 'second' },
            { event: 'ask', step: 'main', choice: 'second' },
            {
              event: 'send',
              identity: 'V',
              rejected: retry ? 'service-unavailable' : 'tool-call',
            },
          ]
          if (retry) {
            expected.push(
              { event: 'change', choice: 'first' },
              { event: 'ask', step: 'main', choice: 'first' },
              { event: 'send', identity: 'B', rejected: 'tool-call' },
            )
          }
          expected.push({ event: 'send', identity: retry ? 'B' : 'V' })
          // The mock identifies a send only when its bearer and account header both match.
          expect(result.choiceTrace).toEqual(expected)
          const primary = primaries(result.wire)
          expect(primary.map(({ transport }) => transport)).toEqual(
            expected.flatMap(({ event }) =>
              event === 'send' ? [transport === 'http' ? 'http' : 'ws'] : [],
            ),
          )
          if (transport === 'websocket') {
            expect(primary[1]?.connection).not.toBe(primary[0]?.connection)
            expect(primary.at(-1)?.connection).toBe(primary.at(-2)?.connection)
            const last = bodyOf(samplesOn(result, 'ws').at(-1))
            expect(last.previous_response_id).toBeDefined()
            expect(last.input.map(({ type }) => type)).toEqual([
              'function_call_output',
            ])
          }
        })
      },
      90_000,
    )

    test(`${transport}: a tool turn whose last account is used up waits for a saved reset and finishes on the reopened account`, async () => {
      // Set the number of 2.5-second waits higher to hold the retry hook for
      // as long as a real reset can take.
      const waits = Number(process.env.OPENAI_AUTH_E2E_SAVED_RESET_WAITS ?? 2)
      const result = await runScenario({
        transport,
        accounts: [],
        turns: savedResetTurns,
        vault: true,
        hostedVault: true,
        plugin: vaultPlugin,
        savedReset: { waits, waitMs: 2_500 },
      })
      verify(result, () => {
        expect(result.exits).toEqual([0, 0])
        expectOnlyPoolAccountsOnWire(result)
        expect(pick(primaries(result.wire), 'identity', 'rejected')).toEqual([
          'B:proved-limit',
          'V:',
          'V:tool-call',
          'V:proved-limit',
          'B:',
        ])
        const asks = savedResetAsks(result)
        expect(asks).toHaveLength(waits + 1)
        expect(asks.at(-1)!.at - asks[0]!.at).toBeGreaterThanOrEqual(
          waits * 2_500,
        )
        for (const { ask } of asks) {
          expect(ask).toMatchObject({
            mode: 'continue',
            waits_for_capacity: true,
            request_id: asks[0]!.ask!.request_id,
          })
          // B still carries the limit mark and the 100% reading of turn one.
          expect(
            ask!
              .candidates!.accounts.map((account) => account.account_id)
              .sort(),
          ).toEqual([MOCK_ACCOUNTS.B.id, MOCK_ACCOUNTS.V.id])
        }
        const reports = savedResetWaits(result)
        expect(reports.map(({ phase, outcome }) => outcome ?? phase)).toEqual(
          Array(waits).fill(['start', 'resumed']).flat(),
        )
        // The reopened account got the finished tool call once, with its result.
        const sent = JSON.stringify(result.samples.at(-1)?.body)
        expect(sent.match(/"type":"function_call"/g)).toHaveLength(1)
        expect(sent.match(/"type":"function_call_output"/g)).toHaveLength(1)
        expect(result.stdout[1]).toContain('TOOL-SENTINEL')
        expect(result.stdout[1]).toContain('-B')
      })
    }, 240_000)

    test(`${transport}: interrupting a wait for a saved reset ends it and sends nothing`, async () => {
      const result = await runScenario({
        transport,
        accounts: [],
        turns: savedResetTurns,
        vault: true,
        hostedVault: true,
        plugin: vaultPlugin,
        savedReset: { waits: 100, waitMs: 2_500, interrupt: true },
      })
      verify(result, () => {
        expect(pick(primaries(result.wire), 'identity', 'rejected')).toEqual([
          'B:proved-limit',
          'V:',
          'V:tool-call',
          'V:proved-limit',
        ])
        expect(savedResetAsks(result)).toHaveLength(2)
        const reports = savedResetWaits(result)
        expect(reports.map(({ phase, outcome }) => outcome ?? phase)).toEqual([
          'start',
          'resumed',
          'start',
          'cancelled',
        ])
        expect(result.diagnostics).not.toMatch(/unhandled ?rejection/i)
      })
    }, 240_000)
  }

  for (const transport of ['http', 'websocket'] as const)
    test(`${transport}: a model list withdrawn between turns ends the next turn with the refusal and sends nothing`, async () => {
      const result = await runScenario({
        transport,
        accounts: ['A', 'B'],
        turns: [{}, { withdrawModelList: true }],
        modelListTrust: true,
      })
      verify(result, () => {
        expectOnlyPoolAccountsOnWire(result)
        expect(primaries(result.wire)).toHaveLength(1)
        expect(result.stdout[0]).not.toContain(CATALOG_TRUST_REFUSED_MESSAGE)
        expect(result.stdout[1]).toContain(CATALOG_TRUST_REFUSED_MESSAGE)
        expect(result.wire).toHaveLength(result.wireAtWithdrawal ?? -1)
        expect(result.retries).toEqual([])
      })
    }, 240_000)

  const acceptance = (
    options: Omit<
      Parameters<typeof runLimitAcceptance>[0],
      'host' | 'binary' | 'plugin' | 'wrapperRoot'
    >,
  ) =>
    runLimitAcceptance({
      host: 2,
      binary: cli,
      plugin: `${PACKAGE_NAME}/server`,
      wrapperRoot: packedConsumer,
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
        expect(
          result.wire.filter((row) => row.kind === 'primary'),
        ).toMatchObject([
          {
            identity: 'V',
            accountHeader: MOCK_ACCOUNTS.V.id,
            forbiddenSeen: false,
          },
        ])
        expect(result.wire.filter((row) => row.identity === 'none')).toEqual([])
        expect(result.samples[0]?.headers.authorization).toBe(
          `Bearer ${MOCK_ACCOUNTS.V.token}`,
        )
        expect(result.wireBeforeRoster).toEqual([])
      })
    }, 240_000)
  }

  for (const transport of ['http', 'websocket'] as const) {
    test(`${transport} records limit feedback before the zero-delay choice of B`, async () => {
      const result = await acceptance({
        transport,
        setting: 0,
        turns: [{ reject: 'usage-limit' }],
      })
      checkAcceptance(result, () => {
        expect(
          result.wire
            .filter((row) => row.kind === 'primary')
            .map((row) => row.identity),
        ).toEqual(['V', 'B'])
        expect(
          result.trace.filter((event) => event.event === 'retry'),
        ).toMatchObject([{ retry: true, delay: 0 }])
        expect(result.limits?.marks.length).toBeGreaterThan(0)
        expect(result.results[0]?.stdout).toContain('-B')
      })
    }, 240_000)

    test(`${transport} short explicit hold wakes on A once and does not chain`, async () => {
      const result = await acceptance({
        transport,
        turns: [{}, { reject: 'short-limit', rejectAgain: 'short-limit' }],
      })
      checkAcceptance(result, () => {
        const primary = result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity)
        expect(primary).toEqual(['V', 'V', 'V', 'B'])
        const retries = result.trace.filter((event) => event.event === 'retry')
        expect(retries.map((event) => event.delay)).toEqual([1000, 0])
        expect(retries.map((event) => event.now)).toEqual([
          POLICY_NOW,
          POLICY_NOW + 1000,
        ])
        expect(result.results[1]?.stdout).toContain('-B')
      })
    }, 240_000)
  }

  test('setting zero vetoes final retry with no provider resend', async () => {
    const result = await acceptance({
      setting: 0,
      blockedAlternative: true,
      turns: [{ reject: 'short-limit' }],
    })
    checkAcceptance(result, () => {
      expect(
        result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V'])
      expect(
        result.trace.filter((event) => event.event === 'retry'),
      ).toMatchObject([{ retry: false }])
    })
  }, 240_000)

  test('a new user prompt restores the same-account hold allowance', async () => {
    const result = await acceptance({
      turns: [{}, { reject: 'short-limit' }, { reject: 'short-limit' }],
    })
    checkAcceptance(result, () => {
      expect(
        result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V', 'V', 'V', 'V', 'V'])
      expect(
        result.trace
          .filter((event) => event.event === 'retry')
          .map((event) => event.delay),
      ).toEqual([1000, 1000])
      expect(
        result.results.every((turn) => turn.stdout.includes('MOCK-HTTP-REPLY')),
      ).toBe(true)
    })
  }, 240_000)

  test('live marks steer a new location and survive a host restart', async () => {
    const result = await acceptance({
      setting: 0,
      turns: [
        { reject: 'usage-limit' },
        { otherLocation: true },
        { restart: true },
      ],
    })
    checkAcceptance(result, () => {
      expect(new Set(result.pids).size).toBe(2)
      expect(
        result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V', 'B', 'B', 'B'])
      expect(result.limits?.marks.length).toBeGreaterThan(0)
    })
  }, 240_000)

  test('pre-output failure reroutes but post-output text is not replayed', async () => {
    const before = await acceptance({
      transport: 'websocket',
      setting: 0,
      turns: [{ reject: 'failed-before-output' }],
    })
    checkAcceptance(before, () => {
      expect(
        before.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V', 'B'])
    })
    const after = await acceptance({
      transport: 'websocket',
      setting: 0,
      turns: [{ reject: 'failed-after-text' }],
    })
    checkAcceptance(after, () => {
      expect(
        after.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V'])
      expect(after.results[0]?.stdout.match(/DO-NOT-REPLAY/g)).toHaveLength(1)
      expect(
        after.trace.filter((event) => event.event === 'retry'),
      ).toMatchObject([{ retry: false }])
    })
  }, 240_000)

  for (const mode of ['cut-after-text', 'cut-after-tool'] as const) {
    test(`websocket: ${mode} continues on the same account without replay`, async () => {
      const result = await acceptance({
        transport: 'websocket',
        turns: [{ reject: mode }],
      })
      checkAcceptance(result, () => {
        expect(
          result.wire
            .filter((row) => row.kind === 'primary')
            .map((row) => row.identity),
        ).toEqual(['V', 'V'])
        expect(
          result.trace.filter((event) => event.event === 'retry'),
        ).toMatchObject([{ retry: true }])
        const events = result.results[0]!.stdout.trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        const texts = events.filter((event) => event.type === 'text')
        const text = texts.map((event) => event.part.text).join('')
        const finalText = texts.at(-1)!.part
        expect(finalText.text).toMatch(/^MOCK-WS-REPLY-\d+-V$/)
        const retries = events.filter((event) => event.type === 'retry')
        expect(retries).toHaveLength(1)
        expect(retries[0]).toMatchObject({
          error: { type: 'provider.transport' },
        })
        expect(events.indexOf(retries[0])).toBeLessThan(
          events.indexOf(texts.at(-1)),
        )
        const decisions = result.pluginLog
          .split('\n')
          .filter((line) => line.includes('opencode2 auth retry decision'))
        expect(decisions).toHaveLength(1)
        expect(decisions[0]).toMatch(
          /INFO.*"reason":"continue-same-account","retry":true/,
        )
        expect(result.cuts).toMatchObject([
          {
            code: mode === 'cut-after-tool' ? 1006 : 1012,
            afterTool: mode === 'cut-after-tool',
          },
        ])
        expect(events.at(-1)).toMatchObject({
          type: 'step_finish',
          part: { reason: 'stop', messageID: finalText.messageID },
        })
        if (mode === 'cut-after-text') {
          expect(finalText.messageID).not.toBe(texts[0].part.messageID)
          expect(text.match(/DO-NOT-REPLAY/g)).toHaveLength(1)
          expect(events.filter((event) => event.type === 'tool_use')).toEqual(
            [],
          )
        } else {
          expect(finalText.messageID).not.toBe(
            events.find((event) => event.type === 'tool_use').part.messageID,
          )
          expect(
            events.filter((event) => event.type === 'tool_use'),
          ).toMatchObject([
            {
              part: {
                tool: 'read',
                state: {
                  status: 'completed',
                  output: expect.stringContaining('TOOL-SENTINEL'),
                },
              },
            },
          ])
          expect(
            events.filter((event) => event.type === 'tool_use'),
          ).toHaveLength(1)
          expect(JSON.stringify(result.samples[1]?.body)).toContain(
            'TOOL-SENTINEL',
          )
        }
      })
    }, 240_000)
  }

  for (const transport of ['http', 'websocket'] as const) {
    /** The parts of a request body that an account switch could get wrong. */
    const history = (sample: WireSample | undefined) => {
      const { input, previous_response_id } = bodyOf(sample)
      const sent = (type: string) => input.filter((item) => item.type === type)
      return {
        reasoning: sent('reasoning').map(
          (item) => (item as { encrypted_content?: string }).encrypted_content,
        ),
        calls: sent('function_call').length,
        results: sent('function_call_output').length,
        chained: previous_response_id !== undefined,
      }
    }

    test(`${transport}: a cut reply whose account is used up finishes on the other account`, async () => {
      const result = await acceptance({
        transport,
        // The mock closes a WebSocket itself; an HTTP body needs the relay.
        ...(transport === 'http' ? { cutAfterShown: 'DO-NOT-REPLAY' } : {}),
        turns: [
          {
            replies: [
              'reasoned-tool-call',
              'reasoned-cut-after-text',
              'proved-limit',
            ],
          },
          {},
        ],
      })
      if (process.env.OPENAI_AUTH_OPENCODE2_E2E_VERBOSE === '1')
        console.error(result.diagnostics, JSON.stringify(result.samples))
      checkAcceptance(result, () => {
        // The first account gets nothing after its limit, nor in the next turn.
        expect(
          pick(
            result.wire.filter((row) => row.kind === 'primary'),
            'identity',
            'rejected',
          ),
        ).toEqual([
          'V:reasoned-tool-call',
          'V:reasoned-cut-after-text',
          'V:proved-limit',
          'B:',
          'B:',
        ])
        const events = result.results[0]!.stdout.trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        const texts = events.filter((event) => event.type === 'text')
        expect(texts.map((event) => event.part.text)).toEqual([
          'DO-NOT-REPLAY',
          expect.stringMatching(/^MOCK-(HTTP|WS)-REPLY-\d+-B$/),
        ])
        expect(events.at(-1)).toMatchObject({
          type: 'step_finish',
          part: { reason: 'stop', messageID: texts[1].part.messageID },
        })
        expect(
          events
            .filter((event) => event.type === 'tool_use')
            .map((event) => event.part.state.status),
        ).toEqual(['completed'])
        expect(
          result.pluginLog
            .split('\n')
            .filter((line) => line.includes('opencode2 auth retry decision'))
            .map((line) => /"reason":"([^"]+)"/.exec(line)?.[1]),
        ).toEqual(['continue-same-account', 'reroute'])
        // The finished tool step goes along whole, with the first account's
        // encrypted reasoning, as after a switch between two turns (below).
        expect(history(result.samples[3])).toEqual({
          reasoning: [encryptedReasoningOf('V')],
          calls: 1,
          results: 1,
          chained: false,
        })
        // The next turn is over and the text is still part of the session.
        expect(result.results[1]?.exit).toBe(0)
        expect(result.session.match(/DO-NOT-REPLAY/g)).toHaveLength(1)
      })
    }, 240_000)

    test(`${transport}: an account switch between two turns sends the first account's encrypted reasoning along`, async () => {
      const result = await acceptance({
        transport,
        turns: [{ replies: ['reasoned-reply'] }, { replies: ['proved-limit'] }],
      })
      if (process.env.OPENAI_AUTH_OPENCODE2_E2E_VERBOSE === '1')
        console.error(result.diagnostics, JSON.stringify(result.samples))
      checkAcceptance(result, () => {
        expect(
          pick(
            result.wire.filter((row) => row.kind === 'primary'),
            'identity',
            'rejected',
          ),
        ).toEqual(['V:reasoned-reply', 'V:proved-limit', 'B:'])
        expect(history(result.samples[2])).toEqual({
          reasoning: [encryptedReasoningOf('V')],
          calls: 0,
          results: 0,
          chained: false,
        })
      })
    }, 240_000)
  }

  test('websocket: a lost network path ends the silent reply and the turn continues', async () => {
    const result = await acceptance({
      transport: 'websocket',
      freezeAfter: 'DO-NOT-REPLAY',
      turns: [{ reject: 'dead-after-text' }],
    })
    checkAcceptance(result, () => {
      expect(
        result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V', 'V'])
      expect(result.results[0]?.stdout).toMatch(/MOCK-WS-REPLY-\d+-V/)
      expect(result.results[0]?.stdout.match(/DO-NOT-REPLAY/g)).toHaveLength(1)
      // Not the idle limit, which would end the wait as well, much later.
      expect(result.pluginLog).toContain('codex socket lost its network path')
      expect(result.pluginLog).toContain('"reason":"continue-same-account"')
    })
  }, 400_000)

  test('websocket: a path lost after a tool call runs the tool once', async () => {
    const result = await acceptance({
      transport: 'websocket',
      freezeAfter: 'response.output_item.done',
      turns: [{ reject: 'dead-after-tool' }],
    })
    checkAcceptance(result, () => {
      const events = result.results[0]!.stdout.trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const tools = events.filter((event) => event.type === 'tool_use')
      expect(tools.map((event) => event.part.state.status)).toEqual([
        'completed',
      ])
      const texts = events.filter((event) => event.type === 'text')
      expect(texts).toHaveLength(1)
      expect(texts[0].part.text).toMatch(/^MOCK-WS-REPLY-\d+-V$/)
      expect(result.pluginLog).toContain('codex socket lost its network path')
      // The model sees one call with one output.
      const input = JSON.stringify(result.samples.at(-1)?.body)
      expect(input.match(/"type":"function_call"/g)).toHaveLength(1)
      expect(input.match(/"type":"function_call_output"/g)).toHaveLength(1)
    })
  }, 400_000)

  test('post-output mixed ownership preserves the host decision without plugin rerouting', async () => {
    const result = await acceptance({
      mixed: true,
      turns: [{ reject: 'failed-after-text' }],
    })
    checkAcceptance(result, () => {
      expect(
        result.wire
          .filter((row) => row.kind === 'primary')
          .map((row) => row.identity),
      ).toEqual(['V', 'V'])
      expect(
        result.wire.some(
          (row) =>
            row.kind === 'other' &&
            row.identity === 'none' &&
            !row.forbiddenSeen,
        ),
      ).toBe(true)
      const host = result.trace.find((event) => event.event === 'host-retry')
      const final = result.trace.find((event) => event.event === 'retry')
      expect(host).toBeDefined()
      expect(final).toMatchObject({
        retry: host?.retry,
        ...(host?.retry ? { delay: host.delay } : {}),
      })
      expect(
        result.trace.some((event) => event.event === 'foreign-title'),
      ).toBe(true)
      expect(result.results[0]?.stdout.match(/DO-NOT-REPLAY/g)).toHaveLength(1)
    })
  }, 240_000)
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'oai-oc2-cli-'))
    cli = hostBinary(2)
    const version = spawnSync(cli, ['--version'], {
      encoding: 'utf8',
    }).stdout.trim()
    if (!version.includes(OPENCODE_CLI_VERSION))
      throw new Error(
        `expected @opencode/cli ${OPENCODE_CLI_VERSION}, found "${version}"`,
      )
    // The plugin as a consumer gets it: the packed package, imported through
    // its `./server` export.
    const { consumer } = installPackedPlugin(join(scratch, 'pack'))
    packedConsumer = consumer
    serverPlugin = join(consumer, 'server-plugin')
    mkdirSync(serverPlugin, { recursive: true })
    writeFileSync(
      join(serverPlugin, 'index.js'),
      [
        `import plugin from '${PACKAGE_NAME}/server'`,
        "import { appendFileSync } from 'node:fs'",
        'export default { ...plugin, async setup(ctx) {',
        '  const dispose = await plugin.setup(ctx)',
        "  const retry = await ctx.session.hook('retry', (draft) => {",
        '    appendFileSync(process.env.OPENAI_AUTH_E2E_RETRIES, JSON.stringify(draft.error) + "\\n")',
        "  }, { providerID: 'openai' })",
        '  return async () => { await retry.dispose(); await dispose?.() }',
        '} }',
        '',
      ].join('\n'),
    )
    reloadPlugin = join(consumer, 'reload-plugin')
    mkdirSync(reloadPlugin, { recursive: true })
    writeFileSync(
      join(reloadPlugin, 'index.js'),
      [
        "import { appendFileSync } from 'node:fs'",
        'const record = (event) => appendFileSync(process.env.OPENAI_AUTH_E2E_RELOAD_TRACE, JSON.stringify({event}) + "\\n")',
        "export default { id: 'openai-auth-reload-probe', async setup(ctx) {",
        "  globalThis[Symbol.for('@cortexkit/openai-auth/opencode-vaults')] ??= new Map()",
        "  globalThis[Symbol.for('cortexkit.openai-auth.v2.commands')] ??= { locations: new Map([[ctx.location.directory, {session: ctx.session, menu: {open() {throw new Error('old menu called')}, apply() {throw new Error('old apply called')}}}]]) }",
        // Model a process-wide owner that outlives the old location's cleanup.
        "  setInterval(() => record('old-tick'), 20).unref()",
        "  record('old-setup')",
        "  return () => record('old-dispose')",
        '} }',
      ].join('\n'),
    )
    // Observe the destination chosen by the real driver before redirecting
    // Codex traffic to loopback. Platform traffic is recorded and refused.
    upgradePlugin = join(consumer, 'upgrade-plugin')
    mkdirSync(upgradePlugin, { recursive: true })
    writeFileSync(
      join(upgradePlugin, 'index.js'),
      [
        `import plugin from '${PACKAGE_NAME}/server'`,
        "import { appendFileSync } from 'node:fs'",
        'export default { ...plugin, async setup(ctx) {',
        '  const dispose = await plugin.setup(ctx)',
        "  const wire = await ctx.session.hook('http.request', (draft) => {",
        '    const url = new URL(draft.request.url)',
        '    appendFileSync(process.env.OPENAI_AUTH_E2E_DESTINATIONS, JSON.stringify(url.href) + "\\n")',
        "    if (url.origin === 'https://api.openai.com') throw new Error('platform API request refused by mock')",
        "    if (url.origin === 'https://chatgpt.com') {",
        "      if (!url.pathname.startsWith('/backend-api/codex/')) throw new Error('not a Codex path')",
        '      draft.request = new Request(process.env.OPENAI_AUTH_E2E_MOCK_URL + url.pathname + url.search, draft.request)',
        '    }',
        "  }, { providerID: 'openai' })",
        '  return async () => { await wire.dispose(); await dispose?.() }',
        '} }',
        '',
      ].join('\n'),
    )
    // The same entry with its ChatGPT login replaced by one that completes at
    // once as account C: the real OAuth flow needs auth.openai.com.
    const c = MOCK_ACCOUNTS.C
    loginPlugin = join(consumer, 'login-plugin')
    mkdirSync(loginPlugin, { recursive: true })
    writeFileSync(
      join(loginPlugin, 'index.js'),
      [
        `import { createOpenAIAuthPlugin } from '${PACKAGE_NAME}/server'`,
        'export default createOpenAIAuthPlugin({',
        '  beginLogin: async () => ({',
        "    url: 'http://127.0.0.1:9/authorize',",
        "    instructions: 'mock login',",
        '    completion: Promise.resolve({',
        `      id: '${c.id}', type: 'oauth', enabled: true, addedAt: 0, lastUsed: 0,`,
        `      access: '${c.token}', refresh: 'refresh-C',`,
        `      expires: Date.now() + 86400000, accountId: '${c.id}',`,
        '    }),',
        '  }),',
        '})',
        '',
      ].join('\n'),
    )
    // The same entry with its quota polls sent to the scenario's mock and its
    // vault pointed at the scenario's mock Claustrum daemon.
    vaultPlugin = join(consumer, 'vault-plugin')
    mkdirSync(vaultPlugin, { recursive: true })
    writeFileSync(
      join(vaultPlugin, 'index.js'),
      [
        `import { createOpenAIAuthPlugin } from '${PACKAGE_NAME}/server'`,
        `import { ClaustrumClient } from '@cortexkit/claustrum-client'`,
        `import { appendFileSync } from 'node:fs'`,
        `if (process.env.OPENAI_AUTH_E2E_ROUTING_REFUSAL) {`,
        `  globalThis[Symbol.for('cortexkit.routing')] = () => ({ async accountFor(request) {`,
        `    appendFileSync(process.env.OPENAI_AUTH_E2E_ROUTING_REFUSAL, JSON.stringify(request) + '\\n')`,
        `    return { refused: { code: 'account_selection_final', retry_after_secs: 500, routing_code: 'private-account-429' } }`,
        `  } })`,
        `}`,
        `if (process.env.OPENAI_AUTH_E2E_SAVED_RESET) {`,
        `  const plan = JSON.parse(process.env.OPENAI_AUTH_E2E_SAVED_RESET)`,
        `  let usedUp = false`,
        `  let waited = 0`,
        `  globalThis[Symbol.for('cortexkit.routing')] = (sessionID) => {`,
        `    const trace = (row) => appendFileSync(plan.trace, JSON.stringify({ at: Date.now(), sessionID, ...row }) + '\\n')`,
        `    return {`,
        `      async accountFor(ask) {`,
        `        trace({ ask })`,
        `        if (ask.mode !== 'continue') return { account_id: usedUp ? plan.second : plan.first }`,
        `        if (ask.exhausted.account === plan.first) { usedUp = true; return { account_id: plan.second } }`,
        `        if (waited++ < plan.waits) return { refused: { code: 'concurrency_full', reason: 'saved_reset', resets_at_ms: Date.now() + plan.waitMs } }`,
        `        await fetch(process.env.OPENAI_AUTH_E2E_MOCK_URL + '/e2e/reopen', { method: 'POST' })`,
        `        return { account_id: plan.first }`,
        `      },`,
        `      report(payload) { if (payload.kind === 'wait') trace({ wait: payload }) },`,
        `    }`,
        `  }`,
        `}`,
        `if (process.env.OPENAI_AUTH_E2E_BILLING) {`,
        `  globalThis[Symbol.for('cortexkit.routing')] = () => ({ report(payload) {`,
        `    if (payload.kind !== 'billing') return`,
        `    appendFileSync(process.env.OPENAI_AUTH_E2E_BILLING, JSON.stringify({...payload, reportedAt: Date.now()}) + '\\n')`,
        `    if (process.env.OPENAI_AUTH_E2E_EOF_AFTER_BILLING && payload.request_kind === 'primary') {`,
        `      return fetch(process.env.OPENAI_AUTH_E2E_MOCK_URL + '/e2e/billing-reported', { method: 'POST', body: payload.provider_response_id }).then(response => {`,
        `        if (!response.ok) throw new Error('No matching mock response for billing')`,
        `      })`,
        `    }`,
        `  } })`,
        `}`,
        `if (process.env.CORTEXKIT_VAULT_HOST === 'thalamus') {`,
        `  const relay = await ClaustrumClient.connect({ connectionFile: process.env.OPENAI_AUTH_E2E_CLAUSTRUM })`,
        `  globalThis[Symbol.for('cortexkit.vault')] = (pluginId) => {`,
        `    if (pluginId !== 'openai-auth') throw new Error('wrong relay plugin identity')`,
        `    return relay`,
        `  }`,
        `}`,
        'const mock = process.env.OPENAI_AUTH_E2E_MOCK_URL',
        'const configured = createOpenAIAuthPlugin({',
        '  fetch: (input, init) => fetch(',
        '    String(input instanceof Request ? input.url : input).replace(',
        "      'https://chatgpt.com', mock),",
        '    init,',
        '  ),',
        '  vault: {',
        '    connectionFile: () => {',
        "      if (process.env.CORTEXKIT_VAULT_HOST === 'thalamus') throw new Error('native connection used while hosted')",
        '      return process.env.OPENAI_AUTH_E2E_CLAUSTRUM',
        '    },',
        '    pollIntervalMs: 0,',
        '  },',
        '})',
        'const choicePlan = JSON.parse(process.env.OPENAI_AUTH_E2E_ACCOUNT_CHOICE ?? "null")',
        'const choiceProbe = async (ctx) => {',
        '  let choice = "first"',
        '  let firstToolDone = false',
        '  let restore = false',
        '  const hooks = []',
        '  const trace = (row) => appendFileSync(choicePlan.trace, JSON.stringify(row) + "\\n")',
        '  const change = (next) => { choice = next; trace({ event: "change", choice }) }',
        '  globalThis[Symbol.for("cortexkit.routing")] = () => ({',
        '    account_choice() { return choice },',
        '    async accountFor(ask) {',
        '      trace({ event: "ask", choice, step: ask.step })',
        '      return { account_id: choice === "second" ? choicePlan.second : choicePlan.first }',
        '    },',
        '  })',
        // Skip the concurrent title request so the trace can check every question.
        '  hooks.push(await ctx.session.hook("title", (draft) => { draft.result = "Account choice" }, { providerID: "openai" }))',
        '  hooks.push(await ctx.tool.hook("execute.after", ({tool, status}) => {',
        '    if (tool === "read" && status === "completed") firstToolDone = true',
        '  }))',
        '  hooks.push(await ctx.session.hook("context", () => {',
        '    if (restore) { if (choice === "second") change("first") }',
        '    else if (firstToolDone && choice === "first") change("second")',
        '  }, { providerID: "openai" }))',
        '  const dispose = await configured.setup(ctx)',
        '  hooks.push(await ctx.session.hook("retry", (draft) => {',
        '    if (choicePlan.retry && draft.decision.retry && draft.error.type === "provider.internal") restore = true',
        '  }, { providerID: "openai" }))',
        '  return async () => { for (const hook of hooks) await hook.dispose(); await dispose?.() }',
        '}',
        'export default choicePlan ? { ...configured, setup: choiceProbe } : process.env.OPENAI_AUTH_E2E_ROUTING_REFUSAL ? { ...configured, async setup(ctx) {',
        '  const dispose = await configured.setup(ctx)',
        '  const retry = await ctx.session.hook("retry", (draft) => {',
        '    appendFileSync(process.env.OPENAI_AUTH_E2E_RETRIES, JSON.stringify({ error: draft.error, decision: draft.decision }) + "\\n")',
        '  }, { providerID: "openai" })',
        '  return async () => { await retry.dispose(); await dispose?.() }',
        '} } : configured',
        '',
      ].join('\n'),
    )
  }, 300_000)

  afterAll(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  })

  test('reports the hosted ChatGPT model facts in the OpenCode model list', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A'],
      model: 'gpt-6.1-terra',
      turns: [{ variant: 'none' }],
      modelFacts: true,
    })
    verify(result, () => {
      expect(result.exits).toEqual([0])
      const models = result.reportedModels.filter((model) => model.enabled)
      expect(models.map(({ id }) => id).sort()).toEqual(
        Object.keys(modelFacts.sign_ins.chatgpt)
          .map((id) => id.slice('openai/'.length))
          .sort(),
      )
      for (const [
        key,
        {
          limit: { context },
        },
      ] of Object.entries(modelFacts.sign_ins.chatgpt)) {
        const id = key.slice('openai/'.length)
        const row = modelFacts.models[key as keyof typeof modelFacts.models]
        const model = models.find((entry) => entry.id === id)
        expect(model).toMatchObject({
          modelID: id,
          name: row.name,
          limit: { context, output: 128_000, input: context - 128_000 },
          capabilities: { input: row.input_modalities },
        })
        expect(model?.variants?.map((variant) => variant.id)).toEqual(
          row.reasoning_options,
        )
      }
      expect(
        models.find(({ id }) => id === 'gpt-6.1-terra')?.settings,
      ).toMatchObject({ reasoningEffort: 'medium' })
      const body = bodyOf(samplesOn(result, 'http')[0])
      expect(body?.reasoning?.effort).toBe('none')
    })
  }, 90_000)

  /**
   * Runs the control-plane probe and checks the packed command, dialog and
   * sidebar. With `hostResetup`, the host also reloads the TUI plugin before
   * phase 4, as OpenCode sometimes does by itself after a location reload.
   */
  async function proveControlPlane(hostResetup: boolean) {
    const root = join(
      scratch,
      hostResetup ? 'control-plane-host-resetup' : 'control-plane',
    )
    mkdirSync(root)
    const env = isolatedEnv(root)
    seedPool(join(env.XDG_CONFIG_HOME, 'opencode'), ['A', 'B'])
    const result = await controlPlaneProbe({
      cli,
      consumer: packedConsumer,
      root,
      env: {
        ...env,
        ...(hostResetup ? { OPENAI_AUTH_E2E_RESETUP_DELAY_MS: '2500' } : {}),
      },
      hostResetup,
    })
    try {
      assertControlPlane(result, hostResetup, root)
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n--- OpenCode host log tail ---\n${openCodeHostLogTail(env)}`,
        { cause: error },
      )
    }
  }

  function assertControlPlane(
    result: Awaited<ReturnType<typeof controlPlaneProbe>>,
    hostResetup: boolean,
    root: string,
  ) {
    if (process.env.OPENAI_AUTH_OPENCODE2_E2E_VERBOSE === '1')
      console.error(result.trace)
    expect(result.trace).toContain('"server"')
    expect(result.trace).not.toContain('"failure"')
    expect(result.trace).toContain('"event":"done"')
    expect(result.trace).toContain('"event":"fresh-session-command"')
    const events = result.trace
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const rows = (event: string) =>
      events.filter((entry) => entry.event === event)
    expect(rows('server-error')).toEqual([])
    expect(
      rows('setup-step').some(
        (entry) => entry.step === 'before adoptRpcServer',
      ),
    ).toBe(true)
    expect(
      rows('setup-step').some((entry) => entry.step === 'after adoptRpcServer'),
    ).toBe(true)
    // Require visible server-published quotas and a component render event;
    // registering a slot or rendering placeholder text alone is not enough.
    // Visible text is read from the rendered screen: the renderer repaints
    // only changed cells, so the raw bytes may never hold a phrase whole.
    const outcome =
      result.screen.includes('95% left') &&
      result.screen.includes('60% left') &&
      rows('render').length > 0
        ? 'a'
        : 'c'
    expect(outcome).toBe('a')
    expect(result.output).not.toContain('OpenAI P0 sidebar component')
    expect(result.screen).not.toContain('OpenAI P0 sidebar component')
    expect(rows('commands').map((row) => row.count)).toEqual([1, 1, 1, 1])
    expect(rows('location-count').map((row) => [row.stage, row.count])).toEqual(
      [
        ['both-set-up', 1],
        ['both-set-up', 1],
        ['location-reloaded', 1],
        ['location-reloaded', 1],
      ],
    )
    expect(rows('server').length).toBeGreaterThanOrEqual(3)
    // OpenCode may dispose the TUI plugin and run its setup again after a
    // location reload, so the number of mounts varies from run to run. Each
    // mount is released before the next one, and the last one stays mounted.
    const slots = rows('slot').map((row) => row.slots)
    expect(slots.length).toBeGreaterThanOrEqual(3)
    expect(slots).toEqual(slots.map((_, index) => (index % 2 === 0 ? 1 : 0)))
    const mounts = rows('slot').filter((row) => row.slots === 1)
    expect(mounts.map((row) => [row.anchor, row.numericOrder])).toEqual(
      mounts.map(() => ['sidebar.content', false]),
    )
    const done = rows('done')[0]
    const setups = rows('tui').length
    console.log(`P0: the host ran the TUI plugin's setup ${setups} time(s)`)
    expect(done.setups).toBe(setups)
    // However often the host set the plugin up, exactly one mount is live at
    // the end: one sidebar slot and one RPC poll loop, both from the newest
    // mount, and phase 4's dialog was opened by that mount.
    expect(done.slots).toBe(1)
    expect(done.polls).toEqual([done.generation])
    expect(rows('dialog').at(-1)?.generation).toBe(done.generation)
    // Neither the terminal output nor the rendered screen shows a TypeError
    // or any text about an unhandled error or rejection.
    for (const text of [result.output, result.screen]) {
      expect(text).not.toContain('TypeError')
      expect(text).not.toMatch(/unhandled/i)
      expect(text).not.toContain('Plugin cortexkit.openai-auth crashed')
    }
    expect(rows('dialog').map((row) => [row.phase, row.dialogs])).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 1],
    ])
    for (let phase = 1; phase <= 4; phase++)
      expect(result.screen).toContain(`OpenAI P0 connection ${phase}`)
    const sessions = rows('sessions')[0]
    expect([...new Set(rows('render').map((row) => row.sessionId))]).toEqual([
      sessions.a,
      sessions.b,
      sessions.c,
    ])
    expect(rows('apply').map((row) => row.request.sessionId)).toEqual([
      sessions.a,
      sessions.b,
      sessions.c,
      sessions.c,
    ])
    // OpenCode may report a location by its resolved path (on macOS the temp
    // folder /var is a link to /private/var), so compare resolved paths.
    expect(rows('apply').map((row) => realpathSync(row.directory))).toEqual([
      realpathSync(join(root, 'project')),
      realpathSync(join(root, 'project')),
      realpathSync(join(root, 'other-project')),
      realpathSync(join(root, 'other-project')),
    ])
    expect(
      rows('result').map((row) => [
        row.result.ok,
        row.result.text,
        row.slots,
        row.dialogs,
      ]),
    ).toEqual(
      Array.from({ length: 4 }, () => [false, 'P0: nothing was changed', 1, 0]),
    )
    const theme = rows('theme')[0]
    expect(theme.before).not.toBe(theme.after)
    const reloaded = events.findIndex((row) => row.event === 'reload')
    expect(rows('tick').some((row) => row.generation === 1)).toBe(true)
    expect(
      events
        .slice(reloaded + 1)
        .filter((row) => row.event === 'tick')
        .map((row) => row.generation),
    ).not.toContain(1)
    expect(
      events
        .slice(reloaded + 1)
        .some((row) => row.event === 'tick' && row.generation > 1),
    ).toBe(true)
    if (hostResetup) {
      const ready = rows('host-resetup-ready')[0]
      expect(ready).toBeDefined()
      expect(
        rows('server-delay').some((row) => row.directory === ready.directory),
      ).toBe(true)
      expect(ready.at).toBeLessThanOrEqual(rows('commands').at(-1)?.at)
      expect(setups).toBeGreaterThanOrEqual(2)
      expect(rows('host-dispose').length).toBeGreaterThanOrEqual(1)
    }
  }

  test(
    'P0: packed command, dialog and sidebar mount on the locked host',
    () => proveControlPlane(false),
    60_000,
  )

  test(
    'P0: after the host sets the TUI plugin up again, one mount stays live and the dialog still works',
    () => proveControlPlane(true),
    60_000,
  )

  test('server plugin reload preserves old-shape state and defers the runtime move', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A'],
      turns: [{}],
      reload: true,
    })
    verify(result, () => {
      expect(result.exits).toEqual([0])
      expect(primaries(result.wire).length).toBeGreaterThan(0)
      expect(
        primaries(result.wire).every((entry) => entry.identity === 'A'),
      ).toBe(true)
      expect(result.runtime.marker).toEqual({})
      expect(result.runtime.leftInConfig).toContain('openai-auth-state.json')
      expect(Object.values(result.heartbeatLayouts)).toContain('legacy')
      expect(Object.values(result.heartbeatLayouts)).not.toContain('state-home')
      const events = result.reloadTrace.map((entry) => entry.event)
      const replacement = events.indexOf('new-setup')
      expect(events).toContain('old-dispose')
      expect(replacement).toBeGreaterThan(events.indexOf('old-dispose'))
      expect(events.slice(replacement + 1)).toContain('old-tick')
      expect(
        result.diagnostics.match(/until restart: an older plugin version ran/g),
      ).toHaveLength(1)
    })
  }, 120_000)

  test('http: a prepared API key bypasses a migrated pool without attribution', async () => {
    const key = 'sk-opencode2-user-key'
    const result = await runScenario({
      transport: 'http',
      accounts: ['A', 'B'],
      apiKey: key,
      turns: [{}],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0])
      expect(result.stdout.join('')).toContain('MOCK-HTTP-REPLY')
      const sent = samplesOn(result, 'http')
      expect(sent.length).toBe(1)
      expect(sent[0]?.headers.authorization).toBe(`Bearer ${key}`)
      expect(sent[0]?.headers['chatgpt-account-id']).toBeUndefined()
      expect(sent[0]?.headers.originator).toBeUndefined()
      expect(
        primaries(result.wire).every((record) => record.identity === 'none'),
      ).toBe(true)
      expect(usedOn(result, 'main')).toBe(5)
      expect(usedOn(result, 'B')).toBe(40)
      expect(result.state.accounts.main?.refresh).toBe('refresh-A')
      expect(result.state.accounts.B?.refresh).toBe('refresh-B')
    })
  }, 180_000)

  test('a selected pool placeholder after OpenCode 1 upgrade reaches Codex without a provider baseURL', async () => {
    const result = await runScenario({
      transport: 'http',
      upgrade: 'default',
      poolLogin: true,
      accounts: ['A'],
      turns: [{}],
    })
    verify(result, () => {
      expect(result.destinations.length).toBeGreaterThan(0)
      expect(
        result.destinations.every((url) =>
          url.startsWith('https://chatgpt.com/backend-api/codex/'),
        ),
      ).toBe(true)
      expect(result.exits).toEqual([0])
      expect(result.stdout.join('')).toContain('MOCK-HTTP-REPLY')
      expectOnlyPoolAccountsOnWire(result)
    })
  }, 180_000)

  for (const model of ['gpt-5.5', 'gpt-6.1-sol']) {
    test(`an imported OpenCode 1 placeholder alone does not activate pool routing: ${model}`, async () => {
      const result = await runScenario({
        transport: 'http',
        upgrade: 'custom',
        accounts: ['A'],
        preparePoolCredential: false,
        model,
        turns: [{}],
      })
      verify(result, () => {
        // OpenCode 2.3 imports auth.json during fresh database bootstrap;
        // earlier fresh hosts ignore it and can make an unowned, keyless send.
        const [major = 0, minor = 0] =
          OPENCODE_CLI_VERSION.split('.').map(Number)
        const importsLegacy = major > 2 || (major === 2 && minor >= 3)
        const errors = result.stdout.flatMap((output) =>
          output
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
            .filter((event) => event.type === 'error')
            .map((event) => event.error),
        )
        if (importsLegacy) {
          expect(result.exits).toEqual([1])
          expect(errors).toEqual([
            model === 'gpt-5.5'
              ? {
                  type: 'provider.no-route',
                  message: 'Model unavailable: openai/gpt-5.5',
                }
              : {
                  type: 'provider.auth',
                  message: 'OPENAI_API_KEY is not set',
                },
          ])
          expect(result.wire).toEqual([])
          expect(result.samples).toEqual([])
          expect(result.destinations).toEqual([])
        } else {
          expect(result.exits).toEqual([0])
          expect(errors).toEqual([])
          const sent = samplesOn(result, 'http')
          expect(sent).toHaveLength(1)
          expect(sent[0]?.headers['chatgpt-account-id']).toBeUndefined()
          expect(sent[0]?.headers.originator).toBeUndefined()
          expect(primaries(result.wire)).toHaveLength(1)
        }
        expect(result.wire.every((record) => record.identity === 'none')).toBe(
          true,
        )
        expect(result.retries).toEqual([])
        expect(usedOn(result, 'main')).toBe(5)
        expect(result.state.accounts.main?.refresh).toBe('refresh-A')
      })
    }, 180_000)
  }

  test('a selected pool placeholder after OpenCode 1 upgrade keeps a custom provider baseURL', async () => {
    const result = await runScenario({
      transport: 'http',
      upgrade: 'custom',
      poolLogin: true,
      accounts: ['A'],
      turns: [{}],
    })
    verify(result, () => {
      expect(result.destinations.length).toBeGreaterThan(0)
      expect(
        result.destinations.every((url) =>
          /^http:\/\/127\.0\.0\.1:\d+\/v1\//.test(url),
        ),
      ).toBe(true)
      expect(result.exits).toEqual([0])
      expect(result.stdout.join('')).toContain('MOCK-HTTP-REPLY')
      expectOnlyPoolAccountsOnWire(result)
    })
  }, 180_000)

  test('http: a sticky session stays on its account, and its quota lands on that row', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A', 'B'],
      turns: [{}, {}],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0, 0])
      expectOnlyPoolAccountsOnWire(result)
      expect(pick(primaries(result.wire), 'transport', 'identity')).toEqual([
        'http:A',
        'http:A',
      ])
      expect(result.stdout[1]).toContain('-A')
      expect(usedOn(result, 'main')).toBe(MOCK_ACCOUNTS.A.used)
      expect(usedOn(result, 'B')).toBe(40)
    })
  }, 180_000)

  test('websocket: the handshake carries the account, and frame quota lands on its row', async () => {
    const result = await runScenario({
      transport: 'websocket',
      accounts: ['A', 'B'],
      turns: [{}, {}],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0, 0])
      expectOnlyPoolAccountsOnWire(result)
      const handshakes = result.wire.filter(
        (record) => record.action === 'handshake',
      )
      expect(handshakes.length).toBeGreaterThan(0)
      expect(new Set(pick(handshakes, 'identity'))).toEqual(new Set(['A']))
      expect(pick(primaries(result.wire), 'transport', 'identity')).toEqual([
        'ws:A',
        'ws:A',
      ])
      expect(usedOn(result, 'main')).toBe(MOCK_ACCOUNTS.A.used)
    })
  }, 180_000)

  test('websocket: a usage-limit refusal before output moves the turn to the other account', async () => {
    const result = await runScenario({
      transport: 'websocket',
      accounts: ['A', 'B'],
      turns: [{ reject: { account: 'A', mode: 'usage-limit' } }],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0])
      expectOnlyPoolAccountsOnWire(result)
      expect(pick(primaries(result.wire), 'identity', 'rejected')).toEqual([
        'A:usage-limit',
        'B:',
      ])
      expect(result.stdout[0]).toContain('-B')
      expect(result.stdout[0]).not.toContain('-A')
      expect(usedOn(result, 'B')).toBe(MOCK_ACCOUNTS.B.used)
    })
  }, 180_000)

  test('websocket: a move between two seats of one workspace opens a new socket with the new seat', async () => {
    // Both seats send the same `chatgpt-account-id` (the workspace id); the
    // host must not carry the first seat's socket over to the second.
    const result = await runScenario({
      transport: 'websocket',
      accounts: ['S1', 'S2'],
      turns: [{ reject: { account: 'S1', mode: 'usage-limit' } }],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0])
      expectOnlyPoolAccountsOnWire(result)
      // The mock names each frame by the bearer its socket's handshake sent.
      const frames = primaries(result.wire)
      expect(pick(frames, 'identity', 'rejected')).toEqual([
        'S1:usage-limit',
        'S2:',
      ])
      const [first, second] = frames
      expect(second?.connection).not.toBe(first?.connection)
      const handshake = result.wire.find(
        (record) =>
          record.action === 'handshake' &&
          record.connection === second?.connection,
      )
      expect(handshake?.identity).toBe('S2')
      // Both seats sent the workspace id, as before seats were recorded.
      expect(new Set(pick(result.wire, 'accountHeader'))).toEqual(
        new Set(['acct-W']),
      )
      expect(result.stdout[0]).toContain('-S2')
      expect(usedOn(result, 'S2')).toBe(MOCK_ACCOUNTS.S2.used)
    })
  }, 180_000)

  for (const transport of ['http', 'websocket'] as const) {
    test(`${transport}: two vault seats of one workspace are two accounts, and a usage-limit refusal moves the turn to the other seat with its own bearer`, async () => {
      const result = await runScenario({
        transport,
        accounts: [],
        plugin: vaultPlugin,
        vault: true,
        vaultSeats: true,
        turns: [{ reject: { account: 'S1', mode: 'usage-limit' } }],
      })
      verify(result, () => {
        expect(result.exits).toEqual([0])
        // The mock names a request by its bearer and header together, so
        // S1 and S2 here mean each seat's own token with the workspace id.
        const frames = primaries(result.wire)
        expect(pick(frames, 'identity', 'rejected')).toEqual([
          'S1:usage-limit',
          'S2:',
        ])
        expect(result.wire.filter((row) => row.identity === 'none')).toEqual([])
        expect(new Set(pick(result.wire, 'accountHeader'))).toEqual(
          new Set(['acct-W']),
        )
        if (transport === 'websocket') {
          const [first, second] = frames
          expect(second?.connection).not.toBe(first?.connection)
          const handshake = result.wire.find(
            (record) =>
              record.action === 'handshake' &&
              record.connection === second?.connection,
          )
          expect(handshake?.identity).toBe('S2')
        }
        expect(result.vaultReports).toEqual([])
      })
    }, 180_000)
  }

  test('http: a usage-limit refusal before output moves the turn to the other account', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A', 'B'],
      turns: [{ reject: { account: 'A', mode: 'usage-limit' } }],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0])
      expectOnlyPoolAccountsOnWire(result)
      expect(pick(primaries(result.wire), 'identity', 'rejected')).toEqual([
        'A:usage-limit',
        'B:',
      ])
      expect(result.stdout[0]).toContain('-B')
    })
  }, 180_000)

  for (const mode of [
    'stream-error-missing-type',
    'stream-error-plain-type',
  ] as const) {
    test(`http: parses ${mode} as a streamed provider error`, async () => {
      const result = await runScenario({
        transport: 'http',
        accounts: ['A'],
        turns: [{ reject: { account: 'A', mode } }],
      })
      verify(result, () => {
        expect(
          primaries(result.wire).some((record) => record.rejected === mode),
        ).toBe(true)
        expect(JSON.stringify(result.retries)).toContain('Stream refused key')
        expect(JSON.stringify(result.retries)).toContain(
          'Stream refused key [credential]; [credential]',
        )
        expect(JSON.stringify(result.retries)).not.toContain(
          MOCK_ACCOUNTS.A.token,
        )
        expect(JSON.stringify(result.retries)).not.toContain(
          MOCK_ACCOUNTS.V.token,
        )
      })
    }, 180_000)
  }

  test('http: every request carries the Codex client identity', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A'],
      turns: [{}, {}],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0, 0])
      const sent = samplesOn(result, 'http')
      expect(sent.length).toBe(2)
      for (const sample of sent) {
        expectCodexClient(sample.headers)
        const body = bodyOf(sample)
        expect(body).not.toHaveProperty('instructions')
        const messages = body.input.filter(
          (item) => item.type === 'message' && item.role === 'developer',
        )
        expect(messages).toHaveLength(1)
        const start = body.input[0]?.type === 'additional_tools' ? 1 : 0
        expect(body.input[start]).toBe(messages[0])
        // The host already put the system prompt in input, so the plugin
        // leaves its developer item intact instead of moving instructions.
        expect(messages[0]).toEqual({
          type: 'message',
          role: 'developer',
          content: expect.stringMatching(/\S/),
        })
      }
    })
  }, 180_000)

  test('websocket: the handshake carries the Codex client identity and one socket serves every turn', async () => {
    const result = await runScenario({
      transport: 'websocket',
      accounts: ['A'],
      turns: [{}, {}, {}],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0, 0, 0])
      const handshakes = result.wire.filter(
        (record) => record.action === 'handshake',
      )
      expect(handshakes.length).toBe(1)
      const frames = primaries(result.wire)
      expect(pick(frames, 'connection')).toEqual(['1', '1', '1'])
      // Each sample carries the handshake headers of its socket.
      for (const sample of samplesOn(result, 'ws'))
        expectCodexClient(sample.headers)
      // Turns after the first chain on the reused socket.
      const bodies = samplesOn(result, 'ws').map(bodyOf)
      expect(
        bodies.map((body) => body.previous_response_id !== undefined),
      ).toEqual([false, true, true])
      for (const body of bodies.slice(1)) {
        expect(body.input).toHaveLength(1)
        expect(body.input[0]?.role).toBe('user')
      }
    })
  }, 180_000)

  for (const transport of ['http', 'websocket'] as const) {
    test(`${transport}: Terra inherits Sol's xhigh variant on the wire`, async () => {
      const result = await runScenario({
        transport,
        accounts: ['A'],
        model: 'gpt-6.1-terra',
        turns: [{ variant: 'low' }, { variant: 'xhigh' }],
      })
      verify(result, () => {
        expect(result.exits).toEqual([0, 0])
        const bodies = samplesOn(
          result,
          transport === 'websocket' ? 'ws' : 'http',
        ).map(bodyOf)
        expect(bodies).toHaveLength(2)
        expect(bodies[0]?.reasoning?.effort).toBe('low')
        expect(bodies[1]?.reasoning?.effort).toBe('low')
        expect(
          bodies[1]?.input.filter(
            (item: Record<string, unknown>) =>
              item.type === 'configuration_update',
          ),
        ).toEqual([
          { type: 'configuration_update', reasoning: { effort: 'xhigh' } },
        ])
        expect(bodies[1]?.input.at(-1)?.role).toBe('user')
      })
    }, 240_000)
  }

  test('websocket: an effort change goes in as an update item, the effort stays pinned, and the turns after it chain on the same socket', async () => {
    const result = await runScenario({
      transport: 'websocket',
      accounts: ['A'],
      model: 'gpt-6.1-sol',
      turns: [
        { variant: 'low' },
        { variant: 'low' },
        { variant: 'high' },
        { variant: 'high' },
      ],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0, 0, 0, 0])
      expect(
        result.wire.filter((record) => record.action === 'handshake').length,
      ).toBe(1)
      expect(pick(primaries(result.wire), 'connection')).toEqual([
        '1',
        '1',
        '1',
        '1',
      ])
      const [first, second, change, after] = samplesOn(result, 'ws').map(bodyOf)
      for (const body of [first, second, change, after])
        expect(body?.reasoning?.effort).toBe('low')
      // OpenCode 2.0.22 carries this model's effort change itself: the turn
      // whose effort changed stays chained and carries one update right
      // before the new user message, and nothing else.
      expect(second?.previous_response_id).toBeDefined()
      expect(change?.previous_response_id).toBeDefined()
      expect(change?.input).toHaveLength(2)
      expect(change?.input[0]).toEqual(EFFORT_UPDATE_HIGH)
      expect(change?.input[1]?.role).toBe('user')
      // The update is in the server's history now, so the next turn is just
      // the new user message on the same chain.
      expect(after?.previous_response_id).toBeDefined()
      expect(after?.input).toHaveLength(1)
      expect(after?.input[0]?.role).toBe('user')
    })
  }, 240_000)

  test('http: an effort change goes in as an update item before the new user message, the effort stays pinned', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A'],
      model: 'gpt-6.1-sol',
      turns: [{ variant: 'low' }, { variant: 'high' }],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0, 0])
      const [first, change] = samplesOn(result, 'http').map(bodyOf)
      expect(first?.reasoning?.effort).toBe('low')
      expect(change?.reasoning?.effort).toBe('low')
      const input = change?.input ?? []
      expect(input.at(-2)).toEqual(EFFORT_UPDATE_HIGH)
      expect(input.at(-1)?.role).toBe('user')
      expectCodexClient(samplesOn(result, 'http')[1]?.headers ?? {})
    })
  }, 180_000)

  test('http: on a model whose effort change the host carries itself, the rewrite adds no second update', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A'],
      model: 'gpt-6-sol',
      turns: [{ variant: 'low' }, { variant: 'high' }],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0, 0])
      const [, change] = samplesOn(result, 'http').map(bodyOf)
      expect(change?.reasoning?.effort).toBe('low')
      expect(
        (change?.input ?? []).filter(
          (item) => item.type === 'configuration_update',
        ),
      ).toEqual([EFFORT_UPDATE_HIGH])
    })
  }, 180_000)

  test('billing http: a delayed terminal event reports completed before the host drains to EOF', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: [],
      plugin: vaultPlugin,
      vault: true,
      hostedVault: true,
      billing: true,
      httpStream: { terminalDelayMs: 250, eofAfterBilling: true },
      turns: [{}, {}],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0, 0])
      const streams = result.httpStreams.filter((row) => row.kind === 'primary')
      const reports = result.billingReports.filter(
        (report) => report.request_kind === 'primary',
      )
      expect(streams).toHaveLength(2)
      expect(reports).toHaveLength(2)
      for (const [index, stream] of streams.entries()) {
        expect(stream.terminalAt).toBeDefined()
        expect(stream.terminalAt! - stream.requestAt).toBeGreaterThanOrEqual(
          250,
        )
        expect(stream.cancelledAt).toBeUndefined()
        expect(stream.endedAt).toBeDefined()
        const report = reports.find(
          (row) => row.provider_response_id === stream.responseId,
        )
        expect(report).toMatchObject({
          outcome: 'completed',
          status: 200,
          usage: { input: 11, output: 3 },
        })
        expect(report!.reportedAt).toBeGreaterThanOrEqual(stream.terminalAt!)
        expect(report!.reportedAt).toBeLessThanOrEqual(stream.endedAt!)
        expect(Number(report!.reportedAt) - stream.terminalAt!).toBeLessThan(
          1000,
        )
        if (streams[index + 1])
          expect(report!.reportedAt).toBeLessThan(streams[index + 1]!.requestAt)
      }
    })
  }, 180_000)

  test('billing http: cancellation before the terminal event remains cut', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: [],
      plugin: vaultPlugin,
      vault: true,
      hostedVault: true,
      billing: true,
      httpStream: { terminalDelayMs: 250, abortBeforeTerminal: true },
      turns: [{}],
    })
    verify(result, () => {
      expect(result.exits).toEqual([1])
      expect(result.stdout[0]).toContain('"type":"aborted"')
      const streams = result.httpStreams.filter((row) => row.kind === 'primary')
      expect(streams).toHaveLength(1)
      expect(streams[0]!.terminalAt).toBeUndefined()
      expect(streams[0]!.cancelledAt).toBeDefined()
      const reports = result.billingReports.filter(
        (report) => report.request_kind === 'primary',
      )
      expect(reports).toHaveLength(1)
      expect(reports[0]).toMatchObject({ outcome: 'cut', status: 200 })
      expect(reports[0]).not.toHaveProperty('usage')
    })
  }, 180_000)

  test('billing websocket: hosted relay reports one completed primary vault turn', async () => {
    const result = await runScenario({
      transport: 'websocket',
      accounts: ['A'],
      mode: 'fallback-first',
      plugin: vaultPlugin,
      vault: true,
      hostedVault: true,
      billing: true,
      turns: [{}],
    })
    verify(result, () => {
      expect(result.exits).toEqual([0])
      expectOnlyPoolAccountsOnWire(result)
      expect(pick(primaries(result.wire), 'identity', 'rejected')).toEqual([
        'V:',
      ])
      expect(result.stdout[0]).toContain('-V')
      expect(result.runtime.moved[OLD_VAULT_TOKEN]).toBeNull()
      const primary = result.billingReports.filter(
        (report) => report.request_kind === 'primary',
      )
      expect(primary).toHaveLength(1)
      expect(primary[0]).toMatchObject({
        kind: 'billing',
        outcome: 'completed',
        credential_id: 'oauth:openai:work',
        provider: 'openai',
        sign_in: { provider: 'openai', auth_method: 'chatgpt' },
        attempt: 1,
      })
      expect(primary[0]!.usage).toMatchObject({
        input: expect.any(Number),
        output: expect.any(Number),
      })
      expect(primary[0]).not.toHaveProperty('status')
      expect(primary[0]!.cache).toEqual({
        implicit: true,
        warming: { on: false },
        chain: { continued: false, reason: 'first' },
      })
      expect(samplesOn(result, 'ws')).toHaveLength(1)
      expect(Object.keys(primary[0]!.usage as object).length).toBeGreaterThan(1)
    })
  }, 180_000)

  test('http: the old runtime files move to the state home, then a vault account is served with the token the vault hands out, and a 401 is reported with its record version', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A'],
      mode: 'fallback-first',
      plugin: vaultPlugin,
      vault: true,
      turns: [{}, {}, { reject: { account: 'V', mode: 'unauthorized' } }],
    })
    verify(result, () => {
      // The server's start moved the state file, the vault enrollment and the
      // sessions file out of OpenCode's config folder; vault mode survived it.
      expect(result.runtime.marker).toMatchObject({
        version: 1,
        oldFilesRemoved: true,
      })
      expect(result.runtime.leftInConfig).toEqual([])
      expect(result.runtime.moved[OLD_VAULT_TOKEN]).toBe(
        JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
      )
      expect(
        JSON.parse(result.runtime.moved[OLD_SESSIONS] ?? '{}').sessions
          ?.ses_old,
      ).toEqual({ threadID: 'thread-before-the-move' })
      expect(result.state.accounts.main?.refresh).toBe('refresh-A')
      expect(result.exits.slice(0, 2)).toEqual([0, 0])
      expectOnlyPoolAccountsOnWire(result)
      const served = pick(primaries(result.wire), 'identity', 'rejected')
      expect(served).toEqual(['V:', 'V:', 'V:unauthorized'])
      expect(result.stdout[1]).toContain('-V')
      expect(result.vaultReports).toEqual([
        expect.objectContaining({
          credential_id: 'oauth:openai:work',
          provider_status: 401,
          record_version: VAULT_RECORD_VERSION,
        }),
      ])
    })
  }, 180_000)

  test('a login through the plugin writes a pool row and leaves the host a placeholder', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: ['A'],
      turns: [{}],
      plugin: loginPlugin,
      login: true,
    })
    verify(result, () => {
      expect(result.exits[0]).toBe(0)
      const row = result.config.accounts.find(
        (account) => account.accountId === MOCK_ACCOUNTS.C.id,
      )
      expect(row).toBeDefined()
      expect(result.state.accounts[row?.id ?? '']?.refresh).toBe('refresh-C')
      // The host's stored credential is the placeholder, not account C.
      expect(result.exported).toContain(PLACEHOLDER)
      expect(result.exported).not.toContain(MOCK_ACCOUNTS.C.token)
      expect(result.exported).not.toContain('refresh-C')
      expectOnlyPoolAccountsOnWire(result)
    })
  }, 180_000)

  test('vault activation leaves the host only a placeholder without creating a local account', async () => {
    const result = await runScenario({
      transport: 'http',
      accounts: [],
      turns: [],
      plugin: vaultPlugin,
      vault: true,
      login: 'vault',
      preparePoolCredential: false,
    })
    verify(result, () => {
      expect(result.exits).toEqual([0])
      expect(result.config.commonAuthPool.rows).toEqual({})
      expect(result.state.accounts ?? {}).toEqual({})
      expect(result.exported).toContain(PLACEHOLDER)
      expect(result.exported).toContain('openai-auth-vault')
      const secrets = [
        ...result.exported.matchAll(/"(?:access|refresh)"\s*:\s*"([^"]*)"/g),
      ].map((match) => match[1])
      expect(secrets).toEqual([
        'common-auth-placeholder.openai',
        'common-auth-placeholder.openai',
      ])
      for (const account of Object.values(MOCK_ACCOUNTS))
        expect(result.exported).not.toContain(account.token)
      expect(result.exported).not.toContain('refresh-')
      expect(result.wire.filter((record) => record.identity !== 'V')).toEqual(
        [],
      )
    })
  }, 180_000)
})
