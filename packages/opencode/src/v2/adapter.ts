// openai-auth's half of the OpenCode 2 hooks recipe: everything OpenAI- and
// pool-specific that `@cortexkit/common-auth/opencode2` leaves to its caller.
//
// OpenCode 2 sends every model request itself, through its own OpenAI driver
// (HTTP or its WebSocket). The installer in common-auth edits those requests
// at fixed points and asks this adapter:
//
// - which pool row a request goes to (`chooseAccount`): the same routing the
//   OpenCode 1 request path uses on a migrated install (`core/pool-request.ts`
//   over `@cortexkit/openai-auth-core/pool-routing`), with the session pins in
//   memory (`pins.ts`). A request of another kind than the agent loop (title,
//   compaction, generate) follows the session's account;
// - the row's credential (`accountHeaders`): its bearer and its
//   `chatgpt-account-id`, with the Codex client identity (`codex-wire.ts`);
// - the request body and WebSocket frame rewrites that keep OpenCode 1's
//   wire behaviour (`rewriteRequest`, `rewriteWebSocketFrame`, see
//   `codex-wire.ts`): mid-conversation effort and Responses Lite;
// - what a response says about the row: quota from the `x-codex-*` headers
//   and `codex.rate_limits` frames, refusals for a usage or rate limit, and
//   whether output has started (openai-auth's own rule, `isNonEmittingFrame`).
//
// The installer retries a request refused before any output on another
// account; `attach` records the refusal before the next choice. After output,
// continuation needs proof of an interrupted read before any terminal or error
// frame: an HTTP body-reader failure, or a WebSocket transport error (the host
// never writes to the socket after output). Either may continue with the host's
// delay and the same live ChatGPT account identity, after rechecking routing and
// quota admission, never after a limit or provider failure.
//
// While this host is enrolled with the Claustrum vault (vault mode), the
// OpenAI accounts the vault serves it are the only accounts routed: no pool
// row is read, refreshed or sent with, and only ChatGPT logins are admitted,
// never API keys. Thalamus owns placement when it answers; otherwise the
// plugin uses the session's account or its own admission and modes. The
// vault must authorize each send, and the plugin cannot replace an explicit
// routing pick the vault refuses. The receipt (served token and record
// version) becomes the attempt's `data`, never a header, and a 401 on that
// attempt is reported to the vault against that record version.

import { randomUUID } from 'node:crypto'
import {
  type ClaustrumScopedAttempt,
  decideScopedRetryAfter401,
} from '@cortexkit/common-auth/claustrum'
import {
  createRequestHistory,
  type LimitCandidate,
  type LimitWindow,
  type PolicyFacts,
  readMaxSameAccountWait,
  sameAccount,
  type WaitCheckpoint,
} from '@cortexkit/common-auth/limits'
import type {
  AccountHeadersResult,
  AccountRequest,
  Attempt,
  ChooseAccountInput,
  ChooseAccountResult,
  EventVerdict,
  HostError,
  LimitSignal,
  OpenCode2AuthAdapter,
  OpenCode2AuthInstallation,
} from '@cortexkit/common-auth/opencode2'
import {
  DEFAULT_MAX_RECORDS,
  MAX_RETRY_HOLD_MS,
  MAX_TERMINAL_HOLD_MS,
  OpenCode2AuthError,
} from '@cortexkit/common-auth/opencode2'
import {
  budgetExhaustedResetAt,
  isQuotaMap,
  projectQuota,
} from '@cortexkit/common-auth/quota'
import type { RoutingRow, StickyPin } from '@cortexkit/common-auth/routing'
import {
  accountChoice,
  type RoutingRefusal,
  SELECTION_WAIT_ENDED_MESSAGE,
  SIGN_IN_REQUIRED_MESSAGE,
} from '@cortexkit/common-auth/routing-accessor'
import type { PoolRow } from '@cortexkit/common-auth/store'
import {
  type AccountStorage,
  assertCatalogTrusted,
  BILLING_NOT_CHAINED,
  buildOpenAiQuotaRefusal,
  CODEX_CLIENT_HEADERS,
  chatgptSeatOfToken,
  chatgptWorkspaceOf,
  chooseVaultRouting,
  codexFrameHeaders,
  codexRequestURL,
  decideOpenAiLimit,
  decideOpenAiTerminal,
  extractAccountIdFromClaims,
  getKillswitchThresholdsForAccount,
  hasVaultRoutingAccessor,
  isCompleteQuotaHeaderFrame,
  isKillswitchEnabled,
  isRateLimitWindowKey,
  killswitchPassesPolicy,
  type LimitsProbe,
  logInputTransformations,
  normalizeQuotaHeaders,
  normalizeWsFrame,
  OPENAI_QUOTA_MINIMUM_REFUSAL_MESSAGE,
  type OpenAiLimitsOwner,
  type OpenAiLimitsRequest,
  type OpenAiVault,
  openAiConfirmedBlockers,
  openAiHoldFacts,
  openAiRateLimitCommand,
  openAiResetWait,
  openAiSignalWindows,
  openAiTerminalFacts,
  type ParsedOpenAiLimit,
  type ProvedLimit,
  parseJwtClaims,
  placeStickyPin,
  provedLimit,
  provedResponseLimit,
  providerLimitDuration,
  quotaSnapshotPassesPolicy,
  type RoutingMode,
  recordSessionCompletion,
  redactCredentialText,
  reportVaultRouting,
  reportVaultRoutingLimit,
  type SessionDispatch,
  sameChatgptIdentity,
  settleRoutedReading,
  startVaultRoutingWait,
  ttlForModel,
  VAULT_ROUTING_REFUSAL_MESSAGE,
  VaultBillingAttempt,
  type VaultBillingChain,
  VaultBillingChainHistory,
  type VaultBillingWarming,
  type VaultLoginLost,
  type VaultRoute,
  type VaultRoutingFeedback,
  type VaultRoutingPaid,
  type VaultRoutingResponse,
  vaultModeNoRouteCause,
  vaultModeRefusalText,
  vaultRoutingFloors,
  vaultRoutingPlacementRetryMs,
  vaultRoutingStreamFailed,
  vaultRoutingStreamMayFail,
  waitForVaultRoutingRead,
} from '@cortexkit/openai-auth-core/internal'
import { getResolvedSettingsView } from '../config'
import { retryAfterMs } from '../core/http-retry-after'
import type { OpenCodeLimitSource } from '../core/limit-source'
import type { PoolAccountSource } from '../core/pool-account-source'
import { VAULT_FIRST_ROSTER_WAIT_MS } from '../core/pool-account-source'
import { POOL_LOGIN_REQUIRED_MESSAGE } from '../core/pool-main'
import {
  limitReadingFromQuotaMap,
  resetCreditsOfQuota,
  windowsFromQuotaMap,
} from '../core/pool-quota'

export { resetCreditsOfQuota } from '../core/pool-quota'

import { routableRows } from '../core/pool-request'
import {
  type AdmissionTier,
  admitSticky,
  CreditsServing,
  FIRST_QUOTA_READING_WAIT_MS,
  FORMER_MAIN_ID,
  orderedPlacement,
  type PoolRoutingInput,
  planOrdered,
  poolKillswitchVerdicts,
  routePinnedRow,
  type StickyRouteOptions,
  selectStickyRow,
  vaultMainRouteId,
  waitForFirstQuotaReading,
} from '../core/pool-routing'
import {
  isNonEmittingFrame,
  parseRateLimitSignal,
  RATE_LIMIT_WINDOW,
} from '../ws'
import {
  type CodexHttpState,
  MidConversationEffort,
  rewriteCodexFrame,
  rewriteCodexHttpRequest,
} from './codex-wire'
import type { PinReservation, SessionPins } from './pins'
import {
  forgetSessionSends,
  observeSessionSend,
  SessionAccounts,
} from './session-accounts'
import { parseCodexStreamEvent } from './stream-deltas'

/** The provider (and integration) OpenCode 2 serves ChatGPT logins under. */
export const OPENAI_PROVIDER_ID = 'openai'

/** Retry-attempt limit used by both the installer and the policy; a hold uses one attempt. */
export const OPENAI_HOST_RETRY_LIMIT = 10

/**
 * How long a row stays marked after a refusal that named no reset and whose
 * window has no known reset either; the value OpenCode 1 uses
 * (`DEFAULT_MID_STREAM_RATE_LIMIT_RESET_MS` in `src/index.ts`).
 */
export const DEFAULT_LIMIT_MARK_MS = 60_000

/** Neither the WebSocket handshake nor the retry hook supplies a request signal to cancel a capacity wait. */
const CAPACITY_WAIT_WITHOUT_SIGNAL_MS = 600_000

// Thalamus, the runner that starts these OpenCode 2 hosts and owns routing,
// matches these exact texts in the turn's error: the first ends a turn whose
// wait for routing to select an account reached the cap above, shown as an
// account wait; the second ends a request whose account routing says must sign
// in again. common-auth owns the texts, so they never drift from Thalamus's.
export { SELECTION_WAIT_ENDED_MESSAGE, SIGN_IN_REQUIRED_MESSAGE }

/** Routing's refusal saying the account must be signed in again. */
function signInRequired(answer: RoutingRefusal | { holdMs: number }): boolean {
  return 'refused' in answer && answer.refused.routingCode === 'auth_required'
}
const VAULT_HTTP_401 = 'vault_http_401'

/**
 * The size every request counts for in sticky placement. OpenCode 2 hands
 * the hooks no request body before the account is chosen, so each session
 * counts the same: placement then weighs the number of sessions on a row
 * against the row's spendable quota. It must be above zero: placement scores
 * a row as (other sessions' bytes + this request's bytes) / weight, and with
 * zero everywhere every row ties and the roster order alone decides.
 */
const NOMINAL_REQUEST_BYTES = 1

/**
 * The message of the local refusal raised when the chosen account has nothing
 * to send with. It is fixed text and names no account, provider or vault, so
 * the error, which the host shows and logs, carries no detail of the pool.
 */
export const NO_ACCOUNT_REFUSAL =
  'request refused: no account with a usable credential'

/** One quota reading, as the OpenCode 1 request path records it. */
export interface CodexQuotaReading {
  /** `OAuthQuotaSnapshot` fields, as the normalizers produce them. */
  snapshot: Record<string, unknown>
  /** Whether the reading covers every window (see `isCompleteQuotaHeaderFrame`). */
  complete: boolean
}

/** The parts of the pool source the adapter uses. */
export type PoolAccess = Pick<
  PoolAccountSource,
  | 'current'
  | 'peek'
  | 'prepareTokens'
  | 'usableToken'
  | 'refreshBackoffFor'
  | 'requestReading'
  | 'recordSnapshot'
> &
  Partial<Pick<PoolAccountSource, 'certificateFailure'>>

export interface OpenAIAdapterLogger {
  debug(message: string, data?: Record<string, unknown>): void
  warn(message: string, data?: Record<string, unknown>): void
  info?(message: string, data?: Record<string, unknown>): void
}

/** The parts of this host's vault (`OpenAiVault`) the adapter uses. */
export type VaultAccess = Pick<
  OpenAiVault,
  | 'routes'
  | 'identities'
  | 'enrolled'
  | 'authority'
  | 'snapshot'
  | 'authorize'
  | 'reportFailure'
  | 'reportUsage'
  | 'recordSnapshot'
  | 'requestReading'
  | 'grantReach'
  | 'name'
> &
  // The roster file names the vault whose rate-limit marks this host shares.
  Partial<Pick<OpenAiVault, 'paths' | 'readingStored' | 'certificateFailure'>>

/**
 * What one send went out with, carried as the attempt's `data`: the pool
 * row's token and credential epoch, or the vault's receipt for that send. A
 * quota reading that arrives with the send's response is recorded only while
 * the row still holds that credential: the epoch changes when the row's
 * credential is replaced (a new login, possibly of another account), and the
 * pool drops a reading whose token is not the row's own.
 */
type RoutingQuestion = {
  requestId: string
  modelId: string
} & VaultRoutingPaid
type RoutingChoice = RoutingQuestion & {
  routeId: string
  credentialId: string
  accountIdentity: string | undefined
}
type RoutingTurn = {
  choice?: RoutingChoice
  placement?: { key: string; modelId: string }
}

/** The wait after a confirmed limit, which belongs to the turn that hit it. */
interface LimitWait {
  signal: AbortSignal
  /** Set when the person stopped the turn, or a new prompt replaced it. */
  outcome?: 'cancelled' | 'abandoned'
  stop(outcome: 'cancelled' | 'abandoned'): void
}

export type OpenAIAttemptData =
  | {
      readonly kind: 'pool'
      readonly token: string
      readonly credentialEpoch: number | undefined
      readonly identity?: string
    }
  | {
      readonly kind: 'vault'
      readonly routeId: string
      readonly receipt: ClaustrumScopedAttempt
      readonly freeQuota?: boolean
      readonly routingChoice?: RoutingChoice
    }

export interface OpenAIAdapterDeps {
  /** Reads this account store's live keep-warm state at the end of a served call. */
  cacheWarming?: (sessionId: string) => VaultBillingWarming
  /** Supplies limit ownership and waits for account readiness; always supplied by setup. */
  limits?: OpenCodeLimitSource
  codex?: CodexHttpState
  /** Projects a primary request's actual route without affecting account choice. */
  onRoute?: (sessionId: string, accountId: string, route: string) => void
  source: PoolAccess
  /**
   * True when OpenCode's login slot holds the placeholder while this store has
   * no `main` row and no transfer of its own in progress, so another store
   * holds the login. The migration's own check, read without locks.
   */
  slotPlaceholderWithoutMain?: () => Promise<boolean>
  /** The settings a request reads (routing mode, killswitch, quota policy). */
  storage: () => Promise<AccountStorage | null>
  /** The config identity shared by this location's store and settings authority. */
  configPath?: string
  pins: SessionPins
  /**
   * Where each session's latest agent-loop account is recorded. Setup passes
   * the process-wide registry for the account store, so every location reads
   * and writes the same map; without it the adapter keeps a private one.
   */
  sessionAccounts?: SessionAccounts
  /**
   * This host's vault accounts. While it is enrolled (vault mode) they are
   * the only accounts a request may use: no pool row is read, refreshed or
   * sent with, and a request no vault account can serve is refused.
   */
  vault?: VaultAccess
  /**
   * Waits, bounded, for the vault's first account list in this process; a
   * vault-mode request waits for it before choosing. Never rejects.
   */
  awaitVaultRoster?: () => Promise<void>
  /** Whether the Responses Lite shape is on (the `responsesLite` setting). */
  responsesLite?: () => boolean
  /** The configured Codex destination, applied only after transport ownership. */
  codexEndpoint?: () => string
  now?: () => number
  log?: OpenAIAdapterLogger
}

export interface OpenAIAdapter {
  readonly adapter: OpenCode2AuthAdapter<
    CodexQuotaReading,
    OpenAIAttemptData,
    ChooseAccountResult
  >
  /** Records quota and refusals from the installer's events on the pool. */
  attach(
    installation: OpenCode2AuthInstallation<
      CodexQuotaReading,
      OpenAIAttemptData
    >,
  ): void
  /** A user prompt starts a new turn; retries and auxiliary requests do not. */
  beginTurn(sessionId: string): void
  /**
   * The person stopped the session's run. The host gives the retry hook no
   * signal for that, so a wait running there has to be ended from outside.
   */
  interruptSession(sessionId: string): void
  dispose(): void
  /** Drops a session's pin and remembered account. */
  forgetSession(sessionId: string): void
  /**
   * The account of the session's latest agent-loop request, read from the
   * session-account registry without changing it.
   */
  activeAccount(sessionId: string): string | undefined
}

/** One account a request may go to: a pool row or a vault account. */
interface Target {
  id: string
  /** The ChatGPT account it signs in as, when known. */
  identity?: string
  quota: unknown
  /** The pool row; absent for a vault account. */
  row?: PoolRow
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function waitForRoutingRetry(delayMs: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, delayMs)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function identityOfToken(token: string): string | undefined {
  const claims = parseJwtClaims(token)
  return claims ? extractAccountIdFromClaims(claims) : undefined
}

/**
 * Error codes the Responses API uses for an account that may not be served
 * now. Seen in `response.failed` frames as `response.error.code`/`type`.
 */
const ACCOUNT_LIMIT_CODES = new Set([
  'usage_limit_reached',
  'rate_limit_exceeded',
])

const ROUTED_LIMIT_CODES = new Set([
  ...ACCOUNT_LIMIT_CODES,
  'turn_rate_limit_exceeded',
  'insufficient_quota',
  'quota_exceeded',
])

/** Carry core's window facts so the next retry decision need not classify the error again. */
export interface OpenAILimitSignal extends LimitSignal {
  readonly windows: LimitWindow[]
  readonly observedAt: number
  readonly resetAt?: number
  readonly resetSource?: 'provider' | 'retry-after'
  readonly windowMinutes?: number
}

export interface CodexEventVerdict extends EventVerdict<CodexQuotaReading> {
  readonly limit?: OpenAILimitSignal
}

type QuotaReading = ReturnType<typeof windowsFromQuotaMap>
type LimitReading = QuotaReading | (() => QuotaReading)

function toLimit(
  signal: ParsedOpenAiLimit,
  now: number,
  status?: number,
  reading?: LimitReading,
): OpenAILimitSignal {
  return {
    reason: signal.window,
    windows: openAiSignalWindows(
      signal,
      now,
      typeof reading === 'function' ? reading() : reading,
      now,
    ),
    observedAt: now,
    ...(signal.windowMinutes !== undefined
      ? { windowMinutes: signal.windowMinutes }
      : {}),
    ...(signal.resetAt !== undefined
      ? { resetAt: signal.resetAt, resetSource: 'provider' as const }
      : {}),
    ...(status !== undefined ? { status } : {}),
    ...(signal.resetAt !== undefined
      ? { retryAfterMs: Math.max(0, signal.resetAt - now) }
      : {}),
  }
}

/**
 * An account-level refusal carried by one streamed event or WebSocket frame,
 * by the rules OpenCode 1's WebSocket transport (`ws.ts`) applies: an error
 * with `usage_limit_reached` or status 429 (`parseRateLimitSignal`), or a
 * `response.failed` naming the rate-limit window it hit.
 */
export function limitOfEvent(
  event: Record<string, unknown>,
  now: number,
  reading?: LimitReading,
): OpenAILimitSignal | undefined {
  // A failed envelope's own type is not the provider error code, even when
  // the envelope also carries HTTP status 429.
  if (event.type !== 'response.failed') {
    const signal = parseRateLimitSignal(event, now)
    const status = typeof event.status === 'number' ? event.status : undefined
    return signal ? toLimit(signal, now, status, reading) : undefined
  }
  if (!isRecord(event.response)) return undefined
  const failed = isRecord(event.response.failed)
    ? event.response.failed
    : undefined
  const error = event.response.error
  const named = failed?.rate_limit_reached_type
  if (typeof named === 'string')
    return toLimit(
      {
        window: named,
        ...(named === 'primary' || named === 'secondary'
          ? providerLimitDuration(
              isRecord(error) ? error : event.response,
              failed,
              undefined,
              now,
            )
          : undefined),
      },
      now,
      undefined,
      reading,
    )
  if (isRecord(error)) {
    const code =
      typeof error.code === 'string'
        ? error.code
        : typeof error.type === 'string'
          ? error.type
          : undefined
    if (code && ACCOUNT_LIMIT_CODES.has(code)) {
      const status = typeof event.status === 'number' ? event.status : undefined
      const parsed = parseRateLimitSignal(
        { error: { ...error, type: code }, status },
        now,
      )
      return toLimit(
        {
          ...(parsed ?? { window: code }),
          ...(code === 'usage_limit_reached'
            ? providerLimitDuration(error, failed, undefined, now)
            : undefined),
        },
        now,
        status,
        reading,
      )
    }
  }
  return undefined
}

/**
 * What one SSE event's `data` or one WebSocket frame says: quota
 * (`codex.rate_limits`), an account-level refusal, or output the user has
 * seen. Output follows OpenCode 1's rule: every frame counts except
 * `response.created`, `response.in_progress` and `codex.*`; an `error` frame
 * and a refusal are never output.
 */
export function inspectCodexEvent(
  data: string,
  now: number,
  reading?: ReturnType<typeof windowsFromQuotaMap>,
): CodexEventVerdict | undefined {
  return inspectParsedCodexEvent(parseJson(data), now, reading)
}

function inspectParsedCodexEvent(
  event: unknown,
  now: number,
  reading?: LimitReading,
): CodexEventVerdict | undefined {
  if (!isRecord(event)) return undefined
  const type = typeof event.type === 'string' ? event.type : undefined
  if (type === 'codex.rate_limits') {
    return {
      quota: {
        snapshot: normalizeWsFrame(event as never) as Record<string, unknown>,
        complete: true,
      },
    }
  }
  const limit = limitOfEvent(event, now, reading)
  if (limit) return { limit }
  // A failure shows nothing by itself; output from before it was already seen.
  if (type === undefined || type === 'error' || type === 'response.failed')
    return undefined
  return isNonEmittingFrame(type) ? undefined : { outputStarted: true }
}

function routedFrameLimit(
  event: Record<string, unknown>,
  observedAt: number,
  reading: LimitReading,
  headers: () => Headers,
): OpenAILimitSignal | undefined {
  if (event.type !== 'error' && !vaultRoutingStreamFailed(event))
    return undefined
  const status = event.status ?? event.status_code
  if (status === 403) return toLimit({ window: 'http_403' }, observedAt, status)
  if (status !== 429 && status !== undefined && status !== 200) return undefined
  const response = isRecord(event.response) ? event.response : event
  const error = isRecord(response.error) ? response.error : response
  const code = [error.code, error.type].find(
    (value): value is string =>
      typeof value === 'string' && ROUTED_LIMIT_CODES.has(value),
  )
  const failed = isRecord(response.failed) ? response.failed : undefined
  const named =
    typeof failed?.rate_limit_reached_type === 'string'
      ? failed.rate_limit_reached_type
      : undefined
  if (status !== 429 && !code && !named) return undefined
  // Streaming transports can report a limit after HTTP 200, with no status in the frame.
  const parsed = parseRateLimitSignal(
    { status: 429, error: { ...error, type: code } },
    observedAt,
  )
  return toLimit(
    {
      window: named ?? parsed?.window ?? RATE_LIMIT_WINDOW,
      resetAt: parsed?.resetAt,
      ...(code === 'usage_limit_reached' ||
      named === 'primary' ||
      named === 'secondary'
        ? providerLimitDuration(error, failed, headers(), observedAt, named)
        : undefined),
    },
    observedAt,
    429,
    reading,
  )
}

/** Quota from the `x-codex-*` response headers; undefined when there are none. */
export function quotaFromCodexHeaders(
  headers: Headers,
): CodexQuotaReading | undefined {
  let any = false
  for (const name of headers.keys()) {
    if (name.toLowerCase().startsWith('x-codex-')) {
      any = true
      break
    }
  }
  if (!any) return undefined
  return {
    snapshot: normalizeQuotaHeaders(headers) as Record<string, unknown>,
    complete: isCompleteQuotaHeaderFrame(headers),
  }
}

/**
 * Whether a refusal proves the account used up until a reset. The report to
 * Thalamus decides when there is one, so both always agree; without Thalamus
 * the same evidence is read here.
 */
function limitProved(
  feedback: VaultRoutingFeedback | undefined,
  proof: () => ProvedLimit | undefined,
): boolean {
  return feedback ? feedback.kind === 'exhausted' : proof() !== undefined
}

const INVALID_ENCRYPTED_CONTENT = 'invalid_encrypted_content'

export function createOpenAIAdapter(deps: OpenAIAdapterDeps): OpenAIAdapter {
  const routingResponses = new WeakMap<
    Attempt<OpenAIAttemptData>,
    VaultRoutingResponse
  >()
  /** A limit inside a reply that began with 2xx may name its window only in the reply's headers. */
  const answerHeaders = new WeakMap<Attempt<OpenAIAttemptData>, Headers>()
  const routingFailures = new WeakSet<Attempt<OpenAIAttemptData>>()
  let routingLimitBodies:
    | WeakMap<Attempt<OpenAIAttemptData>, unknown>
    | undefined
  let routingLimitsHandled: WeakSet<Attempt<OpenAIAttemptData>> | undefined
  const routingFeedback = new WeakMap<LimitSignal, VaultRoutingFeedback>()
  /** The selection of the attempt that met the limit; its resend keeps it. */
  const limitedChoices = new WeakMap<LimitSignal, RoutingChoice>()
  const keepFeedback = (
    limit: LimitSignal,
    feedback: VaultRoutingFeedback,
    attempt: Attempt<OpenAIAttemptData>,
  ) => {
    routingFeedback.set(limit, feedback)
    if (attempt.data?.kind === 'vault' && attempt.data.routingChoice)
      limitedChoices.set(limit, attempt.data.routingChoice)
  }
  const routingWakes = new WeakMap<
    object,
    Pick<ClaustrumScopedAttempt, 'accountIdentity' | 'credentialId'> & {
      choice?: RoutingQuestion
      turn: RoutingTurn | undefined
      /** Routing named the account without a hold, as in a placement. */
      picked: boolean
    }
  >()
  const billing = new WeakMap<Attempt<OpenAIAttemptData>, VaultBillingAttempt>()
  const billingChains = new VaultBillingChainHistory(DEFAULT_MAX_RECORDS)
  let transformationLogs: WeakSet<Attempt<OpenAIAttemptData>> | undefined
  const sentRequests = new WeakMap<
    Attempt<OpenAIAttemptData>,
    { chained: boolean; model: string; previousAccountId?: string }
  >()
  const loggedEncryptedRefusals = new WeakSet<Attempt<OpenAIAttemptData>>()
  const billingCounts = new Map<string, number>()
  const observeBillingModel = (
    attempt: Attempt<OpenAIAttemptData> | undefined,
  ) => {
    if (
      attempt?.data?.kind !== 'vault' ||
      !attempt.data.receipt.credentialId ||
      !hasVaultRoutingAccessor()
    )
      return undefined
    const receipt = attempt.data.receipt
    return (model: string, chain: VaultBillingChain) => {
      const key = `${attempt.sessionID}\u0000${attempt.kind}`
      const count = (billingCounts.get(key) ?? 0) + 1
      billingCounts.set(key, count)
      if (billingCounts.size > DEFAULT_MAX_RECORDS) {
        const oldest = billingCounts.keys().next().value
        if (oldest !== undefined) billingCounts.delete(oldest)
      }
      const record = new VaultBillingAttempt(
        attempt.sessionID,
        receipt,
        attempt.kind,
        model,
        count,
        deps.cacheWarming,
        attempt.data?.kind === 'vault' && attempt.data.freeQuota,
        attempt.data?.kind === 'vault' &&
          attempt.data.routingChoice?.paidCredits,
      )
      record.sentWithChain(chain)
      billing.set(attempt, record)
    }
  }
  const observeRequest = (
    attempt: Attempt<OpenAIAttemptData> | undefined,
    websocket = false,
  ) => {
    if (!attempt) return undefined
    const bill = observeBillingModel(attempt)
    return (body: Record<string, unknown>) => {
      sentRequests.set(attempt, {
        chained: 'previous_response_id' in body,
        model: typeof body.model === 'string' ? body.model : attempt.modelID,
        previousAccountId: observeSessionSend(
          sessionAccounts,
          attempt.sessionID,
          attempt.accountId,
          attempt.kind === 'primary',
        ),
      })
      loggedEncryptedRefusals.delete(attempt)
      transformationLogs?.delete(attempt)
      // The billing chain compares seats, so a move between two people of
      // one workspace is a changed account. A vault receipt names only the
      // workspace; the served token names the seat.
      const identity =
        attempt.data?.kind === 'vault'
          ? (chatgptSeatOfToken(attempt.data.receipt.accessToken) ??
            attempt.data.receipt.accountIdentity)
          : attempt.data?.identity
      const chain = websocket
        ? billingChains.observe(
            attempt.sessionID,
            attempt.kind,
            identity ?? attempt.accountId,
            body,
          )
        : BILLING_NOT_CHAINED
      if (typeof body.model === 'string') bill?.(body.model, chain)
      if (websocket) recordAttemptSend(attempt)
    }
  }
  const { source, pins } = deps
  const now = deps.now ?? Date.now
  const log = deps.log
  const warnEncryptedRefusal = (
    attempt: Attempt<OpenAIAttemptData>,
    transport: 'http' | 'ws',
    envelope: unknown,
  ) => {
    if (!log || !isRecord(envelope)) return
    const error = isRecord(envelope.error) ? envelope.error : envelope
    if (
      error.code !== INVALID_ENCRYPTED_CONTENT ||
      loggedEncryptedRefusals.has(attempt)
    )
      return
    loggedEncryptedRefusals.add(attempt)
    const credential =
      attempt.data?.kind === 'vault'
        ? attempt.data.receipt.accessToken
        : attempt.data?.token
    const message =
      typeof error.message === 'string'
        ? redactCredentialText(error.message, credential)
        : ''
    const itemId = /\bitem\s+[<"'`]?\s*(rs_[\w-]+)/.exec(message)?.[1]
    const reasonAt = message.indexOf('Reason:')
    const request = sentRequests.get(attempt)
    const previousAccountId = request?.previousAccountId
    log.warn('Codex refused invalid_encrypted_content', {
      sessionID: attempt.sessionID,
      kind: attempt.kind,
      transport,
      chained: request?.chained ?? 'unknown',
      accountId: attempt.accountId,
      previousAccountId,
      accountChanged:
        previousAccountId === undefined
          ? 'unknown'
          : previousAccountId !== attempt.accountId,
      itemId: itemId?.slice(0, 12),
      // Some refusal messages echo the encrypted blob. Never log the full message.
      reason:
        reasonAt < 0
          ? undefined
          : message
              .slice(reasonAt + 'Reason:'.length)
              .trim()
              .replace(/\bgAAAA[\w+/-]*={0,2}/g, '[encrypted content]')
              .slice(0, 200),
      model: request?.model ?? attempt.modelID,
    })
  }
  const vault = deps.vault
  const limits = deps.limits
  const producerId = randomUUID()
  const feedback = new WeakMap<
    OpenAIAttemptData,
    {
      owner: OpenAiLimitsOwner | undefined
      probe: LimitsProbe | undefined
      dispatch: SessionDispatch | undefined
      failed: boolean
      completed: boolean
    }
  >()
  const startedAt = new WeakMap<Attempt<OpenAIAttemptData>, number>()
  const recordAttemptSend = (attempt: Attempt<OpenAIAttemptData>) => {
    if (
      attempt.data?.kind === 'vault' ||
      (attempt.data && feedback.has(attempt.data))
    )
      startedAt.set(attempt, now())
  }
  const routingMetadata = (attempt: Attempt<OpenAIAttemptData>) => {
    const choice = attempt.data?.kind === 'vault' && attempt.data.routingChoice
    const model = sentRequests.get(attempt)?.model ?? attempt.modelID
    return {
      // A report for a different model must not clear the asked model's limit.
      requestId:
        choice && choice.modelId === model ? choice.requestId : undefined,
      startedAtMs: startedAt.get(attempt),
    }
  }
  const currentDispatch = new Map<string, SessionDispatch>()
  const quotaMapFor = (accountId: string, fromVault: boolean) =>
    fromVault
      ? vault?.routes().find((route) => route.id === accountId)?.quota
      : source.peek().rows.find((row) => row.id === accountId)?.quota
  const quotaFor = (accountId: string, fromVault: boolean) =>
    windowsFromQuotaMap(quotaMapFor(accountId, fromVault))
  const effort = new MidConversationEffort(deps.codex)
  // The installer passes a hold's reset checkpoint only to the next request,
  // not to a later refusal. Keep the consumed wait until a new user prompt.
  const heldTurns = new Map<string, string>()
  const resetWaits = new WeakSet<WaitCheckpoint>()
  const waitCounts = new Map<string, number>()
  // The prompt hook marks a turn before model selection, where the wire body
  // is not available yet. Only the primary request consumes that marker.
  const unplacedTurns = new Set<string>()
  const routingTurns = new Map<string, RoutingTurn>()
  const newRoutingTurn = (sessionId: string): RoutingTurn => {
    const turn: RoutingTurn = {}
    routingTurns.delete(sessionId)
    routingTurns.set(sessionId, turn)
    if (routingTurns.size > DEFAULT_MAX_RECORDS) {
      const oldest = routingTurns.keys().next().value
      if (oldest !== undefined) routingTurns.delete(oldest)
    }
    return turn
  }
  const pendingWaits = new Map<
    string,
    {
      checkpoint?: string
      nextMs: number
      end: NonNullable<ReturnType<typeof startVaultRoutingWait>>
    }
  >()
  type EndWait = NonNullable<ReturnType<typeof startVaultRoutingWait>>
  const activeWaits = new Map<string, Set<EndWait>>()
  const routingHoldEnds = new WeakMap<LimitSignal, EndWait>()
  const routingWakeEnds = new WeakMap<WaitCheckpoint, EndWait>()
  const clearedRoutingHolds = new WeakSet<WaitCheckpoint>()
  const startWait = (
    input: ChooseAccountInput,
    reason: 'account_limit' | 'account_free' | 'quota_reading',
    at: number,
    delayMs: number,
    onEnd?: EndWait,
  ) => {
    if (!hasVaultRoutingAccessor()) return undefined
    const attempt = (waitCounts.get(input.sessionID) ?? 0) + 1
    const end = startVaultRoutingWait({
      sessionId: input.sessionID,
      reason,
      now: at,
      ...(reason === 'quota_reading'
        ? { boundMs: delayMs }
        : { nextMs: at + delayMs }),
      attempt,
    })
    if (!end) return undefined
    waitCounts.set(input.sessionID, attempt)
    const waits = activeWaits.get(input.sessionID) ?? new Set<EndWait>()
    activeWaits.set(input.sessionID, waits)
    const finish: EndWait = (outcome) => {
      if (!waits.delete(finish)) return
      if (waits.size === 0) activeWaits.delete(input.sessionID)
      end(outcome)
      onEnd?.(outcome)
    }
    waits.add(finish)
    return finish
  }
  const limitWaits = new Map<string, Set<LimitWait>>()
  const startLimitWait = (sessionId: string): LimitWait => {
    const controller = new AbortController()
    const wait: LimitWait = {
      signal: controller.signal,
      stop(outcome) {
        wait.outcome ??= outcome
        controller.abort()
      },
    }
    const waits = limitWaits.get(sessionId) ?? new Set()
    limitWaits.set(sessionId, waits.add(wait))
    return wait
  }
  const endLimitWait = (sessionId: string, wait: LimitWait) => {
    const waits = limitWaits.get(sessionId)
    if (waits?.delete(wait) && waits.size === 0) limitWaits.delete(sessionId)
  }
  const stopLimitWaits = (
    sessionId: string,
    outcome: 'cancelled' | 'abandoned',
  ) => {
    for (const wait of limitWaits.get(sessionId) ?? []) wait.stop(outcome)
  }
  const routingRefusal = (
    input: ChooseAccountInput,
    message = VAULT_ROUTING_REFUSAL_MESSAGE,
  ) =>
    new OpenCode2AuthError({
      kind: 'no-account',
      providerID: OPENAI_PROVIDER_ID,
      sessionID: input.sessionID,
      requestKind: input.kind,
      message,
    })
  /**
   * One wait for routing to have an account, at the start of a turn or after a
   * confirmed limit. Each sleep is reported to Thalamus. Without a signal from
   * the request, the whole wait has an upper limit of its own.
   */
  const routingCapacityWait = (
    input: ChooseAccountInput & { requestSignal?: AbortSignal },
    turn?: LimitWait,
  ) => {
    const deadline = input.requestSignal ? undefined : new AbortController()
    const signals = [input.signal, deadline?.signal, turn?.signal].filter(
      (signal) => signal !== undefined,
    )
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
    let timer: ReturnType<typeof setTimeout> | undefined
    // Whether the latest routing wait is for routing to select an account,
    // so the upper limit can say the turn ended waiting for one.
    let selecting = false
    const stopped = () =>
      turn?.outcome ??
      (input.requestSignal?.aborted ? 'cancelled' : 'abandoned')
    const wait = {
      signal,
      waited: false,
      selectionWaited: false,
      stopped,
      /**
       * Starts the upper limit at the first question, not at the first
       * reported sleep; a repeated placement keeps the same one. A limit that
       * ends a wait for routing to select an account ends the turn as an
       * account wait, with the fixed text Thalamus recognises, so the next
       * send tries again. Any other is a plain routing refusal.
       */
      start() {
        if (!deadline || timer !== undefined) return
        timer = setTimeout(
          () =>
            deadline.abort(
              selecting
                ? routingRefusal(input, SELECTION_WAIT_ENDED_MESSAGE)
                : routingRefusal(input),
            ),
          CAPACITY_WAIT_WITHOUT_SIGNAL_MS,
        )
        timer.unref()
      },
      answered() {
        selecting = false
      },
      end() {
        if (timer !== undefined) clearTimeout(timer)
      },
      options: {
        now,
        sleep: async (
          delayMs: number,
          capacityWaitSignal: AbortSignal | undefined,
          { reason, cause }: { reason: string; cause?: string },
        ) => {
          wait.waited = true
          selecting = reason === 'selection'
          if (selecting) wait.selectionWaited = true
          if (cause) log?.debug('routing asks this request to wait', { cause })
          // A new user prompt abandons a selection wait. Stop it
          // instead of asking again for a turn that has moved on.
          const abandoned = new AbortController()
          const signal = capacityWaitSignal
            ? AbortSignal.any([capacityWaitSignal, abandoned.signal])
            : abandoned.signal
          const end = startWait(
            input,
            'account_free',
            now(),
            delayMs,
            selecting
              ? (outcome) => {
                  if (outcome === 'abandoned')
                    abandoned.abort(routingRefusal(input))
                }
              : undefined,
          )
          try {
            // Platform timers fire early on delays longer than 2^31-1 ms.
            let remaining = delayMs
            do {
              const next = Math.min(2_147_483_647, remaining)
              await waitForRoutingRetry(next, signal)
              remaining -= next
            } while (remaining > 0)
            end?.('resumed')
          } catch (error) {
            end?.(stopped())
            throw error
          }
          // The model list can lose trust during a long wait. Check
          // before asking routing again.
          await assertCatalogTrusted()
        },
      },
    }
    return wait
  }
  /**
   * The account routing picked from `offered`, as the vault lists it now.
   * Undefined when its login changed since, or the person's own minimum no
   * longer allows it: a stale pick is refused, never replaced.
   */
  const livePick = (
    id: string,
    offered: readonly VaultRoute[],
    storage: AccountStorage | null,
    at: number,
  ): VaultRoute | undefined => {
    const asked = offered.find((route) => route.id === id)
    const live = vault?.routes().find((route) => route.id === id)
    if (
      !asked ||
      !live ||
      live.identity !== asked.identity ||
      live.credentialId !== asked.credentialId ||
      vaultRoutingFloors([live], storage, at).get(id) === false
    )
      return undefined
    return { ...live, quota: live.quota }
  }
  const clearTurn = (sessionId: string) => {
    for (const end of activeWaits.get(sessionId) ?? []) end('abandoned')
    stopLimitWaits(sessionId, 'abandoned')
    waitCounts.delete(sessionId)
    for (const key of pendingWaits.keys())
      if (JSON.parse(key)[0] === sessionId) pendingWaits.delete(key)
    for (const key of billingCounts.keys())
      if (key.startsWith(`${sessionId}\u0000`)) billingCounts.delete(key)
    for (const [key, session] of heldTurns)
      if (session === sessionId) heldTurns.delete(key)
  }
  // Vault receipts authorized while choosing an account, kept until the
  // installer's `accountHeaders` call for the same session, request kind and
  // account consumes them. A kept retry choice may wait until a later attempt.
  const receipts = new Map<
    string,
    {
      receipt?: ClaustrumScopedAttempt
      freeQuota?: boolean
      routingChoice?: RoutingChoice
    }
  >()
  // A read failure may be continued only as the identity that received its
  // output. Keep the send's identity, never its old admission decision.
  const interrupted = new Map<
    string,
    Pick<Attempt, 'accountId' | 'modelID' | 'agent' | 'sessionID'> & {
      data:
        | { kind: 'pool'; identity: string | undefined }
        | {
            kind: 'vault'
            credentialId: string
            accountIdentity: string | undefined
            wireIdentity: string | undefined
            routingChoice?: RoutingChoice
          }
    }
  >()
  const attemptsWithOutput = new WeakSet<Attempt<OpenAIAttemptData>>()
  const attemptsWithTerminalFrame = new WeakSet<Attempt<OpenAIAttemptData>>()
  const requestKey = (scope: AccountRequest) =>
    `${scope.sessionID}\u0000${scope.kind}`
  // Retry choices reserve live pending bytes, but publish their pin and active
  // account only when accountHeaders consumes them. A discard releases the lease.
  const keptChoices = new Map<string, { commit(): void; drop(): void }>()
  const requestHandoffs = new Map<
    string,
    {
      request: OpenAiLimitsRequest
      sessionID: string
      expiresAt: number
      timer: ReturnType<typeof setTimeout>
    }
  >()
  const dropRequestHandoff = (key: string) => {
    const entry = requestHandoffs.get(key)
    if (entry) clearTimeout(entry.timer)
    requestHandoffs.delete(key)
  }
  const keepRequestHandoff = (
    input: ChooseAccountInput,
    accountId: string,
    request: OpenAiLimitsRequest,
  ) => {
    const key = receiptKey({ ...input, accountId })
    dropRequestHandoff(key)
    // Selection and credential preparation share one five-second deadline
    // for reloading account bindings. Release requests from unused choices.
    const entry = {
      request,
      sessionID: input.sessionID,
      expiresAt: performance.now() + 5000,
      timer: setTimeout(() => {
        if (requestHandoffs.get(key) === entry) dropRequestHandoff(key)
      }, 5000),
    }
    entry.timer.unref()
    requestHandoffs.set(key, entry)
    if (requestHandoffs.size > DEFAULT_MAX_RECORDS) {
      const oldest = requestHandoffs.keys().next().value
      if (oldest !== undefined) dropRequestHandoff(oldest)
    }
  }
  const takeRequestHandoff = (key: string) => {
    const entry = requestHandoffs.get(key)
    dropRequestHandoff(key)
    return entry && performance.now() < entry.expiresAt
      ? entry.request
      : undefined
  }
  const receiptKey = (scope: AccountRequest) =>
    `${scope.sessionID}\u0000${scope.kind}\u0000${scope.accountId}`
  // The installer carries the exact response marker into the retry hook, which
  // otherwise has no request or attempt handle. The marker is not a quota signal.
  const authMarkers = new WeakMap<Attempt<OpenAIAttemptData>, LimitSignal>()
  const seen401s = new WeakSet<Attempt<OpenAIAttemptData>>()
  const terminal401s = new WeakSet<Attempt<OpenAIAttemptData>>()
  // HTTP attempt-end runs before the host asks whether to retry. Keep a
  // successful rotation only as long as that installer-owned marker survives.
  let rotatedReceipts = new WeakMap<
    LimitSignal,
    {
      receipt: ClaustrumScopedAttempt
      freeQuota: boolean
      signal: AbortSignal
      routingChoice?: RoutingChoice
    }
  >()
  const authRetries = new Map<
    string,
    {
      marker: LimitSignal
      receipt: ClaustrumScopedAttempt
      freeQuota: boolean
      signal: AbortSignal
      routingChoice?: RoutingChoice
    }
  >()
  const retriedWithRotation = new WeakSet<OpenAIAttemptData>()
  // The row each session's latest agent-loop request went to, which its
  // title, compaction and generate requests follow in the ordered modes.
  const sessionAccounts = deps.sessionAccounts ?? new SessionAccounts()
  // Which accounts this host serves on prepaid credits, so the info line is
  // written once when an account starts serving on them.
  const creditsServing = new CreditsServing()

  /**
   * The accounts one request may be sent with now: the routable pool rows,
   * then the vault's ChatGPT logins. In vault mode the vault's logins alone;
   * the pool rows are not read.
   */
  const currentTargets = (
    storage: AccountStorage | null,
    at: number,
    vaultMode: boolean,
  ): { targets: Target[]; quotaMinimumBlocked: boolean } => {
    const rows = vaultMode
      ? []
      : routableRows(
          source.peek().rows,
          storage,
          at,
          vault?.identities() ?? new Set<string>(),
          deps.configPath,
        )
    const vaultRoutes = (vault?.routes() ?? []).filter(
      (route) => route.kind === 'oauth',
    )
    const routes = vaultRoutes.filter((route) =>
      quotaSnapshotPassesPolicy(windowsFromQuotaMap(route.quota), storage, at),
    )
    let quotaMinimumBlocked = false
    if (vaultMode && storage && routes.length === 0 && vaultRoutes.length > 0) {
      // Don't blame the minimum if unknown quota or the killswitch floor (the
      // remaining quota an account must keep, per account or by default)
      // would still keep the route out.
      const withoutMinimum = {
        ...storage,
        quota: {
          ...storage.quota,
          minimumRemaining: { primary: 0, secondary: 0 },
        },
      }
      quotaMinimumBlocked = vaultRoutes.some((route) => {
        const reading = windowsFromQuotaMap(route.quota)
        return (
          quotaSnapshotPassesPolicy(reading, withoutMinimum, at) &&
          killswitchPassesPolicy(reading, storage, route.id, at)
        )
      })
    }
    const targets = [
      ...rows.map(
        (row): Target => ({
          id: row.id,
          ...(row.identity !== undefined ? { identity: row.identity } : {}),
          quota: row.quota,
          row,
        }),
      ),
      ...routes.map(
        (route): Target => ({
          id: route.id,
          ...(route.identity !== undefined ? { identity: route.identity } : {}),
          quota: route.quota,
        }),
      ),
    ]
    return { targets, quotaMinimumBlocked }
  }

  const routingInput = (
    targets: readonly Target[],
    storage: AccountStorage | null,
    at: number,
    killswitch = poolKillswitchVerdicts(targets, storage, at),
  ): PoolRoutingInput => {
    const routingRows: RoutingRow[] = targets.map((target) => ({
      id: target.id,
      kind: 'oauth',
      ...(isQuotaMap(target.quota) ? { quota: target.quota } : {}),
    }))
    const rows = targets.flatMap((target) => (target.row ? [target.row] : []))
    const vaultIds = new Set(
      targets.filter((target) => !target.row).map((target) => target.id),
    )
    const rateLimitMarks = limits?.marks() ?? new Map<string, number>()
    return {
      rows: routingRows,
      now: at,
      rateLimitMarks,
      refreshBackoff: source.refreshBackoffFor(rows),
      killswitch,
      requestPull: (id) =>
        vaultIds.has(id)
          ? vault?.requestReading(id)
          : source.requestReading(id),
    }
  }

  /** main-first, fallback-first and roster order: the first admitted row. */
  const chooseOrdered = (
    routing: PoolRoutingInput,
    mode: RoutingMode | string,
    excluded: ReadonlySet<string>,
    follow: string | undefined,
    mainId: string | null | undefined,
    admissionTiers?: Map<string, AdmissionTier>,
  ): string | undefined => {
    const plan = planOrdered({
      ...routing,
      rows: routing.rows.filter((row) => !excluded.has(row.id)),
      placement: orderedPlacement(mode),
      mainId,
    })
    if (plan.kind === 'block') {
      log?.debug('pool admission refused the request', {
        reason: plan.block.reason,
      })
      return undefined
    }
    const order = plan.order.filter((id) => !excluded.has(id))
    if (admissionTiers)
      for (const id of order) {
        const tier = plan.tiers[id]
        if (tier) admissionTiers.set(id, tier)
      }
    if (follow !== undefined && order.includes(follow)) return follow
    return order[0]
  }

  const stickyOptions = (
    targets: readonly Target[],
    storage: AccountStorage | null,
  ): StickyRouteOptions => {
    const quotaById = new Map(
      targets.map((target) => [target.id, target.quota]),
    )
    return {
      requestBytes: NOMINAL_REQUEST_BYTES,
      reservePercent: (id) =>
        getKillswitchThresholdsForAccount(
          storage,
          id === FORMER_MAIN_ID ? undefined : id,
        ),
      // Reset credits only rank placement when no account has fresh free quota
      // to weigh. Reading the saved balance never asks for a credential.
      resetCredits: (id) => resetCreditsOfQuota(quotaById.get(id)),
    }
  }

  /**
   * sticky-balanced: the session's pin while its row can serve; a row
   * confirmed unable to serve loses the pin for good, a row whose quota is
   * not known yet is served around for this request only. Requests of
   * another kind than the agent loop never move the pin.
   */
  const chooseSticky = (
    routing: PoolRoutingInput,
    targets: readonly Target[],
    storage: AccountStorage | null,
    sessionId: string,
    excluded: ReadonlySet<string>,
    persist: boolean,
    plannedPins: Map<string, StickyPin>,
    preferred?: string,
    admissionTiers?: Map<string, AdmissionTier>,
  ): string | undefined => {
    const options = stickyOptions(targets, storage)
    const sticky = admitSticky(routing)
    const place = (exclude: readonly string[], keep: boolean) =>
      placeStickyPin(
        plannedPins,
        {
          sessionId,
          requestBytes: NOMINAL_REQUEST_BYTES,
          validPinnedAccountIds: routing.rows
            .map((row) => row.id)
            .filter((id) => !sticky.excluded.has(id)),
          excludeAccountIds: exclude,
          quotaCheckedAtByAccount: Object.fromEntries(
            routing.rows.map((row) => [
              row.id,
              sticky.projections.get(row.id)?.checkedAt,
            ]),
          ),
          wireAccountIdByAccount: Object.fromEntries(
            targets.map((target) => [target.id, target.identity]),
          ),
          select: (pendingBytes) => {
            const selection = preferred
              ? {
                  accountId: preferred,
                  source: 'mode-fallback' as const,
                  quotaCheckedAt: sticky.projections.get(preferred)?.checkedAt,
                }
              : selectStickyRow(
                  routing,
                  options,
                  new Set(exclude),
                  pendingBytes,
                )
            if (selection && 'tier' in selection)
              admissionTiers?.set(selection.accountId, selection.tier)
            return selection
          },
          persist: keep,
        },
        (sessionId, pin) => plannedPins.set(sessionId, pin),
      )
    const existing = plannedPins.get(sessionId)?.accountId
    const base = [...excluded]
    if (preferred && existing && existing !== preferred) base.push(existing)
    const assignment = place(base, persist)
    if (!assignment) return undefined
    const id = assignment.accountId
    const pinned = routePinnedRow(routing, options, id)
    if (pinned.kind === 'serve') admissionTiers?.set(id, pinned.tier)
    else admissionTiers?.delete(id)
    // A preferred account has already passed eligibility for this choice.
    if (id === preferred) return id
    if (pinned.kind === 'none') return undefined
    if (pinned.kind === 'move') {
      const replacement = place([...base, id], persist)
      if (replacement) return replacement.accountId
      // No other row can take the session: a row whose quota reads spent is
      // still sent to, as OpenCode 1 does (the reading may be stale and the
      // provider decides); a row below its killswitch floor never is.
      return pinned.reason === 'killswitch' ? undefined : id
    }
    if (pinned.kind === 'detour') {
      const detour = place([...base, id], false)
      return detour?.accountId
    }
    return id
  }

  const chooseAccount = async (
    input: ChooseAccountInput & { requestSignal?: AbortSignal },
  ): Promise<ChooseAccountResult> => {
    input.signal?.throwIfAborted()
    if (input.rerouteFrom?.limit.reason === VAULT_HTTP_401)
      return { hostRetry: 'veto' }
    const turn =
      routingTurns.get(input.sessionID) ??
      (hasVaultRoutingAccessor() ? newRoutingTurn(input.sessionID) : undefined)
    const previousChoice = turn?.choice
    const bindQuestion = (
      question: RoutingQuestion | undefined,
      routeId: string,
      receipt: ClaustrumScopedAttempt,
    ): RoutingChoice | undefined =>
      question && {
        ...question,
        routeId,
        credentialId: receipt.credentialId,
        accountIdentity: receipt.accountIdentity,
      }
    let ready: OpenAiLimitsRequest | undefined
    const modeAuthority = await vault?.authority()
    const readStorage = async () =>
      getResolvedSettingsView(await deps.storage(), deps.configPath)
    let storage = await readStorage()
    // Vault mode: only the vault's accounts serve this host.
    const vaultMode = modeAuthority !== undefined && modeAuthority !== 'local'
    const routingEnabled = vaultMode && hasVaultRoutingAccessor()
    const unreachableCause =
      modeAuthority === 'unreadable'
        ? 'vault-enrollment-unreadable'
        : 'vault-unreachable'
    const vaultRefusal = (
      cause: 'vault-refused' | 'vault-unreachable' = 'vault-refused',
    ) =>
      new OpenCode2AuthError({
        kind: 'no-account',
        providerID: OPENAI_PROVIDER_ID,
        sessionID: input.sessionID,
        requestKind: input.kind,
        message: vaultModeRefusalText(
          cause === 'vault-unreachable' ? unreachableCause : cause,
          vault?.name ?? 'openai-auth-opencode',
        ),
      })
    const refuseMissingLogin = () => {
      throw new OpenCode2AuthError({
        kind: 'no-account',
        providerID: OPENAI_PROVIDER_ID,
        sessionID: input.sessionID,
        requestKind: input.kind,
        message: POOL_LOGIN_REQUIRED_MESSAGE,
      })
    }
    if (vaultMode) {
      const deadline = performance.now() + VAULT_FIRST_ROSTER_WAIT_MS
      await deps.awaitVaultRoster?.()
      ready = await limits?.forRequest(deadline)
    } else {
      // Wait for the initial account-source read before checking its current
      // view, which may otherwise appear empty. Registry acquisition also waits.
      ready = await limits?.forRequest()
      const view = await source.current()
      if (!view.active) {
        if (await deps.slotPlaceholderWithoutMain?.()) refuseMissingLogin()
        log?.warn(
          'the account pool does not serve requests yet; refusing the request',
          { kind: input.kind },
        )
        return undefined
      }
      await source.prepareTokens(source.peek().rows, storage)
    }
    input.signal?.throwIfAborted()
    let at = now()
    let selection = currentTargets(storage, at, vaultMode)
    const checkpoint = input.wake?.checkpoint
    if (checkpoint && clearedRoutingHolds.has(checkpoint)) throw vaultRefusal()
    const wake = checkpoint && routingWakes.get(checkpoint)
    if (wake && checkpoint) {
      routingWakes.delete(checkpoint)
      routingWakeEnds.get(checkpoint)?.('resumed')
      const accountId = checkpoint.accountKey.accountId
      // An account routing named without a hold is routing's pick, so only the
      // person's own minimum can still stop it, as at the start of a turn.
      const picked =
        wake.picked &&
        (vault?.routes() ?? [])
          .filter((route) => route.id === accountId)
          .map((route): Target => ({ ...route, quota: route.quota }))
      const targets = picked || selection.targets
      const routing = routingInput(
        targets,
        storage,
        at,
        picked ? vaultRoutingFloors(picked, storage, at) : undefined,
      )
      let unreachable = false
      const receipt =
        vaultMode &&
        targets.some((target) => target.id === accountId) &&
        routing.killswitch.get(accountId) !== false &&
        (await vault?.authorize(accountId, {
          signal: input.signal,
          onUnreachable: () => {
            unreachable = true
          },
        }))
      input.signal?.throwIfAborted()
      if (
        !receipt ||
        receipt.credentialId !== wake.credentialId ||
        receipt.accountIdentity !== wake.accountIdentity
      )
        throw vaultRefusal(unreachable ? 'vault-unreachable' : 'vault-refused')
      // The wake overrides the old timed mark, not the account's current quota tier.
      const plan = planOrdered({
        ...routing,
        rows: routing.rows.filter((row) => row.id === accountId),
        rateLimitMarks: new Map(),
        placement: 'roster',
      })
      const routingChoice = bindQuestion(wake.choice, accountId, receipt)
      receipts.set(receiptKey({ ...input, accountId }), {
        receipt,
        freeQuota: plan.kind === 'send' && plan.tiers[accountId] === 'free',
        routingChoice,
      })
      if (input.kind === 'primary' && turn && turn === wake.turn)
        turn.choice = routingChoice
      if (ready) keepRequestHandoff(input, accountId, ready)
      return accountId
    }
    const primary = input.kind === 'primary'
    let routedTarget: VaultRoute | undefined
    let question: RoutingQuestion | undefined
    let placementKey: string | undefined
    let askedPlacement = false
    let placementBlocked = false
    const lostLogins = new Set<string>()
    let lostSignIn = false
    const placeWithRouting = async () => {
      const active =
        sessionAccounts.activeAccount(input.sessionID) ??
        pins.get(input.sessionID)
      const current = active && !lostLogins.has(active) ? active : undefined
      const newTurn = primary && unplacedTurns.delete(input.sessionID)
      const replacing = lostLogins.size > 0
      const place = replacing || newTurn || current === undefined
      const wait = routingCapacityWait(input)
      try {
        for (let retried = false; ; retried = true) {
          if (!replacing)
            placementKey =
              primary && input.pinnedAccountId === undefined
                ? accountChoice(input.sessionID)
                : undefined
          const recheck =
            placementKey !== undefined &&
            (placementKey !== turn?.placement?.key ||
              input.modelID !== turn.placement.modelId ||
              previousChoice?.paidCredits)
          const routes = (vault?.routes() ?? [])
            .filter(
              (route) => route.kind === 'oauth' && !lostLogins.has(route.id),
            )
            .map((route) => ({ ...route, quota: route.quota }))
          const floors = vaultRoutingFloors(routes, storage, at)
          const eligible = routes.filter(
            (route) => floors.get(route.id) !== false,
          )
          let account = current
          if (place || recheck || retried) {
            if (
              !eligible.some((route) => route.identity && route.credentialId)
            ) {
              if (replacing) {
                if (lostSignIn)
                  throw routingRefusal(input, SIGN_IN_REQUIRED_MESSAGE)
                throw vaultRefusal()
              }
              placementBlocked = true
              break
            }
            const activity = limits?.activity.get(input.sessionID)
            wait.waited = false
            wait.selectionWaited = false
            wait.start()
            const requestId = crypto.randomUUID()
            askedPlacement = true
            const answer = await chooseVaultRouting({
              vaultMode,
              fresh: true,
              sessionId: input.sessionID,
              request: {
                modelId: input.modelID,
                kind: input.kind,
                ...(placementKey !== undefined ? { step: 'main' } : {}),
              },
              requestId,
              routes,
              routing: routingInput(routes, storage, at, floors),
              warmAccountId: current,
              wait: {
                activity,
                accountKey:
                  activity && limits?.accountKey(activity.accountKey.accountId),
                maxSameAccountWait: storage?.routing?.maxSameAccountWait,
              },
              signal: wait.signal,
              // A run with no account yet waits while routing selects one;
              // a turn that already holds an account keeps using it.
              waitsForSelection: current === undefined,
              capacityWait: wait.options,
            })
            wait.answered()
            wait.signal?.throwIfAborted()
            const picked = answer && 'id' in answer ? answer : undefined
            if (picked)
              question = {
                requestId,
                modelId: input.modelID,
                paidCredits: picked.paidCredits,
              }
            if (wait.waited) {
              // A placement keeps offering the accounts it first asked with.
              // Refuse a stale pick without replacing it.
              storage = await waitForVaultRoutingRead(readStorage, wait.signal)
              wait.signal?.throwIfAborted()
              at = now()
              selection = currentTargets(storage, at, vaultMode)
              if (
                wait.selectionWaited &&
                !replacing &&
                !picked &&
                !vault
                  ?.routes()
                  .some(
                    (route) =>
                      route.kind === 'oauth' &&
                      route.identity &&
                      route.credentialId,
                  )
              ) {
                // Every vault login went away while routing was selecting:
                // refuse for that cause, as before the wait.
                placementBlocked = true
                break
              }
              if (picked) {
                // A route offered before a capacity wait may no longer be eligible.
                routedTarget = livePick(picked.id, eligible, storage, at)
                if (!routedTarget) throw vaultRefusal()
                break
              }
            }
            if (answer && 'id' in answer) account = answer.id
            else if (answer) {
              if (signInRequired(answer))
                throw routingRefusal(input, SIGN_IN_REQUIRED_MESSAGE)
              const delayMs = !retried
                ? vaultRoutingPlacementRetryMs(answer)
                : undefined
              if (delayMs === undefined) throw routingRefusal(input)
              const cleared = new AbortController()
              const signal = wait.signal
                ? AbortSignal.any([wait.signal, cleared.signal])
                : cleared.signal
              const end = startWait(
                input,
                'account_free',
                now(),
                delayMs,
                (outcome) => {
                  if (outcome === 'abandoned')
                    cleared.abort(routingRefusal(input))
                },
              )
              try {
                await waitForRoutingRetry(delayMs, signal)
                signal.throwIfAborted()
                end?.('resumed')
              } catch (error) {
                end?.(wait.stopped())
                throw error
              }
              await waitForVaultRoutingRead(assertCatalogTrusted, signal)
              storage = await waitForVaultRoutingRead(readStorage, signal)
              signal.throwIfAborted()
              at = now()
              selection = currentTargets(storage, at, vaultMode)
              continue
            } else if (replacing) throw vaultRefusal()
          }
          if (account !== undefined) {
            routedTarget = eligible.find((route) => route.id === account)
            if (!routedTarget) throw vaultRefusal()
          }
          break
        }
      } finally {
        wait.end()
      }
    }
    if (
      routingEnabled &&
      input.phase === 'request' &&
      !input.wake &&
      !input.rerouteFrom &&
      !input.excluded?.length
    )
      await placeWithRouting()
    const firstReading =
      routedTarget || placementBlocked
        ? undefined
        : waitForFirstQuotaReading(
            routingInput(
              selection.targets.filter(
                (target) => target.id !== input.rerouteFrom?.accountId,
              ),
              storage,
              at,
            ),
            FIRST_QUOTA_READING_WAIT_MS,
            input.signal,
          )
    if (firstReading) {
      const end = startWait(
        input,
        'quota_reading',
        at,
        FIRST_QUOTA_READING_WAIT_MS,
      )
      try {
        await firstReading
        input.signal?.throwIfAborted()
      } catch (error) {
        end?.(input.requestSignal?.aborted ? 'cancelled' : 'abandoned')
        throw error
      }
      at = now()
      selection = currentTargets(storage, at, vaultMode)
      if (end)
        end(
          planOrdered({
            ...routingInput(selection.targets, storage, at),
            // Reporting admission must not trigger another quota poll.
            requestPull: () => {},
            placement: 'roster',
            mainId: null,
          }).kind === 'block'
            ? 'abandoned'
            : 'resumed',
        )
    }
    let { targets, quotaMinimumBlocked } = selection
    let byId = new Map(targets.map((target) => [target.id, target]))
    let routing = routingInput(targets, storage, at)
    const admissionTiers = hasVaultRoutingAccessor()
      ? new Map<string, AdmissionTier>()
      : undefined
    const setting = storage?.routing?.maxSameAccountWait
    const turnKey = JSON.stringify([input.sessionID, input.kind])
    const pendingWait = pendingWaits.get(turnKey)
    if (
      input.phase === 'request' &&
      pendingWait &&
      (pendingWait.checkpoint
        ? JSON.stringify(input.wake?.checkpoint) === pendingWait.checkpoint
        : at >= pendingWait.nextMs)
    ) {
      pendingWait.end('resumed')
      pendingWaits.delete(turnKey)
    }
    // Auxiliary requests belong to the same user turn and share its wait budget.
    const alreadyHeld = [...heldTurns.values()].includes(input.sessionID)
    const activity = limits?.activity.get(input.sessionID)
    const activityKey =
      activity && limits?.accountKey(activity.accountKey.accountId)
    const previousId = input.previousAccountId ?? input.rerouteFrom?.accountId
    const previousKey = previousId && limits?.accountKey(previousId)
    const signal = input.rerouteFrom?.limit as OpenAILimitSignal | undefined
    if (
      routingEnabled &&
      input.phase === 'retry' &&
      input.rerouteFrom &&
      signal
    ) {
      const feedback = routingFeedback.get(signal)
      const from = input.rerouteFrom.accountId
      const sameAccountHold = (
        delayMs: number,
        receipt: Pick<
          ClaustrumScopedAttempt,
          'accountIdentity' | 'credentialId'
        >,
        choice: RoutingQuestion | undefined,
        picked = false,
      ): ChooseAccountResult => {
        // The host cannot schedule an ordinary hold past its one-hour limit.
        // A veto is safer than retrying before the provider's backoff ends.
        if (delayMs > MAX_RETRY_HOLD_MS) return { hostRetry: 'veto' }
        const checkpoint = {
          accountKey: limits?.accountKey(from) ?? {
            namespace: 'vault',
            accountId: from,
            incarnation: receipt.credentialId,
          },
          decidedAt: now(),
          blockers: [],
        }
        routingWakes.set(checkpoint, { ...receipt, choice, turn, picked })
        const end = startWait(
          input,
          'account_limit',
          checkpoint.decidedAt,
          delayMs,
          (outcome) => {
            routingHoldEnds.delete(signal)
            routingWakeEnds.delete(checkpoint)
            if (outcome !== 'resumed') {
              routingWakes.delete(checkpoint)
              clearedRoutingHolds.add(checkpoint)
            }
          },
        )
        if (end) {
          routingHoldEnds.set(signal, end)
          routingWakeEnds.set(checkpoint, end)
        }
        return {
          hold: {
            delayMs,
            target: checkpoint.decidedAt + delayMs,
            checkpoint,
            kind: 'hold',
          },
        }
      }
      if (feedback?.kind === 'backoff')
        return sameAccountHold(
          Math.max(0, feedback.retryAtMs - now()),
          feedback,
          limitedChoices.get(signal),
        )
      if (feedback?.kind === 'exhausted') {
        // The retry hook gets no signal for this run, so the wait is stopped
        // through the session: its interruption, its next prompt or its end.
        const limitWait = startLimitWait(input.sessionID)
        const wait = routingCapacityWait(input, limitWait)
        const requestId = crypto.randomUUID()
        let offered: VaultRoute[] = []
        const offer = () => {
          at = now()
          // While a shown reply is tied to its own account, no other one may
          // be offered. The limit proved here lifts that tie, so the installer
          // then names no account and all of them are offered.
          offered = (vault?.routes() ?? [])
            .filter(
              (route) =>
                route.kind === 'oauth' &&
                (input.pinnedAccountId === undefined ||
                  route.id === input.pinnedAccountId),
            )
            .map((route) => ({ ...route, quota: route.quota }))
          const killswitch = vaultRoutingFloors(offered, storage, at)
          return { routes: offered, routing: { now: at, killswitch } }
        }
        wait.start()
        try {
          const answer = await chooseVaultRouting({
            ...offer(),
            currentOffer: async () => {
              storage = await readStorage()
              return offer()
            },
            vaultMode,
            fresh: false,
            requestId,
            continuation: {
              previousId: from,
              exhausted: feedback.exhausted,
              after: feedback.requestId,
            },
            sessionId: input.sessionID,
            request: { modelId: input.modelID, kind: input.kind },
            signal: wait.signal,
            capacityWait: wait.options,
            wait: {
              activity,
              accountKey: limits?.accountKey(from),
              maxSameAccountWait: setting,
            },
          })
          wait.signal?.throwIfAborted()
          if (answer && 'id' in answer) {
            const { id: pickedId, paidCredits } = answer
            await settleRoutedReading({
              route: () =>
                vault?.routes().find((route) => route.id === pickedId),
              settings: readStorage,
              readingStored: vault?.readingStored?.(pickedId),
              requestReading: (id) => vault?.requestReading(id),
              now,
              signal: wait.signal,
              startWait: () => {
                const end = startWait(
                  input,
                  'quota_reading',
                  now(),
                  FIRST_QUOTA_READING_WAIT_MS,
                )
                return (resumed) => end?.(resumed ? 'resumed' : wait.stopped())
              },
            })
            storage = await readStorage()
            wait.signal?.throwIfAborted()
            at = now()
            selection = currentTargets(storage, at, vaultMode)
            targets = selection.targets
            quotaMinimumBlocked = selection.quotaMinimumBlocked
            byId = new Map(targets.map((target) => [target.id, target]))
            routing = routingInput(targets, storage, at)
            const pick = livePick(pickedId, offered, storage, at)
            if (!pick?.credentialId) {
              log?.warn(vaultRefusal().message)
              return { hostRetry: 'veto' }
            }
            question = { requestId, modelId: input.modelID, paidCredits }
            // The host only sends to the refused account again through a hold.
            if (pickedId === from)
              return sameAccountHold(
                0,
                {
                  credentialId: pick.credentialId,
                  accountIdentity: pick.identity,
                },
                question,
                true,
              )
            routedTarget = pick
          } else if (answer && 'holdMs' in answer)
            return sameAccountHold(
              answer.holdMs,
              {
                credentialId: feedback.exhausted.credentialId,
                accountIdentity: feedback.exhausted.accountId,
              },
              {
                requestId,
                modelId: input.modelID,
                paidCredits: answer.paidCredits,
              },
            )
          else if (answer) {
            // The host has already read the provider response. A retry veto
            // prevents another send but cannot replace the host's error text.
            log?.warn(
              signInRequired(answer)
                ? SIGN_IN_REQUIRED_MESSAGE
                : VAULT_ROUTING_REFUSAL_MESSAGE,
            )
            return { hostRetry: 'veto' }
          }
        } catch (error) {
          input.signal?.throwIfAborted()
          if (!wait.signal?.aborted) throw error
          // A stopped turn needs no reason; the upper limit is a refusal.
          if (!limitWait.outcome) log?.warn(VAULT_ROUTING_REFUSAL_MESSAGE)
          return { hostRetry: 'veto' }
        } finally {
          wait.end()
          endLimitWait(input.sessionID, limitWait)
        }
      }
    }
    const readLimitCandidate = (target: Target): LimitCandidate[] => {
      const account = limits?.accountKey(target.id)
      if (!account) return []
      const reading = limitReadingFromQuotaMap(target.quota)
      const confirmedBlockers = openAiConfirmedBlockers(
        signal && target.id === previousId
          ? {
              account,
              kind: 'rate-limit',
              reason: signal.reason,
              scope: { kind: 'pool' },
              windows: signal.windows ?? [],
              observedAt: signal.observedAt ?? at,
            }
          : undefined,
        reading,
        at,
      )
      const hard = routing.rateLimitMarks.get(target.id)
      const backoff = routing.refreshBackoff.get(target.id)
      const blockers = [
        ...(hard && hard > at
          ? [
              {
                kind: 'hard' as const,
                until: hard,
                cause: 'rate-limit' as const,
              },
            ]
          : []),
        ...(backoff && backoff > at
          ? [{ kind: 'cooldown' as const, until: backoff }]
          : []),
      ]
      const admitted =
        routing.killswitch.get(target.id) !== false &&
        !!(reading?.primary || reading?.secondary) &&
        !budgetExhaustedResetAt(
          projectQuota(isQuotaMap(target.quota) ? target.quota : undefined),
          at,
        ) &&
        !(backoff && backoff > at) &&
        (!target.row || !!source.usableToken(target.row))
      return [
        {
          account,
          admitted,
          placementEligible: admitted,
          ready: admitted && !blockers.length && !confirmedBlockers.length,
          blockers,
          confirmedBlockers,
        },
      ]
    }
    const candidates = targets.flatMap(readLimitCandidate)
    const facts: PolicyFacts = {
      phase: input.phase === 'retry' ? 'after-limit' : 'pre-send',
      host: 'opencode2',
      hostPhase: input.phase,
      now: at,
      clockNow: at,
      sessionId: input.sessionID,
      requestScope: { kind: 'pool' },
      history: createRequestHistory({
        requestId: input.sessionID,
        originalUrl: 'https://api.openai.com/v1/responses',
        clockNow: at,
      }),
      delivery: { owned: true, attributable: true, replayable: true },
      candidates,
      ...(input.phase === 'retry' && previousKey
        ? { attempted: previousKey }
        : {}),
      ...(input.phase === 'retry' && previousKey && signal
        ? {
            signal: {
              account: previousKey,
              kind: 'rate-limit' as const,
              reason: signal.reason,
              scope: { kind: 'pool' as const },
              windows: signal.windows ?? [],
              observedAt: signal.observedAt ?? at,
            },
            status: signal.status,
          }
        : {}),
      remainingRetries:
        OPENAI_HOST_RETRY_LIMIT -
        (input.hostAttempt ?? OPENAI_HOST_RETRY_LIMIT),
    }
    const waitForReset = openAiResetWait(
      storage.waitForReset,
      primary,
      input.sessionID,
    )
    const terminalFacts = (
      sameAccountWait = setting,
      optIn?: typeof waitForReset,
    ) => {
      const owner = limits?.owner()
      return openAiTerminalFacts({
        accounts: candidates.flatMap((candidate) => {
          const target = byId.get(candidate.account.accountId)
          if (!target) return []
          return [
            {
              account: candidate.account,
              reading: limitReadingFromQuotaMap(target.quota),
              usable: !target.row || !!source.usableToken(target.row),
              confirmedBlockers: candidate.confirmedBlockers,
              floors: isKillswitchEnabled(storage)
                ? getKillswitchThresholdsForAccount(
                    storage,
                    target.id === FORMER_MAIN_ID ? undefined : target.id,
                  )
                : undefined,
              marks: owner
                ?.snapshot()
                ?.marks.filter(
                  (mark) =>
                    isRateLimitWindowKey(mark.key.window) &&
                    mark.key.scope.kind === 'pool' &&
                    sameAccount(mark.key.account, candidate.account),
                )
                .flatMap((mark) =>
                  mark.entries.map((entry) => ({
                    until: entry.until,
                    evidenceAt: entry.evidenceAt,
                  })),
                ),
            },
          ]
        }),
        now: at,
        effectiveModel: input.modelID,
        maxSameAccountWait: sameAccountWait,
        waitForReset: optIn,
        activity,
        currentAccountKey: activityKey,
        provenance: owner?.provenance,
      })
    }
    const previous = candidates.find(
      (candidate) => previousKey && sameAccount(candidate.account, previousKey),
    )
    if (input.phase === 'retry' && signal && previous && !routedTarget) {
      const hold = openAiHoldFacts({
        candidate: previous,
        activity,
        maxSameAccountWait: setting,
        now: at,
        maxDelayMs: MAX_RETRY_HOLD_MS,
      })
      const ordinary = decideOpenAiLimit({ ...facts, hold }, { mode: 'sticky' })
      if (ordinary?.action === 'hold' && !alreadyHeld) {
        heldTurns.set(turnKey, input.sessionID)
        const end = startWait(input, 'account_limit', at, ordinary.delayMs)
        if (end)
          pendingWaits.set(turnKey, {
            checkpoint: JSON.stringify(ordinary.checkpoint),
            nextMs: at + ordinary.delayMs,
            end,
          })
        return {
          hold: {
            delayMs: ordinary.delayMs,
            target: ordinary.target,
            checkpoint: ordinary.checkpoint,
            kind: 'hold',
          },
        }
      }
      if (waitForReset && !candidates.some((candidate) => candidate.ready)) {
        // With the ordinary cap off in this decision, only a proven full
        // reset can produce a terminal hold.
        const reset = decideOpenAiTerminal(
          facts,
          terminalFacts(0, waitForReset),
        )
        if (
          reset.action === 'hold' &&
          reset.waitKind === 'terminal' &&
          reset.delayMs <= MAX_TERMINAL_HOLD_MS
        ) {
          resetWaits.add(reset.checkpoint)
          return {
            hold: {
              delayMs: reset.delayMs,
              target: reset.target,
              checkpoint: reset.checkpoint,
              kind: 'terminal',
            },
          }
        }
      }
      // Decide the terminal case here, before account selection: when every
      // account carries a rate-limit mark, selection still sends to one of them
      // to probe whether it recovered. Without a full reset hold, a single
      // account keeps the host's own delayed retry.
      const others = targets.filter((target) => target.id !== previousId)
      const terminal =
        previous.confirmedBlockers?.some((window) => window.confirmed) &&
        others.length > 0 &&
        others.every((target) => {
          const candidate = candidates.find(
            (value) => value.account.accountId === target.id,
          )
          return (
            candidate &&
            (!candidate.admitted ||
              (routing.rateLimitMarks.get(target.id) ?? 0) > at)
          )
        })
      if (terminal) {
        if (alreadyHeld) return { hostRetry: 'veto' }
        const decision = decideOpenAiTerminal(facts, terminalFacts())
        if (readMaxSameAccountWait(setting) === 0) return { hostRetry: 'veto' }
        const delayMs =
          'delayMs' in decision
            ? decision.delayMs
            : 'retryAfterMs' in decision
              ? decision.retryAfterMs
              : undefined
        if (
          (facts.remainingRetries ?? 0) < 1 ||
          delayMs === undefined ||
          delayMs > MAX_RETRY_HOLD_MS
        )
          return { hostRetry: 'leave' }
        if (
          decision.action === 'hold' &&
          sameAccount(decision.account, previous.account)
        ) {
          heldTurns.set(turnKey, input.sessionID)
          const end = startWait(input, 'account_limit', at, delayMs)
          if (end)
            pendingWaits.set(turnKey, {
              checkpoint: JSON.stringify(decision.checkpoint),
              nextMs: at + delayMs,
              end,
            })
          return {
            hold: {
              delayMs,
              target: decision.target,
              checkpoint: decision.checkpoint,
              kind: 'terminal',
            },
          }
        }
        heldTurns.set(turnKey, input.sessionID)
        const end = startWait(input, 'account_free', at, delayMs)
        if (end) pendingWaits.set(turnKey, { nextMs: at + delayMs, end })
        return { waitThenReselect: { delayMs } }
      }
    }
    let wakeAccount: string | undefined
    const resetWake =
      input.phase === 'request' &&
      input.wake?.checkpoint &&
      resetWaits.delete(input.wake.checkpoint)
        ? input.wake
        : undefined
    if (
      input.phase === 'request' &&
      input.wake?.checkpoint &&
      !resetWake &&
      previous &&
      (input.hostAttempt ?? OPENAI_HOST_RETRY_LIMIT) <
        OPENAI_HOST_RETRY_LIMIT &&
      readMaxSameAccountWait(setting) !== 0 &&
      sameAccount(previous.account, input.wake.checkpoint.accountKey)
    ) {
      const checkpoint = input.wake.checkpoint
      const windows = new Map<string, LimitWindow>(
        checkpoint.blockers.map((blocker) => [
          blocker.window,
          {
            ...blocker,
            confirmed: true,
            confirmedByReading: false,
            observedAt: checkpoint.decidedAt,
            provenance: 'provider' as const,
          },
        ]),
      )
      for (const blocker of previous.confirmedBlockers ?? [])
        windows.set(blocker.window, blocker)
      const held = { ...previous, confirmedBlockers: [...windows.values()] }
      const hold = openAiHoldFacts({
        candidate: held,
        activity,
        maxSameAccountWait: setting,
        now: at,
        maxDelayMs: MAX_RETRY_HOLD_MS,
      })
      const decision = decideOpenAiLimit(
        {
          ...facts,
          attempted: previous.account,
          candidates: candidates.map((candidate) =>
            candidate === previous ? held : candidate,
          ),
          hold,
          wake: { ...input.wake, checkpoint },
        },
        { mode: 'sticky' },
      )
      if (decision?.action === 'retain')
        wakeAccount = previous.account.accountId
    }
    const resetUnavailable = new Set<string>()
    if (resetWake?.checkpoint) {
      const key = resetWake.checkpoint.accountKey
      for (const target of targets) resetUnavailable.add(target.id)
      for (const candidate of candidates) {
        if (!candidate.ready) continue
        if (candidate.account.accountId === key.accountId) {
          if (!sameAccount(candidate.account, key) || at < resetWake.target)
            continue
          wakeAccount = key.accountId
        }
        resetUnavailable.delete(candidate.account.accountId)
      }
    }
    const excluded = new Set<string>(
      input.rerouteFrom ? [input.rerouteFrom.accountId] : [],
    )
    let mode: RoutingMode = storage?.routing?.mode ?? 'main-first'
    const activeAccount = sessionAccounts.activeAccount(input.sessionID)
    // Accounts that have nothing to send this request with: a pool row
    // without a usable token (its refresh failed, or it was signed out), or a
    // vault account the vault refused to authorize. Nothing was sent with
    // them, so the choice runs again without them, as the OpenCode 1 request
    // path moves on to the next account.
    const refused = new Set<string>()
    let vaultUnreachable = false
    let plannedPin: StickyPin | undefined
    let reservation: PinReservation | undefined
    let accountId: string | undefined
    let routingChoice: RoutingChoice | undefined
    const reserveAccount = (id: string) => {
      const checkedAt = routedTarget
        ? projectQuota(
            isQuotaMap(routedTarget.quota) ? routedTarget.quota : undefined,
          ).checkedAt
        : admitSticky(routing).projections.get(id)?.checkedAt
      const identity = (routedTarget ?? byId.get(id))?.identity
      return pins.reserve(input.sessionID, {
        accountId: id,
        inputBytes: NOMINAL_REQUEST_BYTES,
        ...(checkedAt !== undefined ? { quotaCheckedAt: checkedAt } : {}),
        ...(identity !== undefined ? { wireIdentity: identity } : {}),
      })
    }
    const releaseReservation = () => {
      if (reservation) pins.rollback(reservation)
    }
    input.signal?.addEventListener('abort', releaseReservation, { once: true })
    try {
      while (!placementBlocked) {
        const skip = new Set([...excluded, ...refused, ...resetUnavailable])
        accountId = undefined
        admissionTiers?.clear()
        plannedPin = undefined
        if (routedTarget) {
          accountId = routedTarget.id
          // Local admission describes billing, but cannot redirect routing's
          // pick, and an old limit mark says nothing about how it is billed.
          const plan = planOrdered({
            ...routing,
            rateLimitMarks: new Map(),
            requestPull: () => {},
            placement: 'roster',
            mainId: null,
          })
          if (plan.kind === 'send') {
            const tier = plan.tiers[accountId]
            if (tier) admissionTiers?.set(accountId, tier)
          }
        } else if (wakeAccount && !skip.has(wakeAccount)) {
          accountId = wakeAccount
          wakeAccount = undefined
        } else if (mode === 'sticky-balanced') {
          const plannedPins = new Map(pins.placementSnapshot(input.sessionID))
          const previous = plannedPins.get(input.sessionID)
          const follow =
            routingEnabled &&
            !previous &&
            activeAccount &&
            !skip.has(activeAccount) &&
            routePinnedRow(
              routing,
              stickyOptions(targets, storage),
              activeAccount,
            ).kind === 'serve'
              ? activeAccount
              : undefined
          accountId = chooseSticky(
            routing,
            targets,
            storage,
            input.sessionID,
            skip,
            // A missing token or a vault refusal may be temporary (a refresh
            // that succeeds later, the vault unreachable for a moment), so
            // choosing again after one does not move the session's sticky pin.
            primary && refused.size === 0,
            plannedPins,
            follow,
            admissionTiers,
          )
          if (
            accountId !== undefined &&
            plannedPins.get(input.sessionID) !== previous
          )
            plannedPin = plannedPins.get(input.sessionID)
        }
        accountId ??= chooseOrdered(
          routing,
          mode,
          skip,
          !primary || routingEnabled ? activeAccount : undefined,
          vaultMode
            ? mode === 'sticky-balanced'
              ? null
              : vaultMainRouteId(vault?.routes() ?? [])
            : undefined,
          admissionTiers,
        )
        if (accountId === undefined || refused.has(accountId)) {
          if (resetWake) break
          // With no alternative, keep the refused account for the host's own
          // delayed retry. common-auth's OpenCode 2 installer consumes this choice
          // without asking the adapter to choose twice.
          if (excluded.size > 0) {
            // Ignore the refusal only for this last-account decision. The live
            // rate-limit mark stays in place, and the host still owns the wait.
            const rateLimitMarks = new Map(routing.rateLimitMarks)
            for (const id of excluded) rateLimitMarks.delete(id)
            routing = { ...routing, rateLimitMarks }
            excluded.clear()
            continue
          }
          // Rate-limit marks only steer requests to other accounts; they never
          // leave a request with no account to try. OpenCode 1 answers such a
          // request locally with a 429 whose Retry-After is the mark's end, but
          // OpenCode 2 gives a fresh request no way to carry a delay: an empty
          // choice ends the turn with a no-account error the host never
          // retries. So when every remaining account is marked, choose again
          // without the marks and let the provider answer; a 429 from it goes
          // through the host's retry, which can wait. The marks stay in place for
          // the requests after this one. An account below its killswitch floor
          // (the minimum remaining quota the user set), or one the vault
          // refused, is still never used: those are decisions, not hints.
          if (routing.rateLimitMarks.size > 0) {
            routing = { ...routing, rateLimitMarks: new Map() }
            continue
          }
          accountId = undefined
          break
        }
        if (primary && mode === 'sticky-balanced') {
          // Reserve before authorization yields so other sessions count these bytes.
          reservation = reserveAccount(accountId)
          if (routedTarget) plannedPin = reservation.pin
        }
        const row = byId.get(accountId)?.row
        if (row) {
          if (source.usableToken(row) !== undefined) break
          log?.debug('pool row holds no usable token; choosing again', {
            accountId,
          })
        } else {
          if (!vault) break
          let unreachable = false
          let loginLost: VaultLoginLost | undefined
          const canReplace =
            routedTarget !== undefined &&
            input.phase === 'request' &&
            input.pinnedAccountId === undefined &&
            !lostLogins.has(accountId)
          // Routing's answer can take long. Refuse before the vault read.
          await waitForVaultRoutingRead(assertCatalogTrusted, input.signal)
          const receipt = await vault.authorize(accountId, {
            signal: input.signal,
            onUnreachable: () => {
              unreachable = true
            },
            ...(canReplace && {
              onLoginLost: (cause: VaultLoginLost) => {
                loginLost = cause
              },
            }),
          })
          input.signal?.throwIfAborted()
          if (receipt) {
            routingChoice = question
              ? routedTarget?.id === accountId &&
                routedTarget.credentialId === receipt.credentialId &&
                routedTarget.identity === receipt.accountIdentity
                ? bindQuestion(question, accountId, receipt)
                : undefined
              : (!askedPlacement || placementKey !== undefined) &&
                  previousChoice?.routeId === accountId &&
                  previousChoice.credentialId === receipt.credentialId &&
                  previousChoice.accountIdentity === receipt.accountIdentity
                ? previousChoice
                : undefined
            receipts.set(receiptKey({ ...input, accountId }), {
              // A retry is sent only after the host's delay. The login or the
              // enrollment can be replaced by then, so that send asks again.
              ...(input.phase === 'request' && { receipt }),
              freeQuota: admissionTiers?.get(accountId) === 'free',
              routingChoice,
            })
            break
          }
          if (routedTarget) {
            if (loginLost) {
              lostLogins.add(accountId)
              lostSignIn ||= loginLost === 'sign-in'
              releaseReservation()
              reservation = undefined
              if (pins.get(input.sessionID) === accountId)
                pins.forget(input.sessionID)
              if (sessionAccounts.activeAccount(input.sessionID) === accountId)
                sessionAccounts.forget(input.sessionID)
              const key = receiptKey({ ...input, accountId })
              dropRequestHandoff(key)
              keptChoices.get(key)?.drop()
              keptChoices.delete(key)
              receipts.delete(key)
              if (turn?.choice?.routeId === accountId) turn.choice = undefined
              routedTarget = undefined
              question = undefined

              storage = await waitForVaultRoutingRead(readStorage, input.signal)
              at = now()
              selection = currentTargets(storage, at, vaultMode)
              await waitForVaultRoutingRead(assertCatalogTrusted, input.signal)
              await placeWithRouting()
              targets = selection.targets
              quotaMinimumBlocked = selection.quotaMinimumBlocked
              byId = new Map(targets.map((target) => [target.id, target]))
              routing = routingInput(targets, storage, at)
              mode = storage?.routing?.mode ?? 'main-first'
              continue
            }
            const refusal = vaultRefusal(
              unreachable ? 'vault-unreachable' : 'vault-refused',
            )
            if (input.phase !== 'retry') throw refusal
            // OpenCode's retry veto has no message field; keep its provider error.
            log?.warn(refusal.message)
            return { hostRetry: 'veto' }
          }
          vaultUnreachable ||= unreachable
          log?.debug('the vault refused to serve an account; choosing again', {
            accountId,
          })
        }
        if (reservation) pins.rollback(reservation)
        reservation = undefined
        refused.add(accountId)
      }
      // Signing in again would fail the same way, so the certificate comes
      // before the texts that ask for it.
      if (accountId === undefined && !vaultMode && input.phase === 'request') {
        const certificate = source.certificateFailure?.('refresh')
        if (certificate) throw certificate
      }
      // No row could serve and the login lives in another store. Without this,
      // the installer turns an empty choice into its generic no-account error;
      // give the same sign-in instructions OpenCode 1 gives instead. Only after
      // routing found no row, so a setup with other accounts still uses them.
      if (
        accountId === undefined &&
        !vaultMode &&
        targets.length === 0 &&
        (await deps.slotPlaceholderWithoutMain?.())
      )
        refuseMissingLogin()
      // Vault mode never falls back to a local account. If no target could be
      // tried, explain why here; a transport failure also takes priority over
      // the quota refusal on waking from a reset wait.
      // A target that is still available here but refused by the later quota
      // admission check keeps the host's error.
      if (
        accountId === undefined &&
        vaultMode &&
        vault &&
        (!resetWake || vaultUnreachable) &&
        (targets.length === 0 || refused.size > 0)
      ) {
        const routeCause = vaultUnreachable
          ? unreachableCause
          : refused.size > 0
            ? 'vault-refused'
            : quotaMinimumBlocked
              ? 'quota-minimum'
              : vaultModeNoRouteCause(vault)
        const cause =
          routeCause === 'vault-unreachable' ? unreachableCause : routeCause
        log?.warn(
          'vault mode: no vault account can serve; refusing the request',
          {
            cause,
          },
        )
        throw new OpenCode2AuthError({
          kind: 'no-account',
          providerID: OPENAI_PROVIDER_ID,
          sessionID: input.sessionID,
          requestKind: input.kind,
          message:
            cause === 'quota-minimum'
              ? OPENAI_QUOTA_MINIMUM_REFUSAL_MESSAGE
              : vaultModeRefusalText(cause, vault.name),
        })
      }
      input.signal?.throwIfAborted()
      if (accountId !== undefined) {
        if (ready) keepRequestHandoff(input, accountId, ready)
        const chosenId = accountId
        const heldReservation = reservation
        const nextPin = plannedPin
        const commit = () => {
          if (heldReservation) pins.finish(heldReservation, nextPin)
          // Only primary requests update the active account; auxiliary choices are
          // per request. One that lost the turn's login has cleared it, so the
          // next primary step asks routing itself.
          if (primary) {
            if (turn) {
              turn.choice = routingChoice
              // Keep the choice read before asking, not a change made during the wait.
              if (askedPlacement && question && routingChoice) {
                turn.placement =
                  placementKey === undefined
                    ? undefined
                    : { key: placementKey, modelId: question.modelId }
              }
            }
            sessionAccounts.record(input.sessionID, chosenId)
            deps.onRoute?.(input.sessionID, chosenId, mode)
          }
        }
        if (input.phase === 'retry') {
          keptChoices.set(receiptKey({ ...input, accountId }), {
            commit,
            drop: () => {
              if (heldReservation) pins.rollback(heldReservation)
            },
          })
          reservation = undefined
        } else commit()
        const info = log?.info
        creditsServing.served(
          routing,
          accountId,
          log && info
            ? { info: (message, data) => info.call(log, message, data) }
            : undefined,
        )
      }
      if (
        accountId === undefined &&
        input.phase === 'request' &&
        (resetWake ||
          (candidates.length > 0 &&
            candidates.every((candidate) => !candidate.admitted) &&
            candidates.some(
              (candidate) =>
                routing.killswitch.get(candidate.account.accountId) === false ||
                candidate.confirmedBlockers?.length,
            )))
      ) {
        const decision = decideOpenAiTerminal(
          { ...facts, now: at, clockNow: at, candidates },
          terminalFacts(setting, waitForReset),
        )
        const wire = buildOpenAiQuotaRefusal({
          decision,
          now: at,
          host: 'opencode2',
          requestThrow: true,
          maxSameAccountWait: setting,
        })
        if (wire.kind === 'http') {
          const body = JSON.parse(wire.body) as { error: { message: string } }
          throw new OpenCode2AuthError({
            kind: 'no-account',
            providerID: OPENAI_PROVIDER_ID,
            sessionID: input.sessionID,
            requestKind: input.kind,
            message: body.error.message,
          })
        }
      }
      // Nothing better explains the refusal: an account may only lack a quota
      // reading that could not be taken. The host's own answer to an earlier
      // send stands on a retry.
      if (accountId === undefined && input.phase === 'request') {
        const certificate =
          (vaultMode ? undefined : source.certificateFailure?.('check')) ??
          vault?.certificateFailure?.('check')
        if (certificate) throw certificate
      }
      log?.debug('pool account chosen', {
        kind: input.kind,
        accountId,
        mode,
        ...(input.rerouteFrom
          ? { rerouteFrom: input.rerouteFrom.accountId }
          : {}),
      })
      return accountId
    } finally {
      input.signal?.removeEventListener('abort', releaseReservation)
      releaseReservation()
    }
  }

  const accountHeaders = async (
    request: AccountRequest & { signal?: AbortSignal },
  ): Promise<AccountHeadersResult<OpenAIAttemptData>> => {
    const { accountId, signal } = request
    signal?.throwIfAborted()
    interrupted.delete(requestKey(request))
    const choiceKey = receiptKey(request)
    const authRetry = authRetries.get(choiceKey)
    authRetries.delete(choiceKey)
    const keptChoice = keptChoices.get(choiceKey)
    keptChoices.delete(choiceKey)
    const releaseChoice = () => keptChoice?.drop()
    if (keptChoice)
      signal?.addEventListener('abort', releaseChoice, { once: true })
    const commitChoice = () => {
      signal?.throwIfAborted()
      keptChoice?.commit()
    }
    try {
      // The list can lose trust after the account was chosen.
      await assertCatalogTrusted()
      // An account chosen a moment ago may have nothing to send with by now
      // (its token cleared or expired since, or the vault refusing this send).
      // The request is then refused here with the installer's own no-account
      // refusal, the one it raises when no account is chosen at all, so the
      // host stops before sending. It is never sent without a credential, nor
      // with the host's placeholder.
      const refuse = (message = NO_ACCOUNT_REFUSAL) =>
        new OpenCode2AuthError({
          kind: 'no-account',
          providerID: OPENAI_PROVIDER_ID,
          sessionID: request.sessionID,
          requestKind: request.kind,
          message,
        })
      const prepareFeedback = async (data: OpenAIAttemptData) => {
        if (!limits) return
        const ready =
          takeRequestHandoff(choiceKey) ?? (await limits.forRequest())
        signal?.throwIfAborted()
        if (data.kind === 'pool') {
          const currentRow = source
            .peek()
            .rows.find((candidate) => candidate.id === accountId)
          if (
            !currentRow ||
            currentRow.credentialEpoch !== data.credentialEpoch ||
            source.usableToken(currentRow) !== data.token
          )
            throw refuse()
        }
        const binding = limits
          .bindings()
          .find((candidate) => candidate.account.accountId === accountId)
        const dispatch = await ready?.beforeDispatch(
          binding,
          () => limits.ownershipBindings(),
          accountId,
        )
        signal?.throwIfAborted()
        const current = limits.accountKey(accountId)
        if (
          (dispatch && dispatch.status !== 'ready') ||
          (binding && (!current || !sameAccount(binding.account, current)))
        )
          throw refuse()
        const owner = limits.owner()
        const sample =
          binding &&
          !(
            request.kind === 'title' &&
            data.kind === 'vault' &&
            hasVaultRoutingAccessor()
          )
            ? {
                sessionId: request.sessionID,
                accountKey: binding.account,
                dispatchedAt: now(),
                ttlMs: ttlForModel(JSON.stringify({ model: request.modelID })),
              }
            : undefined
        if (sample) {
          currentDispatch.delete(sample.sessionId)
          currentDispatch.set(sample.sessionId, sample)
          if (currentDispatch.size > DEFAULT_MAX_RECORDS) {
            const oldest = currentDispatch.keys().next().value
            if (oldest !== undefined) currentDispatch.delete(oldest)
          }
        }
        feedback.set(data, {
          owner,
          probe: owner?.observe(binding),
          dispatch: sample,
          failed: false,
          completed: false,
        })
      }
      // In vault mode no pool row is sent with, so only the vault is asked.
      const authority = await vault?.authority()
      const inVault = authority !== undefined && authority !== 'local'
      signal?.throwIfAborted()
      if (authRetry) {
        const route = inVault
          ? vault?.routes().find(({ id }) => id === accountId)
          : undefined
        if (
          route?.kind !== 'oauth' ||
          authRetry.signal.aborted ||
          (route.credentialId !== undefined &&
            route.credentialId !== authRetry.receipt.credentialId) ||
          (route.identity !== undefined &&
            route.identity !== authRetry.receipt.accountIdentity)
        )
          throw refuse()
      }
      const row = inVault
        ? undefined
        : source.peek().rows.find((candidate) => candidate.id === accountId)
      if (!row && vault) {
        const key = receiptKey(request)
        const choice = authRetry ?? receipts.get(key)
        let unreachable = false
        const receipt =
          choice?.receipt ??
          (await vault.authorize(accountId, {
            signal,
            onUnreachable: () => {
              unreachable = true
            },
          }))
        signal?.throwIfAborted()
        receipts.delete(key)
        if (!receipt) {
          log?.warn(
            'the vault refused to serve an account; refusing the request',
            {
              accountId,
            },
          )
          throw refuse(
            unreachable
              ? vaultModeRefusalText(
                  authority === 'unreadable'
                    ? 'vault-enrollment-unreadable'
                    : 'vault-unreachable',
                  vault.name,
                )
              : undefined,
          )
        }
        // Routing chose one login. Another one that took its place since then
        // wasn't chosen and must not serve this request.
        if (
          choice?.routingChoice &&
          (choice.routingChoice.credentialId !== receipt.credentialId ||
            choice.routingChoice.accountIdentity !== receipt.accountIdentity)
        )
          throw refuse(vaultModeRefusalText('vault-refused', vault.name))
        const data: OpenAIAttemptData = {
          kind: 'vault',
          routeId: accountId,
          receipt,
          ...(choice?.freeQuota ? { freeQuota: true } : {}),
          ...(choice?.routingChoice
            ? { routingChoice: choice.routingChoice }
            : {}),
        }
        if (authRetry) retriedWithRotation.add(data)
        await prepareFeedback(data)
        commitChoice()
        return {
          headers: {
            ...CODEX_CLIENT_HEADERS,
            'session-id': request.sessionID,
            authorization: `Bearer ${receipt.accessToken}`,
            'chatgpt-account-id':
              receipt.accountIdentity ??
              identityOfToken(receipt.accessToken) ??
              null,
          },
          attempt: data,
        }
      }
      const token = row ? source.usableToken(row) : undefined
      if (!row || !token) {
        log?.warn('pool row holds no usable token; refusing the request', {
          accountId,
        })
        throw refuse()
      }
      // The row's seat identity; OpenAI's header takes its workspace id.
      const identity = row.identity ?? chatgptSeatOfToken(token)
      const data: OpenAIAttemptData = {
        kind: 'pool',
        token,
        credentialEpoch: row.credentialEpoch,
        ...(identity !== undefined ? { identity } : {}),
      }
      await prepareFeedback(data)
      commitChoice()
      return {
        headers: {
          ...CODEX_CLIENT_HEADERS,
          'session-id': request.sessionID,
          authorization: `Bearer ${token}`,
          'chatgpt-account-id': chatgptWorkspaceOf(identity) ?? null,
        },
        attempt: data,
      }
    } finally {
      if (keptChoice) signal?.removeEventListener('abort', releaseChoice)
      releaseChoice()
    }
  }

  const adapter: OpenCode2AuthAdapter<
    CodexQuotaReading,
    OpenAIAttemptData,
    ChooseAccountResult
  > = {
    providerID: OPENAI_PROVIDER_ID,
    async retrySameAccount(input) {
      input.signal?.throwIfAborted()
      if (input.limit?.reason === VAULT_HTTP_401) {
        const rotated = rotatedReceipts.get(input.limit)
        rotatedReceipts.delete(input.limit)
        if (!rotated || rotated.signal.aborted || input.continuation)
          return undefined
        authRetries.set(receiptKey(input), { ...rotated, marker: input.limit })
        return { accountId: input.accountId }
      }
      if (input.continuation !== 'interrupted-read') return undefined
      const previous = interrupted.get(requestKey(input))
      interrupted.delete(requestKey(input))
      if (
        !previous ||
        previous.accountId !== input.accountId ||
        previous.modelID !== input.modelID ||
        previous.agent !== input.agent ||
        input.limit
      )
        return undefined
      const vaultMode =
        vault !== undefined && (await vault.authority()) !== 'local'
      const storage = getResolvedSettingsView(
        await deps.storage(),
        deps.configPath,
      )
      if (!vaultMode && !(await source.current()).active) return undefined
      const at = now()
      const { targets } = currentTargets(storage, at, vaultMode)
      const target = targets.find(
        (candidate) => candidate.id === input.accountId,
      )
      if (!target) return undefined
      const routing = routingInput(targets, storage, at)
      const mode = storage?.routing?.mode ?? 'main-first'
      if (mode === 'sticky-balanced') {
        const pinned = routePinnedRow(
          routing,
          stickyOptions(targets, storage),
          input.accountId,
        )
        if (pinned.kind !== 'serve' && pinned.kind !== 'last-path')
          return undefined
      } else {
        const plan = planOrdered({
          ...routing,
          placement: orderedPlacement(mode),
          ...(vaultMode
            ? { mainId: vaultMainRouteId(vault?.routes() ?? []) }
            : {}),
        })
        if (plan.kind === 'block' || !plan.order.includes(input.accountId))
          return undefined
      }
      const data = previous.data
      if (target.row) {
        if (data?.kind !== 'pool') return undefined
        const token = source.usableToken(target.row)
        const identity =
          target.row.identity ?? (token && chatgptSeatOfToken(token))
        if (
          !token ||
          !data.identity ||
          !sameChatgptIdentity(identity || undefined, data.identity)
        )
          return undefined
      } else {
        if (data?.kind !== 'vault' || !vault) return undefined
        const receipt = await vault.authorize(input.accountId, {
          signal: input.signal,
        })
        input.signal?.throwIfAborted()
        if (
          !receipt ||
          receipt.credentialId !== data.credentialId ||
          receipt.accountIdentity !== data.accountIdentity ||
          (receipt.accountIdentity ?? identityOfToken(receipt.accessToken)) !==
            data.wireIdentity ||
          (target.identity !== undefined &&
            target.identity !== data.wireIdentity)
        )
          return undefined
        receipts.set(receiptKey(input), { routingChoice: data.routingChoice })
      }
      return { accountId: input.accountId }
    },
    dropSameAccountRetry(input) {
      if (input.continuation === 'interrupted-read')
        receipts.delete(receiptKey(input))
      if (input.limit?.reason !== VAULT_HTTP_401) return
      rotatedReceipts.delete(input.limit)
      const key = receiptKey(input)
      if (authRetries.get(key)?.marker === input.limit) authRetries.delete(key)
    },
    dropChoice(
      input: Parameters<NonNullable<OpenCode2AuthAdapter['dropChoice']>>[0] & {
        duringTransportSelection?: boolean
      },
    ) {
      const signal = input.rerouteFrom?.limit
      // When routing told a request to wait on its account, the installer
      // releases the old choice just before it checks whether that wait should
      // continue. Only a release outside transport selection ends the wait.
      if (signal && input.duringTransportSelection === false)
        routingHoldEnds.get(signal)?.('cancelled')
      const key = receiptKey(input)
      dropRequestHandoff(key)
      keptChoices.get(key)?.drop()
      keptChoices.delete(key)
      receipts.delete(key)
    },
    chooseAccount,
    accountHeaders,
    async answeredBy({ request, response, attempt, signal = request.signal }) {
      const data = attempt.data
      if (
        response.status !== 401 ||
        seen401s.has(attempt) ||
        attempt.transport !== 'http' ||
        data?.kind !== 'vault' ||
        request.headers.get('authorization') !==
          `Bearer ${data.receipt.accessToken}`
      )
        return undefined
      seen401s.add(attempt)
      terminal401s.add(attempt)
      if (
        !vault ||
        data.receipt.fromKeptReceipt ||
        retriedWithRotation.has(data) ||
        attemptsWithOutput.has(attempt) ||
        signal.aborted
      )
        return undefined
      const current = await vault.authorize(data.routeId, { signal })
      if (
        !signal.aborted &&
        decideScopedRetryAfter401('opencode2-http', data.receipt, current, log)
      ) {
        const marker: LimitSignal = { status: 401, reason: VAULT_HTTP_401 }
        rotatedReceipts.set(marker, {
          receipt: current,
          freeQuota: data.freeQuota === true,
          signal,
          routingChoice: data.routingChoice,
        })
        authMarkers.set(attempt, marker)
        terminal401s.delete(attempt)
      }
      return undefined
    },
    rewriteResponse({ attempt, response }) {
      if (!terminal401s.has(attempt)) return undefined
      void response.body?.cancel().catch(() => {})
      return Response.json(
        { error: { message: NO_ACCOUNT_REFUSAL } },
        { status: 401 },
      )
    },
    responseRetry: ({ attempt }) =>
      terminal401s.has(attempt) ? 'veto' : undefined,
    async rewriteRequest({ request, sessionID, kind, attempt }) {
      const url = deps.codexEndpoint
        ? codexRequestURL(request.url, deps.codexEndpoint())
        : request.url
      const routed = url === request.url ? request : new Request(url, request)
      const rewritten =
        (await rewriteCodexHttpRequest(
          routed,
          { sessionID, kind },
          effort,
          deps.responsesLite?.() ?? false,
          undefined,
          observeRequest(attempt),
        )) ?? routed
      recordAttemptSend(attempt)
      return rewritten
    },
    rewriteHandshakeURL: ({ url, attempt }) => {
      recordAttemptSend(attempt)
      return deps.codexEndpoint
        ? codexRequestURL(url, deps.codexEndpoint())
        : undefined
    },
    rewriteWebSocketFrame: ({ frame, sessionID, kind, attempt }) =>
      rewriteCodexFrame(
        frame,
        { sessionID, kind },
        effort,
        observeRequest(attempt, true),
      ),
    quotaFromHeaders: (headers, status, attempt) => {
      if (attempt.data?.kind === 'vault')
        vault?.reportUsage(
          attempt.data.routeId,
          { headers },
          attempt.data.receipt,
        )
      if (status >= 200 && status < 300) {
        answerHeaders.set(attempt, headers)
        if (attempt.data?.kind === 'vault' && hasVaultRoutingAccessor())
          routingResponses.set(attempt, { status, headers })
      }
      return quotaFromCodexHeaders(headers)
    },
    async limitFromResponse({ status, headers, body, attempt }) {
      if (status < 400) return undefined
      if (status === 401 && attempt.data?.kind === 'vault')
        return authMarkers.get(attempt)
      const receivedAt =
        attempt.data?.kind === 'vault' &&
        hasVaultRoutingAccessor() &&
        (status === 429 || status === 403)
          ? now()
          : undefined
      const text = await body().catch(() => '')
      const encryptedRefusal =
        status === 400 && text.includes(INVALID_ENCRYPTED_CONTENT)
      const parsed = parseJson(text)
      if (encryptedRefusal) warnEncryptedRefusal(attempt, 'http', parsed)
      const at = now()
      const signal = parseRateLimitSignal(
        {
          ...(isRecord(parsed) ? parsed : {}),
          status,
        },
        receivedAt ?? at,
        headers,
      )
      const fromVault = attempt.data?.kind === 'vault'
      const refusal = {
        status,
        headers,
        body: parsed,
        limit: signal,
        quota: quotaMapFor(attempt.accountId, fromVault),
        now: receivedAt ?? at,
      }
      let feedback: VaultRoutingFeedback | undefined
      if (attempt.data?.kind === 'vault' && hasVaultRoutingAccessor()) {
        feedback = reportVaultRouting(attempt.sessionID, attempt.data.receipt, {
          ...routingMetadata(attempt),
          ...refusal,
          backoff: true,
        })
        // The HTTP refusal was handled here; attempt-end must not report it again.
        routingLimitsHandled ??= new WeakSet()
        routingLimitsHandled.add(attempt)
      }
      // Give the OpenCode retry hook a signal for this account's 403 so it can
      // hold the account without treating the response as exhausted quota.
      const classified =
        feedback?.kind === 'backoff' && status === 403
          ? { window: 'http_403' }
          : signal
      if (!classified) return undefined
      const limit = toLimit(
        classified,
        receivedAt ?? at,
        status,
        windowsFromQuotaMap(refusal.quota),
      )
      const after = retryAfterMs(headers)
      const result = {
        ...limit,
        ...(after === undefined || limit.retryAfterMs !== undefined
          ? {}
          : {
              retryAfterMs: after,
              resetAt: at + after,
              resetSource: 'retry-after' as const,
            }),
        ...(limitProved(feedback, () => provedResponseLimit(refusal))
          ? { exhausted: true }
          : {}),
      }
      if (feedback) keepFeedback(result, feedback, attempt)
      return result
    },
    inspectEvent: ({ data, transport, attempt }) => {
      const event = parseCodexStreamEvent(data)
      const type = isRecord(event) ? event.type : undefined
      const completed = type === 'response.completed'
      const failed = type === 'response.failed' || type === 'error'
      const incomplete = type === 'response.incomplete'
      if (failed && isRecord(event) && data.includes(INVALID_ENCRYPTED_CONTENT))
        warnEncryptedRefusal(
          attempt,
          transport,
          type === 'response.failed' ? event.response : event,
        )
      if (completed || failed || incomplete)
        attemptsWithTerminalFrame.add(attempt)
      let billingDone = false
      const state = attempt.data && feedback.get(attempt.data)
      if (state && failed) state.failed = true
      if (isRecord(event) && event.type === 'response.completed') {
        if (state) state.completed = true
        if (
          !transformationLogs?.has(attempt) &&
          logInputTransformations(
            event.response,
            transport === 'ws' ? 'websocket' : 'http',
            'opencode2',
            { warm: false, chained: sentRequests.get(attempt)?.chained },
          )
        ) {
          transformationLogs ??= new WeakSet()
          transformationLogs.add(attempt)
        }
      }
      if (
        attempt.data?.kind === 'vault' &&
        type === 'codex.rate_limits' &&
        data.includes('codex.rate_limits')
      ) {
        vault?.reportUsage(
          attempt.data.routeId,
          { frame: event },
          attempt.data.receipt,
        )
      }
      if (attempt.data?.kind === 'vault' && hasVaultRoutingAccessor()) {
        const record = billing.get(attempt)
        if (record) {
          record.event(event)
          billingDone = transport === 'ws' && (failed || incomplete)
          if (transport === 'http' && (completed || incomplete)) {
            const status = routingResponses.get(attempt)?.status
            if (status !== undefined) {
              // The model call is complete even if the host keeps reading to
              // return the connection to its HTTP pool. Do not end the stream.
              billing.delete(attempt)
              record.end(false, true, status)
            }
          }
        }
        if (
          vaultRoutingStreamMayFail(data) ||
          (transport === 'ws' && data.includes('"response.completed"'))
        ) {
          if (vaultRoutingStreamFailed(event)) routingFailures.add(attempt)
          // WebSocket completions have no HTTP header hook to report their outcome.
          if (
            transport === 'ws' &&
            isRecord(event) &&
            event.type === 'response.completed'
          )
            reportVaultRouting(attempt.sessionID, attempt.data.receipt, {
              ...routingMetadata(attempt),
              status: 200,
              headers: new Headers(),
              failed: routingFailures.has(attempt),
            })
        }
      }
      const observedAt = now()
      // Only a classified limit needs an account's cached quota. Both
      // classifiers can handle the same refusal, so share the reading.
      let reading: QuotaReading | null = null
      const readQuota = () => {
        if (reading === null)
          reading = quotaFor(attempt.accountId, attempt.data?.kind === 'vault')
        return reading
      }
      let verdict = inspectParsedCodexEvent(event, observedAt, readQuota)
      const routed = attempt.data?.kind === 'vault' && hasVaultRoutingAccessor()
      if (isRecord(event) && (routed || verdict?.limit)) {
        let headers: Headers | undefined
        const readHeaders = () =>
          (headers ??= codexFrameHeaders(answerHeaders.get(attempt), event))
        const limit = routedFrameLimit(
          event,
          observedAt,
          readQuota,
          readHeaders,
        )
        if (limit) {
          const refusal = {
            status: limit.status ?? 429,
            headers: readHeaders(),
            body: event,
            limit: { window: limit.reason, resetAt: limit.resetAt },
            quota: quotaMapFor(
              attempt.accountId,
              attempt.data?.kind === 'vault',
            ),
            now: observedAt,
          }
          let feedback: VaultRoutingFeedback | undefined
          if (
            routed &&
            attempt.data?.kind === 'vault' &&
            !routingLimitsHandled?.has(attempt)
          ) {
            feedback = reportVaultRouting(
              attempt.sessionID,
              attempt.data.receipt,
              { ...routingMetadata(attempt), ...refusal, backoff: true },
            )
            routingLimitsHandled ??= new WeakSet()
            routingLimitsHandled.add(attempt)
          }
          // Without Thalamus, `inspectParsedCodexEvent` decides what counts as
          // a limit, and only its proof is added here.
          const signal = {
            ...((!routed && verdict?.limit) || limit),
            ...(limitProved(feedback, () => provedResponseLimit(refusal))
              ? { exhausted: true }
              : {}),
          }
          if (feedback) keepFeedback(signal, feedback, attempt)
          verdict = {
            ...verdict,
            ...(routed ? { outputStarted: false } : {}),
            limit: signal,
          }
        }
      }
      if (verdict?.outputStarted) attemptsWithOutput.add(attempt)
      // Leave HTTP attempt cleanup to the body reader, independent of billing.
      // A WebSocket has no body end, so its completion is explicit.
      if (billingDone || (transport === 'ws' && completed))
        verdict = { ...verdict, done: true }
      // An HTTP body can still fail after the final frame. Block continuation
      // explicitly once output has started, without vetoing pre-output refusals.
      if (
        attemptsWithOutput.has(attempt) &&
        attemptsWithTerminalFrame.has(attempt)
      )
        verdict = { ...verdict, hostRetry: 'veto' }
      return verdict
    },
    limitFromError(error: HostError, attempt) {
      if (error.status === 401 && attempt.data?.kind === 'vault')
        return undefined
      const parsed = parseJson(error.message)
      const at = now()
      const quota = quotaMapFor(
        attempt.accountId,
        attempt.data?.kind === 'vault',
      )
      const reading = windowsFromQuotaMap(quota)
      const routed = attempt.data?.kind === 'vault' && hasVaultRoutingAccessor()
      const named =
        limitOfEvent(
          {
            ...(isRecord(parsed) ? parsed : {}),
            ...(error.status !== undefined ? { status: error.status } : {}),
          },
          at,
          reading,
        ) ??
        (error.message.includes('usage_limit_reached')
          ? toLimit(
              { window: 'usage_limit_reached' },
              at,
              error.status,
              reading,
            )
          : undefined) ??
        (routed && (error.status === 403 || error.status === 429)
          ? toLimit(
              { window: error.status === 403 ? 'http_403' : RATE_LIMIT_WINDOW },
              at,
              error.status,
            )
          : undefined)
      if (!named) return undefined
      const refusal = {
        body: parsed,
        limit: { window: named.reason, resetAt: named.resetAt },
        quota,
        now: at,
      }
      let feedback: VaultRoutingFeedback | undefined
      if (
        attempt.data?.kind === 'vault' &&
        routed &&
        (error.status === 429 || error.status === 403) &&
        !routingLimitsHandled?.has(attempt) &&
        !routingLimitBodies?.has(attempt)
      ) {
        // A refusal reported only as a host error may arrive after the attempt-end hook.
        feedback = reportVaultRouting(attempt.sessionID, attempt.data.receipt, {
          ...routingMetadata(attempt),
          ...refusal,
          status: error.status,
          headers: new Headers(),
          backoff: true,
        })
        routingLimitsHandled ??= new WeakSet()
        routingLimitsHandled.add(attempt)
      }
      const proof = () => {
        if (error.status === 429)
          return provedResponseLimit({
            ...refusal,
            status: 429,
            headers: new Headers(),
          })
        // A stream that failed after its answer began carries no error status.
        // The attempt's end reports such a limit only for a confirmed window.
        return (error.status === undefined || error.status === 200) &&
          named.windows.some((window) => window.confirmed)
          ? provedLimit(refusal.limit, {
              ...refusal,
              headers: answerHeaders.get(attempt),
            })
          : undefined
      }
      const limit = limitProved(feedback, proof)
        ? { ...named, exhausted: true }
        : named
      if (feedback) keepFeedback(limit, feedback, attempt)
      if (routed) {
        routingLimitBodies ??= new WeakMap()
        routingLimitBodies.set(attempt, parsed)
      }
      return limit
    },
    async onAttemptEnd(attempt, outcome) {
      authMarkers.delete(attempt)
      const record =
        attempt.data?.kind === 'vault' && hasVaultRoutingAccessor()
          ? billing.get(attempt)
          : undefined
      if (record) {
        billing.delete(attempt)
        record.end(
          outcome.outputStarted,
          !outcome.error,
          outcome.status,
          outcome.error?.reason === 'cancelled',
        )
      }
      const data = attempt.data
      const state = data && feedback.get(data)
      if (state) {
        const clean =
          !outcome.error &&
          !outcome.limit &&
          !state.failed &&
          (attempt.transport === 'ws'
            ? state.completed
            : outcome.status !== undefined &&
              outcome.status >= 200 &&
              outcome.status < 300)
        if (clean && state.dispatch && limits) {
          const current = currentDispatch.get(state.dispatch.sessionId)
          recordSessionCompletion(
            limits.activity,
            state.dispatch,
            current === state.dispatch
              ? limits.accountKey(attempt.accountId)
              : undefined,
            attempt.transport === 'ws'
              ? { kind: 'ws', event: 'response.completed', aborted: false }
              : {
                  kind: 'http',
                  completed: true,
                  failed: false,
                  aborted: false,
                },
          )
        }
        state.owner?.afterProbe(
          state.probe,
          clean,
          Boolean(outcome.limit && outcome.limit.reason !== VAULT_HTTP_401),
        )
      }
      if (
        data &&
        outcome.outputStarted &&
        outcome.error?.reason === 'failed' &&
        !attemptsWithTerminalFrame.has(attempt)
      ) {
        interrupted.set(requestKey(attempt), {
          accountId: attempt.accountId,
          modelID: attempt.modelID,
          agent: attempt.agent,
          sessionID: attempt.sessionID,
          data:
            data.kind === 'pool'
              ? { kind: 'pool', identity: data.identity }
              : {
                  kind: 'vault',
                  credentialId: data.receipt.credentialId,
                  accountIdentity: data.receipt.accountIdentity,
                  routingChoice: data.routingChoice,
                  wireIdentity:
                    data.receipt.accountIdentity ??
                    identityOfToken(data.receipt.accessToken),
                },
        })
        if (interrupted.size > DEFAULT_MAX_RECORDS) {
          const oldest = interrupted.keys().next().value
          if (oldest !== undefined) interrupted.delete(oldest)
        }
      }
      const response =
        data?.kind === 'vault' && hasVaultRoutingAccessor()
          ? routingResponses.get(attempt)
          : undefined
      routingResponses.delete(attempt)
      if (
        data?.kind === 'vault' &&
        hasVaultRoutingAccessor() &&
        outcome.limit &&
        outcome.limit.reason !== VAULT_HTTP_401 &&
        routingLimitBodies?.has(attempt) &&
        !routingLimitsHandled?.has(attempt)
      ) {
        const metadata = routingMetadata(attempt)
        routingLimitsHandled ??= new WeakSet()
        routingLimitsHandled.add(attempt)
        const limit = outcome.limit as OpenAILimitSignal
        const body = routingLimitBodies?.get(attempt)
        const quota = vault
          ?.routes()
          .find((route) => route.id === attempt.accountId)?.quota
        if (limit.windows?.some((window) => window.confirmed)) {
          const exhausted = reportVaultRoutingLimit(
            attempt.sessionID,
            data.receipt,
            {
              window: limit.reason,
              resetAt: limit.resetAt,
            },
            {
              ...metadata,
              body,
              headers: response?.headers,
              quota,
              now: limit.observedAt,
            },
          )
          if (exhausted)
            keepFeedback(
              limit,
              {
                kind: 'exhausted',
                exhausted,
                requestId: metadata.requestId,
              },
              attempt,
            )
        }
        if (
          !routingFeedback.has(limit) &&
          (limit.status === 429 || limit.status === 403) &&
          isRecord(body) &&
          vaultRoutingStreamFailed(body)
        ) {
          const headers = codexFrameHeaders(response?.headers, body)
          const feedback = reportVaultRouting(attempt.sessionID, data.receipt, {
            ...metadata,
            status: limit.status,
            headers,
            limit: { window: limit.reason, resetAt: limit.resetAt },
            body,
            quota,
            now: limit.observedAt,
            backoff: true,
          })
          if (feedback) keepFeedback(limit, feedback, attempt)
        }
      }
      routingLimitBodies?.delete(attempt)
      // HTTP success is reported only after the body ends without an error or cancellation.
      if (
        data?.kind === 'vault' &&
        response &&
        !outcome.error &&
        !outcome.limit
      )
        reportVaultRouting(attempt.sessionID, data.receipt, {
          ...response,
          ...routingMetadata(attempt),
          failed: routingFailures.has(attempt),
        })
      if (data?.kind !== 'vault' || !terminal401s.has(attempt)) return
      // When this receipt was the last good token kept while the vault was
      // unreachable, the vault consumer drops it instead of reporting the 401.
      await vault?.reportFailure(data.receipt, 401)
    },
  }

  const recordQuota = (
    accountId: string,
    reading: CodexQuotaReading,
    handle: Attempt<OpenAIAttemptData>,
  ) => {
    const data = handle.data
    if (data?.kind === 'vault') {
      // A vault account's quota lives in the vault roster, kept only while
      // the account still signs in as the one this send was served for.
      void vault?.recordSnapshot(
        accountId,
        reading.snapshot,
        reading.complete,
        data.receipt,
      )
      return
    }
    if (data?.kind !== 'pool') return
    // A reading that arrives after the row's credential was replaced
    // describes the credential the send went out with, not the row's.
    const row = source
      .peek()
      .rows.find((candidate) => candidate.id === accountId)
    if (row?.credentialEpoch !== data.credentialEpoch) {
      log?.debug('quota reading dropped: the row holds another credential', {
        accountId,
      })
      return
    }
    // The pool drops a reading whose token is not the row's own any more.
    source.recordSnapshot(
      accountId,
      reading.snapshot,
      data.token,
      reading.complete,
    )
  }

  const markLimited = (
    accountId: string,
    limit: LimitSignal,
    handle: Attempt<OpenAIAttemptData>,
  ) => {
    if (
      routingFeedback.get(limit)?.kind === 'backoff' ||
      (limit.status === 403 && limit.reason === 'http_403')
    )
      return
    const at = now()
    const fromVault = handle.data?.kind === 'vault'
    if (limits) {
      const state = handle.data && feedback.get(handle.data)
      const owner = state?.owner ?? limits.owner()
      if (!owner) return
      const evidenceAt = startedAt.get(handle)
      if (
        !state?.probe ||
        owner.registry !== state.probe.registry ||
        evidenceAt === undefined
      ) {
        owner.dropSignal()
        return
      }
      const signal = limit as Partial<OpenAILimitSignal>
      const { command, provenance } = openAiRateLimitCommand({
        binding: state.probe.binding,
        baseRevision: state.probe.baseRevision,
        producerId,
        operationId: randomUUID(),
        parsed: {
          window: limit.reason,
          resetAt:
            signal.resetAt ??
            (limit.retryAfterMs !== undefined
              ? at + limit.retryAfterMs
              : undefined),
          windowMinutes: signal.windowMinutes,
        },
        reading: quotaFor(accountId, fromVault),
        now: at,
        observedAt: signal.observedAt ?? at,
        evidenceAt,
        resetSource: signal.resetSource,
      })
      owner.enqueue(command, provenance)
      return
    }
    // Without registry ownership neither custody mode stores fallback marks.
  }

  return {
    adapter,
    beginTurn(sessionId) {
      clearTurn(sessionId)
      routingTurns.delete(sessionId)
      if (hasVaultRoutingAccessor()) newRoutingTurn(sessionId)
      unplacedTurns.delete(sessionId)
      unplacedTurns.add(sessionId)
      if (unplacedTurns.size > DEFAULT_MAX_RECORDS) {
        const oldest = unplacedTurns.values().next().value
        if (oldest !== undefined) unplacedTurns.delete(oldest)
      }
    },
    interruptSession(sessionId) {
      stopLimitWaits(sessionId, 'cancelled')
    },
    dispose: () => {
      for (const waits of activeWaits.values())
        for (const end of waits) end('abandoned')
      for (const sessionId of limitWaits.keys())
        stopLimitWaits(sessionId, 'abandoned')
      unplacedTurns.clear()
      routingTurns.clear()
      heldTurns.clear()
      waitCounts.clear()
      pendingWaits.clear()
      // The installer skips dropChoice and dropSameAccountRetry on shutdown.
      // Release the reserved choices and credential receipts here instead.
      for (const choice of keptChoices.values()) choice.drop()
      keptChoices.clear()
      for (const key of requestHandoffs.keys()) dropRequestHandoff(key)
      receipts.clear()
      rotatedReceipts = new WeakMap()
      authRetries.clear()
      interrupted.clear()
      billingCounts.clear()
      billingChains.clear()
    },
    attach(installation) {
      installation.on('quota', (event) =>
        recordQuota(event.accountId, event.quota, event.handle),
      )
      // The installer waits for this listener before it asks the host to
      // retry, so the mark is in place when `chooseAccount` runs again.
      installation.on('limit', (event) => {
        if (event.limit.reason === VAULT_HTTP_401) return
        markLimited(event.accountId, event.limit, event.handle)
        log?.debug('pool row refused the request', {
          accountId: event.accountId,
          via: event.via,
          reason: event.limit.reason,
          outputStarted: event.outputStarted,
        })
      })
    },
    forgetSession(sessionId) {
      billingChains.forget(sessionId)
      unplacedTurns.delete(sessionId)
      routingTurns.delete(sessionId)
      clearTurn(sessionId)
      for (const [key, entry] of requestHandoffs) {
        if (entry.sessionID === sessionId) dropRequestHandoff(key)
      }
      currentDispatch.delete(sessionId)
      limits?.forget(sessionId)
      for (const [key, attempt] of interrupted) {
        if (attempt.sessionID === sessionId) interrupted.delete(key)
      }
      pins.forget(sessionId)
      sessionAccounts.forget(sessionId)
      forgetSessionSends(sessionAccounts, sessionId)
      effort.forget(sessionId)
    },
    activeAccount: (sessionId) => sessionAccounts.activeAccount(sessionId),
  }
}
