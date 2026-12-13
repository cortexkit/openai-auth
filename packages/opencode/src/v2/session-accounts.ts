// The account currently serving each OpenCode 2 session.
//
// `chooseAccount` records the account of every agent-loop (primary) request,
// in every routing mode. In the ordered modes a session's title, compaction
// and generate requests follow that account, and keep-warm must warm only
// that account. OpenCode 2 runs setup once per location, so the record is
// kept per server process and account store, not per location: every
// location's adapter reads and writes the same map, and a location's reload
// or disposal loses nothing.

import { resolve } from 'node:path'
import type { AccountPaths } from '@cortexkit/openai-auth-core/internal'
import { PackageVersion } from '../version'

/** Most sessions whose current account is remembered. */
export const MAX_SESSION_ACCOUNTS = 1024

/** Read-only access to the account currently serving each session. */
export interface ActiveAccounts {
  /**
   * The account of the session's latest agent-loop request, or undefined
   * when none was recorded in this process or the session was evicted or
   * deleted since. Reading does not count as use for eviction.
   */
  activeAccount(sessionId: string): string | undefined
}

export class SessionAccounts implements ActiveAccounts {
  // Map order is the eviction order: the first key is the session whose
  // account was recorded longest ago.
  private readonly accounts = new Map<string, string>()
  private readonly limit: number

  constructor(limit = MAX_SESSION_ACCOUNTS) {
    this.limit = Math.max(1, limit)
  }

  /** Records the session's latest agent-loop account and marks it most recent. */
  record(sessionId: string, accountId: string): void {
    this.accounts.delete(sessionId)
    this.accounts.set(sessionId, accountId)
    while (this.accounts.size > this.limit) {
      const oldest = this.accounts.keys().next().value
      if (oldest === undefined) break
      this.accounts.delete(oldest)
    }
  }

  activeAccount(sessionId: string): string | undefined {
    return this.accounts.get(sessionId)
  }

  forget(sessionId: string): void {
    this.accounts.delete(sessionId)
  }

  get size(): number {
    return this.accounts.size
  }
}

// Let older locations keep their instances; a new release builds its own.
const registryKey = Symbol.for(
  `@cortexkit/openai-auth/opencode2-session-accounts/${PackageVersion}`,
)
const primarySendsKey = Symbol.for(
  `@cortexkit/openai-auth/opencode2-primary-sends/${PackageVersion}`,
)
const processState = globalThis as typeof globalThis & {
  [registryKey]?: Map<string, SessionAccounts>
  [primarySendsKey]?: WeakMap<SessionAccounts, SessionAccounts>
}
const entries = processState[registryKey] ?? new Map<string, SessionAccounts>()
processState[registryKey] = entries
// Keep the last actual send separate from the last routing selection.
const primarySends =
  processState[primarySendsKey] ??
  new WeakMap<SessionAccounts, SessionAccounts>()
processState[primarySendsKey] = primarySends

export function observeSessionSend(
  accounts: SessionAccounts,
  sessionId: string,
  accountId: string,
  primary: boolean,
): string | undefined {
  let sends = primarySends.get(accounts)
  const previous = sends?.activeAccount(sessionId)
  if (primary) {
    if (!sends) {
      sends = new SessionAccounts()
      primarySends.set(accounts, sends)
    }
    sends.record(sessionId, accountId)
  }
  return previous
}

export function forgetSessionSends(
  accounts: SessionAccounts,
  sessionId: string,
) {
  primarySends.get(accounts)?.forget(sessionId)
}

/**
 * The process's one session-account registry for this account store. Never
 * released: like the session pins, it lives until the server process exits,
 * so a location's reload still finds each session's account. Its size stays
 * bounded by MAX_SESSION_ACCOUNTS.
 */
export function acquireSessionAccounts(paths: AccountPaths): SessionAccounts {
  // Relative and absolute paths to the same store give the same key, as for
  // the session pins.
  const key = JSON.stringify([
    resolve(paths.configPath),
    resolve(paths.statePath),
  ])
  let accounts = entries.get(key)
  if (!accounts) {
    accounts = new SessionAccounts()
    entries.set(key, accounts)
  }
  return accounts
}
