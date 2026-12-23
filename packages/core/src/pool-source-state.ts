// Host-neutral state operations for the two pool readers. Hosts retain their
// own snapshots, refresh scheduling, store writes and vault authority checks.

import { statSync } from 'node:fs'
import {
  mergeQuotaObservation,
  type QuotaObservation,
} from '@cortexkit/common-auth/quota'
import type {
  OpenPoolStoreOptions,
  PoolRow,
} from '@cortexkit/common-auth/store'
import {
  buildRefreshOperationError,
  hashRefreshToken,
  isTransientRefreshError,
} from './backoff'

const LOCAL_REFRESH_RETRY_MS = 30_000
const PENDING_OBSERVATIONS_PER_ROW = 8
const PENDING_OBSERVATION_MAX_AGE_MS = 30 * 60_000

/**
 * Longest a pool source's shutdown waits for writes that own a store lock:
 * the same two seconds common-auth gives background vault work at shutdown.
 */
export const POOL_LOCK_RELEASE_WAIT_MS = 2_000

/**
 * Counts the lock files this process's pool stores own. A process that exits
 * with one leaves it behind, and every other process must then wait until it
 * expires (10 seconds). `PoolStore.close()` doesn't rule that out: it returns
 * once its queued quota is written, which can be before that write has given
 * its locks back, and it doesn't wait for a token refresh or a quota poll.
 */
export class HeldPoolLocks {
  private held = 0
  private readonly waiting = new Set<() => void>()

  /** The `onLockEvent` of every store whose locks are counted. */
  readonly observe: NonNullable<OpenPoolStoreOptions['onLockEvent']> = ({
    type,
  }) => {
    if (type === 'acquired') this.held++
    else if (type === 'released') this.held--
    if (this.held > 0) return
    for (const resolve of this.waiting) resolve()
    this.waiting.clear()
  }

  /**
   * Resolves once no lock is owned. An operation still waiting for its first
   * lock isn't counted, so a lock another process holds never delays this.
   */
  released(): Promise<void> {
    if (this.held === 0) return Promise.resolve()
    return new Promise((resolve) => this.waiting.add(resolve))
  }
}

export type PoolRefreshBackoff = {
  nextRetryAt: number
  tokenHash: string
  retryCount: number
}

export type PoolPendingObservation = {
  credentialEpoch: number | undefined
  identity: string | undefined
  observation: QuotaObservation
}

/** Relogin starts fresh; refresh keeps the epoch, and duplicate identities isolate. */
export function poolAccountKey(
  row: Pick<PoolRow, 'id' | 'credentialEpoch'>,
): string {
  return JSON.stringify([row.id, row.credentialEpoch ?? null])
}

export function poolFileKey(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return '-'
  }
}

export function poolOAuthAccess(
  row: PoolRow,
):
  | { access: string; expires: number | undefined; refresh: string }
  | undefined {
  const credential = row.credential
  if (credential?.type !== 'oauth') return undefined
  return {
    access: credential.access ?? '',
    expires: credential.expires,
    refresh: credential.refresh,
  }
}

export function mergePoolObservation(
  stored: unknown,
  observation: QuotaObservation,
): unknown {
  try {
    return mergeQuotaObservation(stored, observation)
  } catch {
    return stored
  }
}

/** Keeps observations visible while their asynchronous store writes catch up. */
export function rememberPoolObservation(
  pending: Map<string, PoolPendingObservation[]>,
  row: PoolRow,
  observation: QuotaObservation,
): void {
  const key = poolAccountKey(row)
  pending.set(
    key,
    [
      ...(pending.get(key) ?? []),
      {
        credentialEpoch: row.credentialEpoch,
        identity: row.identity,
        observation,
      },
    ].slice(-PENDING_OBSERVATIONS_PER_ROW),
  )
}

/** Never carries a pending reading onto a replaced credential or identity. */
export function applyPendingPoolObservations(
  row: PoolRow,
  pending: ReadonlyMap<string, readonly PoolPendingObservation[]>,
  now: number,
): PoolRow {
  let next = row
  for (const entry of pending.get(poolAccountKey(row)) ?? []) {
    if (
      !(now - entry.observation.checkedAt <= PENDING_OBSERVATION_MAX_AGE_MS) ||
      entry.credentialEpoch !== row.credentialEpoch ||
      entry.identity !== row.identity
    )
      continue
    next = {
      ...next,
      quota: mergePoolObservation(next.quota, entry.observation),
    }
  }
  return next
}

/**
 * Provider/network failures use the OAuth backoff policy. Local lock failures
 * retry soon: a day-long provider backoff would strand a healthy account.
 */
export function nextPoolRefreshBackoff(
  refreshToken: string,
  error: unknown,
  now: number,
  previous: PoolRefreshBackoff | undefined,
): PoolRefreshBackoff {
  const tokenHash = hashRefreshToken(refreshToken)
  const fromProvider =
    typeof (error as { status?: unknown } | null)?.status === 'number' ||
    isTransientRefreshError(error)
  if (fromProvider) {
    const built = buildRefreshOperationError({
      error,
      now,
      refreshToken,
      ...(previous
        ? {
            previous: {
              message: '',
              checkedAt: now,
              nextRetryAt: previous.nextRetryAt,
              retryCount: previous.retryCount,
              tokenHash: previous.tokenHash,
            },
          }
        : {}),
    })
    return {
      nextRetryAt: built.nextRetryAt,
      tokenHash,
      retryCount: built.retryCount,
    }
  }
  return {
    nextRetryAt: now + LOCAL_REFRESH_RETRY_MS,
    tokenHash,
    retryCount: previous?.tokenHash === tokenHash ? previous.retryCount : 0,
  }
}

/**
 * When each account that has no sendable access token may try refreshing again.
 * The caller decides whether a token is sendable, because OpenCode and Pi check
 * different things first: OpenCode re-reads the row and refuses one the vault
 * now serves, while Pi refuses every local row while it is in vault mode.
 */
export function poolRefreshBackoffFor(
  rows: readonly PoolRow[],
  backoff: ReadonlyMap<string, PoolRefreshBackoff>,
  now: number,
  usableToken: (row: PoolRow, now: number) => string | undefined,
): Map<string, number> {
  const out = new Map<string, number>()
  for (const row of rows) {
    if (usableToken(row, now)) continue
    const own = backoff.get(row.id)
    out.set(
      row.id,
      own && own.nextRetryAt > now
        ? own.nextRetryAt
        : now + LOCAL_REFRESH_RETRY_MS,
    )
  }
  return out
}
