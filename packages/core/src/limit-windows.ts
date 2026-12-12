import type { AccountQuotaWindow, OAuthQuotaSnapshot } from './accounts'

const FIVE_HOURS = 300
const WEEKLY = 10_080

function rateLimitWindowMinutes(minutes: number | undefined) {
  return minutes === FIVE_HOURS || minutes === WEEKLY ? minutes : undefined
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
