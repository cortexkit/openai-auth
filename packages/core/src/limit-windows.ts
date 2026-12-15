import type { AccountQuotaWindow, OAuthQuotaSnapshot } from './accounts'

const FIVE_HOURS = 300
const WEEKLY = 10_080

function rateLimitWindowMinutes(minutes: unknown) {
  return minutes === FIVE_HOURS || minutes === WEEKLY ? minutes : undefined
}

export function rateLimitWindowName(minutes: number | undefined) {
  return minutes === FIVE_HOURS ? '5h' : minutes === WEEKLY ? '7d' : undefined
}

export function providerResetAt(
  absolute: unknown,
  relative: unknown,
  now: number,
) {
  if (typeof absolute === 'number' && absolute > 0) {
    const reset = absolute * 1000
    if (Number.isFinite(reset)) return reset
  }
  if (typeof relative === 'number' && relative > 0) {
    const reset = now + relative * 1000
    if (Number.isFinite(reset) && reset > 0) return reset
  }
}

type LimitSlot = 'primary' | 'secondary'

/** Call only for a provider usage-limit error or a failed frame naming a quota slot. */
export function providerLimitDuration(
  detail: Record<string, unknown> | undefined,
  failed: Record<string, unknown> | undefined,
  headers: Headers | undefined,
  now: number,
  named?: string,
): { windowMinutes: number; resetAt?: number } | undefined {
  const bodyMinutes =
    detail?.limit_window_minutes ?? failed?.limit_window_minutes
  const minutesFor = (slot: LimitSlot) =>
    headers?.get(`x-codex-${slot}-window-minutes`)
  const slots = ['primary', 'secondary'] as const
  const full = slots.filter(
    (slot) => Number(headers?.get(`x-codex-${slot}-used-percent`)) === 100,
  )
  const fullSlot = full.length === 1 ? full[0] : undefined
  const windowMinutes = rateLimitWindowMinutes(
    bodyMinutes ?? (fullSlot ? Number(minutesFor(fullSlot)) : undefined),
  )
  if (windowMinutes === undefined) return undefined

  const namedSlot: LimitSlot | undefined =
    named === 'primary' || named === 'secondary' ? named : undefined
  const matches = slots.filter(
    (slot) => Number(minutesFor(slot)) === windowMinutes,
  )
  const matchingSlot = matches.length === 1 ? matches[0] : undefined
  // Don't borrow the other window's reset if its duration contradicts the body.
  const slot = [matchingSlot, fullSlot, namedSlot].find((candidate) => {
    if (!candidate) return false
    const minutes = minutesFor(candidate)
    return minutes == null || Number(minutes) === windowMinutes
  })
  const resetAt =
    providerResetAt(
      detail?.resets_at ?? failed?.resets_at,
      detail?.resets_in_seconds ?? failed?.resets_in_seconds,
      now,
    ) ??
    (slot
      ? providerResetAt(
          Number(headers?.get(`x-codex-${slot}-reset-at`)),
          undefined,
          now,
        )
      : undefined)
  return { windowMinutes, ...(resetAt !== undefined ? { resetAt } : {}) }
}

export function rateLimitWindowKey(minutes: number | undefined): string {
  const duration = rateLimitWindowMinutes(minutes)
  return duration === undefined ? 'account' : `quota:${duration}`
}

export function isRateLimitWindowKey(window: string): boolean {
  return (
    window === 'account' ||
    window === rateLimitWindowKey(FIVE_HOURS) ||
    window === rateLimitWindowKey(WEEKLY)
  )
}

/** Return the time of a reading that proves room in the required window(s). */
export function quotaRecoveryAt(
  snapshot: OAuthQuotaSnapshot | undefined,
  windowKey: string,
  now: number,
  source: 'observation' | 'merged' = 'merged',
): number | undefined {
  function healthyAt(minutes: number): number | undefined {
    const readings = [snapshot?.primary, snapshot?.secondary].filter(
      (window): window is AccountQuotaWindow =>
        window !== undefined &&
        window.windowMinutes === minutes &&
        Number.isFinite(window.checkedAt) &&
        window.checkedAt <= now,
    )
    const latest = Math.max(...readings.map((window) => window.checkedAt))
    if (!Number.isFinite(latest)) return undefined
    // A partial reading can move a duration to a new slot and leave the old
    // slot cached. Only the newest evidence for the duration can clear it.
    return readings.every(
      (window) =>
        window.checkedAt < latest ||
        (Number.isFinite(window.usedPercent) &&
          window.usedPercent >= 0 &&
          window.usedPercent < 100 &&
          Number.isFinite(window.remainingPercent) &&
          window.remainingPercent > 0),
    )
      ? latest
      : undefined
  }
  if (windowKey === rateLimitWindowKey(FIVE_HOURS)) return healthyAt(FIVE_HOURS)
  if (windowKey === rateLimitWindowKey(WEEKLY)) return healthyAt(WEEKLY)
  if (windowKey !== 'account') return undefined
  const short = healthyAt(FIVE_HOURS)
  const weekly = healthyAt(WEEKLY)
  // The merged pool map may carry a healthy sibling from a different poll.
  // Only a single observation of both windows covers an unattributed mark.
  return short !== undefined &&
    weekly !== undefined &&
    (source === 'observation' || short === weekly)
    ? Math.min(short, weekly)
    : undefined
}
