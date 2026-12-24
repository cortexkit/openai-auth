import type {
  InsulaQuotaContext,
  InsulaUsageEntry,
  InsulaUsageWindow,
} from '@cortexkit/common-auth/claustrum'
import type {
  AccountQuotaWindow,
  OAuthCredits,
  OAuthQuotaSnapshot,
  OAuthSpendControlReading,
} from './accounts'
import { isRecord } from './util/record'

function windowReading(
  window: InsulaUsageWindow | undefined,
  checkedAt: number,
): AccountQuotaWindow | undefined {
  if (!window) return undefined
  // Insula can publish zero usage while holding a banked quota-reset credit.
  // The account is still exhausted until that credit is actually redeemed.
  const usedPercent = window.rawUsedPercent ?? window.usedPercent
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100)
    return undefined
  return {
    usedPercent,
    remainingPercent: 100 - usedPercent,
    checkedAt,
    ...(typeof window.resetsAt === 'string' && { resetsAt: window.resetsAt }),
    ...(typeof window.windowMinutes === 'number' &&
      Number.isFinite(window.windowMinutes) &&
      window.windowMinutes > 0 && { windowMinutes: window.windowMinutes }),
  }
}

function amount(value: unknown): number | undefined {
  if (
    !isRecord(value) ||
    typeof value.minor !== 'number' ||
    !Number.isSafeInteger(value.minor) ||
    typeof value.exponent !== 'number' ||
    !Number.isInteger(value.exponent)
  )
    return undefined
  const result = value.minor / 10 ** value.exponent
  return Number.isFinite(result) ? result : undefined
}

function spendReading(
  pool: Record<string, unknown>,
): OAuthSpendControlReading | undefined {
  const limit = amount(pool.total)
  const remaining = amount(pool.remaining)
  if (
    limit === undefined ||
    remaining === undefined ||
    limit < 0 ||
    remaining < 0
  )
    return undefined
  const used = limit - remaining
  const reached = pool.spendable === false
  const usedPercent = limit > 0 ? (used / limit) * 100 : reached ? 100 : 0
  return {
    limit,
    used,
    remaining,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    reached,
    ...(typeof pool.resetsAt === 'string' && { resetsAt: pool.resetsAt }),
    ...(isRecord(pool.total) &&
      typeof pool.total.unit === 'string' && { unit: pool.total.unit }),
  }
}

function creditsReading(
  pool: unknown,
  checkedAt: number,
): OAuthCredits | undefined {
  if (!isRecord(pool)) return undefined
  const balance = amount(pool.remaining)
  return {
    hasCredits: true,
    // Older Insula builds omit unlimited. An absent ceiling alone never
    // proves an unlimited entitlement; use only the explicit provider verdict.
    unlimited: typeof pool.unlimited === 'boolean' ? pool.unlimited : false,
    ...(balance !== undefined && balance >= 0 && { balance }),
    ...(pool.spendable === false && { overageLimitReached: true }),
    checkedAt,
  }
}

/**
 * Plans of a single person, on which insula always knows whether a credit
 * limit exists: a reading without one means there is none.
 */
const PERSONAL_PLANS: ReadonlySet<unknown> = new Set([
  'guest',
  'free',
  'go',
  'plus',
  'pro',
  'prolite',
  'pro_lite',
  'promax',
  'pro_max',
])

/**
 * How long a workspace credit limit is remembered without being reported.
 * Insula reads such a limit at most every 15 minutes and keeps the last one
 * through failed reads, so after an hour a missing limit was removed rather
 * than not read yet, as it is right after insula restarts.
 */
const UNREPORTED_BUDGET_MS = 60 * 60_000

/** Facts for `settleInsulaQuota` only; never written into a quota observation. */
export interface InsulaQuotaGaps {
  insulaCreditsUnlimitedUnstated?: true
  insulaBudgetUnstated?: true
  /**
   * The person insula read this quota for. Two people of one ChatGPT workspace
   * share the account id, so only this tells whose reading it is once another
   * of them has taken over the row.
   */
  insulaPersonId?: string
}

/**
 * Decide what an insula reading leaves open from the quota stored before it.
 * The person is dropped here, so take `insulaPersonId` before settling.
 */
export function settleInsulaQuota<
  T extends OAuthQuotaSnapshot & InsulaQuotaGaps,
>(snapshot: T, quota: unknown): Omit<T, 'insulaPersonId'> {
  const { insulaPersonId: _person, ...reading } = snapshot
  let settled: Omit<T, 'insulaPersonId'> = reading
  // A legacy pool without a balance cannot contradict an explicit unlimited
  // reading.
  if (
    snapshot.insulaCreditsUnlimitedUnstated &&
    snapshot.credits &&
    snapshot.credits.balance === undefined &&
    isRecord(quota) &&
    isRecord(quota.credits) &&
    quota.credits.unlimited === true
  )
    settled = { ...settled, credits: { ...snapshot.credits, unlimited: true } }
  const checkedAt = snapshot.primary?.checkedAt
  if (
    snapshot.insulaBudgetUnstated &&
    checkedAt !== undefined &&
    isRecord(quota) &&
    isRecord(quota.budget) &&
    quota.budget.kind === 'reading' &&
    typeof quota.budget.checkedAt === 'number' &&
    checkedAt - quota.budget.checkedAt >= UNREPORTED_BUDGET_MS
  )
    settled = { ...settled, spendControlCleared: true }
  return settled
}

/** Convert Codex quota while preserving when insula fetched it, not when the cache was read. */
export function normalizeInsulaCodexQuota(
  entry: InsulaUsageEntry,
  context: InsulaQuotaContext,
):
  | (OAuthQuotaSnapshot & InsulaQuotaGaps & { primary: AccountQuotaWindow })
  | undefined {
  const primary = windowReading(entry.usage?.primary, context.fetchedAt)
  if (!primary || !Number.isFinite(context.fetchedAt)) return undefined
  const secondary = windowReading(entry.usage?.secondary, context.fetchedAt)
  const pool = Array.isArray(entry.spend)
    ? entry.spend.find(
        (value) => isRecord(value) && value.id === 'individual_limit',
      )
    : undefined
  const spendControl = isRecord(pool) ? spendReading(pool) : undefined
  const creditsPool = Array.isArray(entry.spend)
    ? entry.spend.find((value) => isRecord(value) && value.id === 'credits')
    : undefined
  const credits = creditsReading(creditsPool, context.fetchedAt)
  const personal =
    isRecord(entry.accountInfo) &&
    PERSONAL_PLANS.has(entry.accountInfo.planType)
  const available = isRecord(entry.savedResets)
    ? entry.savedResets.availableCount
    : undefined
  return {
    primary,
    ...(credits && { credits }),
    ...(credits &&
      isRecord(creditsPool) &&
      typeof creditsPool.unlimited !== 'boolean' && {
        insulaCreditsUnlimitedUnstated: true as const,
      }),
    ...(secondary && { secondary }),
    ...(typeof available === 'number' &&
      Number.isFinite(available) &&
      available >= 0 && {
        resetCreditsAvailable: available,
      }),
    ...(spendControl && { spendControl }),
    ...(!pool &&
      (personal
        ? { spendControlCleared: true as const }
        : { insulaBudgetUnstated: true as const })),
    ...(entry.personId !== undefined && { insulaPersonId: entry.personId }),
  }
}
