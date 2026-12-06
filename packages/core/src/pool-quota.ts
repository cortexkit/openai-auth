// Converting between openai-auth's quota snapshots and the account pool's
// quota map (`@cortexkit/common-auth/quota`).
//
// openai-auth reads quota as a fixed snapshot: a `primary` and a `secondary`
// window plus the credit budget (`spendControl`). The pool stores a map of
// labelled limits and a budget entry, and merges observations into it. Every
// response header set and WebSocket rate-limit frame a pooled request produces
// (on OpenCode once the install is migrated, on Pi always) is turned into one
// observation here and recorded against the row that served it; the
// killswitch, which still judges the two fixed windows, reads the windows back
// out of the row's map.

import {
  isQuotaMap,
  type ObservedBudget,
  type ObservedPair,
  type ObservedReading,
  type ProjectedQuota,
  projectQuota,
  type QuotaCredits,
  type QuotaObservation,
} from '@cortexkit/common-auth/quota'
import type { AccountQuotaWindow, OAuthQuotaSnapshot } from './accounts'

/** The window labels openai-auth reads, as the pool map names them. */
export const POOL_QUOTA_LABELS = ['primary', 'secondary'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** The reset-credit balance saved with a quota reading, including an explicit zero. */
export function resetCreditsOfQuota(quota: unknown): number | undefined {
  const counters = isRecord(quota) ? quota.counters : undefined
  const resetCredits = isRecord(counters) ? counters.resetCredits : undefined
  const credits = isRecord(resetCredits) ? resetCredits.value : undefined
  return finite(credits) ? credits : undefined
}

/** The time of the oldest quota reading; a row is only as fresh as its stalest window. */
export function quotaReadAt(row: { quota?: unknown }): number | undefined {
  if (!isQuotaMap(row.quota)) return undefined
  const projection = projectQuota(row.quota)
  return projection.limits.some((limit) => limit.kind === 'reading')
    ? projection.checkedAt
    : undefined
}

function readingFor(
  label: string,
  window: unknown,
): ObservedReading | undefined {
  if (!isRecord(window)) return undefined
  const usedPercent = window.usedPercent
  if (!finite(usedPercent) || usedPercent < 0 || usedPercent > 100)
    return undefined
  return {
    label,
    usedPercent,
    ...(typeof window.resetsAt === 'string'
      ? { resetsAt: window.resetsAt }
      : {}),
    ...(finite(window.windowMinutes) && window.windowMinutes > 0
      ? { windowMinutes: window.windowMinutes }
      : {}),
  }
}

function budgetFor(
  snapshot: Record<string, unknown>,
): ObservedBudget | undefined {
  const spend = snapshot.spendControl
  if (isRecord(spend) && typeof spend.reached === 'boolean') {
    const optionalNumber = (key: string) =>
      finite(spend[key]) ? { [key]: spend[key] as number } : {}
    return {
      kind: 'reading',
      reached: spend.reached,
      ...optionalNumber('remainingPercent'),
      ...optionalNumber('usedPercent'),
      ...optionalNumber('limit'),
      ...optionalNumber('used'),
      ...optionalNumber('remaining'),
      ...(typeof spend.resetsAt === 'string'
        ? { resetsAt: spend.resetsAt }
        : {}),
      ...(typeof spend.unit === 'string' ? { unit: spend.unit } : {}),
    }
  }
  if (snapshot.spendControlCleared === true) return { kind: 'cleared' }
  return undefined
}

/**
 * The snapshot's prepaid credits as the pool stores them, stamped with the
 * observation's time, or undefined when the snapshot carries no well-formed
 * credits record.
 */
function prepaidCreditsFor(
  value: unknown,
  checkedAt: number,
): QuotaCredits | undefined {
  if (
    !isRecord(value) ||
    typeof value.hasCredits !== 'boolean' ||
    typeof value.unlimited !== 'boolean'
  )
    return undefined
  return {
    hasCredits: value.hasCredits,
    unlimited: value.unlimited,
    ...(finite(value.balance) && value.balance >= 0
      ? { balance: value.balance }
      : {}),
    ...(typeof value.overageLimitReached === 'boolean'
      ? { overageLimitReached: value.overageLimitReached }
      : {}),
    checkedAt,
  }
}

/**
 * One pool observation for a quota snapshot taken at `checkedAt`, or
 * undefined when the snapshot says nothing.
 *
 * `complete` is true for sources that report every live window (a WebSocket
 * rate-limit frame, a usage poll, a header set carrying the complete-frame
 * marker): a window such a source leaves out no longer exists, so the
 * observation covers it and the pool retires it. A partial header set covers
 * only what it carries and leaves the other window alone.
 */
export function observationFromSnapshot(
  snapshot: unknown,
  checkedAt: number,
  complete: boolean,
): QuotaObservation | undefined {
  if (!isRecord(snapshot) || !finite(checkedAt)) return undefined
  const readings: ObservedReading[] = []
  const coverage: ObservedPair[] = []
  for (const label of POOL_QUOTA_LABELS) {
    const reading = readingFor(label, snapshot[label])
    if (reading) readings.push(reading)
    else if (complete) coverage.push({ label })
  }
  const budget = budgetFor(snapshot)
  // A missing reset-credit count says nothing about the saved balance; only an
  // explicit count can replace it, even when the snapshot covers every quota window.
  const credits = snapshot.resetCreditsAvailable
  const counters =
    typeof credits === 'number' && Number.isSafeInteger(credits) && credits >= 0
      ? { resetCredits: { value: credits, checkedAt } }
      : undefined
  // Likewise, prepaid credits are recorded only when the source reported them;
  // a source that carries none leaves the stored credits alone.
  const prepaid = prepaidCreditsFor(snapshot.credits, checkedAt)
  if (
    readings.length === 0 &&
    coverage.length === 0 &&
    !budget &&
    !counters &&
    !prepaid
  )
    return undefined
  return {
    checkedAt,
    ...(readings.length > 0 ? { readings } : {}),
    ...(coverage.length > 0 ? { coverage } : {}),
    ...(budget ? { budget } : {}),
    ...(counters ? { counters } : {}),
    ...(prepaid ? { credits: prepaid } : {}),
  }
}

/**
 * The fixed primary and secondary windows of a row's quota map, for the
 * killswitch and its Retry-After, which judge only those two. Undefined when
 * the map holds a reading for neither, which the killswitch treats as unknown
 * quota exactly as it treats a missing snapshot.
 */
export function windowsFromQuotaMap(
  map: unknown,
): OAuthQuotaSnapshot | undefined {
  if (!isQuotaMap(map)) return undefined
  return projectedWindows(projectQuota(map))
}

/** Pooled limit evidence needs billing as well as the window readings. */
export function limitReadingFromQuotaMap(
  map: unknown,
): OAuthQuotaSnapshot | undefined {
  if (!isQuotaMap(map)) return undefined
  const projection = projectQuota(map)
  const windows = projectedWindows(projection)
  const cap = map.budget?.kind === 'reading' ? map.budget : undefined
  if (!windows && !cap && !projection.credits) return undefined
  const { kind: _kind, checkedAt: _checkedAt, ...spendControl } = cap ?? {}
  return {
    ...windows,
    ...(cap && { spendControl: { ...spendControl, reached: cap.reached } }),
    ...(projection.credits && { credits: projection.credits }),
  }
}

function projectedWindows(
  projection: ProjectedQuota,
): OAuthQuotaSnapshot | undefined {
  const out: OAuthQuotaSnapshot = {}
  for (const label of POOL_QUOTA_LABELS) {
    const limit = projection.limits.find(
      (entry) => entry.label === label && entry.kind === 'reading',
    )
    if (!limit || !finite(limit.usedPercent)) continue
    const window: AccountQuotaWindow = {
      usedPercent: limit.usedPercent,
      remainingPercent: 100 - limit.usedPercent,
      checkedAt: limit.checkedAt,
      ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
      ...(limit.windowMinutes !== undefined
        ? { windowMinutes: limit.windowMinutes }
        : {}),
    }
    out[label] = window
  }
  return out.primary || out.secondary ? out : undefined
}
