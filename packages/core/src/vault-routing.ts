import type { QuotaReceipt } from '@cortexkit/common-auth/claustrum'
import { isQuotaMap } from '@cortexkit/common-auth/quota'
import {
  type AskRoutingInput,
  askRouting,
  askRoutingUntilCapacity,
  type RoutingCandidate,
  type RoutingRefusal,
  type RoutingSelection,
  reportRouting,
} from '@cortexkit/common-auth/routing-accessor'
import type { AccountStorage } from './accounts'
import {
  providerLimitDuration,
  providerResetAt,
  rateLimitWindowName,
} from './limit-windows'
import { windowsFromQuotaMap } from './pool-quota'
import {
  FIRST_QUOTA_READING_WAIT_MS,
  type PoolRoutingInput,
  planOrdered,
  poolKillswitchVerdicts,
} from './pool-routing'
import { type RoutingWaitInput, routingHoldWaitMaxS } from './routing-wait'
import { isRecord } from './util/record'

export interface VaultRoutingRequest {
  modelId: string
  kind: string
  retry?: boolean
  step?: AskRoutingInput['step']
}

interface VaultRoutingRoute {
  id: string
  identity?: string
  credentialId?: string
}

type VaultRoutingCandidate = RoutingCandidate & { id: string }

type VaultRoutingExhausted = Extract<
  NonNullable<AskRoutingInput['exhausted']>,
  { limitWindow: 'five_hour' | 'seven_day' }
>

export type VaultRoutingFeedback =
  | { kind: 'exhausted'; exhausted: VaultRoutingExhausted; requestId?: string }
  | {
      kind: 'backoff'
      retryAtMs: number
      credentialId: string
      accountIdentity?: string
      requestId?: string
    }

// Hosts match error text to decide retries; never include routing's details.
export const VAULT_ROUTING_REFUSAL_MESSAGE =
  'Thalamus routing declined this request, so it was not sent.'

/** Only short selection refusals may be retried, before a first placement. */
export function vaultRoutingPlacementRetryMs(
  answer: RoutingRefusal | { holdMs: number },
): number | undefined {
  if (!('refused' in answer)) return undefined
  const { code, retryAfterSecs } = answer.refused
  if (
    code === 'account_selection_refused' &&
    typeof retryAfterSecs === 'number' &&
    retryAfterSecs > 0 &&
    retryAfterSecs <= 5
  )
    return retryAfterSecs * 1000
  return undefined
}

/** The process-global routing accessor can change after plugin load; check it each time. */
export function hasVaultRoutingAccessor(): boolean {
  try {
    return (
      typeof Reflect.get(globalThis, Symbol.for('cortexkit.routing')) ===
      'function'
    )
  } catch {
    return false
  }
}

export const ROUTING_WAIT_MESSAGES = {
  account_limit: 'Waiting for the account limit to reset',
  account_free: 'Waiting for an account to come free',
  quota_reading: 'Checking account quota',
} as const

/** Routing reports are advisory and must not delay a request when reporting is unavailable or slow. */
export function startVaultRoutingWait(input: {
  sessionId: string | undefined
  reason: keyof typeof ROUTING_WAIT_MESSAGES
  now: number
  nextMs?: number
  /** Planned duration bound used only for the short-wait filter, not a wake time. */
  boundMs?: number
  attempt?: number
}): ((outcome: 'resumed' | 'cancelled' | 'abandoned') => void) | undefined {
  const boundMs =
    input.nextMs === undefined ? (input.boundMs ?? 0) : input.nextMs - input.now
  if (!input.sessionId || !hasVaultRoutingAccessor() || boundMs < 2_000)
    return undefined
  const report = {
    sessionId: input.sessionId,
    kind: 'wait' as const,
    waitId: crypto.randomUUID(),
    reason: input.reason,
    ...(input.nextMs === undefined ? {} : { nextMs: input.nextMs }),
    ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    message: ROUTING_WAIT_MESSAGES[input.reason],
  }
  reportRouting({ ...report, phase: 'start' })
  let ended = false
  return (outcome) => {
    if (ended) return
    ended = true
    reportRouting({ ...report, phase: 'end', outcome })
  }
}

type CapacityOptions = Parameters<typeof askRoutingUntilCapacity>[1]
/** How a host shows and bounds one wait for routing to have an account. */
export type CapacityWaitOptions = Pick<CapacityOptions, 'now'> & {
  sleep: NonNullable<CapacityOptions['sleep']>
}

/**
 * Once routing has said it is still selecting an account for this ask, the
 * plugin must not send on its own pick for the same ask. So a missing answer
 * after such a wait becomes a refusal here, while a missing answer from the
 * start (routing that isn't answering at all) stays undefined and keeps the
 * caller's own fallback.
 */
async function askUntilCapacity<Candidate extends RoutingCandidate>(
  ask: AskRoutingInput<Candidate, true>,
  options: CapacityWaitOptions & {
    currentCandidates?: () => Promise<readonly Candidate[]>
  },
): Promise<RoutingSelection<Candidate> | RoutingRefusal | undefined> {
  // The helper tells only its sleep why it waits; that is the one place a
  // selection wait shows.
  let selectionWaited = false
  const answer = await askRoutingUntilCapacity<Candidate>(ask, {
    ...options,
    sleep: (ms, signal, details) => {
      if (details.reason === 'selection') selectionWaited = true
      return options.sleep(ms, signal, details)
    },
  })
  if (answer === undefined && selectionWaited)
    return { refused: { code: 'account_selection_refused' } } as const
  return answer
}

/**
 * The person's own minimum per vault account, as routing questions apply it.
 * A missing or expired reading does not establish that the minimum was reached.
 */
export function vaultRoutingFloors(
  routes: readonly { id: string; quota?: unknown }[],
  settings: AccountStorage | null,
  now: number,
): Map<string, boolean> {
  return poolKillswitchVerdicts(
    routes,
    settings && {
      ...settings,
      quota: { ...settings.quota, failClosedOnUnknownQuota: false },
    },
    now,
  )
}

/**
 * What a selection by routing says about the requests sent on it. The mark
 * belongs to that one selection: a new one without it is not paid.
 */
export interface VaultRoutingPaid {
  /** Routing chose the account for its bought credit. */
  paidCredits?: true
}

/** The vault's accounts now, and which of them the person's own minimum allows. */
export interface VaultRoutingOffer {
  routes: readonly VaultRoutingRoute[]
  routing: Pick<PoolRoutingInput, 'killswitch' | 'now'>
}

/**
 * Asks routing which vault account serves. Every question offers each account
 * the vault serves and the person's own minimum allows. The plugin's own limit
 * marks never filter: routing knows the limits, and it may be about to reopen
 * an account that is used up.
 *
 * Returns the id of the account to use, a refusal, or, after a limit, a hold on the same
 * account. Undefined means routing gave no answer.
 */
export async function chooseVaultRouting(
  input: VaultRoutingOffer & {
    vaultMode: boolean
    fresh: boolean
    sessionId: string | undefined
    request: VaultRoutingRequest | undefined
    requestId?: string
    /** A question after an account reached a confirmed limit. */
    continuation?: {
      previousId: string
      exhausted: VaultRoutingExhausted
      after?: string
    }
    /**
     * Read before each repeated question after a limit, because an account's
     * credential or the person's minimum can change during a long wait.
     */
    currentOffer?: () => Promise<VaultRoutingOffer>
    wait?: RoutingWaitInput
    warmAccountId?: string
    signal?: AbortSignal
    /**
     * Ask until routing has capacity. The caller supplies the sleep, so it can
     * show and report each wait.
     */
    capacityWait?: CapacityWaitOptions
    /**
     * Set only when the run holds no account yet. Routing then answers "no
     * account can be selected right now" with a refusal instead of silence, and
     * the capacity helper waits and asks again. Used only with `capacityWait`
     * on a placement ask; a continue ask always comes from a run that holds an
     * account.
     */
    waitsForSelection?: boolean
  },
): Promise<
  | ({ id: string } & VaultRoutingPaid)
  | RoutingRefusal
  | ({ holdMs: number } & VaultRoutingPaid)
  | undefined
> {
  const { request, sessionId, continuation, currentOffer } = input
  if (
    !input.vaultMode ||
    !hasVaultRoutingAccessor() ||
    !sessionId ||
    !request?.modelId ||
    (!continuation && (!input.fresh || request.retry))
  )
    return undefined
  const offered = ({ routes, routing }: VaultRoutingOffer) =>
    routes.flatMap((route) =>
      route.identity &&
      route.credentialId &&
      // Routing must be able to name the exhausted account, to hold on it or
      // to reopen it, although its used-up reading is below any minimum.
      (route.id === continuation?.previousId ||
        routing.killswitch.get(route.id) !== false)
        ? [
            {
              accountId: route.identity,
              credentialId: route.credentialId,
              id: route.id,
            },
          ]
        : [],
    )
  const candidates = offered(input)
  if (
    continuation &&
    !candidates.some((candidate) => candidate.id === continuation.previousId)
  ) {
    const { accountId, credentialId } = continuation.exhausted
    candidates.push({ accountId, credentialId, id: continuation.previousId })
  }
  if (candidates.length === 0) return undefined
  // The prompt cache keeps ageing while routing makes the request wait.
  const holdCap = (now: number) =>
    routingHoldWaitMaxS({ ...input.wait, sessionId, now })
  const { capacityWait } = input
  const ask = {
    sessionId,
    provider: 'openai',
    modelId: request.modelId,
    candidates,
    warmCredentialId: input.routes.find(
      (route) => route.id === input.warmAccountId,
    )?.credentialId,
    refusals: true as const,
    holdWaitMaxS: holdCap(input.routing.now),
    signal: input.signal,
    requestId: input.requestId ?? crypto.randomUUID(),
    // Every host copies the selection's mark to its billing reports.
    paidCredits: true,
  }
  const question: AskRoutingInput<VaultRoutingCandidate, true> = continuation
    ? {
        ...ask,
        mode: 'continue' as const,
        exhausted: continuation.exhausted,
        after: continuation.after,
      }
    : {
        ...ask,
        ...(request.step ? { step: request.step } : {}),
        ...(input.waitsForSelection && capacityWait
          ? { waitsForSelection: true }
          : {}),
      }
  const answer = capacityWait
    ? await askUntilCapacity<VaultRoutingCandidate>(question, {
        ...capacityWait,
        ...(continuation && currentOffer
          ? { currentCandidates: async () => offered(await currentOffer()) }
          : {}),
      })
    : await askRouting<VaultRoutingCandidate, true>(question)
  if (!answer || 'refused' in answer) return answer
  const paid: VaultRoutingPaid = answer.paidCredits ? { paidCredits: true } : {}
  // A hold is advice for the exhausted account only.
  if (!answer.hold || answer.candidate.id !== continuation?.previousId)
    return { id: answer.candidate.id, ...paid }
  const holdMs = answer.hold.retry_after_ms
  const cap = holdCap(capacityWait?.now?.() ?? input.routing.now)
  // A shorter wait would resend to an account routing still considers exhausted.
  if (!cap || holdMs > cap * 1000)
    return { refused: { code: 'account_selection_refused' } }
  return { holdMs, ...paid }
}

const ROUTED_READING_RETRY_MS = 1_000

/**
 * Routing names a used-up account only after a reading that reopened it, but
 * that reading can reach this process a moment later. The old reading at 100%
 * would then hold the pick below the person's own minimum, or bill it to
 * prepaid credits. Below the minimum, asks for readings for a few seconds until
 * one clears it; a reading's time can't tell old from new, because the refusal's
 * own reading may be stored after the pick. For an account on credits one more
 * reading is enough, since credits don't stop it. The caller must read the
 * account again afterwards and still refuse it below the minimum. Rejects when
 * `signal` aborts.
 */
export async function settleRoutedReading(input: {
  /** The picked account as the vault lists it now. */
  route: () => { id: string; quota?: unknown } | undefined
  settings: () => Promise<AccountStorage | null>
  /**
   * Settles once the reading of the reply that reported the limit is stored.
   * Stored after this wait, it would block an account that looked fine.
   */
  readingStored?: Promise<void>
  requestReading: PoolRoutingInput['requestPull']
  now: () => number
  signal?: AbortSignal
  waitMs?: number
  /** Reports the wait; the returned function ends that report. */
  startWait?: () => ((resumed: boolean) => void) | undefined
}): Promise<void> {
  const { signal, waitMs = FIRST_QUOTA_READING_WAIT_MS } = input
  let asked = false
  const outdated = async () => {
    const settings = await input.settings()
    const route = input.route()
    if (!route) return undefined
    const quota = isQuotaMap(route.quota) ? route.quota : undefined
    const now = input.now()
    const killswitch = vaultRoutingFloors([route], settings, now)
    if (killswitch.get(route.id) === false) return route.id
    if (asked) return undefined
    const plan = planOrdered({
      rows: [{ id: route.id, kind: 'oauth', ...(quota ? { quota } : {}) }],
      now,
      killswitch,
      rateLimitMarks: new Map(),
      refreshBackoff: new Map(),
      requestPull: () => {},
      placement: 'roster',
      mainId: null,
    })
    const tier = plan.kind === 'send' ? plan.tiers[route.id] : undefined
    return tier === 'credits' || tier === 'last-path' ? route.id : undefined
  }
  let id: string | undefined
  let end: ReturnType<NonNullable<typeof input.startWait>>
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), waitMs)
  const stop = signal
    ? AbortSignal.any([signal, deadline.signal])
    : deadline.signal
  try {
    await settledOrAborted(input.readingStored, stop)
    id = await outdated()
    if (id !== undefined && !stop.aborted) end = input.startWait?.()
    while (id !== undefined && !stop.aborted) {
      await settledOrAborted(input.requestReading(id), stop)
      asked = true
      id = await outdated()
      if (id === undefined || stop.aborted) break
      // The vault's own watch can also deliver the reading during this pause.
      await pause(ROUTED_READING_RETRY_MS, stop)
      id = await outdated()
    }
  } finally {
    clearTimeout(timer)
    end?.(id === undefined && !signal?.aborted)
  }
  signal?.throwIfAborted()
}

function settledOrAborted(work: unknown, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
    void Promise.resolve(work).then(done, done)
  })
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  })
}

const RATE_LIMIT_HEADERS = [
  'x-codex-primary-used-percent',
  'x-codex-primary-window-minutes',
  'x-codex-primary-reset-at',
  'x-codex-secondary-used-percent',
  'x-codex-secondary-window-minutes',
  'x-codex-secondary-reset-at',
  'retry-after',
  'retry-after-ms',
] as const

export interface VaultRoutingResponse {
  status: number
  headers: Headers
  limit?: { window: string; resetAt?: number }
  body?: unknown
  quota?: unknown
  failed?: boolean
  now?: number
  backoff?: boolean
  requestId?: string
  startedAtMs?: number
}

const USAGE_LIMIT_CODES = new Set([
  'usage_limit_reached',
  'insufficient_quota',
  'quota_exceeded',
])

function resetFromRetryAfter(
  headers: Headers,
  now: number,
): number | undefined {
  const milliseconds = headers.get('retry-after-ms')
  if (
    milliseconds?.trim() &&
    Number.isFinite(Number(milliseconds)) &&
    Number(milliseconds) >= 0
  )
    return now + Number(milliseconds)
  const value = headers.get('retry-after')
  if (!value?.trim()) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000
  const date = Date.parse(value)
  return Number.isFinite(date) ? date : undefined
}

/** What a refusal carries besides the limit it names. */
type LimitEvidence = Pick<VaultRoutingResponse, 'body' | 'quota' | 'now'> & {
  headers?: Headers
}

/** A 5-hour or weekly limit the provider confirmed as used up. */
export interface ProvedLimit {
  window: '5h' | '7d'
  resetsAt?: number
}

/**
 * The 5-hour or weekly limit a named usage limit proves. An HTTP status, an
 * error text or a limit whose window stays unknown proves nothing.
 */
export function provedLimit(
  limit: { window: string; resetAt?: number },
  options: LimitEvidence = {},
): ProvedLimit | undefined {
  if (
    !USAGE_LIMIT_CODES.has(limit.window) &&
    !['primary', 'secondary', '5h', '7d'].includes(limit.window)
  )
    return undefined
  const body = isRecord(options.body) ? options.body : undefined
  const response = isRecord(body?.response) ? body.response : body
  const detail = isRecord(response?.error) ? response.error : response
  const failed = isRecord(response?.failed) ? response.failed : undefined
  const named =
    typeof failed?.rate_limit_reached_type === 'string'
      ? failed.rate_limit_reached_type
      : typeof detail?.rate_limit_reached_type === 'string'
        ? detail.rate_limit_reached_type
        : typeof detail?.window === 'string'
          ? detail.window
          : limit.window
  const now = options.now ?? Date.now()
  const duration = providerLimitDuration(
    detail,
    failed,
    options.headers,
    now,
    named,
  )
  const slot = named === 'primary' || named === 'secondary' ? named : undefined
  const window = duration
    ? rateLimitWindowName(duration.windowMinutes)
    : slot
      ? rateLimitWindowName(
          Number(
            options.headers?.get(`x-codex-${slot}-window-minutes`) ??
              windowsFromQuotaMap(options.quota)?.[slot]?.windowMinutes,
          ),
        )
      : named
  if (window !== '5h' && window !== '7d') return undefined
  let reset = duration?.resetAt
  if (!duration) {
    reset =
      (limit.resetAt !== undefined &&
      Number.isFinite(limit.resetAt) &&
      limit.resetAt > 0
        ? limit.resetAt
        : providerResetAt(
            detail?.resets_at ?? failed?.resets_at,
            detail?.resets_in_seconds ?? failed?.resets_in_seconds,
            now,
          )) ??
      (slot
        ? providerResetAt(
            Number(options.headers?.get(`x-codex-${slot}-reset-at`)),
            undefined,
            now,
          )
        : undefined)
  }
  const resetsAt =
    reset ??
    (options.headers ? resetFromRetryAfter(options.headers, now) : undefined)
  return { window, ...(resetsAt !== undefined ? { resetsAt } : {}) }
}

/** The usage limit a refusal names, by its own code or by the quota slot of a failed frame. */
function namedUsageLimit(
  response: Pick<VaultRoutingResponse, 'body' | 'limit'>,
): string | undefined {
  const envelope = isRecord(response.body) ? response.body : undefined
  const body = isRecord(envelope?.response) ? envelope.response : envelope
  const detail = isRecord(body?.error) ? body.error : body
  const usage = [response.limit?.window, detail?.code, detail?.type].find(
    (value): value is string =>
      typeof value === 'string' && USAGE_LIMIT_CODES.has(value),
  )
  return (
    usage ??
    (envelope?.type === 'response.failed' &&
    isRecord(body?.failed) &&
    typeof body.failed.rate_limit_reached_type === 'string'
      ? body.failed.rate_limit_reached_type
      : undefined)
  )
}

/** The limit a provider response proves. Only a 429 can prove one. */
export function provedResponseLimit(
  response: Pick<
    VaultRoutingResponse,
    'status' | 'headers' | 'limit' | 'body' | 'quota' | 'now'
  >,
): ProvedLimit | undefined {
  const window = response.status === 429 ? namedUsageLimit(response) : undefined
  return window === undefined
    ? undefined
    : provedLimit({ window, resetAt: response.limit?.resetAt }, response)
}

/** Report only classified account exhaustion, never an HTTP status or error text alone. */
export function reportVaultRoutingLimit(
  sessionId: string | undefined,
  receipt: QuotaReceipt | undefined,
  limit: { window: string; resetAt?: number },
  options: LimitEvidence &
    Pick<VaultRoutingResponse, 'requestId' | 'startedAtMs'> = {},
): VaultRoutingExhausted | undefined {
  if (!hasVaultRoutingAccessor() || !sessionId || !receipt?.accountIdentity)
    return undefined
  const now = options.now ?? Date.now()
  const proved = provedLimit(limit, { ...options, now })
  if (!proved) return undefined
  const { window, resetsAt } = proved
  reportRouting({
    sessionId,
    accountId: receipt.accountIdentity,
    credentialId: receipt.credentialId,
    outcome: 'exhausted',
    window,
    requestId: options.requestId,
    startedAtMs: options.startedAtMs,
    observedAtMs: now,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  })
  return {
    accountId: receipt.accountIdentity,
    credentialId: receipt.credentialId,
    limitWindow: window === '5h' ? 'five_hour' : 'seven_day',
    observedAtMs: now,
    ...(options.startedAtMs !== undefined
      ? { startedAtMs: options.startedAtMs }
      : {}),
    ...(resetsAt !== undefined ? { resetsAtMs: resetsAt } : {}),
  }
}

/** Classify a provider response without forwarding its body or error message. */
export function reportVaultRouting(
  sessionId: string | undefined,
  receipt: QuotaReceipt | undefined,
  response: VaultRoutingResponse,
): VaultRoutingFeedback | undefined {
  if (!sessionId || !receipt || response.failed || !hasVaultRoutingAccessor())
    return
  const { status, headers, requestId, startedAtMs } = response
  const identity = receipt.accountIdentity
    ? {
        sessionId,
        accountId: receipt.accountIdentity,
        credentialId: receipt.credentialId,
        requestId,
        startedAtMs,
      }
    : undefined
  if (status === 429 || status === 403) {
    const envelope = isRecord(response.body) ? response.body : undefined
    const body = isRecord(envelope?.response) ? envelope.response : envelope
    const detail = isRecord(body?.error) ? body.error : body
    const code = typeof detail?.code === 'string' ? detail.code : undefined
    const type =
      typeof detail?.type === 'string' &&
      !['error', 'response.failed'].includes(detail.type)
        ? detail.type
        : undefined
    const provedWindow = status === 429 ? namedUsageLimit(response) : undefined
    if (provedWindow) {
      const exhausted = reportVaultRoutingLimit(
        sessionId,
        receipt,
        { window: provedWindow, resetAt: response.limit?.resetAt },
        {
          headers,
          quota: response.quota,
          now: response.now,
          body: envelope,
          requestId,
          startedAtMs,
        },
      )
      if (exhausted)
        return {
          kind: 'exhausted',
          exhausted,
          ...(requestId !== undefined && { requestId }),
        }
    }
    if (response.backoff) {
      const now = response.now ?? Date.now()
      const retryAtMs = Math.ceil(
        resetFromRetryAfter(headers, now) ??
          response.limit?.resetAt ??
          providerResetAt(detail?.resets_at, detail?.resets_in_seconds, now) ??
          now + 5_000,
      )
      if (identity)
        reportRouting({
          ...identity,
          kind: 'transient_backoff',
          retryAtMs,
          providerCode: code || type || `http_${status}`,
        })
      return {
        kind: 'backoff',
        retryAtMs,
        credentialId: receipt.credentialId,
        ...(requestId !== undefined && { requestId }),
        ...(receipt.accountIdentity !== undefined
          ? { accountIdentity: receipt.accountIdentity }
          : {}),
      }
    }
    return
  }
  if (!identity || status < 200 || status >= 300) return
  const rateHeaders: Record<string, string> = {}
  for (const name of RATE_LIMIT_HEADERS) {
    const value = headers.get(name)
    if (value !== null) rateHeaders[name] = value
  }
  reportRouting({
    ...identity,
    outcome: 'served',
    headers: rateHeaders,
  })
}

export function vaultRoutingStreamFailed(event: unknown): boolean {
  return (
    isRecord(event) &&
    (event.type === 'error' ||
      event.type === 'response.failed' ||
      (isRecord(event.response) && event.response.status === 'failed'))
  )
}

/** Most SSE lines are token deltas; parse only possible failures. */
export function vaultRoutingStreamMayFail(data: string): boolean {
  return (
    data.includes('"response.failed"') ||
    data.includes('"type":"error"') ||
    (data.includes('"error"') && /"type"\s*:\s*"error"/.test(data)) ||
    (data.includes('"failed"') && /"status"\s*:\s*"failed"/.test(data))
  )
}
