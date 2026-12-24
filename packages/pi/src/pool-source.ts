// Pi's account pool as the request path's source of fallback accounts.
//
// The pool lives in Pi's own openai-auth files (`paths.ts`), in the format of
// `@cortexkit/common-auth/store`: each row's credential, recorded wire
// identity and quota map. A config written before the pool existed holds only
// the legacy roster; the first read turns it into a pool in the background
// (`store.initialize`, which keeps every roster row), and until that write
// lands no pool row serves.
//
// Nothing a request does may wait on a store lock:
//
// - Rows are read into memory. A request re-reads them only when the files
//   changed since the last read, lock-free and within `POOL_READ_BUDGET_MS`;
//   past it the last snapshot serves and the read finishes for the next
//   request.
// - A token is refreshed through the store (`store.refresh`, which holds the
//   row's lock and the provider-wide lock), always in the background: a
//   token inside the refresh window is still used meanwhile, and a row whose
//   token has run out sits out the requests made before its refresh lands.
//   Only a command (`pollRows`) waits for a refresh.
// - Quota observed on responses and WebSocket frames is merged into the
//   in-memory rows at once, so the next routing decision sees it, and written
//   to the store in the background, one write at a time per row.
// - Unknown quota blocks admission (`@cortexkit/common-auth/routing`), so no
//   row may stay without a reading: every row gets a quota poll as soon as
//   this process sees it, and admission asks for another whenever it refuses
//   a row for want of one.
//
// The OpenCode package's `core/pool-account-source.ts` is the same source for
// OpenCode; this one has no migration bookkeeping and no legacy refresh locks,
// because no Pi build before this one refreshed or routed pool accounts.

import { type QuotaObservation, quotaCodec } from '@cortexkit/common-auth/quota'
import {
  type OpenPoolStoreOptions,
  openPoolStore,
  type PoolLoad,
  type PoolRow,
  type PoolStore,
  type ProviderRefresh,
  type PullRequest,
} from '@cortexkit/common-auth/store'
import {
  type AccountPaths,
  type AccountStorage,
  applyPendingPoolObservations,
  type PoolRefreshBackoff as BackoffEntry,
  type CertificateError,
  CertificateFailures,
  poolFileKey as fileKey,
  HeldPoolLocks,
  hashRefreshToken,
  mergePoolObservation,
  nextPoolRefreshBackoff,
  type OAuthQuotaSnapshot,
  poolOAuthAccess as oauthAccess,
  type PoolPendingObservation as PendingObservation,
  POOL_LOCK_RELEASE_WAIT_MS,
  poolRefreshBackoffFor,
  refreshBeforeExpiryMs,
  rememberPoolObservation,
  restampChatgptSeat,
  sameChatgptAccount,
  sameChatgptIdentity,
} from '@cortexkit/openai-auth-core/internal'
import {
  observationFromSnapshot,
  quotaReadAt,
} from '@cortexkit/openai-auth-core/pool-quota'
import { identityOfToken } from './main-account.ts'

/**
 * Longest a request waits for a lock-free re-read of the pool files before
 * it goes ahead with the previous snapshot. A read of these small files
 * normally takes well under a millisecond; the budget only bounds a
 * pathological disk.
 */
export const POOL_READ_BUDGET_MS = 500

/** Minimum interval between two quota-poll requests this process makes for the same row. */
export const POOL_PULL_RETRY_MS = 15_000

/** One quota poll of a row: the full snapshot, for display, and its observation. */
export interface RowPoll {
  snapshot: OAuthQuotaSnapshot
  observation: QuotaObservation
}

export interface PiPoolView {
  /** True once the pool reads as ready; its rows may serve requests. */
  active: boolean
  rows: readonly PoolRow[]
}

export interface PiPoolSourceDeps {
  /** Read on every use, so the source follows the configured store path. */
  paths: () => AccountPaths
  /** Refreshes one OAuth credential with the provider. */
  refreshProvider: ProviderRefresh
  /** Polls one row's quota. */
  pullQuota: (request: PullRequest) => Promise<RowPoll>
  now?: () => number
  readBudgetMs?: number
  pullRetryMs?: number
  /** Overrides `POOL_LOCK_RELEASE_WAIT_MS`, the longest `dispose` takes (tests). */
  disposeWaitMs?: number
  /** Pass-through store options (tests). */
  store?: Partial<
    Pick<
      OpenPoolStoreOptions,
      'lockOptions' | 'rowLockOptions' | 'hold' | 'onStep'
    >
  >
  log?: {
    info(message: string, meta?: Record<string, unknown>): void
    warn(message: string, meta?: Record<string, unknown>): void
  }
  /**
   * True while Pi is in vault mode (connected to the Claustrum vault). The
   * pool is then set aside: no row is refreshed, polled, offered a bearer or
   * written, and a legacy config is not converted, so the files stay exactly
   * as they are until Pi disconnects. Read on every use.
   */
  vaultMode?: () => boolean
  /** Re-read whether the vault is connected before writing queued local observations. */
  vaultAuthority?: () => Promise<'host' | 'local' | 'vault' | 'unreadable'>
}

type Snapshot = PiPoolView & { key: string | undefined; readAt: number }

type PollResultForCredential = Pick<PoolRow, 'credentialEpoch' | 'identity'> & {
  snapshot: OAuthQuotaSnapshot
}

/** How one row's quota poll ended, for the `/openai` quota check. */
export interface PoolPollResult {
  id: string
  ok: boolean
  error?: string
}

/**
 * Settles with `read` if it settles within `budgetMs`, otherwise with the
 * value `stale` returns at that moment. A rejection within the budget is
 * passed on; one after it is dropped, because the caller has moved on.
 */
export function settleWithinBudget<T>(
  read: Promise<T>,
  budgetMs: number,
  stale: () => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(stale()), budgetMs)
    timer.unref?.()
    read.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

const noopLog: NonNullable<PiPoolSourceDeps['log']> = {
  info() {},
  warn() {},
}

export class PiPoolSource {
  private readonly deps: PiPoolSourceDeps
  private readonly now: () => number
  private readonly log: NonNullable<PiPoolSourceDeps['log']>
  private snapshot: Snapshot = {
    active: false,
    rows: [],
    key: undefined,
    readAt: 0,
  }
  private inflightRead: { key: string; promise: Promise<Snapshot> } | undefined
  private store: (AccountPaths & { store: PoolStore }) | undefined
  private immediateStore: typeof this.store
  private readonly stores = new Set<PoolStore>()
  private readonly locks = new HeldPoolLocks()
  private disposal: Promise<void> | undefined
  private initializing:
    | { configPath: string; promise: Promise<void> }
    | undefined
  private readonly refreshing = new Map<string, Promise<void>>()
  private readonly backoff = new Map<string, BackoffEntry>()
  private readonly rotated = new Map<string, PoolRow['credential']>()
  private readonly pending = new Map<string, PendingObservation[]>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly lastPull = new Map<string, number>()
  private readonly quotaPulls = new Map<
    string,
    Promise<QuotaObservation | undefined>
  >()
  private readonly polled = new Set<string>()
  private readonly pollOutcomes = new Map<string, PoolPollResult>()
  private readonly certificateFailures = new CertificateFailures()
  private readonly polledSnapshots = new Map<string, PollResultForCredential>()
  private disposed = false

  constructor(deps: PiPoolSourceDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? noopLog
  }

  // -------------------------------------------------------------------------
  // Rows
  // -------------------------------------------------------------------------

  /** The rows as last read; never touches the disk. */
  peek(): PiPoolView {
    return { active: this.snapshot.active, rows: this.snapshot.rows }
  }

  /**
   * The rows for one request: the snapshot when the files are unchanged
   * (two `stat`s), otherwise a lock-free re-read the request waits for at
   * most the read budget.
   */
  async current(): Promise<PiPoolView> {
    const key = this.filesKey()
    if (this.snapshot.key === key) return this.peek()
    const settled = await settleWithinBudget(
      this.startRead(key),
      this.deps.readBudgetMs ?? POOL_READ_BUDGET_MS,
      () => this.snapshot,
    )
    return { active: settled.active, rows: settled.rows }
  }

  /** Reads the rows now (the extension's first read, commands, and tests). */
  async load(): Promise<PiPoolView> {
    const snapshot = await this.startRead(this.filesKey())
    return { active: snapshot.active, rows: snapshot.rows }
  }

  /** The store the rows live in, for account management. */
  poolStore(): PoolStore {
    return this.storeFor(this.deps.paths())
  }

  private filesKey(): string {
    const paths = this.deps.paths()
    return `${paths.configPath}|${fileKey(paths.configPath)}|${fileKey(paths.statePath)}`
  }

  private storeFor(paths: AccountPaths, persistQuota = false): PoolStore {
    const cached = persistQuota ? this.immediateStore : this.store
    if (
      cached?.configPath === paths.configPath &&
      cached.statePath === paths.statePath
    )
      return cached.store
    const store = openPoolStore({
      provider: 'openai',
      configPath: paths.configPath,
      statePath: paths.statePath,
      quota: quotaCodec,
      // A row saved with only its workspace id is the same account as a seat
      // of that workspace until a refresh restamps it.
      sameAccount: sameChatgptAccount,
      coalesceQuota: !persistQuota,
      now: this.now,
      pull: (request) => this.coalescedPull(request),
      onPullFailure: (rowId, error) => {
        // The store's own message hides why the poll failed.
        const message =
          this.certificateFailures.get('check', rowId)?.message ?? error.message
        this.pollOutcomes.set(rowId, {
          id: rowId,
          ok: false,
          error: message,
        })
        this.log.warn('pool quota poll failed', {
          rowId,
          kind: error.kind,
          error: message,
        })
      },
      logger: this.log,
      onLockEvent: this.locks.observe,
      ...this.deps.store,
      onStep: async (step, info) => {
        await this.deps.store?.onStep?.(step, info)
        // Enrollment can change while an operation waits for locks or the
        // provider, so check again before writing local account data.
        // Explicit menu settings also describe vault accounts and remain writable.
        if (
          info.operation !== 'updateSettings' &&
          step.startsWith('before-') &&
          (this.deps.vaultAuthority
            ? (await this.deps.vaultAuthority()) !== 'local'
            : this.setAside())
        )
          throw new Error(
            'Local account writes are disabled while connected to the vault.',
          )
      },
    })
    const entry = { ...paths, store }
    if (persistQuota) this.immediateStore = entry
    else this.store = entry
    this.stores.add(store)
    return store
  }

  private startRead(key: string): Promise<Snapshot> {
    if (this.inflightRead?.key === key) return this.inflightRead.promise
    const readAt = this.now()
    const promise = this.read(key, readAt)
    const entry = { key, promise }
    this.inflightRead = entry
    const clear = () => {
      if (this.inflightRead === entry) this.inflightRead = undefined
    }
    promise.then(clear, clear)
    return promise
  }

  private async read(key: string, readAt: number): Promise<Snapshot> {
    const paths = this.deps.paths()
    let load: PoolLoad
    try {
      load = await this.storeFor(paths).read()
    } catch (error) {
      this.log.warn('account pool read failed', {
        error: error instanceof Error ? error.message : String(error),
      })
      // An unreadable file keeps the last good rows rather than dropping
      // every account from routing.
      return this.snapshot
    }
    if (load.status === 'pending-migration') {
      if (!this.setAside()) this.initialize(paths)
    } else if (load.status === 'error') {
      this.log.warn('account pool is unreadable', {
        file: load.file,
        reason: load.reason,
      })
    }
    const next: Snapshot =
      load.status === 'ready'
        ? { active: true, rows: load.rows, key, readAt }
        : { active: false, rows: [], key, readAt }
    if (readAt >= this.snapshot.readAt) {
      this.snapshot = { ...next, rows: this.withLocalState(next.rows) }
    }
    if (this.snapshot.active) this.pollUnseenRows()
    return this.snapshot
  }

  /**
   * Turns a config written before the pool existed into the pool's format,
   * once per config path, in the background. The store keeps the legacy
   * roster rows; the write changes the files' key, so the next request
   * re-reads them as a ready pool.
   */
  private initialize(paths: AccountPaths): void {
    if (this.disposed || this.initializing?.configPath === paths.configPath)
      return
    const promise = this.storeFor(paths)
      .initialize()
      .then(
        (outcome) => {
          this.log.info('account pool initialized', { status: outcome.status })
        },
        (error: unknown) => {
          this.log.warn('account pool initialization failed', {
            error: error instanceof Error ? error.message : String(error),
          })
          // Let a later read try again.
          if (this.initializing?.promise === promise)
            this.initializing = undefined
        },
      )
    this.initializing = { configPath: paths.configPath, promise }
  }

  /**
   * Re-applies what this process knows and the files may not show yet: a
   * credential it rotated whose write a concurrent read missed, and quota it
   * observed whose store write has not landed.
   */
  private withLocalState(rows: readonly PoolRow[]): PoolRow[] {
    const now = this.now()
    return rows.map((row) => {
      let next = row
      const rotated = this.rotated.get(row.id)
      if (rotated?.type === 'oauth' && row.credential?.type === 'oauth') {
        const fileStamp = row.credential.lastRefreshedAt ?? 0
        const ownStamp = rotated.lastRefreshedAt ?? 0
        if (fileStamp >= ownStamp) this.rotated.delete(row.id)
        else next = { ...next, credential: rotated }
      }
      return applyPendingPoolObservations(next, this.pending, now)
    })
  }

  private replaceRow(id: string, update: (row: PoolRow) => PoolRow): void {
    this.snapshot = {
      ...this.snapshot,
      rows: this.snapshot.rows.map((row) =>
        row.id === id ? update(row) : row,
      ),
    }
  }

  // -------------------------------------------------------------------------
  // Quota
  // -------------------------------------------------------------------------

  /**
   * Polls every row this process has not polled for its current credential:
   * at the first read, a row added since, and a replaced credential. Never
   * waits.
   */
  private pollUnseenRows(): void {
    if (this.disposed || this.setAside()) return
    for (const row of this.snapshot.rows) {
      // An enabled OAuth row torn by a replace that stopped between its two
      // writes is never a candidate until a store write completes it. The
      // poll's pull is such a write (it completes the row before reading the
      // credential), so it is polled too; the store's own `load()` would fire
      // the same pull, but this source reads with `read()`.
      const torn = row.torn === true && row.enabled
      if (!(row.candidate || torn) || row.type !== 'oauth') continue
      const key = `${row.id}\u0000${row.credentialEpoch ?? 0}\u0000${row.identity ?? ''}`
      if (this.polled.has(key)) continue
      this.polled.add(key)
      this.requestReading(row.id, true)
    }
  }

  /**
   * Asks the store for a quota poll of one row, at most once per
   * `POOL_PULL_RETRY_MS` unless `force`. Admission calls this for every row
   * it refuses for want of a reading. First-reading admission may join the
   * returned promise; callers with an existing reading remain nonblocking.
   */
  requestReading(
    id: string,
    force = false,
    store?: PoolStore,
  ): Promise<void> | undefined {
    if (this.disposed || this.setAside()) return
    store ??= this.poolStore()
    const now = this.now()
    const last = this.lastPull.get(id)
    if (
      !force &&
      last !== undefined &&
      now - last < (this.deps.pullRetryMs ?? POOL_PULL_RETRY_MS)
    )
      return store.pullsSettled()
    this.lastPull.set(id, now)
    store.requestReading(id)
    return store.pullsSettled()
  }

  private coalescedPull(
    request: PullRequest,
  ): Promise<QuotaObservation | undefined> {
    const key = JSON.stringify([
      this.deps.paths().configPath,
      request.id,
      request.credentialEpoch,
      request.identity,
    ])
    const pending = this.quotaPulls.get(key)
    if (pending) return pending
    const pull = this.pull(request).finally(() => this.quotaPulls.delete(key))
    this.quotaPulls.set(key, pull)
    return pull
  }

  private async pull(
    request: PullRequest,
  ): Promise<QuotaObservation | undefined> {
    let poll: RowPoll
    try {
      poll = await this.deps.pullQuota(request)
    } catch (error) {
      this.certificateFailures.note('check', request.id, error)
      this.pollOutcomes.set(request.id, {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
    // Recording the reading would take the store's locks again, which this
    // process may not live to release.
    if (this.disposed)
      throw new Error('the quota poll ended after the pool was closed')
    this.certificateFailures.note('check', request.id)
    this.pollOutcomes.set(request.id, { id: request.id, ok: true })
    const row = this.snapshot.rows.find((r) => r.id === request.id)
    if (
      row &&
      row.credentialEpoch === request.credentialEpoch &&
      sameChatgptIdentity(row.identity, request.identity)
    ) {
      this.polledSnapshots.set(request.id, {
        credentialEpoch: row.credentialEpoch,
        identity: row.identity,
        snapshot: poll.snapshot,
      })
      this.applyObservation(row, poll.observation)
    }
    return poll.observation
  }

  private applyObservation(row: PoolRow, observation: QuotaObservation): void {
    rememberPoolObservation(this.pending, row, observation)
    this.replaceRow(row.id, (current) => ({
      ...current,
      quota: mergePoolObservation(current.quota, observation),
      needsFirstReading: false,
    }))
  }

  /**
   * Records a quota snapshot that arrived with a response or a WebSocket
   * frame sent with `accessToken` on row `rowId`. A token whose own identity
   * differs from the row's recorded one belongs to another account and is
   * dropped. The store write is queued; this returns at once.
   */
  recordSnapshot(
    rowId: string,
    snapshot: Record<string, unknown>,
    accessToken: string,
    complete: boolean,
  ): void {
    if (!this.snapshot.active || this.disposed || this.setAside()) return
    const row = this.snapshot.rows.find((r) => r.id === rowId)
    if (row?.type !== 'oauth') return
    // The token must be the row's own: its wire identity matches the row's
    // recorded one, or, when either is unknown, it is the row's current
    // access token. Anything else describes another account.
    const tokenIdentity = identityOfToken(accessToken)
    const belongs =
      tokenIdentity && row.identity
        ? sameChatgptAccount(row.identity, tokenIdentity)
        : oauthAccess(row)?.access === accessToken
    if (!belongs) return
    const observation = observationFromSnapshot(snapshot, this.now(), complete)
    if (!observation) return
    this.applyObservation(row, observation)
    if (row.credentialEpoch === undefined) return
    const attribution = {
      credentialEpoch: row.credentialEpoch,
      ...(row.identity !== undefined ? { identity: row.identity } : {}),
    }
    const store = this.storeFor(this.deps.paths())
    const previous = this.writes.get(row.id) ?? Promise.resolve()
    const write = previous
      .then(async () => {
        if (
          this.deps.vaultAuthority
            ? (await this.deps.vaultAuthority()) !== 'local'
            : this.setAside()
        )
          return
        return store.recordQuota(row.id, attribution, observation)
      })
      .catch((error: unknown) => {
        this.log.warn('pool quota not recorded', {
          rowId: row.id,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    this.writes.set(row.id, write)
    void write.finally(() => {
      if (this.writes.get(row.id) === write) this.writes.delete(row.id)
    })
  }

  /**
   * The row `accessToken` belongs to, for a WebSocket frame: the row whose
   * recorded ChatGPT identity matches the token's, or, when either identity
   * is unknown, the row holding exactly this token.
   */
  rowForToken(accessToken: string): PoolRow | undefined {
    const identity = identityOfToken(accessToken)
    const rows = this.snapshot.rows
    // An exact seat wins; a row saved with only its workspace id matches a
    // seat of that workspace until a refresh restamps it.
    return (
      (identity && rows.find((row) => row.identity === identity)) ||
      rows.find((row) =>
        identity && row.identity
          ? sameChatgptAccount(row.identity, identity)
          : oauthAccess(row)?.access === accessToken,
      )
    )
  }

  // -------------------------------------------------------------------------
  // Tokens
  // -------------------------------------------------------------------------

  /**
   * Starts a refresh, through the store, of every candidate row whose token
   * is missing, run out or inside the refresh window; rows in a refresh
   * backoff are left alone. Requests wait only for rows without a usable
   * token; a still-valid token refreshes in the background. Never rejects.
   */
  prepareTokens(
    rows: readonly PoolRow[],
    settings: AccountStorage | null,
    { waitForAll = false } = {},
  ): Promise<void> {
    if (this.disposed || this.setAside()) return Promise.resolve()
    const now = this.now()
    const windowMs = refreshBeforeExpiryMs(settings)
    const runs: Promise<void>[] = []
    for (const row of rows) {
      if (!row.candidate) continue
      const token = oauthAccess(row)
      if (!token) continue
      const left = (token.expires ?? 0) - now
      const usable = this.usableToken(row, now)
      const due = !usable || left <= windowMs
      if (!due || this.refreshBackedOff(row, now)) continue
      const refreshed = this.refresh(row.id)
      if (waitForAll || !usable) runs.push(refreshed)
    }
    return Promise.all(runs).then(() => {})
  }

  refreshDueTokens(
    rows: readonly PoolRow[],
    settings: AccountStorage | null,
  ): Promise<void> {
    return this.prepareTokens(rows, settings, { waitForAll: true })
  }

  /** True while a failed refresh of this row's current refresh token may not be retried. */
  refreshBackedOff(row: PoolRow, now = this.now()): boolean {
    const token = oauthAccess(row)
    if (!token) return false
    const own = this.backoff.get(row.id)
    return Boolean(
      own &&
        own.tokenHash === hashRefreshToken(token.refresh) &&
        own.nextRetryAt > now,
    )
  }

  /** The bearer to send for a row, or undefined when it holds no unexpired token. */
  usableToken(row: PoolRow, now = this.now()): string | undefined {
    if (this.setAside()) return undefined
    const token = oauthAccess(row)
    if (!token?.access.trim()) return undefined
    if (typeof token.expires !== 'number' || token.expires <= now)
      return undefined
    return token.access
  }

  private refresh(id: string): Promise<void> {
    const inflight = this.refreshing.get(id)
    if (inflight) return inflight
    const run = this.runRefresh(id).finally(() => {
      if (this.refreshing.get(id) === run) this.refreshing.delete(id)
    })
    this.refreshing.set(id, run)
    return run
  }

  private async runRefresh(id: string): Promise<void> {
    const before = this.snapshot.rows.find((row) => row.id === id)
    const refreshToken = before ? oauthAccess(before)?.refresh : undefined
    // The epoch of the row the store actually refreshed, read under its
    // locks. A rotation keeps it, so the rotated credential belongs to it.
    let refreshedEpoch: number | undefined
    const provider: ProviderRefresh = (credential, row) => {
      refreshedEpoch = row.credentialEpoch
      return this.deps.refreshProvider(credential, row)
    }
    try {
      const paths = this.deps.paths()
      const outcome = await this.storeFor(paths).refresh(id, provider, {
        refuse: () => (this.setAside() ? 'vault-mode' : undefined),
      })
      if (this.setAside()) return
      if (outcome.status === 'rotated') {
        this.certificateFailures.note('refresh', id)
        this.backoff.delete(id)
        this.rotated.set(id, outcome.credential)
        this.replaceRow(id, (row) => ({
          ...row,
          credential: outcome.credential,
          ...(outcome.identity !== undefined && row.identity === undefined
            ? { identity: outcome.identity }
            : {}),
        }))
        // The restamp is a second locked write; after shutdown began it is left
        // to the next refresh, like one that failed.
        if (!this.disposed)
          await this.restampSeat(id, outcome, refreshedEpoch, paths)
        return
      }
      if (outcome.status === 'identity-contradicted') {
        // The provider handed back a different account's tokens. The store has
        // already kept them on the row and disabled it, so this row stops
        // serving here too; backing off would only retry a row that is off.
        // The identities stay out of the log: they are ChatGPT account ids.
        this.backoff.delete(id)
        this.replaceRow(id, (row) => ({
          ...row,
          enabled: false,
          candidate: false,
        }))
        this.log.warn(
          'pool row disabled: its refresh returned a different account',
          { rowId: id },
        )
        return
      }
      this.recordRefreshFailure(id, refreshToken, new Error(outcome.reason))
    } catch (error) {
      this.recordRefreshFailure(id, refreshToken, error)
    }
  }

  /**
   * Rewrites a row saved with only its workspace id to the seat its refreshed
   * token names. A failure only logs: the row keeps serving under its old
   * identity, which still matches the seat, and the next refresh tries again.
   */
  private async restampSeat(
    id: string,
    outcome: { identity?: string; credential: { type: string } },
    credentialEpoch: number | undefined,
    paths: AccountPaths,
  ): Promise<void> {
    const access =
      outcome.credential.type === 'oauth'
        ? (outcome.credential as { access?: string }).access
        : undefined
    try {
      const seat = await restampChatgptSeat(this.storeFor(paths), id, {
        recorded: outcome.identity,
        access,
        credentialEpoch,
      })
      if (seat === undefined) return
      this.replaceRow(id, (row) =>
        row.identity !== outcome.identity ? row : { ...row, identity: seat },
      )
      this.log.info('pool row identity now names its ChatGPT seat', {
        rowId: id,
      })
    } catch (error) {
      this.log.warn('pool row seat identity not recorded', {
        rowId: id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private recordRefreshFailure(
    id: string,
    refreshToken: string | undefined,
    error: unknown,
  ): void {
    const certificate = this.certificateFailures.note('refresh', id, error)
    const shown = certificate ?? error
    this.log.warn('pool row refresh failed', {
      rowId: id,
      error: shown instanceof Error ? shown.message : String(shown),
    })
    // The next request may try again at once: the login is not at fault, and
    // the person sees the certificate text instead of a retry delay.
    if (certificate) return
    if (!refreshToken) return
    this.backoff.set(
      id,
      nextPoolRefreshBackoff(
        refreshToken,
        error,
        this.now(),
        this.backoff.get(id),
      ),
    )
  }

  /**
   * The certificate error that left a row (any row, or row `id`) without a
   * usable token (`refresh`) or a current quota reading (`check`).
   */
  certificateFailure(
    kind: 'refresh' | 'check',
    id?: string,
  ): CertificateError | undefined {
    for (const row of this.snapshot.rows) {
      if (!row.candidate || row.type !== 'oauth') continue
      if (id !== undefined && row.id !== id) continue
      if (kind === 'refresh' && this.usableToken(row)) continue
      const failure = this.certificateFailures.get(kind, row.id)
      if (failure) return failure
    }
    return undefined
  }

  /** Row id to the time a failed refresh may be retried, for rows with no usable token. */
  refreshBackoffFor(rows: readonly PoolRow[]): Map<string, number> {
    return poolRefreshBackoffFor(rows, this.backoff, this.now(), (row, now) =>
      this.usableToken(row, now),
    )
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  /**
   * Polls the quota of every candidate OAuth row through the store, the same
   * pull path the first and admission polls take, and resolves once every
   * poll has ended. Due tokens are refreshed first.
   * With `persistQuota`, successful readings reach disk before the poll
   * resolves instead of waiting for the normal batch write.
   */
  async pollRows(
    settings: AccountStorage | null,
    options: {
      ids?: readonly string[]
      skipReadWithinMs?: number
      persistQuota?: boolean
    } = {},
  ): Promise<PoolPollResult[]> {
    if (this.setAside()) return []
    const view = await this.load()
    if (!view.active || this.disposed) return []
    const now = this.now()
    const targets = view.rows.filter((row) => {
      if (!row.candidate || row.type !== 'oauth') return false
      if (options.ids && !options.ids.includes(row.id)) return false
      if (options.skipReadWithinMs === undefined) return true
      const readAt = quotaReadAt(row)
      return readAt === undefined || now - readAt >= options.skipReadWithinMs
    })
    if (targets.length === 0) return []
    await this.refreshDueTokens(targets, settings)
    const store = this.storeFor(this.deps.paths(), options.persistQuota)
    for (const row of targets) {
      this.pollOutcomes.delete(row.id)
      this.requestReading(row.id, true, store)
    }
    await store.pullsSettled()
    return targets.map((row) => {
      const outcome = this.pollOutcomes.get(row.id) ?? {
        id: row.id,
        ok: false,
        error: 'the quota poll did not run',
      }
      // A poll with the old token fails too, but not for the real reason.
      const certificate =
        !outcome.ok && this.certificateFailure('refresh', row.id)
      return certificate ? { ...outcome, error: certificate.message } : outcome
    })
  }

  /** The last provider poll attributed to this row's current login. */
  polledQuota(id: string): OAuthQuotaSnapshot | undefined {
    const row = this.snapshot.rows.find((value) => value.id === id)
    const poll = this.polledSnapshots.get(id)
    if (
      row &&
      poll &&
      row.credentialEpoch === poll.credentialEpoch &&
      row.identity === poll.identity
    )
      return poll.snapshot
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Whether Pi is in vault mode, which sets the whole pool aside. */
  private setAside(): boolean {
    return this.deps.vaultMode?.() === true
  }

  /**
   * Stop admission, submit accepted snapshots, drain each serving store, then
   * let every write that already owns a store lock finish and release it, so
   * the next Pi doesn't wait for the lock to expire. A write still waiting for
   * its first lock is dropped. Takes at most `POOL_LOCK_RELEASE_WAIT_MS`.
   */
  dispose(): Promise<void> {
    this.disposed = true
    this.disposal ??= settleWithinBudget(
      (async () => {
        await Promise.allSettled([...this.writes.values()])
        await Promise.all([...this.stores].map((store) => store.close()))
        await this.locks.released()
      })(),
      this.deps.disposeWaitMs ?? POOL_LOCK_RELEASE_WAIT_MS,
      () => undefined,
    )
    return this.disposal
  }

  /** Resolves once every queued quota write, poll, refresh and initialization has settled (tests). */
  async settled(): Promise<void> {
    for (;;) {
      const pending = [
        ...this.writes.values(),
        ...this.refreshing.values(),
        ...(this.initializing ? [this.initializing.promise] : []),
      ]
      await Promise.allSettled(pending)
      await Promise.all([...this.stores].map((store) => store.pullsSettled()))
      if (this.writes.size === 0 && this.refreshing.size === 0) {
        await this.disposal
        return
      }
    }
  }
}
