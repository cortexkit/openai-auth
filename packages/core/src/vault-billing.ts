import { createHash, randomUUID } from 'node:crypto'
import type {
  ClaustrumScopedAttempt,
  QuotaReceipt,
} from '@cortexkit/common-auth/claustrum'
import {
  type BillingRequestKind,
  type BillingUsage,
  billingSignIn,
  type CacheChainReason,
  isCacheWarmStopReason,
  reportRouting,
} from '@cortexkit/common-auth/routing-accessor'
import { isRecord } from './util/record'
import { stableStringify } from './util/stable-json'

export interface VaultBillingWarming {
  on: boolean
  stopReason?: string
}

export type VaultBillingChain = Readonly<
  { continued: true } | { continued: false; reason: CacheChainReason }
>

export const BILLING_NOT_CHAINED: VaultBillingChain = {
  continued: false,
  reason: 'not_chained',
}

function chainDigest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

function leadingInstructions(input: unknown): unknown {
  if (!Array.isArray(input)) return undefined
  const instructions: unknown[] = []
  for (const item of input) {
    if (isRecord(item) && item.type === 'additional_tools') continue
    if (
      !isRecord(item) ||
      (item.role !== 'system' && item.role !== 'developer')
    )
      break
    instructions.push([item.role, item.content])
  }
  return instructions.length > 0 ? instructions : undefined
}

function reasoningEffort(reasoning: unknown): string | undefined {
  return isRecord(reasoning) && typeof reasoning.effort === 'string'
    ? reasoning.effort
    : undefined
}

type ChainFrame = {
  sessionId: string
  accountId: string
  socket?: symbol
  model: string | undefined
  tools: string | undefined
  instructions: string | undefined
  effort: string | undefined
  openingEffort: string | undefined
}

/** Remembers only the settings needed to compare two physical WebSocket sends. */
export class VaultBillingChainHistory {
  private readonly frames = new Map<string, ChainFrame>()

  constructor(private readonly maxRecords: number) {}

  observe(
    sessionId: string,
    kind: BillingRequestKind,
    accountId: string,
    body: Record<string, unknown>,
    socket?: symbol,
  ): VaultBillingChain {
    if (kind !== 'primary') return BILLING_NOT_CHAINED
    const key = `${sessionId}\u0000${kind}`
    const previous = this.frames.get(key)
    const continued = 'previous_response_id' in body
    const base =
      continued && previous?.accountId === accountId ? previous : undefined
    const instructions = body.instructions ?? leadingInstructions(body.input)
    const openingEffort = reasoningEffort(body.reasoning) ?? base?.openingEffort
    const update = Array.isArray(body.input)
      ? body.input.findLast(
          (item: unknown) =>
            isRecord(item) &&
            item.type === 'configuration_update' &&
            reasoningEffort(item.reasoning) !== undefined,
        )
      : undefined
    const current: ChainFrame = {
      sessionId,
      accountId,
      ...(socket !== undefined && { socket }),
      model: typeof body.model === 'string' ? body.model : base?.model,
      tools: body.tools === undefined ? base?.tools : chainDigest(body.tools),
      instructions:
        instructions === undefined
          ? base?.instructions
          : chainDigest(instructions),
      openingEffort,
      // A continuation need not repeat an effort update already in the chain.
      effort:
        (isRecord(update) ? reasoningEffort(update.reasoning) : undefined) ??
        (base?.openingEffort === openingEffort ? base?.effort : undefined) ??
        openingEffort,
    }
    this.frames.delete(key)
    this.frames.set(key, current)
    if (this.frames.size > this.maxRecords) {
      const oldest = this.frames.keys().next().value
      if (oldest !== undefined) this.frames.delete(oldest)
    }
    if (continued) return { continued: true }
    if (!previous) return { continued: false, reason: 'first' }
    if (previous.accountId !== accountId)
      return { continued: false, reason: 'account_changed' }
    if (
      previous.model !== current.model ||
      previous.instructions !== current.instructions ||
      previous.tools !== current.tools ||
      previous.effort !== current.effort
    )
      return { continued: false, reason: 'request_changed' }
    // OpenCode's hooks see the resend but not whether the host opened a new socket.
    if (previous.socket === undefined || socket === undefined)
      return { continued: false, reason: 'host_resent' }
    return {
      continued: false,
      reason: previous.socket !== socket ? 'new_connection' : 'history_changed',
    }
  }

  forget(sessionId: string): void {
    for (const [key, frame] of this.frames)
      if (frame.sessionId === sessionId) this.frames.delete(key)
  }

  clear(): void {
    this.frames.clear()
  }
}

/** Codex input includes cache hits and measured cache writes; billing input does not. */
export function codexBillingUsage(value: unknown): BillingUsage | undefined {
  if (!isRecord(value)) return undefined
  const details = isRecord(value.input_tokens_details)
    ? value.input_tokens_details
    : undefined
  const cached = details?.cached_tokens
  const written = details?.cache_write_tokens
  const reasoning = isRecord(value.output_tokens_details)
    ? value.output_tokens_details.reasoning_tokens
    : undefined
  return {
    ...(typeof value.input_tokens === 'number'
      ? {
          input: Math.max(
            0,
            value.input_tokens -
              (typeof cached === 'number' ? cached : 0) -
              (typeof written === 'number' && written > 0 ? written : 0),
          ),
        }
      : {}),
    ...(typeof cached === 'number' ? { cacheRead: cached } : {}),
    ...(typeof written === 'number' && written > 0
      ? { cacheWrite: written }
      : {}),
    ...(typeof value.output_tokens === 'number'
      ? { output: value.output_tokens }
      : {}),
    ...(typeof reasoning === 'number' ? { reasoning } : {}),
    reasoningIncludedInOutput: true,
  }
}

/** One vault-served physical send; construct only when Thalamus's global routing accessor is present. */
export class VaultBillingAttempt {
  private readonly attemptId = randomUUID()
  private reported = false
  private completed = false
  private failed = false
  private responseId: string | undefined
  private usage: BillingUsage | undefined
  private chain: VaultBillingChain | undefined

  constructor(
    private readonly sessionId: string,
    private readonly receipt: QuotaReceipt &
      Pick<ClaustrumScopedAttempt, 'rowFacts'>,
    private readonly requestKind: BillingRequestKind,
    private readonly model: string,
    private readonly attempt: number,
    private readonly warming?: (sessionId: string) => VaultBillingWarming,
    private readonly freeQuota = false,
    /** The paid mark of the routing selection this send was made on. */
    private readonly paidCredits = false,
  ) {}

  sentWithChain(chain: VaultBillingChain | undefined): void {
    this.chain = chain
  }

  event(event: unknown): void {
    if (!isRecord(event)) return
    if (event.type === 'error' || event.type === 'response.failed')
      this.failed = true
    if (
      event.type !== 'response.completed' &&
      event.type !== 'response.incomplete' &&
      event.type !== 'response.failed'
    )
      return
    this.completed = event.type !== 'response.failed'
    if (isRecord(event.response)) {
      if (typeof event.response.id === 'string')
        this.responseId = event.response.id
      this.usage = codexBillingUsage(event.response.usage)
    }
  }

  /** Pi already separates uncached input from cache hits in its final message. */
  piCompleted(responseId: string | undefined, value: unknown): void {
    this.completed = true
    this.piResponseId(responseId)
    if (!isRecord(value)) return
    const usage: BillingUsage = { reasoningIncludedInOutput: true }
    for (const key of ['input', 'output', 'cacheRead', 'reasoning'] as const)
      if (typeof value[key] === 'number') usage[key] = value[key]
    if (typeof value.cacheWrite === 'number' && value.cacheWrite > 0)
      usage.cacheWrite = value.cacheWrite
    this.usage = usage
  }

  piResponseId(responseId: string | undefined): void {
    this.responseId = responseId
  }

  end(
    outputStarted: boolean,
    ended: boolean,
    status?: number,
    cancelled = false,
  ): void {
    if (this.reported) return
    this.reported = true
    const signIn = billingSignIn(this.receipt.rowFacts, 'openai')
    let warming: VaultBillingWarming | undefined
    try {
      warming = this.warming?.(this.sessionId)
    } catch {
      // Optional accounting cannot interrupt the host if a manager was released.
    }
    reportRouting({
      sessionId: this.sessionId,
      kind: 'billing',
      attemptId: this.attemptId,
      requestKind: this.requestKind,
      credentialId: this.receipt.credentialId,
      ...(this.receipt.accountIdentity
        ? { accountId: this.receipt.accountIdentity }
        : {}),
      provider: 'openai',
      ...(signIn ? { signIn } : {}),
      model: this.model,
      ...(this.freeQuota
        ? { chargeBasis: 'subscription_included' as const }
        : {}),
      ...(this.paidCredits ? { paidCredits: true } : {}),
      attempt: this.attempt,
      cache: {
        implicit: true,
        ...(this.chain && { chain: this.chain }),
        warming: warming?.on
          ? { on: true }
          : {
              on: false,
              ...(isCacheWarmStopReason(warming?.stopReason)
                ? { stopReason: warming.stopReason }
                : {}),
            },
      },
      // A host may stop reading HTTP after a terminal event instead of
      // waiting for EOF. Only that cancellation preserves completion;
      // a transport read error still means the response was interrupted.
      outcome:
        this.failed || (status !== undefined && (status < 200 || status >= 300))
          ? 'failed'
          : this.completed && (ended || cancelled)
            ? 'completed'
            : outputStarted
              ? 'cut'
              : 'failed',
      ...(status !== undefined ? { status } : {}),
      ...(this.responseId ? { providerResponseId: this.responseId } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
    })
  }
}
