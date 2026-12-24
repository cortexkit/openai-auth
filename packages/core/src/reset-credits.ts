import {
  type AccountPaths,
  type AccountStorage,
  isSafeResetAccountKey,
  type loadAccounts,
  type mutateAccounts,
  type OAuthQuotaSnapshot,
  type ResetAccountState,
  type ResetInFlight,
} from './accounts.ts'
import { certificateErrorOf } from './certificates.ts'
import { chatgptWorkspaceOf, sameChatgptIdentity } from './oauth.ts'

const RESET_CREDITS_PATH = '/backend-api/wham/rate-limit-reset-credits'
const RESET_CREDITS_URL = `https://chatgpt.com${RESET_CREDITS_PATH}`
const CONSUME_RESET_CREDIT_PATH = `${RESET_CREDITS_PATH}/consume`
const CONSUME_RESET_CREDIT_URL = `https://chatgpt.com${CONSUME_RESET_CREDIT_PATH}`

const RESET_IN_FLIGHT_TTL_MS = 5 * 60_000
// This timeout must remain below the in-flight TTL so an uncertain request is
// persisted long enough for every immediate retry to reuse its identity.
const RESET_CONSUME_TIMEOUT_MS = 60_000
// The list GET is a read-only lookup upstream of the mutating call, so it gets
// a tighter bound; a hung inventory fetch must not stall redemption indefinitely.
const RESET_LIST_TIMEOUT_MS = 15_000
const RESET_COOLDOWN_MS = 60_000

export interface ResetCredit {
  id: string
  status: string
  grantedAt?: string
  expiresAt: string
  resetType?: string
  isSupportedByPlan: boolean
}

export interface ResetCreditList {
  credits: ResetCredit[]
  availableCount?: number
}

export type ResetConsumeKind =
  | 'reset'
  | 'already_redeemed'
  | 'nothing_to_reset'
  | 'no_credit'
  | 'http_error'
  | 'ambiguous'

export interface ResetConsumeOutcome {
  kind: ResetConsumeKind
  raw: unknown
  status?: number
}

export type ResetPrecondition =
  | { ok: true }
  | {
      ok: false
      reason: 'not exhausted'
    }

export interface ResetStateDeps {
  configPath: string
  /**
   * Kept as its own field rather than folded into an `AccountPaths` so the
   * caller supplies the same two values the rest of its context already
   * carries, and the store calls below compose the pair where they need it.
   */
  statePath: string
  mutateAccountsFn: typeof mutateAccounts
  loadAccountsFn: typeof loadAccounts
  now: () => number
  randomUUID: () => string
}

/** The config/state pair these deps describe, in the shape the store takes. */
function storePaths(deps: ResetStateDeps): AccountPaths {
  return { configPath: deps.configPath, statePath: deps.statePath }
}

export interface ResetResolvedTarget {
  accountKey: string
  label: string
  accessToken: string
  chatgptAccountId?: string
}

export interface RunResetCreditDeps extends ResetStateDeps {
  fetchImpl: typeof fetch
  resolveTarget(accountKey: string): Promise<ResetResolvedTarget>
  fetchUsage(target: ResetResolvedTarget): Promise<OAuthQuotaSnapshot>
  hasActiveRateLimitMark(accountKey: string): boolean
}

export interface RunResetCreditInput {
  accountKey: string
  expectedChatgptAccountId: string
  retry: boolean
}

export type ResetRedemptionErrorKind =
  | 'invalid_account_key'
  | 'identity_mismatch'
  | 'pair_identity_mismatch'
  | 'cooldown_active'
  | 'expired_unreconciled'
  | 'retry_without_inflight'
  | 'not_exhausted'
  | 'no_eligible_credit'

export class ResetRedemptionError extends Error {
  readonly kind: ResetRedemptionErrorKind
  readonly cooldownUntil?: number

  constructor(
    kind: ResetRedemptionErrorKind,
    message: string,
    cooldownUntil?: number,
  ) {
    super(message)
    this.name = 'ResetRedemptionError'
    this.kind = kind
    this.cooldownUntil = cooldownUntil
  }
}

export interface ResetLocalAmbiguousOutcome {
  kind: 'ambiguous_local'
  raw: { reason: 'corrupt_in_flight' }
}

export type ResetRedemptionOutcome =
  ResetConsumeOutcome | ResetLocalAmbiguousOutcome

export type ResetSelectedCredit = ResetCredit | { id: string }

export interface RunResetCreditResult {
  target: ResetResolvedTarget
  selectedCredit: ResetSelectedCredit | undefined
  beforeState: ResetAccountState | undefined
  outcome: ResetRedemptionOutcome
  retrySafety: string
  /**
   * True when the server refused the consume outright and the saved pair
   * records that refusal once this answer is written, so five minutes after
   * the redemption started a new spend may replace it. Absent for a refusal
   * the saved pair does not record: one written after another send of the
   * same pair got an unknown outcome (`SavedResetPair.unknownAnswers`), or
   * one whose state write failed. Such a pair still blocks a new spend.
   */
  refused?: boolean
  finalizeStateWriteFailed?: boolean
}

/**
 * A saved redemption as this module reads and writes it: the pair the server
 * dedupes on, plus what decides who may send it and when it may be dropped.
 */
export interface SavedResetPair extends ResetInFlight {
  /**
   * The ChatGPT account the pair was minted under. Only that account may send
   * it. Absent on a pair saved before this was recorded; such a pair is sent
   * once under the row's current account and bound to it from then on.
   */
  chatgptAccountId?: string
  /**
   * The status of the definite refusal (`isDefiniteRefusal`) the server gave
   * the latest send of this pair. Any other answer removes it. Once the pair
   * is past its five-minute window, a refused pair no longer blocks a new
   * spend: the server answers a replay of a pair it consumed with
   * `already_redeemed`, not a refusal, and the new spend still has to find
   * the account exhausted, which it would not be had the pair reset it.
   *
   * Not recorded for a send that ran alongside one whose outcome is unknown
   * (see `unknownAnswers`): that other send may have gone through.
   */
  rejectedStatus?: number
  /**
   * How many sends of this pair got an answer that settles nothing (neither
   * a terminal answer nor a definite refusal). Each such answer clears
   * `rejectedStatus`. A refusal is recorded only when this count is still
   * what it was when its send read the pair: a different count means another
   * send of the same pair got an unknown outcome in the meantime, and the
   * pair must keep locking Spend whichever answer is written last.
   */
  unknownAnswers?: number
}

interface ResetClaim {
  inFlight: SavedResetPair
  selectedCredit: ResetSelectedCredit
}

type ResetStateDecision =
  | {
      kind: 'fresh'
      beforeState: ResetAccountState | undefined
    }
  | {
      kind: 'claim'
      beforeState: ResetAccountState | undefined
      claim: ResetClaim
    }
  | {
      kind: 'expired_unreconciled'
      beforeState: ResetAccountState | undefined
      claim: ResetClaim
    }
  | {
      kind: 'cooldown'
      beforeState: ResetAccountState | undefined
      cooldownUntil: number
    }
  | {
      kind: 'corrupt'
      beforeState: ResetAccountState | undefined
    }

export type ResetCreditErrorKind = 'http_error' | 'invalid_response'

export class ResetCreditError extends Error {
  readonly kind: ResetCreditErrorKind
  readonly status?: number

  constructor(kind: ResetCreditErrorKind, message: string, status?: number) {
    super(message)
    this.name = 'ResetCreditError'
    this.kind = kind
    this.status = status
  }
}

function whamHeaders(
  token: string,
  targetPath: string,
  accountId?: string,
): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    // The header takes the workspace id, even when the caller holds a seat.
    ...(accountId
      ? { 'chatgpt-account-id': chatgptWorkspaceOf(accountId) }
      : {}),
    'oai-client-platform': 'web',
    'oai-client-version': '0',
    'x-openai-target-path': targetPath,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneResetState(
  state: ResetAccountState | undefined,
): ResetAccountState | undefined {
  if (!state) return undefined
  return {
    ...(state.inFlight ? { inFlight: { ...state.inFlight } } : {}),
    ...(state.lastOutcome ? { lastOutcome: { ...state.lastOutcome } } : {}),
    ...(state.cooldownUntil !== undefined
      ? { cooldownUntil: state.cooldownUntil }
      : {}),
  }
}

function validInFlight(value: unknown): SavedResetPair | undefined {
  if (
    !isRecord(value) ||
    typeof value.redeemRequestId !== 'string' ||
    value.redeemRequestId.length === 0 ||
    typeof value.creditId !== 'string' ||
    value.creditId.length === 0 ||
    typeof value.startedAt !== 'number' ||
    !Number.isFinite(value.startedAt) ||
    // An unreadable account is not the same as none: none lets the pair be
    // sent once under the current account, so a damaged one is incomplete.
    (value.chatgptAccountId !== undefined &&
      (typeof value.chatgptAccountId !== 'string' ||
        value.chatgptAccountId.length === 0))
  ) {
    return undefined
  }
  return {
    redeemRequestId: value.redeemRequestId,
    creditId: value.creditId,
    startedAt: value.startedAt,
    ...(typeof value.chatgptAccountId === 'string'
      ? { chatgptAccountId: value.chatgptAccountId }
      : {}),
    ...(isDefiniteRefusal(value.rejectedStatus)
      ? { rejectedStatus: value.rejectedStatus }
      : {}),
    ...(typeof value.unknownAnswers === 'number' &&
    Number.isSafeInteger(value.unknownAnswers) &&
    value.unknownAnswers > 0
      ? { unknownAnswers: value.unknownAnswers }
      : {}),
  }
}

/**
 * A consume status that says the server refused the request outright: a 4xx
 * other than the ones that mean "not now" (408 timeout, 409 conflict, 425
 * too early, 429 rate limited), after which the request may still go through.
 */
function isDefiniteRefusal(status: unknown): status is number {
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 409 &&
    status !== 425 &&
    status !== 429
  )
}

/** Whether the server refused this consume outright (`isDefiniteRefusal`). */
function isRefusedConsume(outcome: ResetConsumeOutcome): boolean {
  return outcome.kind === 'http_error' && isDefiniteRefusal(outcome.status)
}

/**
 * Whether a new spend under `chatgptAccountId` may replace `pair`, which is
 * past its five-minute window: when the pair belongs to another account (it
 * can never be sent from this row as it is signed in now), or when the server
 * refused its latest send (see `SavedResetPair.rejectedStatus`). Any other
 * expired pair has an unknown outcome and only Retry may settle it.
 */
function mayReplaceExpiredPair(
  pair: SavedResetPair,
  chatgptAccountId: string | undefined,
): boolean {
  return (
    (pair.chatgptAccountId !== undefined &&
      !sameChatgptIdentity(pair.chatgptAccountId, chatgptAccountId)) ||
    pair.rejectedStatus !== undefined
  )
}

/**
 * Refuses to send `pair` under `chatgptAccountId` when it was minted under
 * another ChatGPT account. A pair with no recorded account passes.
 */
function assertPairBelongsTo(
  pair: SavedResetPair,
  chatgptAccountId: string | undefined,
): void {
  if (
    pair.chatgptAccountId !== undefined &&
    !sameChatgptIdentity(pair.chatgptAccountId, chatgptAccountId)
  ) {
    throw new ResetRedemptionError(
      'pair_identity_mismatch',
      'the saved reset redemption was started under a different ChatGPT account',
    )
  }
}

function hasInFlightField(state: ResetAccountState | undefined): boolean {
  return Boolean(state && Object.hasOwn(state, 'inFlight'))
}

function isYoungerThanInFlightTtl(inFlight: ResetInFlight, now: number) {
  return now - inFlight.startedAt < RESET_IN_FLIGHT_TTL_MS
}

function resetStateForAccount(
  current: AccountStorage,
  accountKey: string,
): ResetAccountState | undefined {
  if (!isSafeResetAccountKey(accountKey)) return undefined
  return current.reset?.[accountKey]
}

function resetStateMap(current: AccountStorage) {
  if (!current.reset) {
    current.reset = Object.create(null) as NonNullable<AccountStorage['reset']>
  }
  return current.reset
}

function resolveCorruptState(
  current: AccountStorage,
  accountKey: string,
  now: number,
): void {
  if (!isSafeResetAccountKey(accountKey)) return
  const reset = resetStateMap(current)
  const state = reset[accountKey] ?? {}
  const previousOutcome = state.lastOutcome
  delete state.inFlight
  state.lastOutcome = {
    code: 'ambiguous_local',
    at: now,
    ...(previousOutcome
      ? {
          previousOutcome: {
            code: previousOutcome.code,
            at: previousOutcome.at,
          },
        }
      : {}),
  }
  reset[accountKey] = state
}

function inspectResetState(
  state: ResetAccountState | undefined,
  now: number,
): ResetStateDecision {
  const beforeState = cloneResetState(state)
  const inFlight = validInFlight(state?.inFlight)
  if (hasInFlightField(state) && !inFlight) {
    return { kind: 'corrupt', beforeState }
  }
  if (state?.cooldownUntil !== undefined && state.cooldownUntil > now) {
    return {
      kind: 'cooldown',
      beforeState,
      cooldownUntil: state.cooldownUntil,
    }
  }
  if (inFlight && isYoungerThanInFlightTtl(inFlight, now)) {
    return {
      kind: 'claim',
      beforeState,
      claim: {
        inFlight,
        selectedCredit: { id: inFlight.creditId },
      },
    }
  }
  if (inFlight) {
    return {
      kind: 'expired_unreconciled',
      beforeState,
      claim: {
        inFlight,
        selectedCredit: { id: inFlight.creditId },
      },
    }
  }
  return { kind: 'fresh', beforeState }
}

async function inspectResetAttempt(
  deps: ResetStateDeps,
  accountKey: string,
): Promise<ResetStateDecision> {
  if (!isSafeResetAccountKey(accountKey)) {
    return { kind: 'fresh', beforeState: undefined }
  }
  const current = await deps.loadAccountsFn(storePaths(deps))
  return inspectResetState(
    current ? resetStateForAccount(current, accountKey) : undefined,
    deps.now(),
  )
}

async function resolveCorruptResetAttempt(
  deps: ResetStateDeps,
  accountKey: string,
): Promise<ResetStateDecision> {
  let decision: ResetStateDecision | undefined
  await deps.mutateAccountsFn((current) => {
    const now = deps.now()
    const state = resetStateForAccount(current, accountKey)
    decision = inspectResetState(state, now)
    if (decision.kind === 'corrupt') {
      resolveCorruptState(current, accountKey, now)
    }
    return current
  }, storePaths(deps))
  if (!decision) throw new Error('corrupt reset state mutation did not run')
  return decision
}

/**
 * Claims a credit for a new redemption on `accountKey` in one locked write,
 * or returns the saved pair a new spend must replay or may not replace. A new
 * pair records `chatgptAccountId`, the account it is minted under.
 */
export async function claimResetAttempt(
  deps: ResetStateDeps,
  accountKey: string,
  credits: readonly ResetCredit[],
  chatgptAccountId?: string,
): Promise<ResetStateDecision> {
  if (!isSafeResetAccountKey(accountKey)) {
    return { kind: 'fresh', beforeState: undefined }
  }
  let decision: ResetStateDecision | undefined
  await deps.mutateAccountsFn((current) => {
    const now = deps.now()
    const state = resetStateForAccount(current, accountKey)
    const beforeState = cloneResetState(state)
    const inFlight = validInFlight(state?.inFlight)
    if (hasInFlightField(state) && !inFlight) {
      resolveCorruptState(current, accountKey, now)
      decision = { kind: 'corrupt', beforeState }
      return current
    }
    if (state?.cooldownUntil !== undefined && state.cooldownUntil > now) {
      decision = {
        kind: 'cooldown',
        beforeState,
        cooldownUntil: state.cooldownUntil,
      }
      return current
    }
    if (inFlight && isYoungerThanInFlightTtl(inFlight, now)) {
      decision = {
        kind: 'claim',
        beforeState,
        claim: {
          inFlight,
          selectedCredit: { id: inFlight.creditId },
        },
      }
      return current
    }
    if (inFlight && !mayReplaceExpiredPair(inFlight, chatgptAccountId)) {
      decision = {
        kind: 'expired_unreconciled',
        beforeState,
        claim: {
          inFlight,
          selectedCredit: { id: inFlight.creditId },
        },
      }
      return current
    }

    const selectedCredit = selectCreditToSpend(credits)
    if (!selectedCredit) {
      decision = { kind: 'fresh', beforeState }
      return current
    }
    const claimedInFlight: SavedResetPair = {
      redeemRequestId: deps.randomUUID(),
      creditId: selectedCredit.id,
      startedAt: now,
      ...(chatgptAccountId === undefined ? {} : { chatgptAccountId }),
    }
    const reset = resetStateMap(current)
    reset[accountKey] = {
      ...state,
      inFlight: claimedInFlight,
    }
    decision = {
      kind: 'claim',
      beforeState,
      claim: { inFlight: claimedInFlight, selectedCredit },
    }
    return current
  }, storePaths(deps))
  if (!decision) throw new Error('reset claim mutation did not run')
  return decision
}

/**
 * Records the server's answer to one send of `completing`, sent under
 * `sentAs`. A terminal answer clears the pair. Any other answer keeps it,
 * binding a pair saved without an account to `sentAs` and noting whether the
 * server refused it outright (`SavedResetPair.rejectedStatus`).
 *
 * Resolves to the saved pair as it stands once the answer is written, or
 * undefined when no pair matching `completing` is saved any more (a terminal
 * answer cleared it, or another attempt settled or replaced it). Another
 * send of the same pair may have changed the saved pair since `completing`
 * was read, so this, not `outcome`, says what a new spend may do.
 */
export async function finalizeResetAttempt(
  deps: ResetStateDeps,
  accountKey: string,
  completing: SavedResetPair,
  outcome: ResetConsumeOutcome,
  sentAs?: string,
): Promise<SavedResetPair | undefined> {
  if (!isSafeResetAccountKey(accountKey)) return undefined
  if (!isTerminalConsumeKind(outcome.kind)) {
    return recordUnreconciledAnswer(
      deps,
      accountKey,
      completing,
      outcome,
      sentAs,
    )
  }
  await deps.mutateAccountsFn((current) => {
    const state = resetStateForAccount(current, accountKey)
    const persisted = validInFlight(state?.inFlight)
    if (
      !state ||
      !persisted ||
      persisted.redeemRequestId !== completing.redeemRequestId ||
      persisted.creditId !== completing.creditId
    ) {
      return current
    }
    const now = deps.now()
    delete state.inFlight
    state.lastOutcome = { code: outcome.kind, at: now }
    if (outcome.kind === 'reset' || outcome.kind === 'already_redeemed') {
      state.cooldownUntil = now + RESET_COOLDOWN_MS
    } else {
      delete state.cooldownUntil
    }
    return current
  }, storePaths(deps))
  return undefined
}

/** The pair saved in `state`, when it is the same pair as `completing`. */
function savedPairMatching(
  state: ResetAccountState | undefined,
  completing: SavedResetPair,
): SavedResetPair | undefined {
  const persisted = validInFlight(state?.inFlight)
  return persisted &&
    persisted.redeemRequestId === completing.redeemRequestId &&
    persisted.creditId === completing.creditId
    ? persisted
    : undefined
}

/**
 * Drops a pair this attempt saved and then never sent, so it isn't taken for a
 * redemption with an unknown outcome. A pair that any other attempt has
 * recorded an answer for is kept.
 */
async function dropUnsentPair(
  deps: ResetStateDeps,
  accountKey: string,
  unsent: SavedResetPair,
): Promise<void> {
  await deps.mutateAccountsFn((current) => {
    const state = resetStateForAccount(current, accountKey)
    const persisted = savedPairMatching(state, unsent)
    if (
      state &&
      persisted &&
      persisted.unknownAnswers === undefined &&
      persisted.rejectedStatus === undefined
    )
      delete state.inFlight
    return current
  }, storePaths(deps))
}

async function recordUnreconciledAnswer(
  deps: ResetStateDeps,
  accountKey: string,
  completing: SavedResetPair,
  outcome: ResetConsumeOutcome,
  sentAs: string | undefined,
): Promise<SavedResetPair | undefined> {
  const refusal = isRefusedConsume(outcome) ? outcome.status : undefined
  const bind = completing.chatgptAccountId === undefined && sentAs !== undefined
  // A repeated refusal changes nothing, so it is not written; the saved pair
  // is only read, without the lock, to report what it allows now (another
  // send's unknown outcome may have withdrawn the refusal since). An unknown
  // outcome is always written: `completing` is the pair as read before the
  // send, and another send of it may have recorded a refusal since.
  if (!bind && refusal !== undefined && refusal === completing.rejectedStatus) {
    const current = await deps.loadAccountsFn(storePaths(deps))
    return savedPairMatching(
      current ? resetStateForAccount(current, accountKey) : undefined,
      completing,
    )
  }
  let saved: SavedResetPair | undefined
  await deps.mutateAccountsFn((current) => {
    saved = undefined
    const state = resetStateForAccount(current, accountKey)
    const persisted = savedPairMatching(state, completing)
    if (!state || !persisted) return current
    const next: SavedResetPair = { ...persisted }
    if (next.chatgptAccountId === undefined && sentAs !== undefined) {
      next.chatgptAccountId = sentAs
    }
    if (refusal === undefined) {
      delete next.rejectedStatus
      next.unknownAnswers = (persisted.unknownAnswers ?? 0) + 1
    } else if (
      (persisted.unknownAnswers ?? 0) === (completing.unknownAnswers ?? 0)
    ) {
      next.rejectedStatus = refusal
    }
    state.inFlight = next
    saved = next
    return current
  }, storePaths(deps))
  return saved
}

export function resetWindowIsExhausted(
  window: { usedPercent: number; resetsAt?: string } | undefined,
  now: number,
): boolean {
  if (!window || window.usedPercent < 100) return false
  if (!window.resetsAt) return true
  const resetsAt = Date.parse(window.resetsAt)
  return !Number.isFinite(resetsAt) || resetsAt > now
}

export function evaluateResetPrecondition(
  quota: OAuthQuotaSnapshot,
  hasActiveRateLimitMark: boolean,
  now: number,
): ResetPrecondition {
  const exhausted =
    hasActiveRateLimitMark ||
    resetWindowIsExhausted(quota.primary, now) ||
    resetWindowIsExhausted(quota.secondary, now)
  if (!exhausted) return { ok: false, reason: 'not exhausted' }
  return { ok: true }
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined | null {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  return typeof value === 'string' ? value : null
}

function parseCredit(value: unknown): ResetCredit | undefined {
  if (!isRecord(value)) return undefined

  const grantedAt = optionalString(value, 'granted_at')
  const resetType = optionalString(value, 'reset_type')
  if (
    typeof value.id !== 'string' ||
    typeof value.status !== 'string' ||
    typeof value.expires_at !== 'string' ||
    Number.isNaN(Date.parse(value.expires_at)) ||
    typeof value.is_supported_by_plan !== 'boolean' ||
    grantedAt === null ||
    resetType === null
  ) {
    return undefined
  }

  return {
    id: value.id,
    status: value.status,
    ...(grantedAt === undefined ? {} : { grantedAt }),
    expiresAt: value.expires_at,
    ...(resetType === undefined ? {} : { resetType }),
    isSupportedByPlan: value.is_supported_by_plan,
  }
}

export async function listResetCredits(
  fetchImpl: typeof fetch,
  token: string,
  accountId?: string,
): Promise<ResetCreditList> {
  let response: Response
  try {
    response = await fetchImpl(RESET_CREDITS_URL, {
      method: 'GET',
      headers: whamHeaders(token, RESET_CREDITS_PATH, accountId),
      signal: AbortSignal.timeout(RESET_LIST_TIMEOUT_MS),
    })
  } catch (error) {
    throw (
      certificateErrorOf(error) ??
      new ResetCreditError('http_error', 'reset credit list request failed')
    )
  }

  if (!response.ok) {
    throw new ResetCreditError(
      'http_error',
      `reset credit list request failed: ${response.status}`,
      response.status,
    )
  }

  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    throw new ResetCreditError(
      'invalid_response',
      'reset credit list response was not valid JSON',
      response.status,
    )
  }

  if (!isRecord(raw)) {
    throw new ResetCreditError(
      'invalid_response',
      'reset credit list response was not an object',
      response.status,
    )
  }

  const wireCredits = Array.isArray(raw.credits) ? raw.credits : []

  return {
    credits: wireCredits.flatMap((value) => {
      const parsed = parseCredit(value)
      return parsed === undefined ? [] : [parsed]
    }),
    availableCount:
      typeof raw.available_count === 'number' &&
      Number.isFinite(raw.available_count)
        ? raw.available_count
        : undefined,
  }
}

export function selectCreditToSpend(
  credits: readonly ResetCredit[],
): ResetCredit | undefined {
  return [...credits]
    .filter(isResetCreditEligible)
    .sort(
      (left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt),
    )[0]
}

export function isResetCreditEligible(credit: ResetCredit): boolean {
  return (
    credit.status === 'available' &&
    credit.isSupportedByPlan &&
    credit.resetType === 'codex_rate_limits'
  )
}

export function countEligibleResetCredits(
  credits: readonly ResetCredit[],
): number {
  return credits.filter(isResetCreditEligible).length
}

function isTerminalConsumeKind(value: unknown): value is ResetConsumeKind {
  return (
    value === 'reset' ||
    value === 'already_redeemed' ||
    value === 'nothing_to_reset' ||
    value === 'no_credit'
  )
}

/**
 * Sends one redemption. A failed send is `ambiguous`, since the server may have
 * acted on it. A certificate failure is thrown instead: the connection was
 * refused before the request was written, so the server never saw it.
 */
export async function consumeResetCredit(
  fetchImpl: typeof fetch,
  token: string,
  accountId: string | undefined,
  creditId: string,
  redeemRequestId: string,
): Promise<ResetConsumeOutcome> {
  let response: Response
  try {
    response = await fetchImpl(CONSUME_RESET_CREDIT_URL, {
      method: 'POST',
      headers: {
        ...whamHeaders(token, CONSUME_RESET_CREDIT_PATH, accountId),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        redeem_request_id: redeemRequestId,
        credit_id: creditId,
      }),
      signal: AbortSignal.timeout(RESET_CONSUME_TIMEOUT_MS),
    })
  } catch (error) {
    const certificate = certificateErrorOf(error)
    if (certificate) throw certificate
    return { kind: 'ambiguous', raw: error }
  }

  let body: string
  try {
    body = await response.text()
  } catch (error) {
    return response.ok
      ? { kind: 'ambiguous', raw: error }
      : { kind: 'http_error', raw: error, status: response.status }
  }

  let raw: unknown = body
  let parsed = false
  try {
    raw = JSON.parse(body)
    parsed = true
  } catch {}

  if (!response.ok) {
    return { kind: 'http_error', raw, status: response.status }
  }

  if (!parsed || !isRecord(raw) || !isTerminalConsumeKind(raw.code)) {
    return { kind: 'ambiguous', raw }
  }

  return { kind: raw.code, raw }
}

function throwForStateDecision(decision: ResetStateDecision): never {
  if (decision.kind === 'cooldown') {
    throw new ResetRedemptionError(
      'cooldown_active',
      'reset credit redemption is cooling down',
      decision.cooldownUntil,
    )
  }
  throw new Error(`unexpected reset state decision: ${decision.kind}`)
}

function throwExpiredUnreconciled(): never {
  throw new ResetRedemptionError(
    'expired_unreconciled',
    'the previous reset attempt outcome is unknown',
  )
}

function localAmbiguousResult(
  target: ResetResolvedTarget,
  beforeState: ResetAccountState | undefined,
): RunResetCreditResult {
  return {
    target,
    selectedCredit: undefined,
    beforeState,
    outcome: {
      kind: 'ambiguous_local',
      raw: { reason: 'corrupt_in_flight' },
    },
    retrySafety:
      'No request was sent because the saved redemption identity was incomplete.',
  }
}

function retrySafetyFor(outcome: ResetConsumeOutcome): string {
  if (outcome.kind === 'reset' || outcome.kind === 'already_redeemed') {
    return 'The server returned a terminal result; cooldown blocks an immediate new redemption.'
  }
  if (outcome.kind === 'nothing_to_reset' || outcome.kind === 'no_credit') {
    return 'The server returned a terminal no-op. No cooldown was set; a new attempt starts fresh and remains gated by fresh preconditions.'
  }
  if (isRefusedConsume(outcome)) {
    return 'The server refused the request. A retry within five minutes reuses the same request and credit identifiers; after that, a new attempt starts fresh and remains gated by fresh preconditions.'
  }
  return 'The outcome is uncertain. A retry within five minutes reuses the same request and credit identifiers; this does not prove the server did nothing.'
}

/**
 * What a refusal the saved pair does not record allows: `saved` is the pair
 * as it stands after the answer was written (`finalizeResetAttempt`), and
 * `stateWriteFailed` says that write failed, so the saved state is unknown.
 */
function unrecordedRefusalSafety(
  stateWriteFailed: boolean,
  saved: SavedResetPair | undefined,
): string {
  if (stateWriteFailed) {
    return 'The server refused the request, but recording the refusal failed, so the saved redemption may still be treated as unknown and block a new attempt. A retry reuses the same request and credit identifiers; this does not prove the server did nothing.'
  }
  if (saved) {
    return 'The server refused the request, but another send of the same request had an unknown outcome, so the saved redemption still blocks a new attempt until a retry settles it. A retry reuses the same request and credit identifiers; this does not prove the server did nothing.'
  }
  return 'The server refused the request, and another attempt has already settled or replaced the saved redemption. A new attempt is gated by the current saved state and fresh preconditions.'
}

export async function runResetCreditRedemption(
  deps: RunResetCreditDeps,
  input: RunResetCreditInput,
): Promise<RunResetCreditResult> {
  if (!isSafeResetAccountKey(input.accountKey)) {
    throw new ResetRedemptionError(
      'invalid_account_key',
      'the reset account key is reserved',
    )
  }
  const target = await deps.resolveTarget(input.accountKey)
  // A saved workspace id restamped to its seat meanwhile is the same account.
  if (
    !sameChatgptIdentity(
      target.chatgptAccountId,
      input.expectedChatgptAccountId,
    )
  ) {
    throw new ResetRedemptionError(
      'identity_mismatch',
      'the resolved ChatGPT account identity changed before redemption',
    )
  }
  const identity = target.chatgptAccountId
  const wireAccountId = target.accountKey === 'main' ? undefined : identity

  let initial = await inspectResetAttempt(deps, input.accountKey)
  if (initial.kind === 'corrupt') {
    initial = await resolveCorruptResetAttempt(deps, input.accountKey)
    if (initial.kind === 'corrupt') {
      return localAmbiguousResult(target, initial.beforeState)
    }
  }
  if (initial.kind === 'cooldown') throwForStateDecision(initial)

  let claim: ResetClaim
  // Whether this attempt saved the pair itself, rather than reusing one that
  // may already have been sent.
  let newPair = false
  if (initial.kind === 'claim') {
    claim = initial.claim
  } else if (
    initial.kind === 'expired_unreconciled' &&
    (input.retry || !mayReplaceExpiredPair(initial.claim.inFlight, identity))
  ) {
    if (!input.retry) throwExpiredUnreconciled()
    claim = initial.claim
  } else {
    // A new attempt, which may replace an expired pair `claimResetAttempt`
    // judges replaceable; a retry needs a saved pair.
    if (input.retry) {
      throw new ResetRedemptionError(
        'retry_without_inflight',
        'there is no active reset credit redemption to retry',
      )
    }
    const [quota, credits] = await Promise.all([
      deps.fetchUsage(target),
      listResetCredits(deps.fetchImpl, target.accessToken, wireAccountId),
    ])
    const precondition = evaluateResetPrecondition(
      quota,
      deps.hasActiveRateLimitMark(input.accountKey),
      deps.now(),
    )
    if (!precondition.ok) {
      throw new ResetRedemptionError('not_exhausted', precondition.reason)
    }
    if (!selectCreditToSpend(credits.credits)) {
      throw new ResetRedemptionError(
        'no_eligible_credit',
        'no eligible reset credit was returned',
      )
    }

    const claimed = await claimResetAttempt(
      deps,
      input.accountKey,
      credits.credits,
      identity,
    )
    if (claimed.kind === 'corrupt') {
      return localAmbiguousResult(target, claimed.beforeState)
    }
    if (claimed.kind === 'cooldown') throwForStateDecision(claimed)
    if (claimed.kind === 'expired_unreconciled') {
      throwExpiredUnreconciled()
    }
    if (claimed.kind !== 'claim') {
      throw new ResetRedemptionError(
        'no_eligible_credit',
        'no eligible reset credit was available while claiming',
      )
    }
    claim = claimed.claim
    newPair =
      claimed.beforeState?.inFlight?.redeemRequestId !==
      claim.inFlight.redeemRequestId
  }

  // Nothing is sent, and the saved pair is left as it is, when the pair
  // belongs to another ChatGPT account than the row is signed in as now.
  assertPairBelongsTo(claim.inFlight, identity)
  let outcome: ResetConsumeOutcome
  try {
    outcome = await consumeResetCredit(
      deps.fetchImpl,
      target.accessToken,
      wireAccountId,
      claim.inFlight.creditId,
      claim.inFlight.redeemRequestId,
    )
  } catch (error) {
    // Nothing was sent. A pair from an earlier attempt stays as it was, since
    // that attempt's outcome is still open. If this write fails, the pair is
    // left saved, which only makes a later spend reuse it.
    if (newPair)
      await dropUnsentPair(deps, input.accountKey, claim.inFlight).catch(
        () => {},
      )
    throw error
  }
  let saved: SavedResetPair | undefined
  let stateWriteFailed = false
  try {
    saved = await finalizeResetAttempt(
      deps,
      input.accountKey,
      claim.inFlight,
      outcome,
      identity,
    )
  } catch {
    stateWriteFailed = true
  }
  const finalizeStateWriteFailed =
    stateWriteFailed && isTerminalConsumeKind(outcome.kind)
  // Reported as refused only when the saved pair records a refusal, since
  // that, not this send's answer, is what lets a new spend replace it.
  const refused =
    isRefusedConsume(outcome) &&
    !stateWriteFailed &&
    saved?.rejectedStatus !== undefined
  return {
    target,
    selectedCredit: claim.selectedCredit,
    beforeState: initial.beforeState,
    outcome,
    retrySafety: finalizeStateWriteFailed
      ? 'The server returned a terminal result, but the state write failed. A retry within five minutes reuses the same request and credit identifiers.'
      : isRefusedConsume(outcome) && !refused
        ? unrecordedRefusalSafety(stateWriteFailed, saved)
        : retrySafetyFor(outcome),
    ...(refused ? { refused: true } : {}),
    ...(finalizeStateWriteFailed ? { finalizeStateWriteFailed: true } : {}),
  }
}
