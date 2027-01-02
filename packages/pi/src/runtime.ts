// The request path of the Pi package: which OpenAI account each Pi request is
// sent with, and what the responses say about each account's quota.
//
// Pi hands every `openai-codex` request to this extension with the access
// token of Pi's own login. That login is routed as row `main`
// (`main-account.ts`); the rows of Pi's account pool (`pool-source.ts`) are
// the fallbacks. Each request is routed by the mode the `/openai` menu set
// (`pool-request.ts`) and sent through pi-ai's Codex stream with the chosen
// account's token in place of Pi's: pi-ai derives the `chatgpt-account-id`
// header from that token, so the token is the whole credential.
//
// An attempt that fails before publishing output may hold or move to another
// account. Once output reaches Pi, that attempt is the request's answer.
//
// Quota is recorded from every HTTP response's `x-codex-*` headers and from
// `codex.rate_limits` events on HTTP SSE and WebSocket, against the account
// whose token produced them.
//
// Once Pi is connected to the Claustrum vault (`/openai` > Vault), Pi is in
// vault mode: the OpenAI accounts the vault serves it are the only accounts
// routed (`vault.ts` in the core), and each attempt on one sends with the
// token the vault serves for it. Connecting deletes Pi's saved login; pool rows
// are neither used, refreshed, polled nor written. A request no vault account can
// serve is refused with a fixed message. Disconnecting re-enables local routing,
// but Pi's previous login is not restored.

import { statSync } from 'node:fs'
import type { QuotaReceipt } from '@cortexkit/common-auth/claustrum'
import { VAULT_HOST_CONNECT_REFUSAL } from '@cortexkit/common-auth/claustrum'
import type {
  AccountKey,
  LimitDecision,
  LimitSignal,
  PolicyFacts,
} from '@cortexkit/common-auth/limits'
import {
  MAX_SAME_ACCOUNT_HOLD_MS,
  waitForPi,
} from '@cortexkit/common-auth/limits'
import type { PiSlot } from '@cortexkit/common-auth/pi-slot'
import {
  SELECTION_WAIT_ENDED_MESSAGE,
  SIGN_IN_REQUIRED_MESSAGE,
} from '@cortexkit/common-auth/routing-accessor'
import type { PoolRow, PoolStore } from '@cortexkit/common-auth/store'
import type { ResetCreditsDeps } from '@cortexkit/openai-auth-core'
import {
  type AccountPaths,
  type AccountStorage,
  acquireBackgroundRefreshLock,
  applyMidConversationEffort,
  assertCatalogTrusted,
  BackgroundQuotaRefresh,
  BILLING_NOT_CHAINED,
  buildOpenAiQuotaRefusal,
  type CatalogTrustRefusal,
  type CertificateError,
  type CodexEffortState,
  catalogTrustEnabled,
  certificateErrorOf,
  chatgptSeatOfToken,
  chatgptWorkspaceOf,
  chooseVaultRouting,
  classifyOpenAiLimitBody,
  codexFrameHeaders,
  codexRefreshFn,
  createLogger,
  createSessionActivityStore,
  DEFAULT_CODEX_API_ENDPOINT,
  deferSessionCacheResponseTouch,
  extractChatgptSeat,
  type FrameTurnRecord,
  FrameTurnState,
  hasVaultRoutingAccessor,
  isCatalogTrustRefusal,
  isCertificateError,
  isCompleteQuotaHeaderFrame,
  isRecord,
  isVaultHosted,
  limitAccountKey,
  loadAccounts,
  logInputTransformations,
  normalizeQuotaHeaders,
  normalizeWsFrame,
  type OAuthQuotaSnapshot,
  OPENAI_QUOTA_MINIMUM_REFUSAL_MESSAGE,
  OpenAiVault,
  poolLimitsNamespace,
  quotaSnapshotPassesPolicy,
  RESPONSES_LITE_HEADER,
  type RefreshAllQuotaResult,
  ROUTING_WAIT_MESSAGES,
  type RoutingMode,
  recordSessionCompletion,
  redactCredentialError,
  redactCredentialResponse,
  redactCredentialText,
  refreshPoolInBackground,
  reportVaultRouting,
  reportVaultRoutingLimit,
  resolveCodexEndpoint,
  resolveResponsesLite,
  type SessionDispatch,
  setCertificateProgram,
  settleRoutedReading,
  startVaultRoutingWait,
  ttlForModel,
  uuidV7,
  VAULT_MODE_REFUSALS,
  VAULT_REQUEST_ROSTER_WAIT_MS,
  VAULT_ROUTING_REFUSAL_MESSAGE,
  VaultBillingAttempt,
  type VaultBillingChain,
  VaultBillingChainHistory,
  type VaultLoginLost,
  type VaultModeRefusal,
  type VaultRoute,
  type VaultRoutingFeedback,
  type VaultRoutingPaid,
  vaultAccountName,
  vaultLimitsNamespace,
  vaultModeNoRouteCause,
  vaultModeRefusalText,
  vaultRoutingFloors,
  vaultStateDir,
  waitForVaultRoutingRead,
  whamUsageFn,
} from '@cortexkit/openai-auth-core/internal'
import {
  observationFromSnapshot,
  windowsFromQuotaMap,
} from '@cortexkit/openai-auth-core/pool-quota'
import {
  type AdmissionTier,
  CreditsServing,
  FIRST_QUOTA_READING_WAIT_MS,
  FORMER_MAIN_ID,
  POOL_QUOTA_UNKNOWN_RETRY_SECONDS,
  type PoolBlock,
  type PoolRoutingInput,
  planOrdered,
  vaultMainRouteId,
} from '@cortexkit/openai-auth-core/pool-routing'
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import { PiCacheKeep } from './cache-keep.ts'
import {
  retireIdlePiCodexWebSocket,
  withPiCodexWebSocketAttempt,
} from './codex-websocket.ts'
import {
  applyPiHostedOutputCap,
  omitPiCodexDefaults,
  type PiCodexWireSession,
  piCodexAccountId,
  piCodexHttpUrl,
  piCodexWebSocketUrl,
  shapePiCacheCapture,
  shapePiCodexHttpRequest,
} from './codex-wire.ts'
import { createPiDumps } from './diagnostics.ts'
import { PiMainAccount } from './main-account.ts'
import { getPiAccountPaths } from './paths.ts'
import {
  admitPiVaultRetry,
  type PiRouteContext,
  type PiRouteResult,
  type PiVaultRetry,
  type PiWake,
  type RouteAccount,
  type RouteAttempt,
  routablePoolRows,
  routePiRequest,
  sendPiVaultTarget,
} from './pool-request.ts'
import { PiPoolSource, settleWithinBudget } from './pool-source.ts'
import { piQuotaStatusText } from './quota-status.ts'
import { piResetCredits } from './reset-credits.ts'
import { placePiStickyPin } from './routing.ts'
import {
  openVaultSlot,
  VAULT_PLACEHOLDER_KEY,
  VAULT_SLOT_REFUSAL,
} from './vault-slot.ts'

/**
 * The shared admission budget for an account's missing first usage reading.
 */
export const FIRST_READING_WAIT_MS = FIRST_QUOTA_READING_WAIT_MS

/** Longest a request waits for a lock-free re-read of the account settings. */
const STORAGE_READ_BUDGET_MS = 500
const MAX_EFFORT_SESSIONS = 1024
const PLACEMENT_WAIT_CAP_MS = 600_000
/**
 * Routing may name an account this request already tried. A run of limits that
 * routing keeps answering with another send must still end; OpenCode stops
 * after the same number of retries.
 */
const MAX_VAULT_PICKS = 10
const routingLog = createLogger('routing')

type StreamSimple = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream

type RefreshAllQuotaResults = RefreshAllQuotaResult[]
type PiRequestSettings = AccountStorage & {
  waitForReset?: boolean
  codexApiEndpoint?: string
  responsesLite?: boolean
  dumpDir?: string
  dumpMaxBytes?: number
}

export interface PiOpenAIRuntimeDeps {
  /** Sends one attempt of a request: pi-ai's Codex stream. */
  streamSimple: StreamSimple
  /** Creates the stream handed back to Pi. */
  createStream: () => AssistantMessageEventStream
  /** Installed for the lifetime of one request; returns its uninstaller. */
  installWebSocket?: () => () => void
  paths?: () => AccountPaths
  /** Shared with the menu when startup chose shared preferences; omitted while the account config remains authoritative. */
  settings?: { view(store?: AccountStorage | null): PiRequestSettings }
  /** Used for quota polls and token refreshes; read at call time by default. */
  fetchImpl?: typeof fetch
  now?: () => number
  /** Makes the turn ids on the wire predictable; tests pass a fixed generator. */
  turnUuid?: () => string
  installationID?: string
  firstReadingWaitMs?: number
  readBudgetMs?: number
  /** Test seam for the idle pool refresh timer. */
  backgroundQuota?: ConstructorParameters<typeof BackgroundQuotaRefresh>[0]
  /** Replaces Pi's connection to the Claustrum vault (tests); by default its files live next to the account files. */
  vault?: OpenAiVault
  /** Replaces the disk slot for isolated host-runtime tests. */
  slot?: PiSlot
  /** Observe limit decisions before Pi publishes its first event; does not wait. */
  onLimitDecision?(decision: LimitDecision, facts: PolicyFacts): void
  /** Replaces the cancellable countdown in isolated stream tests. */
  waitForPi?: typeof waitForPi
}

// Pi's agent matches the error text to decide whether to retry. After output,
// use fixed text so only a known transport cut invites a retry, without exposing
// provider details.
const TERMINAL_AFTER_OUTPUT_MESSAGE =
  'The response ended early after part of it had already been shown. It was not sent again, because repeating it would duplicate that output and re-run any tools it had started.'
const TRANSPORT_CUT_AFTER_OUTPUT_MESSAGE =
  'The connection closed before the provider response was complete.'
// Pi-ai's own text for a response that stops without a terminal event. Pi
// retries it, which is safe only while nothing has been shown.
const ENDED_WITHOUT_OUTPUT_MESSAGE =
  'OpenAI Responses stream ended before a terminal response event'
// Pi-ai's own text for a cancelled request. Pi shows it as a normal cancel.
const CANCELLED_MESSAGE = 'Request was aborted'

const TRANSPORT_ERROR_CODE =
  /^(?:ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|UND_ERR_(?:SOCKET|BODY_TIMEOUT|HEADERS_TIMEOUT|CONNECT_TIMEOUT))$/
const TRANSPORT_ERROR_MESSAGES = [
  /^(?:(?:read|write|recv) )?(?:ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT)\b/i,
  /^(?:connection (?:was )?(?:reset(?: by peer)?|closed|dropped|lost)(?: unexpectedly)?|socket (?:hang up|error|closed|connection was closed)|other side closed)[.!]?$/i,
  /^websocket (?:error\.?$|(?:stream )?closed(?: before response\.completed|(?: (?:1000|1001|1005|1006|1011|1012|1013|1014)(?: socket closed)?)?\.?$))/i,
  /^(?:(?:openai responses|codex) )?stream ended (?:before a terminal response event|without (?:a stop reason|a terminal (?:response )?event))\b/i,
  /^(?:body read (?:failed|failure|error)|(?:failed to read|error reading) (?:the )?response body)\b/i,
  /^(?:terminated(?:: other side closed(?: \(UND_ERR_SOCKET\))?)?|(?:the operation|request|connection|socket|stream) timed out|the operation was aborted due to timeout|timeout)\.?$/i,
  /^websocket idle timeout after \d+ms\b/i,
]

function isTransportCut(error: unknown): boolean {
  if (isRecord(error)) {
    const {
      code,
      name,
      status,
      statusCode,
      status_code: statusSnakeCase,
    } = error
    if (
      name === 'AbortError' ||
      name === 'CodexApiError' ||
      name === 'CodexProtocolError' ||
      name === 'ProviderStreamEventCallbackError' ||
      typeof status === 'number' ||
      typeof statusCode === 'number' ||
      typeof statusSnakeCase === 'number'
    )
      return false
    if (typeof code === 'string') return TRANSPORT_ERROR_CODE.test(code)
    if (name === 'TimeoutError') return true
  }
  const message =
    typeof error === 'string' ? error : isRecord(error) && error.message
  return (
    typeof message === 'string' &&
    TRANSPORT_ERROR_MESSAGES.some((pattern) => pattern.test(message))
  )
}

/**
 * Ends pi-ai's own retries: it repeats every failed fetch except an aborted
 * one. The real text replaces this one before Pi sees it.
 */
function finalSendError(): Error {
  return Object.assign(new Error('Request was aborted'), { name: 'AbortError' })
}

/** An attempt as the router sees it, with the events it produced so far. */
interface StreamAttempt extends RouteAttempt {
  servedByVault?: boolean
  /** Only a real HTTP status can trigger vault credential recovery. */
  httpStatus?: number
  /** The events through the first output or terminal event, held until selection. */
  buffered: AssistantMessageEvent[]
  /** The rest of the attempt's events, when it is streaming. */
  rest: AsyncIterator<AssistantMessageEvent> | undefined
}

interface PiRouteExecution {
  canWait: boolean
  isCurrent(): boolean
  wake?: PiWake
  vaultRetry?: PiVaultRetry
  /** How often routing named an account after a limit in this request. */
  vaultPicks: number
  /** Aborts when a newer request of the session replaces this one, or at shutdown. */
  superseded: AbortSignal
  billingAttempt?: number
}

function piRequestKind(options: SimpleStreamOptions | undefined) {
  return options?.cacheRetention === 'none' ? 'generate' : 'primary'
}

function vaultPlacementInput(
  routes: readonly VaultRoute[],
  settings: AccountStorage | null,
  now: number,
): PoolRoutingInput {
  return {
    rows: routes,
    now,
    killswitch: vaultRoutingFloors(routes, settings, now),
    rateLimitMarks: new Map(),
    refreshBackoff: new Map(),
    requestPull: () => {},
  }
}

function isPiOutput(event: AssistantMessageEvent): boolean {
  // pi-ai mutates partial in place. Use the event's own text instead of reading
  // later content through an earlier lifecycle event.
  switch (event.type) {
    case 'text_delta':
    case 'thinking_delta':
      return event.delta.length > 0
    case 'text_end':
    case 'thinking_end':
      return event.content.length > 0
    case 'toolcall_start':
    case 'toolcall_delta':
    case 'toolcall_end':
      return true
    default:
      return false
  }
}

function emptyUsage(): AssistantMessage['usage'] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

export function errorEvent(
  model: Model<Api>,
  message: string,
): AssistantMessageEvent {
  return {
    type: 'error',
    reason: 'error',
    error: {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: 'error',
      errorMessage: message,
      timestamp: Date.now(),
    },
  }
}

/**
 * Forwards one request's events to Pi and ends its stream with exactly one
 * terminal event. Pi waits for that event even after the stream closes, so a
 * stream closed without one leaves the turn running forever.
 */
class PiStreamPublisher {
  private readonly outer: AssistantMessageEventStream
  private readonly model: Model<Api>
  private readonly signal: AbortSignal | undefined
  private terminal = false
  private outputShown = false
  /** Pi-ai's message as last forwarded, holding everything shown so far. */
  private partial: AssistantMessage | undefined

  constructor(
    outer: AssistantMessageEventStream,
    model: Model<Api>,
    signal: AbortSignal | undefined,
  ) {
    this.outer = outer
    this.model = model
    this.signal = signal
  }

  /** Forwards an event; anything after the terminal event is dropped. */
  push(event: AssistantMessageEvent): void {
    if (this.terminal) return
    if (event.type === 'done') this.terminal = true
    else if (event.type === 'error') {
      // Pi may retry an error, but never a cancelled turn.
      if (event.reason !== 'aborted' && this.signal?.aborted) {
        this.fail('aborted', CANCELLED_MESSAGE)
        return
      }
      this.terminal = true
    } else {
      this.partial = event.partial
      this.outputShown ||= isPiOutput(event)
    }
    this.outer.push(event)
  }

  /** Closes the stream, adding the terminal event if none was forwarded. */
  end(): void {
    if (!this.terminal) {
      if (this.signal?.aborted) this.fail('aborted', CANCELLED_MESSAGE)
      else
        this.fail(
          'error',
          this.outputShown
            ? TERMINAL_AFTER_OUTPUT_MESSAGE
            : ENDED_WITHOUT_OUTPUT_MESSAGE,
        )
    }
    this.outer.end()
  }

  private fail(reason: 'aborted' | 'error', message: string): void {
    const event = errorEvent(this.model, message)
    if (event.type !== 'error') return
    this.terminal = true
    this.outer.push({
      type: 'error',
      reason,
      // The terminal message replaces the partial one in Pi's history, so it
      // must keep the content that was already shown.
      error: {
        ...(this.partial ?? event.error),
        stopReason: reason,
        errorMessage: message,
      },
    })
  }
}

type PiBlock = PoolBlock | { reason: 'quota-minimum'; resetAtMs?: never }

/** The error message Pi shows for a request no account may serve. */
export function blockedMessage(block: PiBlock): string {
  const reset =
    block.resetAtMs !== undefined
      ? ` It resets at ${new Date(block.resetAtMs).toISOString()}.`
      : ''
  switch (block.reason) {
    case 'quota-minimum':
      return OPENAI_QUOTA_MINIMUM_REFUSAL_MESSAGE
    case 'quota-unknown':
      return `No OpenAI account has a quota reading yet; one is being taken now. Try again in ${POOL_QUOTA_UNKNOWN_RETRY_SECONDS} seconds.`
    case 'quota-exhausted':
      return `Every OpenAI account has used up its quota.${reset}`
    case 'killswitch':
      return 'Every OpenAI account is below its killswitch quota floor (see the Limits section of `/openai`).'
    case 'mid-stream-rate-limit':
      return `Every OpenAI account is rate-limited.${reset}`
    case 'no-credential':
      return 'No OpenAI account holds a usable sign-in. Sign in with `/login` or add an account with `/openai`.'
  }
}

type PiQuotaDispatch = {
  accountId: string
  token: string
  receipt?: QuotaReceipt
}

export class PiOpenAIRuntime {
  readonly main: PiMainAccount
  readonly pool: PiPoolSource
  readonly vault: OpenAiVault
  readonly activity = createSessionActivityStore()
  private readonly cacheKeep: PiCacheKeep
  private readonly backgroundQuota: BackgroundQuotaRefresh
  private disposed = false
  private readonly primaryRequests = new Map<string, AbortController>()
  private readonly effortBySession = new Map<string, CodexEffortState>()
  private readonly frameTurns = new FrameTurnState()
  private readonly billingChains = new VaultBillingChainHistory(
    MAX_EFFORT_SESSIONS,
  )
  private readonly installationID: string
  private readonly codexEndpoint: string
  private readonly dumpRequest: ReturnType<typeof createPiDumps>
  /** Captured from a live Pi context; absent in headless hosts. */
  setWorkingMessage: ((message?: string) => void) | undefined
  private quotaStatus?:
    | {
        sessionId: string
        write: (text?: string) => void
        served?: { id: string; vault: boolean }
        text?: string | undefined
      }
    | undefined
  /** Pi owns refresh of its native login, so use its resolver when a live context exists. */
  resolveMainToken: (() => Promise<string | undefined>) | undefined
  private readonly deps: PiOpenAIRuntimeDeps
  /**
   * Which accounts this runtime serves on prepaid credits, so the info line
   * is written once when an account starts serving on them.
   */
  private readonly creditsServing = new CreditsServing()
  private readonly now: () => number
  private readonly paths: () => AccountPaths
  private slot: PiSlot | undefined
  private slotVaultMode: boolean | undefined
  private slotNeedsRefresh = false
  private slotQueue: Promise<unknown> = Promise.resolve()
  private storageCache:
    | { key: string; storage: AccountStorage | null }
    | undefined
  private storageRead:
    | { key: string; promise: Promise<AccountStorage | null> }
    | undefined

  constructor(deps: PiOpenAIRuntimeDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    setCertificateProgram('Pi')
    this.backgroundQuota = new BackgroundQuotaRefresh(deps.backgroundQuota)
    this.installationID = deps.installationID ?? crypto.randomUUID()
    // Keep cached sockets and their response ids on one endpoint until restart.
    this.codexEndpoint = resolveCodexEndpoint(
      deps.settings?.view().codexApiEndpoint,
    )
    this.paths = deps.paths ?? getPiAccountPaths
    this.dumpRequest = createPiDumps(this.paths, () =>
      this.deps.settings?.view(),
    )
    const fetchImpl = () => deps.fetchImpl ?? globalThis.fetch
    this.main = new PiMainAccount({
      now: this.now,
      poll: async (token, identity) => {
        if (!(await this.canPollLocal()))
          throw new Error('Pi login quota polling is disabled while enrolled')
        const snapshot = await whamUsageFn({
          accessToken: token,
          fetchImpl: fetchImpl(),
          now: this.now,
          ...(identity ? { accountId: identity } : {}),
          accountKey: FORMER_MAIN_ID,
        })
        const observation = observationFromSnapshot(snapshot, this.now(), true)
        if (!observation) throw new Error('the quota poll returned no reading')
        return { snapshot, observation }
      },
    })
    this.pool = new PiPoolSource({
      paths: this.paths,
      now: this.now,
      ...(deps.readBudgetMs !== undefined
        ? { readBudgetMs: deps.readBudgetMs }
        : {}),
      // In vault mode the pool is set aside: nothing in it is refreshed,
      // polled or written. Read on every use, so a disconnect re-enables it.
      vaultMode: () => this.vaultMode(),
      vaultAuthority: () => this.readAuthority(),
      refreshProvider: async (credential) => {
        if (!(await this.canPollLocal()))
          throw new Error('Local token refresh is disabled while enrolled')
        const tokens = await codexRefreshFn({
          refreshToken: credential.refresh,
          fetchImpl: fetchImpl(),
          now: this.now,
        })
        // The seat: a row saved with only its workspace id matches it and
        // is restamped to it once the refresh is stored.
        const identity = extractChatgptSeat({
          id_token: '',
          access_token: tokens.access,
          refresh_token: tokens.refresh,
        })
        return { ...tokens, ...(identity ? { identity } : {}) }
      },
      pullQuota: async (request) => {
        if (!(await this.canPollLocal()))
          throw new Error('Local quota polling is disabled while enrolled')
        const credential = request.credential
        if (credential.type !== 'oauth' || !credential.access)
          throw new Error('the row holds no access token to poll with')
        const snapshot = await whamUsageFn({
          accessToken: credential.access,
          fetchImpl: fetchImpl(),
          now: this.now,
          ...(request.identity ? { accountId: request.identity } : {}),
          accountKey: request.id,
        })
        const observation = observationFromSnapshot(snapshot, this.now(), true)
        if (!observation) throw new Error('the quota poll returned no reading')
        return { snapshot, observation }
      },
    })
    this.vault =
      deps.vault ??
      new OpenAiVault({
        host: 'pi',
        stateDir: vaultStateDir(this.paths().statePath),
        reservedRouteIds: () => this.pool.peek().rows.map((row) => row.id),
        fetchImpl,
        now: this.now,
      })
    this.cacheKeep = new PiCacheKeep({
      now: this.now,
      endpoint: this.codexEndpoint,
      fetchImpl: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        fetchImpl()(input, init)) as typeof fetch,
      vault: this.vault,
      activity: this.activity,
      settings: () => this.deps.settings?.view(),
      resolveLocal: (id) => this.resolveWarmLocal(id),
      accountKey: (id) =>
        this.accounts(this.settings(this.storageCache?.storage ?? null)).find(
          (account) => account.id === id,
        )?.accountKey,
      busy: (id) => this.primaryRequests.has(id),
    })
  }

  private async resolveWarmLocal(id: string): Promise<string> {
    if ((await this.readAuthority()) !== 'local')
      throw new Error('Local accounts are not warmed while enrolled')
    if (id === FORMER_MAIN_ID) {
      const token = this.resolveMainToken
        ? await this.resolveMainToken()
        : this.main.currentToken()
      if (token) {
        const identity = piCodexAccountId(token)
        if (identity && !this.vault.identities().has(identity)) return token
      }
    } else {
      const settings = this.settings(await this.storage())
      await this.pool.current()
      const row = this.poolRowById(id)
      if (row) {
        await this.pool.refreshDueTokens([row], settings)
        const account = this.accounts(settings).find(
          (account) => !account.vault && account.id === id,
        )
        if (account?.token) return account.token
      }
    }
    throw new Error('The serving Pi account has no usable token')
  }

  /**
   * Conservative mode hint for synchronous hooks. Unknown or unreadable
   * enrollment blocks local work; asynchronous boundaries read authority anew.
   */
  vaultMode(): boolean {
    return this.vault.enrolled()
  }

  /** A fresh read of enrollment, through the vault so Pi and OpenCode share one rule and one cache. */
  readAuthority(): Promise<'host' | 'local' | 'vault' | 'unreadable'> {
    return this.vault.authority()
  }

  private async canPollLocal(): Promise<boolean> {
    return (
      !this.disposed &&
      (await this.readAuthority()) === 'local' &&
      !this.disposed
    )
  }

  private vaultSlot(): PiSlot {
    this.slot ??= this.deps.slot ?? openVaultSlot(this.paths().statePath)
    return this.slot
  }

  private withSlot<T>(run: () => Promise<T>): Promise<T> {
    const pending = this.slotQueue.then(run)
    // A failed reload must not prevent a later session from retrying it.
    this.slotQueue = pending.catch(() => {
      this.slotVaultMode = undefined
    })
    return pending
  }

  /**
   * Delete Pi's original login and install the placeholder before reloading
   * auth, so Pi cannot refresh the local login after approval outside the menu.
   */
  syncVaultSlot(refresh?: () => unknown, explicit = false): Promise<void> {
    return this.withSlot(async () => {
      const diskMode = await this.reconcileSlot(explicit)
      if (diskMode && !isVaultHosted() && this.slotNeedsRefresh && refresh) {
        await refresh()
        this.slotNeedsRefresh = false
      }
    })
  }

  /**
   * Clear the placeholder before forgetting this host's vault enrollment.
   * The slot helper leaves any non-placeholder entry untouched on exit.
   */
  disconnectVault(): Promise<'cleared' | 'nothing-to-do'> {
    return this.withSlot(async () => {
      if ((await this.readAuthority()) === 'host')
        throw new Error(VAULT_HOST_CONNECT_REFUSAL)
      this.slotVaultMode = undefined
      try {
        const result = await this.vaultSlot().exitVault()
        this.slotNeedsRefresh = true
        await this.vault.disconnect()
        return result
      } finally {
        await this.reconcileSlot()
      }
    })
  }

  private async reconcileSlot(explicit = false): Promise<boolean> {
    const authority = await this.readAuthority()
    // The hosted provider uses an in-memory key, never Pi's auth.json slot.
    if (authority === 'host') return false
    // Even inspecting the slot can change its permissions. Leave it alone
    // until the enrollment files can be read again.
    if (authority === 'unreadable') {
      this.slotVaultMode = undefined
      return false
    }
    // Background ticks only read enrollment. An explicit sync or an unknown
    // slot state must reconcile under the helper's lock even in the same mode.
    if ((authority === 'vault') === this.slotVaultMode && !explicit) return true
    const previousMode = this.slotVaultMode
    this.slotVaultMode = undefined
    const before = await this.vaultSlot().inspect()
    const inspectedAuthority = await this.readAuthority()
    if (inspectedAuthority === 'host' || inspectedAuthority === 'unreadable')
      return false
    const mode = inspectedAuthority === 'vault'
    if (mode) await this.vaultSlot().enterVault()
    else await this.vaultSlot().exitVault()
    this.slotNeedsRefresh =
      (mode && before.slot !== 'placeholder') ||
      (!mode && before.slot === 'placeholder') ||
      (previousMode !== undefined && mode !== previousMode) ||
      this.slotNeedsRefresh
    // Another process can change enrollment while the slot helper waits for
    // its auth.json lock. Reconcile that change after the locked update finishes.
    const currentAuthority = await this.readAuthority()
    if (currentAuthority === 'host' || currentAuthority === 'unreadable')
      return false
    const currentMode = currentAuthority === 'vault'
    if (currentMode !== mode) {
      if (currentMode) await this.vaultSlot().enterVault()
      else await this.vaultSlot().exitVault()
      this.slotNeedsRefresh = true
    }
    this.slotVaultMode = currentMode
    return true
  }

  /** Starts the first readings and keeps idle pool rows up to date. */
  async start(): Promise<void> {
    const local = await this.canPollLocal()
    if (this.disposed) return
    this.vault.start()
    this.backgroundQuota.start(
      async () => {
        if (!(await this.canPollLocal())) return
        const paths = this.paths()
        // The lease covers pool rows only. Pi owns the native login; an
        // idle tick neither resolves its token nor polls its usage.
        await refreshPoolInBackground(
          {
            refreshDueTokens: async (settings) =>
              this.pool.refreshDueTokens(
                (await this.pool.load()).rows,
                settings,
              ),
            pollRows: (settings, options) =>
              this.pool.pollRows(settings, options),
          },
          this.settings(await loadAccounts(paths)),
          () => acquireBackgroundRefreshLock(paths.configPath),
          () => this.canPollLocal(),
        )
      },
      (error) =>
        createLogger('quota').warn('Background pool quota refresh failed', {
          error,
        }),
    )
    if (local) await this.pool.load().catch(() => {})
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.backgroundQuota.stop()
    this.bindQuotaStatus()
    this.resolveMainToken = undefined
    for (const request of this.primaryRequests.values()) request.abort()
    this.primaryRequests.clear()
    this.billingChains.clear()
    this.cacheKeep.stop()
    await Promise.all([this.pool.dispose(), this.vault.dispose()])
  }

  bindQuotaStatus(sessionId?: string, write?: (text?: string) => void): void {
    const previous = this.quotaStatus
    if (previous && previous.sessionId === sessionId && write) {
      previous.write = write
      return
    }
    this.quotaStatus = sessionId && write ? { sessionId, write } : undefined
    if (previous?.text !== undefined) {
      try {
        previous.write()
      } catch {}
    }
  }

  refreshQuotaStatus(): void {
    const status = this.quotaStatus
    if (!status?.served) return
    const { id, vault } = status.served
    let text: string | undefined
    const now = this.now()
    if (vault) {
      // The Vault section lists the full roster in this order, even when a
      // disabled or cold row cannot be selected by the router.
      const rows = this.vault.snapshot()?.rows ?? []
      const index = rows.findIndex((row) => row.routeId === id)
      const row = rows[index]
      if (row)
        text = piQuotaStatusText(
          vaultAccountName(row),
          index + 1,
          row.accountIdentity,
          row.quota,
          now,
        )
    } else if (!this.vaultMode()) {
      if (id === FORMER_MAIN_ID) {
        text = piQuotaStatusText(
          'Pi login',
          1,
          undefined,
          this.main.quotaMap(),
          now,
        )
      } else {
        const rows = this.pool.peek().rows
        const index = rows.findIndex((row) => row.id === id)
        const row = rows[index]
        if (row)
          text = piQuotaStatusText(
            row.label ?? row.id,
            index + 1,
            row.identity,
            row.quota,
            now,
          )
      }
    }
    if (status.text === text) return
    status.text = text
    try {
      status.write(text)
    } catch {}
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  /**
   * The account settings (routing mode, killswitch, fallback statuses). A
   * lock-free read, re-done only when the config file changed and waited for
   * at most the read budget; past it the last settings serve.
   */
  private async storage(): Promise<AccountStorage | null> {
    const paths = this.paths()
    let key: string
    try {
      const stat = statSync(paths.configPath)
      key = `${paths.configPath}|${stat.ino}:${stat.size}:${stat.mtimeMs}`
    } catch {
      key = `${paths.configPath}|-`
    }
    if (this.storageCache?.key === key) return this.storageCache.storage
    if (this.storageRead?.key !== key) {
      const promise = loadAccounts(paths).then(
        (storage) => {
          this.storageCache = { key, storage }
          return storage
        },
        () => this.storageCache?.storage ?? null,
      )
      this.storageRead = { key, promise }
    }
    return settleWithinBudget(
      this.storageRead.promise,
      this.deps.readBudgetMs ?? STORAGE_READ_BUDGET_MS,
      () => this.storageCache?.storage ?? null,
    )
  }

  /** Memory only; a settings view never decides whether an account store exists. */
  private settings(storage: AccountStorage | null): PiRequestSettings | null {
    // Without a shared snapshot the store itself is the settings, exactly as
    // before, including null for a missing store.
    return this.deps.settings ? this.deps.settings.view(storage) : storage
  }

  // -------------------------------------------------------------------------
  // Accounts
  // -------------------------------------------------------------------------

  /**
   * The accounts one request may be sent with: Pi's login, then the pool
   * rows, then the vault's accounts. In vault mode the vault's accounts
   * alone: neither Pi's login nor a pool row is read.
   */
  private accounts(storage: AccountStorage | null): RouteAccount[] {
    const out: RouteAccount[] = []
    if (!this.vaultMode()) this.localAccounts(storage, out)
    for (const route of this.vault.routes()) {
      out.push({
        id: route.id,
        token: undefined,
        kind: route.kind,
        vault: true,
        ...(route.identity ? { identity: route.identity } : {}),
        ...(route.quota !== undefined ? { quota: route.quota } : {}),
      })
    }
    return out.map((account) => ({
      ...account,
      accountKey: this.accountKey(account),
    }))
  }

  private accountKey(account: RouteAccount): AccountKey | undefined {
    if (!account.identity) return undefined
    const paths = this.paths()
    if (account.vault) {
      const row = this.vault
        .snapshot()
        ?.rows.find((value) => value.routeId === account.id)
      return row
        ? limitAccountKey(vaultLimitsNamespace(this.vault.paths.rosterPath), {
            kind: 'vault',
            routeId: account.id,
            addedAt: row.addedAt,
          })
        : undefined
    }
    const namespace = poolLimitsNamespace(paths.configPath, paths.statePath)
    if (account.id === FORMER_MAIN_ID)
      return limitAccountKey(namespace, {
        kind: 'legacy',
        id: account.id,
        verifiedIdentity: account.identity,
      })
    const row = this.poolRowById(account.id)
    return row
      ? limitAccountKey(namespace, {
          kind: 'pool',
          id: row.id,
          credentialEpoch: row.credentialEpoch,
        })
      : undefined
  }

  /**
   * Pi's login and the routable pool rows, outside vault mode. A login or
   * row signing in as a ChatGPT account the vault holds is left out.
   */
  private localAccounts(
    storage: AccountStorage | null,
    out: RouteAccount[],
  ): void {
    const mainToken = this.main.currentToken()
    const mainIdentity = this.main.currentIdentity()
    const vaultIdentities = this.vault.identities()
    // The vault names accounts by workspace; Pi's login names its seat.
    if (
      mainToken &&
      !(
        mainIdentity !== undefined &&
        vaultIdentities.has(chatgptWorkspaceOf(mainIdentity))
      )
    ) {
      const quota = this.main.quotaMap()
      out.push({
        id: FORMER_MAIN_ID,
        token: mainToken,
        ...(mainIdentity ? { identity: mainIdentity } : {}),
        ...(quota ? { quota } : {}),
      })
    }
    const view = this.pool.peek()
    const now = this.now()
    if (view.active) {
      for (const row of routablePoolRows(
        view.rows,
        storage,
        now,
        mainIdentity,
        vaultIdentities,
      )) {
        out.push({
          id: row.id,
          token: this.pool.usableToken(row, now),
          ...(row.identity ? { identity: row.identity } : {}),
          ...(row.quota !== undefined ? { quota: row.quota } : {}),
        })
      }
    }
  }

  private poolRowById(id: string): PoolRow | undefined {
    return this.pool.peek().rows.find((row) => row.id === id)
  }

  private requestPull(id: string): ReturnType<PoolRoutingInput['requestPull']> {
    if (id === FORMER_MAIN_ID) return this.main.requestReading()
    if (this.vault.owns(id)) return this.vault.requestReading(id)
    return this.pool.requestReading(id)
  }

  // -------------------------------------------------------------------------
  // Quota observed on the wire
  // -------------------------------------------------------------------------

  private recordHeaders(
    dispatch: PiQuotaDispatch,
    headers: Record<string, string>,
  ): void {
    const parsed = new Headers(headers)
    this.recordQuota(
      dispatch,
      normalizeQuotaHeaders(parsed) as Record<string, unknown>,
      isCompleteQuotaHeaderFrame(parsed),
      { headers: parsed },
    )
  }

  private recordQuota(
    { accountId, token, receipt }: PiQuotaDispatch,
    snapshot: Record<string, unknown>,
    complete: boolean,
    reply: { headers: Headers } | { frame: unknown },
  ): void {
    if (receipt) {
      this.vault.reportUsage(accountId, reply, receipt)
      void this.vault
        .recordSnapshot(accountId, snapshot, complete, receipt)
        .then(() => this.refreshQuotaStatus())
    } else if (accountId === FORMER_MAIN_ID) {
      this.main.record(snapshot, token, complete)
    } else {
      this.pool.recordSnapshot(accountId, snapshot, token, complete)
    }
    if (!receipt) this.refreshQuotaStatus()
  }

  /** Credit quota to the account and vault credential that sent this request, not the socket's opener. */
  observeWebSocketMessage(
    dispatch: PiQuotaDispatch,
    data: string,
  ): OAuthQuotaSnapshot | undefined {
    if (!data.includes('codex.rate_limits')) return
    let event: unknown
    try {
      event = JSON.parse(data)
    } catch {
      return
    }
    return this.recordQuotaEvent(dispatch, event)
  }

  private recordQuotaEvent(dispatch: PiQuotaDispatch, event: unknown) {
    if (!isRecord(event) || event.type !== 'codex.rate_limits') return
    const snapshot = normalizeWsFrame(
      event as unknown as Parameters<typeof normalizeWsFrame>[0],
    )
    this.recordQuota(dispatch, snapshot as Record<string, unknown>, true, {
      frame: event,
    })
    return snapshot
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  /** Pi's `streamSimple` for the `openai-codex` provider. */
  stream(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const outer = this.deps.createStream()
    const publisher = new PiStreamPublisher(outer, model, options?.signal)
    const primary =
      piRequestKind(options) === 'primary' ? options?.sessionId : undefined
    const request = new AbortController()
    if (primary) {
      // A new prompt ends the wait an older request of the session is still in.
      this.primaryRequests.get(primary)?.abort()
      this.primaryRequests.set(primary, request)
    }
    const isCurrent = () =>
      !!primary && this.primaryRequests.get(primary) === request
    const restoreWebSocket = this.deps.installWebSocket?.() ?? (() => {})
    const setWorkingMessage = this.setWorkingMessage
    void (async () => {
      let endWait: ReturnType<typeof startVaultRoutingWait>
      try {
        let waited = false
        const execution: PiRouteExecution = {
          canWait: false,
          vaultPicks: 0,
          superseded: request.signal,
          isCurrent,
        }
        for (;;) {
          if (options?.signal?.aborted) return
          // First, so a refused request asks routing nothing and reads no credential.
          await assertCatalogTrusted()
          const authority = await this.readAuthority()
          if (
            !execution.vaultRetry &&
            authority !== 'host' &&
            authority !== 'local' &&
            options?.apiKey !== VAULT_PLACEHOLDER_KEY
          ) {
            publisher.push(
              errorEvent(
                model,
                authority === 'unreadable'
                  ? VAULT_MODE_REFUSALS['vault-enrollment-unreadable']
                  : VAULT_SLOT_REFUSAL,
              ),
            )
            return
          }
          execution.canWait = !!setWorkingMessage && !waited
          const attempt = await this.route(model, context, options, execution)
          if (options?.signal?.aborted) {
            // The attempt's own cancellation carries details the substitute
            // sent when the stream closes would not have.
            const cancelled =
              attempt.kind === 'sent' &&
              attempt.attempt.buffered.find(
                (event) => event.type === 'error' && event.reason === 'aborted',
              )
            if (cancelled) publisher.push(cancelled)
            return
          }
          if (attempt.kind === 'vault-refused') {
            publisher.push(errorEvent(model, VAULT_ROUTING_REFUSAL_MESSAGE))
            return
          }
          let delayMs: number | undefined
          if (attempt.kind === 'policy') {
            const decision = attempt.decision
            if (
              decision.action === 'refuse' ||
              waited ||
              (!setWorkingMessage && decision.waitKind !== 'terminal')
            ) {
              const refusal = buildOpenAiQuotaRefusal({
                decision,
                host: 'pi',
                now: this.now(),
              })
              publisher.push(
                errorEvent(
                  model,
                  refusal.kind === 'throw'
                    ? refusal.error.message
                    : refusal.body,
                ),
              )
              return
            }
            execution.wake = attempt.wake
            delayMs = decision.delayMs
          }
          if (attempt.kind === 'vault-retry') {
            execution.vaultRetry = attempt.target
            execution.wake = undefined
            delayMs = attempt.delayMs
          }
          if (delayMs !== undefined) {
            endWait?.('resumed')
            waited = true
            const at = this.now()
            endWait = startVaultRoutingWait({
              sessionId: options?.sessionId,
              reason: 'account_limit',
              now: at,
              nextMs: at + delayMs,
            })
            let result: 'elapsed' | 'aborted'
            try {
              result = await (this.deps.waitForPi ?? waitForPi)(delayMs, {
                signal: options?.signal,
                setWorkingMessage: setWorkingMessage ?? (() => {}),
              })
            } finally {
              // A failed wait helper must not leave Pi's working indicator behind.
              try {
                setWorkingMessage?.()
              } catch {}
            }
            if (result === 'aborted' || options?.signal?.aborted) {
              endWait?.('cancelled')
              endWait = undefined
              return
            }
            continue
          }
          if (attempt.kind === 'policy' || attempt.kind === 'vault-retry')
            continue
          if (attempt.kind === 'blocked') {
            publisher.push(
              errorEvent(
                model,
                attempt.refusal
                  ? vaultModeRefusalText(attempt.refusal, this.vault.name)
                  : blockedMessage(attempt.block),
              ),
            )
            return
          }
          endWait?.('resumed')
          endWait = undefined
          const { buffered, rest } = attempt.attempt
          const served = buffered.some(
            (event) => isPiOutput(event) || event.type === 'done',
          )
          const quotaStatus = this.quotaStatus
          if (
            served &&
            quotaStatus &&
            quotaStatus.sessionId === options?.sessionId &&
            (!primary || isCurrent())
          ) {
            quotaStatus.served = {
              id: attempt.accountId,
              vault: attempt.attempt.servedByVault === true,
            }
            this.refreshQuotaStatus()
          }
          if (primary && isCurrent() && served)
            this.cacheKeep.served(primary, attempt.accountId)
          let done: Extract<AssistantMessageEvent, { type: 'done' }> | undefined
          const publish = (event: AssistantMessageEvent) => {
            // A host can start its next request as soon as it receives `done`.
            // Commit the selected attempt after draining it, before exposing that boundary.
            if (event.type === 'done') done = event
            else publisher.push(event)
          }
          for (const event of buffered) publish(event)
          if (rest) {
            for (;;) {
              const next = await rest.next()
              if (next.done) break
              publish(next.value)
            }
          }
          if (primary && isCurrent()) this.primaryRequests.delete(primary)
          if (done) publisher.push(done)
          return
        }
      } catch (error) {
        publisher.push(
          errorEvent(
            model,
            redactCredentialError(error, options?.apiKey).message,
          ),
        )
      } finally {
        if (primary && isCurrent()) this.primaryRequests.delete(primary)
        endWait?.(options?.signal?.aborted ? 'cancelled' : 'abandoned')
        publisher.end()
        restoreWebSocket()
      }
    })()
    return outer
  }

  /**
   * One wait for routing to have an account, before a send or after a
   * confirmed limit. Each sleep is reported to Thalamus and shown while Pi has
   * a screen, but needs none, and the whole wait has an upper limit.
   */
  private vaultCapacityWait(
    sessionId: string | undefined,
    requestSignal: AbortSignal | undefined,
    superseded?: AbortSignal,
  ) {
    const deadline = new AbortController()
    const signal = AbortSignal.any(
      [requestSignal, superseded, deadline.signal].filter(
        (signal) => signal !== undefined,
      ),
    )
    let waitingForSelection = false
    const timer = setTimeout(() => {
      deadline.abort(
        new Error(
          waitingForSelection
            ? SELECTION_WAIT_ENDED_MESSAGE
            : VAULT_ROUTING_REFUSAL_MESSAGE,
        ),
      )
    }, PLACEMENT_WAIT_CAP_MS)
    timer.unref()
    return {
      signal,
      end: () => clearTimeout(timer),
      options: {
        now: this.now,
        sleep: async (
          delayMs: number,
          signal: AbortSignal | undefined,
          { reason, cause }: { reason: string; cause?: string },
        ) => {
          waitingForSelection = reason === 'selection'
          if (cause)
            routingLog.debug('routing asks this request to wait', { cause })
          const at = this.now()
          const end = startVaultRoutingWait({
            sessionId,
            reason: 'account_free',
            now: at,
            nextMs: at + delayMs,
          })
          const setWorkingMessage = this.setWorkingMessage
          try {
            await (this.deps.waitForPi ?? waitForPi)(delayMs, {
              signal,
              setWorkingMessage: (message) =>
                setWorkingMessage?.(
                  message && ROUTING_WAIT_MESSAGES.account_free,
                ),
            })
            signal?.throwIfAborted()
            end?.('resumed')
          } catch (error) {
            end?.(requestSignal?.aborted ? 'cancelled' : 'abandoned')
            throw error
          } finally {
            try {
              setWorkingMessage?.()
            } catch {}
          }
          // The model list can lose trust during a long wait. Check before
          // asking routing again.
          await assertCatalogTrusted()
        },
      },
    }
  }

  private async chooseVaultPlacement(
    modelId: string,
    sessionId: string,
    settings: AccountStorage | null,
    lost: ReadonlyMap<string, VaultLoginLost>,
    requestSignal?: AbortSignal,
    superseded?: AbortSignal,
  ) {
    const routes = this.vault
      .routes()
      .filter((route) => route.kind === 'oauth' && !lost.has(route.id))
    const routing = vaultPlacementInput(routes, settings, this.now())
    if (
      !routes.some(
        ({ id, identity, credentialId }) =>
          identity && credentialId && routing.killswitch.get(id) !== false,
      )
    ) {
      if (lost.size > 0) {
        if ([...lost.values()].includes('sign-in'))
          throw new Error(SIGN_IN_REQUIRED_MESSAGE)
        throw new Error(vaultModeRefusalText('vault-refused', this.vault.name))
      }
      return undefined
    }

    const wait = this.vaultCapacityWait(sessionId, requestSignal, superseded)
    try {
      const requestId = crypto.randomUUID()
      const answer = await chooseVaultRouting({
        vaultMode: true,
        fresh: true,
        sessionId,
        request: { modelId, kind: 'primary', step: 'main' },
        requestId,
        routes,
        routing,
        signal: wait.signal,
        waitsForSelection: true,
        capacityWait: wait.options,
      })
      wait.signal.throwIfAborted()
      if (answer === undefined) {
        if (lost.size > 0)
          throw new Error(
            vaultModeRefusalText('vault-refused', this.vault.name),
          )
        return undefined
      }
      if ('id' in answer) {
        const selected = routes.find((route) => route.id === answer.id)
        if (selected?.identity && selected.credentialId)
          return { ...selected, requestId, paidCredits: answer.paidCredits }
        throw new Error(vaultModeRefusalText('vault-refused', this.vault.name))
      }
      throw new Error(
        'refused' in answer && answer.refused.routingCode === 'auth_required'
          ? SIGN_IN_REQUIRED_MESSAGE
          : VAULT_ROUTING_REFUSAL_MESSAGE,
      )
    } finally {
      wait.end()
    }
  }

  private async route(
    model: Model<Api>,
    context: Context,
    options: SimpleStreamOptions | undefined,
    execution: PiRouteExecution,
  ): Promise<
    | Exclude<PiRouteResult<StreamAttempt>, { kind: 'blocked' }>
    | { kind: 'blocked'; block: PiBlock; refusal?: VaultModeRefusal }
  > {
    const storage = await this.storage()
    const settings = this.settings(storage)
    const authority = await this.readAuthority()
    const vaultMode = authority !== 'local'
    const vaultRetry = execution.vaultRetry
    const unreadableRefusal = {
      kind: 'blocked',
      block: { reason: 'no-credential' },
      refusal: 'vault-enrollment-unreadable',
    } as const
    if (vaultRetry && authority === 'unreadable') return unreadableRefusal
    if (
      vaultRetry &&
      ((authority !== 'host' && authority !== 'vault') ||
        !hasVaultRoutingAccessor())
    )
      return { kind: 'vault-refused' }
    if (vaultMode) {
      // Vault mode: Pi's login (the key Pi hands over) and the pool are not
      // used. Before the vault's first account list there is nothing to
      // route, so that is waited for, for a bounded time.
      await settleWithinBudget(
        this.vault.awaitRequestRoster().then(() => true),
        VAULT_REQUEST_ROSTER_WAIT_MS,
        () => false,
      )
    } else {
      if (!execution.wake) this.main.observeToken(options?.apiKey)
      await this.pool.current()
      await this.pool.prepareTokens(this.pool.peek().rows, settings)
    }
    // Pi labels its uncached helper streams, but does not mark turn boundaries.
    const sessionId = options?.sessionId
    const lost = new Map<string, VaultLoginLost>()
    let placement:
      | (VaultRoute & VaultRoutingPaid & { requestId: string })
      | undefined
    if (
      authority === 'host' &&
      !vaultRetry &&
      !execution.wake &&
      sessionId &&
      piRequestKind(options) === 'primary' &&
      hasVaultRoutingAccessor()
    ) {
      try {
        placement = await this.chooseVaultPlacement(
          model.id,
          sessionId,
          settings,
          lost,
          options?.signal,
        )
      } catch (error) {
        if (options?.signal?.aborted) return { kind: 'vault-refused' }
        throw error
      }
    }
    let pick = placement ?? (vaultRetry?.picked ? vaultRetry : undefined)
    const admitPick = (settings: AccountStorage | null) => {
      const selected = pick
      if (!selected) return undefined
      const live = this.vault.routes().find((route) => route.id === selected.id)
      if (
        live?.kind !== 'oauth' ||
        live.identity !== selected.identity ||
        live.credentialId !== selected.credentialId
      )
        return undefined
      const routing = vaultPlacementInput([live], settings, this.now())
      if (routing.killswitch.get(live.id) === false) return undefined
      const account: RouteAccount = { ...live, token: undefined, vault: true }
      // Local quota classifies billing, but cannot veto or replace the pick.
      const plan = planOrdered({
        ...routing,
        placement: 'roster',
        mainId: null,
      })
      return {
        account: { ...account, accountKey: this.accountKey(account) },
        tier: plan.kind === 'send' ? plan.tiers[account.id] : undefined,
      }
    }
    const mode: RoutingMode = settings?.routing?.mode ?? 'main-first'
    let vaultRefused = false
    let vaultUnreachable = false
    let unreadableDuringRetry = false
    let candidates = 0
    let quotaFiltered = false
    let loginLost: VaultLoginLost | undefined
    const route: PiRouteContext<StreamAttempt> = {
      accounts: () => {
        const accounts = this.accounts(settings).filter(
          (account) => !vaultMode || account.vault,
        )
        candidates = accounts.length
        const now = this.now()
        const eligible = accounts.filter((account) => {
          if (!account.vault) return true
          const reading = windowsFromQuotaMap(account.quota)
          // Leave unread routes visible so admission can request a poll.
          return !reading || quotaSnapshotPassesPolicy(reading, settings, now)
        })
        quotaFiltered = eligible.length < candidates
        return eligible
      },
      storage: settings,
      mode,
      mainId: vaultMode ? vaultMainRouteId(this.vault.routes()) : undefined,
      sessionId: options?.sessionId,
      requestBytes: Buffer.byteLength(JSON.stringify(context), 'utf8'),
      cancelled: () => options?.signal?.aborted === true,
      now: this.now,
      refreshBackoff: (accounts) =>
        this.pool.refreshBackoffFor(
          accounts
            .map((account) => this.poolRowById(account.id))
            .filter((row): row is PoolRow => row !== undefined),
        ),
      requestPull: (id) => this.requestPull(id),
      firstReadingWaitMs: this.deps.firstReadingWaitMs ?? FIRST_READING_WAIT_MS,
      captureAdmissionTier: hasVaultRoutingAccessor(),
      limitPolicy: {
        execute: true,
        canWait: execution.canWait,
        waitForReset: settings?.waitForReset,
        wake: execution.wake,
        effectiveModel: model.id,
        activity: () =>
          options?.sessionId ? this.activity.get(options.sessionId) : undefined,
        onDecision: (decision, facts) =>
          this.deps.onLimitDecision?.(decision, facts),
      },
      send: async (account, tier) => {
        if (options?.signal?.aborted) return undefined
        await waitForVaultRoutingRead(assertCatalogTrusted, options?.signal)
        return account.vault
          ? this.vaultAttempt(
              model,
              context,
              options,
              account.id,
              execution,
              () => {
                vaultUnreachable = true
              },
              tier === 'free',
              (pick || vaultRetry) &&
                (async (receipt) => {
                  const authority = await this.readAuthority()
                  unreadableDuringRetry = authority === 'unreadable'
                  if (pick) {
                    if (
                      (authority !== 'host' &&
                        (placement || authority !== 'vault')) ||
                      options?.signal?.aborted ||
                      receipt.credentialId !== pick.credentialId ||
                      receipt.accountIdentity !== pick.identity
                    )
                      return false
                    const admitted = admitPick(
                      this.settings(await this.storage()),
                    )
                    return admitted ? admitted.tier : false
                  }
                  return (
                    !!vaultRetry &&
                    (authority === 'host' || authority === 'vault') &&
                    !options?.signal?.aborted &&
                    receipt.credentialId === vaultRetry.credentialId &&
                    receipt.accountIdentity === vaultRetry.identity &&
                    (admitPiVaultRetry(route, vaultRetry)?.tier ?? false)
                  )
                }),
              pick ?? vaultRetry,
              placement && !lost.has(account.id)
                ? (cause) => {
                    loginLost = cause
                  }
                : undefined,
            ).then((attempt) => {
              if (!attempt) vaultRefused = true
              return attempt
            })
          : account.token
            ? this.attempt(
                model,
                context,
                options,
                account.id,
                account.token,
                execution,
              )
            : undefined
      },
      afterVaultLimit: async (account, feedback) => {
        const refused = { kind: 'vault-refused' } as const
        if (options?.signal?.aborted) return refused
        await assertCatalogTrusted()
        const retry = (target: PiVaultRetry, delayMs: number) =>
          execution.canWait &&
          delayMs >= 0 &&
          delayMs <= MAX_SAME_ACCOUNT_HOLD_MS
            ? { kind: 'vault-retry' as const, target, delayMs }
            : refused
        if (feedback.kind === 'backoff')
          return retry(
            {
              id: account.id,
              identity: feedback.accountIdentity,
              credentialId: feedback.credentialId,
              accountKey: account.accountKey,
              requestId: feedback.requestId,
              paidCredits: (pick ?? vaultRetry)?.paidCredits,
            },
            Math.max(0, feedback.retryAtMs - this.now()),
          )
        const sessionId = options?.sessionId
        const requestId = crypto.randomUUID()
        const wait = this.vaultCapacityWait(
          sessionId,
          options?.signal,
          execution.superseded,
        )
        let offered: VaultRoute[] = []
        const offer = (settings: AccountStorage | null) => {
          offered = this.vault
            .routes()
            .filter((candidate) => candidate.kind === 'oauth')
          return {
            routes: offered,
            routing: vaultPlacementInput(offered, settings, this.now()),
          }
        }
        const currentSettings = async () => this.settings(await this.storage())
        try {
          const answer = await chooseVaultRouting({
            ...offer(settings),
            currentOffer: async () => offer(await currentSettings()),
            vaultMode,
            fresh: false,
            sessionId,
            request: { modelId: model.id, kind: piRequestKind(options) },
            requestId,
            continuation: {
              previousId: account.id,
              exhausted: feedback.exhausted,
              after: feedback.requestId,
            },
            signal: wait.signal,
            capacityWait: wait.options,
            wait: {
              activity: sessionId ? this.activity.get(sessionId) : undefined,
              accountKey: account.accountKey,
              maxSameAccountWait: execution.canWait
                ? settings?.routing?.maxSameAccountWait
                : 0,
            },
          })
          wait.signal.throwIfAborted()
          if (!answer) {
            // Vault mode admits subscription logins, not paid keys. Without a
            // routing answer Pi can still use its order for those logins.
            const currentAuthority = await this.readAuthority()
            unreadableDuringRetry = currentAuthority === 'unreadable'
            if (currentAuthority !== 'host' && currentAuthority !== 'vault')
              return refused
            return undefined
          }
          if ('id' in answer) {
            const { id: pickedId, paidCredits } = answer
            const selected = offered.find(
              (candidate) => candidate.id === pickedId,
            )
            if (
              !selected?.credentialId ||
              ++execution.vaultPicks > MAX_VAULT_PICKS
            )
              return refused
            const readingWaitMs =
              this.deps.firstReadingWaitMs ?? FIRST_READING_WAIT_MS
            await settleRoutedReading({
              route: () =>
                this.vault.routes().find((route) => route.id === pickedId),
              settings: currentSettings,
              readingStored: this.vault.readingStored(pickedId),
              requestReading: (id) => this.vault.requestReading(id),
              now: this.now,
              signal: wait.signal,
              waitMs: readingWaitMs,
              startWait: () => {
                const end = startVaultRoutingWait({
                  sessionId,
                  reason: 'quota_reading',
                  now: this.now(),
                  boundMs: readingWaitMs,
                })
                return (resumed) =>
                  end?.(
                    resumed
                      ? 'resumed'
                      : options?.signal?.aborted
                        ? 'cancelled'
                        : 'abandoned',
                  )
              },
            })
            return {
              kind: 'vault-retry',
              target: {
                id: selected.id,
                identity: selected.identity,
                credentialId: selected.credentialId,
                requestId,
                paidCredits,
                accountKey: undefined,
                picked: true,
              },
            }
          }
          if ('holdMs' in answer)
            return retry(
              {
                id: account.id,
                identity: feedback.exhausted.accountId,
                credentialId: feedback.exhausted.credentialId,
                accountKey: account.accountKey,
                requestId,
                paidCredits: answer.paidCredits,
              },
              answer.holdMs,
            )
          if (answer.refused.routingCode === 'auth_required')
            throw new Error(SIGN_IN_REQUIRED_MESSAGE)
          return refused
        } catch (error) {
          if (options?.signal?.aborted || execution.superseded.aborted)
            return refused
          throw error
        } finally {
          wait.end()
        }
      },
      placePin: placePiStickyPin,
      certificateFailure: (kind) =>
        (vaultMode
          ? undefined
          : (this.pool.certificateFailure(kind) ??
            (kind === 'check' ? this.main.certificateFailure() : undefined))) ??
        this.vault.certificateFailure(kind),
      creditsServing: this.creditsServing,
      // Only the credits info line: this router's debug lines stay off.
      log: {
        debug: () => {},
        info: (message, data) => routingLog.info(message, data),
      },
    }
    let admitted: ReturnType<typeof admitPick>
    let result: PiRouteResult<StreamAttempt>
    for (;;) {
      admitted =
        pick &&
        admitPick(
          this.settings(
            await waitForVaultRoutingRead(
              () => this.storage(),
              options?.signal,
            ),
          ),
        )
      result = pick
        ? admitted
          ? await sendPiVaultTarget(route, admitted.account, admitted.tier)
          : { kind: 'vault-refused' }
        : await routePiRequest(route, vaultRetry)
      if (
        result.kind !== 'vault-refused' ||
        !placement ||
        !loginLost ||
        !sessionId
      )
        break

      lost.set(placement.id, loginLost)
      loginLost = undefined
      vaultRefused = false
      try {
        const signal = options?.signal
          ? AbortSignal.any([options.signal, execution.superseded])
          : execution.superseded
        const settings = this.settings(
          await waitForVaultRoutingRead(() => this.storage(), signal),
        )
        await waitForVaultRoutingRead(assertCatalogTrusted, signal)
        placement = await this.chooseVaultPlacement(
          model.id,
          sessionId,
          settings,
          lost,
          options?.signal,
          execution.superseded,
        )
        if (!placement)
          throw new Error(
            vaultModeRefusalText('vault-refused', this.vault.name),
          )
        pick = placement
      } catch (error) {
        if (options?.signal?.aborted || execution.superseded.aborted)
          return { kind: 'vault-refused' }
        throw error
      }
    }
    if (result.kind === 'vault-refused' && unreadableDuringRetry)
      return unreadableRefusal
    const unreachableRefusal =
      authority === 'unreadable'
        ? 'vault-enrollment-unreadable'
        : 'vault-unreachable'
    if (result.kind === 'vault-refused' && vaultUnreachable)
      return {
        kind: 'blocked',
        block: { reason: 'no-credential' },
        refusal: unreachableRefusal,
      }
    if (
      result.kind === 'vault-refused' &&
      placement &&
      (!admitted || vaultRefused)
    )
      return {
        kind: 'blocked',
        block: { reason: 'no-credential' },
        refusal: 'vault-refused',
      }
    if (result.kind === 'blocked') {
      // Vault mode never falls back to a local account: a request no vault
      // account could take is refused with a fixed text naming the cause.
      // An admission refusal on quota keeps its own message.
      if (vaultMode && (candidates === 0 || vaultRefused)) {
        const cause = vaultUnreachable
          ? 'vault-unreachable'
          : vaultRefused
            ? 'vault-refused'
            : vaultModeNoRouteCause(this.vault)
        return {
          ...result,
          refusal: cause === 'vault-unreachable' ? unreachableRefusal : cause,
        }
      }
      if (quotaFiltered && result.block.reason === 'no-credential')
        return { ...result, block: { reason: 'quota-minimum' } }
      if (vaultMode && result.block.reason === 'no-credential')
        return { ...result, refusal: 'vault-empty' }
      return result
    }
    return result
  }

  private applyEffort(body: Record<string, unknown>, sessionId: string) {
    // Pi's native updates already encode current and historical effort.
    if (
      Array.isArray(body.input) &&
      body.input.some(
        (item) => isRecord(item) && item.type === 'configuration_update',
      )
    )
      return
    const previous = this.effortBySession.get(sessionId)
    const state = previous ?? {}
    applyMidConversationEffort(body, state)
    if (previous || state.pinnedEffort === undefined) return
    this.effortBySession.set(sessionId, state)
    if (this.effortBySession.size > MAX_EFFORT_SESSIONS) {
      const oldest = this.effortBySession.keys().next().value
      if (oldest !== undefined) this.effortBySession.delete(oldest)
    }
  }

  /**
   * Calls pi-ai with one account's token and waits for output or termination.
   * Lifecycle events alone do not commit the attempt to a serving account.
   */
  private async attempt(
    model: Model<Api>,
    context: Context,
    options: SimpleStreamOptions | undefined,
    accountId: string,
    token: string,
    execution: PiRouteExecution,
    receipt?: QuotaReceipt,
    freeQuota = false,
    choice?: { requestId?: string } & VaultRoutingPaid,
  ): Promise<StreamAttempt> {
    const requestId = choice?.requestId
    const kind = piRequestKind(options)
    const sessionId = options?.sessionId
    const cacheSessionId = kind === 'primary' ? sessionId : undefined
    let sentTurn: FrameTurnRecord | undefined
    const wireSession: PiCodexWireSession | undefined = cacheSessionId
      ? {
          threadID: cacheSessionId,
          windowID: `${cacheSessionId}:0`,
          installationID: this.installationID,
          now: this.now,
          turn: (body) => {
            // Choose from the first unshaped send. Retries and HTTP fallback
            // can use a different body, but still belong to the same attempt.
            if (sentTurn) return sentTurn
            const turn = this.frameTurns.advance(cacheSessionId, body, {
              now: this.now,
              uuid: this.deps.turnUuid ?? uuidV7,
            })
            sentTurn = this.frameTurns.get(cacheSessionId)
            return turn
          },
        }
      : undefined
    let billing: VaultBillingAttempt | undefined
    if (receipt?.credentialId && sessionId && hasVaultRoutingAccessor()) {
      execution.billingAttempt = (execution.billingAttempt ?? 0) + 1
      billing = new VaultBillingAttempt(
        sessionId,
        receipt,
        kind,
        model.id,
        execution.billingAttempt,
        (sessionId) => this.cacheKeep.manager.warming(sessionId),
        freeQuota,
        choice?.paidCredits,
      )
      if (kind !== 'primary') billing.sentWithChain(BILLING_NOT_CHAINED)
    }
    const account = this.accounts(
      this.settings(this.storageCache?.storage ?? null),
    ).find((value) => value.id === accountId)
    const accountKey = account?.accountKey
    const initialReading = windowsFromQuotaMap(account?.quota)
    let reading = initialReading
    let httpStatus: number | undefined
    let httpBody: string | undefined
    let headers: Headers | undefined
    let limit: { signal: LimitSignal; body: unknown } | undefined
    let wsCompleted = false
    let providerFailed = false
    let inputTransformed = false
    let logicalBody: string | undefined
    let cacheCapture:
      | (ReturnType<typeof shapePiCacheCapture> & { endpoint: string })
      | undefined
    const status = () => limit?.signal.status ?? httpStatus
    let sent = false
    let startedAtMs: number | undefined
    let sentModel = model.id
    const routingRequestId = () =>
      sentModel === model.id ? requestId : undefined
    let trustRefusal: CatalogTrustRefusal | undefined
    // pi-ai reduces a failed send to its text, so the certificate error is kept
    // here from the moment the send fails.
    let certificate: CertificateError | undefined
    // pi-ai can resend, reconnect or switch to HTTP inside one attempt, so each
    // physical send is checked as well.
    const checkTrust = async () => {
      try {
        await assertCatalogTrusted()
      } catch (error) {
        if (isCatalogTrustRefusal(error)) {
          trustRefusal = error
          // An earlier answer in this attempt must not route the refused
          // request to another account or make it wait for a reset.
          httpStatus = undefined
          limit = undefined
          // Billing records describe sends, and nothing was sent.
          if (!sent) billing = undefined
        }
        throw error
      }
    }
    const beginSend = (chain?: VaultBillingChain) => {
      sent = true
      // pi-ai can retry a send or switch transports without ending its stream.
      billing?.sentWithChain(kind === 'primary' ? chain : BILLING_NOT_CHAINED)
      httpStatus = undefined
      httpBody = undefined
      headers = undefined
      limit = undefined
      wsCompleted = false
      providerFailed = false
      inputTransformed = false
      cacheCapture = undefined
      reading = initialReading
    }
    const rememberSend = (
      sentHeaders: Headers,
      endpoint: string,
      liteHttp: boolean,
    ) => {
      if (!wireSession || !sentTurn || !logicalBody || !execution.isCurrent())
        return
      try {
        cacheCapture = {
          ...shapePiCacheCapture(
            logicalBody,
            sentHeaders,
            wireSession,
            liteHttp,
          ),
          endpoint,
        }
      } catch {
        // A background replay must not interrupt the foreground send.
      }
    }
    const mergeReading = (snapshot: OAuthQuotaSnapshot | undefined) => {
      if (!snapshot) return
      const observedAt = this.now()
      for (const window of [snapshot.primary, snapshot.secondary]) {
        if (window) window.checkedAt = observedAt
      }
      reading = { ...reading, ...snapshot }
    }
    let vaultFeedback: VaultRoutingFeedback | undefined
    let failureReported = false
    const reportFailure = () => {
      if (
        failureReported ||
        !receipt ||
        options?.signal?.aborted ||
        !hasVaultRoutingAccessor()
      )
        return
      failureReported = true
      const responseStatus = status()
      if (responseStatus !== 429 && responseStatus !== 403) return
      if (responseStatus === 429 && limit?.signal.kind === 'quota-exhausted') {
        const { signal, body } = limit
        const exhausted = reportVaultRoutingLimit(
          sessionId,
          receipt,
          {
            window: signal.reason,
            resetAt: signal.windows.find(
              (window) => window.confirmed && window.provenance === 'provider',
            )?.resetAt,
          },
          {
            body,
            headers,
            quota: account?.quota,
            now: signal.observedAt,
            requestId: routingRequestId(),
            startedAtMs,
          },
        )
        if (exhausted) {
          vaultFeedback = {
            kind: 'exhausted',
            exhausted,
            requestId: routingRequestId(),
          }
          return
        }
      }
      // The provider body has already gone through the limit classifier. An
      // unproved window must not be promoted to exhaustion a second way.
      vaultFeedback = reportVaultRouting(sessionId, receipt, {
        requestId: routingRequestId(),
        startedAtMs,
        status: responseStatus,
        headers: headers ?? new Headers(),
        now: this.now(),
        backoff: true,
      })
    }
    const dispatch: SessionDispatch | undefined =
      accountKey && cacheSessionId
        ? {
            sessionId: cacheSessionId,
            accountKey,
            dispatchedAt: this.now(),
            ttlMs: ttlForModel(JSON.stringify({ model: model.id })),
          }
        : undefined
    let inner: AssistantMessageEventStream
    try {
      const send = options?.fetch ?? globalThis.fetch
      const httpUrl = piCodexHttpUrl(model.baseUrl)
      const endpoint =
        httpUrl === DEFAULT_CODEX_API_ENDPOINT ? this.codexEndpoint : httpUrl
      const responsesLite = resolveResponsesLite(
        this.deps.settings?.view().responsesLite,
      )
      const quotaDispatch: PiQuotaDispatch = {
        accountId,
        token,
        ...(receipt && { receipt }),
      }
      // Pi's compaction and summary calls can carry the routing session id,
      // but disable caching. They must not pin or change conversation effort.
      const effortSessionId = cacheSessionId
      const useWebSocketShim =
        this.deps.installWebSocket && options?.transport !== 'sse'
      const streamOptions: SimpleStreamOptions = {
        ...options,
        apiKey: token,
        // On Bun, an explicit environment makes pi-ai read the current WebSocket
        // constructor instead of reusing one cached before the shim was installed.
        ...(useWebSocketShim &&
          process.versions.bun && { env: options?.env ?? {} }),
        // Effort updates belong in pi-ai's logical history; wire-only changes do not.
        onPayload: async (payload, payloadModel) => {
          const logical = omitPiCodexDefaults(payload, options)
          applyPiHostedOutputCap(logical, sessionId)
          const replacement = await options?.onPayload?.(logical, payloadModel)
          let source = replacement === undefined ? logical : replacement
          if (effortSessionId && isRecord(source)) {
            const body = { ...source }
            this.applyEffort(body, effortSessionId)
            source = body
            if (
              execution.isCurrent() &&
              this.cacheKeep.enabled(effortSessionId)
            ) {
              try {
                logicalBody = JSON.stringify(body)
              } catch {
                // Let pi-ai handle a body it cannot serialize on its own path.
              }
            }
          }
          // A cached socket may have gone idle while the caller built its payload.
          if (useWebSocketShim) retireIdlePiCodexWebSocket()
          if (requestId && isRecord(source) && typeof source.model === 'string')
            sentModel = source.model
          return source
        },
        // Scrub before pi-ai parses errors into its shared partial message objects.
        fetch: Object.assign(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const isCodexRequest = input === httpUrl
            try {
              await checkTrust()
            } catch {
              throw finalSendError()
            }
            beginSend(isCodexRequest ? BILLING_NOT_CHAINED : undefined)
            certificate = undefined
            try {
              const shaped = isCodexRequest
                ? shapePiCodexHttpRequest(init, wireSession, responsesLite)
                : init
              if (isCodexRequest && shaped !== init) {
                const sentHeaders = new Headers(shaped?.headers)
                if (typeof shaped?.body === 'string')
                  this.dumpRequest(
                    {
                      sessionID: sessionId,
                      transport: 'http',
                      phase: 'http',
                      bodyText: shaped.body,
                      url: endpoint,
                      method: shaped.method,
                      headers: sentHeaders,
                    },
                    token,
                  )
                rememberSend(
                  sentHeaders,
                  endpoint,
                  responsesLite &&
                    sentHeaders.get(RESPONSES_LITE_HEADER) === 'true',
                )
              }
              if (receipt) startedAtMs = this.now()
              const response = await send(
                isCodexRequest ? endpoint : input,
                shaped,
              )
              const safe = await redactCredentialResponse(
                response,
                token,
                'event-stream',
                { boundRefusal: !!receipt && hasVaultRoutingAccessor() },
              )
              // Read the same diagnostic pi-ai gets, never a second copy of
              // the provider's potentially unbounded body.
              if (safe.status === 429) httpBody = await safe.clone().text()
              return safe
            } catch (error) {
              // pi-ai can inspect a fetch rejection before emitting its shared partial error.
              const safe = redactCredentialError(error, token)
              if (!isCertificateError(safe)) throw safe
              certificate = safe
              throw finalSendError()
            }
          },
          send,
        ),
        onResponse: async (response, responseModel) => {
          httpStatus = response.status
          headers = new Headers(response.headers)
          this.recordHeaders(quotaDispatch, response.headers)
          mergeReading(normalizeQuotaHeaders(headers))
          limit = undefined
          if (accountKey && httpStatus === 429) {
            let body: unknown
            if (httpBody !== undefined) {
              try {
                body = JSON.parse(httpBody)
              } catch {
                // A non-JSON diagnostic can only supply the HTTP status.
              }
            }
            const signal = classifyOpenAiLimitBody({
              account: accountKey,
              status: httpStatus,
              headers,
              body,
              now: this.now(),
              reading,
            })
            if (signal) limit = { signal, body }
          }
          await options?.onResponse?.(response, responseModel)
        },
        onProviderStreamEvent: async (event, eventModel) => {
          // The refusal reaches pi-ai as an error frame the provider never sent,
          // so keep it from the caller's observer.
          if (trustRefusal) throw trustRefusal
          // A failure frame can carry transport-like text. pi-ai flattens it
          // to an error message, so keep the frame's origin for classification.
          if (
            isRecord(event) &&
            (event.type === 'response.failed' || event.type === 'error')
          )
            providerFailed = true
          if (isRecord(event) && event.type === 'response.completed') {
            if (httpStatus === undefined) wsCompleted = true
            const transformed = logInputTransformations(
              event.response,
              httpStatus === undefined ? 'websocket' : 'http',
              'pi',
            )
            inputTransformed ||= transformed
          }
          // The bound WebSocket records quota before pi-ai dispatches this callback.
          if (httpStatus !== undefined || !useWebSocketShim)
            mergeReading(this.recordQuotaEvent(quotaDispatch, event))
          // Over WebSocket, the provider refuses a request with an `error`
          // frame that carries the status and headers of the HTTP refusal.
          if (
            isRecord(event) &&
            event.type === 'error' &&
            isRecord(event.headers)
          ) {
            headers = codexFrameHeaders(headers, event)
            this.recordHeaders(quotaDispatch, Object.fromEntries(headers))
            mergeReading(normalizeQuotaHeaders(headers))
          }
          if (
            accountKey &&
            isRecord(event) &&
            (event.type === 'response.failed' || event.type === 'error')
          ) {
            const signal = classifyOpenAiLimitBody({
              account: accountKey,
              body: event,
              headers,
              now: this.now(),
              reading,
            })
            if (signal)
              limit = {
                signal: { ...signal, status: signal.status ?? 429 },
                body: structuredClone(event),
              }
          }
          await options?.onProviderStreamEvent?.(event, eventModel)
        },
      }
      const start = () => this.deps.streamSimple(model, context, streamOptions)
      inner = useWebSocketShim
        ? withPiCodexWebSocketAttempt(
            {
              sdkUrl: piCodexWebSocketUrl(httpUrl),
              endpoint: piCodexWebSocketUrl(endpoint),
              token,
              owner: this,
              session: wireSession,
              ...(catalogTrustEnabled() ? { beforeSend: checkTrust } : {}),
              // pi-ai goes on over HTTP, whose send then decides the outcome.
              onError: (error) => {
                certificate = certificateErrorOf(error)
              },
              ...(receipt && {
                markSend: () => {
                  startedAtMs = this.now()
                },
              }),
              onSend: (headers, frame, url, body, socket) => {
                beginSend(
                  sessionId && body && !this.disposed
                    ? this.billingChains.observe(
                        sessionId,
                        kind,
                        // The chain compares seats: two people of one
                        // workspace share the workspace id the vault's
                        // receipt names, and only the token names the seat.
                        chatgptSeatOfToken(token) ??
                          receipt?.accountIdentity ??
                          piCodexAccountId(token) ??
                          accountId,
                        body,
                        socket,
                      )
                    : undefined,
                )
                this.dumpRequest(
                  {
                    sessionID: sessionId,
                    transport: 'websocket',
                    phase: 'main',
                    bodyText: frame,
                    url,
                    headers,
                  },
                  token,
                )
                rememberSend(headers, endpoint, false)
              },
              onMessage: (data) =>
                mergeReading(this.observeWebSocketMessage(quotaDispatch, data)),
            },
            start,
          )
        : start()
    } catch (error) {
      billing?.end(false, false, status())
      return {
        buffered: [
          errorEvent(model, redactCredentialError(error, token).message),
        ],
        rest: undefined,
      }
    }
    const runtime = this
    let outputStarted = false
    const iterator = (async function* () {
      let stopped = false
      let failed = false
      const afterOutputErrorMessage = (error: unknown) =>
        !stopped &&
        !wsCompleted &&
        !providerFailed &&
        !limit &&
        !options?.signal?.aborted &&
        (httpStatus === undefined || (httpStatus >= 200 && httpStatus < 300)) &&
        isTransportCut(error)
          ? TRANSPORT_CUT_AFTER_OUTPUT_MESSAGE
          : TERMINAL_AFTER_OUTPUT_MESSAGE
      try {
        for await (const event of inner) {
          outputStarted ||= isPiOutput(event)
          if (event.type === 'done') stopped = true
          if (billing) {
            if (event.type === 'done')
              billing.piCompleted(event.message.responseId, event.message.usage)
            else if (event.type === 'error') {
              billing.piResponseId(event.error.responseId)
              if (event.reason !== 'aborted') billing.event({ type: 'error' })
            }
          }
          if (event.type === 'error') {
            failed = true
            // Only pi-ai's terminal result can make the wire observation a
            // routing outcome. A retry or fallback inside pi-ai may succeed.
            if (event.reason !== 'aborted') reportFailure()
            // Routing may discard an unpublished error without draining the iterator.
            billing?.end(outputStarted, false, status())
            // pi-ai reuses this message in earlier start/delta events; a clone leaves those aliases raw.
            event.error.errorMessage =
              (trustRefusal || certificate) && event.reason !== 'aborted'
                ? (trustRefusal ?? certificate)?.message
                : outputStarted && event.reason !== 'aborted'
                  ? afterOutputErrorMessage(event.error.errorMessage)
                  : redactCredentialText(event.error.errorMessage ?? '', token)
          }
          yield event
        }
        if (stopped && !failed && !options?.signal?.aborted) {
          if (dispatch)
            recordSessionCompletion(
              runtime.activity,
              dispatch,
              runtime
                .accounts(
                  runtime.settings(runtime.storageCache?.storage ?? null),
                )
                .find((value) => value.id === accountId)?.accountKey,
              { kind: 'pi', stop: 'stop', aborted: false },
            )
          // Pi's terminal result comes after it finishes consuming the HTTP
          // event stream. A socket must have delivered its completion frame.
          const completedStatus = httpStatus ?? (wsCompleted ? 200 : undefined)
          if (
            completedStatus !== undefined &&
            completedStatus >= 200 &&
            completedStatus < 300
          ) {
            if (cacheSessionId && sentTurn)
              runtime.frameTurns.completed(cacheSessionId, sentTurn)
            if (cacheSessionId && execution.isCurrent()) {
              const effectiveAccountId = piCodexAccountId(token)
              if (!inputTransformed && cacheCapture && effectiveAccountId) {
                const {
                  bodyText,
                  modelHint,
                  replayHeaders,
                  identity,
                  endpoint,
                } = cacheCapture
                runtime.cacheKeep.capture({
                  sessionKey: cacheSessionId,
                  accountId,
                  bodyText,
                  meta: {
                    replayHeaders,
                    ...(modelHint === undefined ? {} : { modelHint }),
                    ...(identity !== undefined
                      ? { chatgptAccountId: identity }
                      : { effectiveAccountId }),
                    ...(chatgptSeatOfToken(token) !== undefined
                      ? { chatgptSeat: chatgptSeatOfToken(token) }
                      : {}),
                    routingSessionId: cacheSessionId,
                    url: endpoint,
                    credentialMode: receipt ? 'vault' : 'local',
                  },
                })
              } else runtime.cacheKeep.forget(cacheSessionId)
            }
            reportVaultRouting(sessionId, receipt, {
              requestId: routingRequestId(),
              startedAtMs,
              status: completedStatus,
              headers: headers ?? new Headers(),
            })
            if (cacheSessionId && hasVaultRoutingAccessor())
              deferSessionCacheResponseTouch(cacheSessionId, runtime.now())
          }
        }
      } catch (error) {
        failed = true
        reportFailure()
        billing?.end(outputStarted, false, status())
        const safeError = redactCredentialError(error, token)
        yield errorEvent(
          model,
          outputStarted
            ? afterOutputErrorMessage(safeError)
            : safeError.message,
        )
      } finally {
        billing?.end(outputStarted, stopped && !failed, status())
      }
    })()
    const buffered: AssistantMessageEvent[] = []
    let rest: StreamAttempt['rest']
    for (;;) {
      const next = await iterator.next()
      // A stream that ends without output or a terminal event hands its held
      // lifecycle events on unchanged; only a discarded attempt drops them.
      if (next.done) break
      const event = next.value
      buffered.push(event)
      if (event.type === 'error') break
      if (outputStarted || event.type === 'done') {
        rest = iterator
        break
      }
    }
    const attemptStatus = status()
    return {
      // The observed status still reaches billing. Neither the account router
      // nor vault credential recovery may use it to replay an output attempt.
      ...(attemptStatus !== undefined && !outputStarted
        ? { status: attemptStatus }
        : {}),
      ...(httpStatus !== undefined && !outputStarted ? { httpStatus } : {}),
      ...(accountKey ? { accountKey } : {}),
      ...(limit && !outputStarted ? { signal: limit.signal } : {}),
      ...(vaultFeedback && !outputStarted ? { vaultFeedback } : {}),
      ...(reading ? { reading } : {}),
      ...(receipt ? { servedByVault: true } : {}),
      buffered,
      rest,
    }
  }

  /**
   * One attempt on a vault account, with the token the vault serves for it.
   * The vault sees the attempt's HTTP status, so a 401 is retried once with
   * a newer version of the same login and otherwise reported to the vault.
   * Undefined when the vault refused to serve before anything was sent.
   */
  private async vaultAttempt(
    model: Model<Api>,
    context: Context,
    options: SimpleStreamOptions | undefined,
    accountId: string,
    execution: PiRouteExecution,
    onUnreachable: () => void,
    freeQuota = false,
    revalidate?: (
      receipt: QuotaReceipt,
    ) => Promise<AdmissionTier | false | undefined>,
    choice?: { requestId?: string } & VaultRoutingPaid,
    onLoginLost?: (cause: VaultLoginLost) => void,
  ): Promise<StreamAttempt | undefined> {
    let last: StreamAttempt | undefined
    const response = await this.vault.send(
      accountId,
      async (token, attempt) => {
        if (revalidate) {
          const tier = await revalidate(attempt)
          if (tier === false) {
            last = undefined
            return new Response(null, { status: 200 })
          }
          freeQuota = tier === 'free'
        }
        // An attempt the vault retries is dropped unread: it ended without
        // streaming, so nothing of it reached Pi.
        last = await this.attempt(
          model,
          context,
          options,
          accountId,
          token,
          execution,
          attempt,
          freeQuota,
          choice,
        )
        return new Response(null, { status: last.httpStatus ?? 200 })
      },
      {
        site: 'model',
        ...(options?.signal ? { signal: options.signal } : {}),
        onUnreachable,
        ...(onLoginLost ? { onLoginLost } : {}),
      },
    )
    return response ? last : undefined
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  /** What `/openai` reads and changes on the pool. */
  commandSupport(): PiPoolCommands {
    return {
      vaultMode: () => this.vaultMode(),
      readAuthority: () => this.readAuthority(),
      syncVaultSlot: (refresh, explicit) =>
        this.syncVaultSlot(refresh, explicit),
      disconnectVault: () => this.disconnectVault(),
      // In vault mode Pi's login is not used, so it is not taken (taking a
      // new login starts a quota poll with it).
      observeLogin: async (token) => {
        if (!(await this.canPollLocal())) return
        if (token) this.main.observeToken(token)
        else this.main.clearToken()
      },
      store: () => this.pool.poolStore(),
      mainIdentity: () => this.main.currentIdentity(),
      mainQuota: () => this.main.quotaSnapshot(),
      resetCredits: () =>
        piResetCredits({
          paths: this.paths(),
          main: this.main,
          pool: this.pool,
          storage: async () => this.settings(await this.storage()),
          isLocal: () => this.canPollLocal(),
          fetchImpl: () => this.deps.fetchImpl ?? globalThis.fetch,
          now: this.now,
        }),
      reload: () => this.pool.load(),
      vault: this.vault,
      quotaCheckFailure: (id) => this.pool.certificateFailure('check', id),
      refreshAllQuota: async () => {
        const storage =
          (await this.readAuthority()) === 'local' ? await this.storage() : null
        // Vault mode polls the vault's accounts alone.
        if ((await this.readAuthority()) !== 'local')
          return (await this.vault.pollStale(0)).map((row) => ({
            account: row.id,
            ok: row.ok,
            ...(row.error ? { error: row.error } : {}),
          }))
        const [main, rows, vaultRows] = await Promise.all([
          this.main.currentToken() ? this.main.pollNow() : undefined,
          this.pool.pollRows(this.settings(storage)),
          this.vault.pollStale(0),
        ])
        const results: RefreshAllQuotaResults = []
        if (main)
          results.push({
            account: FORMER_MAIN_ID,
            ok: main.ok,
            ...(main.error ? { error: main.error } : {}),
          })
        for (const row of [...rows, ...vaultRows])
          results.push({
            account: row.id,
            ok: row.ok,
            ...(row.error ? { error: row.error } : {}),
          })
        return results
      },
    }
  }
}

/** The pool-backed parts of the Pi `/openai` command. */
export interface PiPoolCommands {
  readAuthority: () => Promise<'host' | 'local' | 'vault' | 'unreadable'>
  syncVaultSlot?: (refresh?: () => unknown, explicit?: boolean) => Promise<void>
  disconnectVault?: () => Promise<'cleared' | 'nothing-to-do'>
  /**
   * Whether Pi is in vault mode. Pi's own login is then not read: asking Pi
   * for its key would make Pi refresh and store that login.
   */
  vaultMode: () => boolean
  /** Takes the token Pi holds for its login now, as a request would. */
  observeLogin: (token: string | undefined) => Promise<void>
  /** The store Pi's pool rows live in. */
  store: () => PoolStore
  /** The ChatGPT account Pi's own login signs in with, when known. */
  mainIdentity: () => string | undefined
  /** The last quota reading of Pi's own login, which is not a pool row. */
  mainQuota: () => OAuthQuotaSnapshot | undefined
  resetCredits?: () => ResetCreditsDeps
  /** Re-reads the pool, so requests route across changed rows at once. */
  reload: () => Promise<unknown>
  /** Polls the quota of Pi's login, every pool row and every vault account now. */
  refreshAllQuota: () => Promise<RefreshAllQuotaResults>
  /** The certificate error one pool row's last quota check ended with, if it did. */
  quotaCheckFailure?: (id: string) => CertificateError | undefined
  /** Pi's connection to the Claustrum vault (the Vault section). */
  vault: OpenAiVault
}
