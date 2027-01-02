// Prompt-cache keep-warm on OpenCode 2.
//
// OpenCode 2 runs setup once per location, and one server process can hold
// several locations over the same account store. Keep-warm has to run once
// per store, not once per location: one manager, one timer and one target per
// session. So the manager lives in a process-wide registry keyed by the
// store's paths, like the session-account registry (`session-accounts.ts`).
// Each location holds it through `acquireCacheKeep` and brings its own pool
// source, vault, settings and capture hook. The manager is OpenCode 1's
// (`createCacheKeepManager` in `core/cachekeep.ts`), so the TTL profiles,
// caps, backoff, clock window, sustain and subagent limits are the same.
//
// A target is the final owned agent-loop HTTP request as the host sends it,
// keyed by the host's session id. It keeps the body, the headers a replay
// needs (never a credential), the pool row or vault route that served it,
// the ChatGPT account it was served as and which store served it. It never
// keeps a token. Every warm:
// - goes only to the account that serves the session now, read from the
//   session-account registry. A session with no recorded account, or one now
//   served by another account, is dropped and waits for its next real request;
// - resolves a fresh credential through a live location: the pool row's
//   token in local mode, or a new `vault.send` receipt in vault mode;
// - refuses a credential from the other store than the capture's, and backs
//   off. After enrolling with the vault or disconnecting from it, only the
//   next capture warms;
// - checks that the credential still signs in as the captured ChatGPT
//   account. A different login on the same row drops the target unsent.
//
// The holder count works like `acquireOpenCodeVault` (`core/shared-vault.ts`).
// A warm reads its dependencies from a location that still holds the
// manager, never from a released one. The last release stops the manager and
// waits a bounded time for a warm in flight to end.

import { resolve } from 'node:path'
import type {
  CacheKeepBodySource,
  CacheKeepLogger,
} from '@cortexkit/common-auth/cachekeep'
import {
  type Attempt,
  DEFAULT_MAX_RECORDS,
} from '@cortexkit/common-auth/opencode2'
import { isQuotaMap } from '@cortexkit/common-auth/quota'
import { sessionToolWait } from '@cortexkit/common-auth/routing-accessor'
import {
  type AccountPaths,
  type AccountStorage,
  BILLING_NOT_CHAINED,
  CACHE_KEEP_CAPS,
  type CacheKeepWindow,
  cacheKeepSettings,
  chatgptSeatOfToken,
  createCacheKeepManager,
  getCacheKeepWindow,
  hasVaultRoutingAccessor,
  type OpenAICacheKeepManager,
  type OpenAICacheKeepMeta,
  type OpenAiVault,
  readModelFromBody,
  shouldCaptureSessionCache,
  VaultBillingAttempt,
  type VaultBillingWarming,
} from '@cortexkit/openai-auth-core/internal'
import { getResolvedSettingsView } from '../config'
import type { OpenCodeLimitSource } from '../core/limit-source'
import type { PoolAccountSource } from '../core/pool-account-source'
import { planOrdered } from '../core/pool-routing'
import type { OpenAIAttemptData } from './adapter'
import { observeBillingResponse } from './billing-response'
import { acquireFrameMirror } from './frame-mirror'
import type { ActiveAccounts } from './session-accounts'

/**
 * How long the last location to release keep-warm waits for a warm request
 * still in flight. It equals the five-second limit setup's shutdown already
 * keeps for its other background work.
 */
export const CACHE_KEEP_JOIN_MS = 5_000

/**
 * Headers retained for the warm builder. Do not retain secrets such as
 * authorization or cookies. The warm's bearer and account header come from
 * the fresh credential.
 */
const REPLAY_HEADERS = [
  'accept',
  'originator',
  'session-id',
  'thread-id',
  'user-agent',
  'version',
  'x-client-request-id',
  'x-codex-beta-features',
  'x-codex-turn-metadata',
  'x-codex-window-id',
  'x-openai-internal-codex-responses-lite',
  'x-opencode-parent-session-id',
  'x-parent-session-id',
] as const

/** Headers the host puts on a subagent's requests, naming its parent session. */
const PARENT_HEADERS = ['x-opencode-parent-session-id', 'x-parent-session-id']

/** The keep-warm settings a location reads, from the `/openai` Cache section. */
export interface CacheKeepSettingsView {
  enabled: boolean
  subagents: boolean
  sustain: boolean
  /** The clock window; undefined means warm at any hour. */
  window: CacheKeepWindow | undefined
}

/** The saved keep-warm settings, read the way OpenCode 1 reads them. */
export function cacheKeepSettingsOf(
  storage: AccountStorage | null,
  configPath?: string,
): CacheKeepSettingsView {
  const view = getResolvedSettingsView(storage, configPath)
  const stored = cacheKeepSettings(view)
  return {
    enabled: stored?.enabled === true,
    subagents: stored?.subagents === true,
    sustain: stored?.sustain === true,
    window: getCacheKeepWindow({ ...view, cachekeep: stored }),
  }
}

/** What one location lends the shared manager while it holds it. */
export interface CacheKeepLocation {
  limits?: Pick<OpenCodeLimitSource, 'activity' | 'accountKey'>
  /** This location's pool source; a local-mode warm takes its token here. */
  source: Pick<PoolAccountSource, 'accessFor'>
  /** The account settings, read for each local-mode token. */
  storage: () => Promise<AccountStorage | null>
  /** This location's vault; a vault-mode warm gets a new receipt here. */
  vault: Pick<
    OpenAiVault,
    'authority' | 'owns' | 'send' | 'reportUsage' | 'routes'
  >
  /** The account serving each session now (the session-account registry). */
  accounts: ActiveAccounts
  /** This location's live keep-warm settings. */
  settings: () => CacheKeepSettingsView
  /**
   * The session's parent session, or undefined for a top-level session. A
   * throw leaves the request uncaptured.
   */
  parentOf?: (sessionID: string) => Promise<string | undefined>
  fetch: typeof fetch
  log?: CacheKeepLogger
}

/**
 * How the store's manager is built. Only the first location to acquire a
 * store's manager supplies these; in production every location passes the
 * same clock and timers.
 */
export interface CacheKeepManagerSetup {
  now: () => number
  /** Where a warm goes when its capture has no URL; captures always have one. */
  codexResponsesUrl: string
  setIntervalImpl?: typeof globalThis.setInterval
  clearIntervalImpl?: typeof globalThis.clearInterval
  /** How long the last release waits for a warm in flight. */
  joinTimeoutMs?: number
}

export type CacheKeepBody = (
  | { bodyText: string }
  | { body: CacheKeepBodySource }
) & {
  modelHint?: string
}

export type CacheKeepReplay = CacheKeepBody & {
  url: string
  headers: Headers
}

/** One owned HTTP request or completed WebSocket replay. */
export interface CacheKeepCaptureInput<
  A extends OpenAIAttemptData = OpenAIAttemptData,
> {
  /** The host's session id; the target key. */
  sessionID: string
  kind: string
  request: Request | CacheKeepReplay
  /** The account attempt that request belongs to. */
  attempt: Attempt<A>
}

/** One location's hold on its store's keep-warm manager. */
export interface CacheKeepLease {
  readonly manager: OpenAICacheKeepManager
  /** Updates the settings shared by every location over this account store. */
  configure(settings: Partial<CacheKeepSettingsView>): void
  /** Holds the session while a primary request selects a route or awaits its reply. */
  holdPrimary(sessionID: string, signal?: AbortSignal): () => void
  /** Releases all of the session's primary holds when its execution ends. */
  endPrimary(sessionID: string): void
  /** Claims the session's next capture at the primary transport's send hook. */
  beginPrimary(sessionID: string, transport: 'http' | 'ws'): symbol | undefined
  /**
   * Tracks an owned agent-loop request while keep-warm is on. Never throws:
   * a capture that cannot be made logs one warning and the request goes on.
   */
  capture(
    input: CacheKeepCaptureInput,
    order: symbol | undefined,
  ): Promise<void>
  /** Drops a session's target, for a session the host deleted. */
  forget(sessionID: string): void
  /**
   * Releases this location's hold. The last release stops the manager and
   * resolves once a warm in flight has ended, or after the join limit.
   */
  release(): Promise<void>
}

// Older bundles push holders without `registryShape`; see `live` in createEntry.
type Holder = { location: CacheKeepLocation; registryShape: number }
type SessionOrder = { sent: number; latest: number }
type Entry = {
  registryShape: number
  /**
   * The manager's other bundles can reach it through the registry; its own
   * `track` refuses (see createEntry). Leases of this shape track through
   * the `track` field instead.
   */
  manager: OpenAICacheKeepManager
  track: OpenAICacheKeepManager['track']
  settings: CacheKeepSettingsView
  holders: Holder[]
  joinTimeoutMs: number
  primarySessions: Map<string, SessionOrder>
  primaryOrders: WeakMap<symbol, { session: SessionOrder; sent: number }>
  primaryTurns: Map<string, Set<() => void>>
}

// OpenCode 1 and OpenCode 2 are separate bundle entries that one process may
// load more than once, so the registry lives on a process-wide symbol.
const registryKey = Symbol.for('@cortexkit/openai-auth/opencode2-cache-keep')
// Bump when a new bundle cannot reuse a previous bundle's manager or state.
const registryShape = 4
const processState = globalThis as typeof globalThis & {
  [registryKey]?: Map<string, Entry>
}
const entries = processState[registryKey] ?? new Map<string, Entry>()
processState[registryKey] = entries

/** Read the existing store's session state without starting a keep-warm manager. */
export function cacheKeepWarming(
  paths: AccountPaths,
  sessionID: string,
): VaultBillingWarming {
  const key = JSON.stringify([
    resolve(paths.configPath),
    resolve(paths.statePath),
  ])
  return entries.get(key)?.manager.warming(sessionID) ?? { on: false }
}

function createEntry(
  setup: CacheKeepManagerSetup,
  settings: CacheKeepSettingsView,
): Entry {
  const holders: Holder[] = []
  const primaryTurns: Entry['primaryTurns'] = new Map()
  // The newest holder lends the dependencies: after a location reloads, the
  // reloaded one serves its warms. Bundles from before the shape check join
  // any entry they find and push their own holders, whose session accounts
  // and settings know nothing of this bundle's targets, so only holders of
  // this shape lend.
  const live = () =>
    holders.findLast((holder) => holder.registryShape === registryShape)
      ?.location
  const need = () => {
    const location = live()
    if (!location) throw new Error('no location holds keep-warm')
    return location
  }
  const drop = (sessionKey: string, reason: string) => {
    manager.remove(sessionKey)
    live()?.log?.debug(`cachekeep dropped target (${reason})`, { sessionKey })
  }
  const localAccess = async (
    target: { accountId: string | undefined; meta: OpenAICacheKeepMeta },
    signal: AbortSignal,
  ) => {
    // A target captured through the vault never reads a local token, even
    // when a pool row has the same id.
    if (target.meta.credentialMode !== 'local')
      throw new Error(
        'a target captured in vault mode is not warmed with a local credential',
      )
    const accountId = target.accountId ?? 'main'
    const location = need()
    const storage = await location.storage()
    signal.throwIfAborted()
    const access = await location.source.accessFor(accountId, storage)
    if (!access) throw new Error(`pool row ${accountId} has no usable token`)
    return { token: access.token, identity: access.row.identity }
  }
  const manager: OpenAICacheKeepManager = createCacheKeepManager({
    host: 'opencode2',
    observeBillingSend(target, body, receipt, attempt) {
      if (!receipt.credentialId || !hasVaultRoutingAccessor()) return undefined
      const sessionId = target.meta.routingSessionId
      if (!sessionId) return undefined
      const model = target.meta.modelHint ?? readModelFromBody(body)
      if (model === undefined) return undefined
      const route = need()
        .vault.routes()
        .find((route) => route.id === target.accountId)
      const plan = planOrdered({
        rows: route
          ? [
              {
                id: route.id,
                kind: 'oauth',
                ...(isQuotaMap(route.quota) ? { quota: route.quota } : {}),
              },
            ]
          : [],
        now: setup.now(),
        placement: 'roster',
        mainId: null,
        rateLimitMarks: new Map(),
        refreshBackoff: new Map(),
        killswitch: new Map(),
        requestPull: () => {},
      })
      const record = new VaultBillingAttempt(
        sessionId,
        receipt,
        'keep_warm',
        model,
        attempt,
        (sessionId) => manager.warming(sessionId),
        route !== undefined &&
          plan.kind === 'send' &&
          plan.tiers[route.id] === 'free',
      )
      record.sentWithChain(BILLING_NOT_CHAINED)
      return {
        response: (response) => observeBillingResponse(record, response),
        failed: () => record.end(false, false),
      }
    },
    ...CACHE_KEEP_CAPS,
    now: setup.now,
    toolWait: sessionToolWait,
    isTurnActive: (sessionID) => primaryTurns.has(sessionID),
    ...(setup.setIntervalImpl
      ? { setIntervalImpl: setup.setIntervalImpl }
      : {}),
    ...(setup.clearIntervalImpl
      ? { clearIntervalImpl: setup.clearIntervalImpl }
      : {}),
    codexResponsesUrl: setup.codexResponsesUrl,
    fetchImpl: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      need().fetch(input, init)) as typeof fetch,
    logger: {
      debug: (message, data) => live()?.log?.debug(message, data),
      warn: (message, data) => live()?.log?.warn(message, data),
    },
    getWindow: () => live()?.settings().window,
    getSustain: () => live()?.settings().sustain === true,
    resolveLocal: localAccess,
    activity: {
      store: {
        get size() {
          return live()?.limits?.activity.size ?? 0
        },
        get: (sessionID) => live()?.limits?.activity.get(sessionID),
        forgetSession: (sessionID) =>
          live()?.limits?.activity.forgetSession(sessionID),
        recordAccepted: (input) =>
          live()?.limits?.activity.recordAccepted(input) ?? false,
      },
      accountKey: ({ target }) => {
        const location = live()
        const sessionID = target.meta.routingSessionId ?? target.sessionKey
        const accountId = target.accountId ?? 'main'
        return location?.accounts.activeAccount(sessionID) === accountId
          ? location.limits?.accountKey(accountId)
          : undefined
      },
    },
    vault: {
      owns: (routeId) => live()?.vault.owns(routeId) === true,
      authority: () => need().vault.authority(),
      reportUsage: (...args) => live()?.vault.reportUsage(...args),
      // Each warm reads the enrollment authority afresh and asks for its own
      // receipt. Undefined is the vault's own "refused before sending".
      send: async (routeId, dispatch, options) => {
        const location = need()
        const authority = await location.vault.authority()
        options.signal?.throwIfAborted()
        if (authority !== 'vault' && authority !== 'host') return undefined
        return location.vault.send(routeId, dispatch, options)
      },
    },
    // Asked before every warm, with the host session id the target is keyed
    // by. The target is dropped, unsent, when keep-warm (or subagent warming,
    // for a subagent) was turned off after its capture, or when the session
    // has no recorded account. When the recorded account differs from the
    // captured one, the manager itself drops the target.
    activeAccount: (sessionID) => {
      // Every capture records its session; a target without one is never
      // warmed on the captured account alone.
      if (sessionID === undefined) throw new Error('target has no session')
      const location = live()
      const settings = location?.settings()
      if (
        !location ||
        !settings ||
        !shouldCaptureSessionCache(sessionID, settings.enabled)
      ) {
        drop(sessionID, 'keep-warm is off')
        return undefined
      }
      if (
        !settings.subagents &&
        manager
          .status()
          .targets.some(
            (target) => target.sessionKey === sessionID && target.isSubagent,
          )
      ) {
        drop(sessionID, 'subagent warming is off')
        return undefined
      }
      const active = location.accounts.activeAccount(sessionID)
      if (active === undefined) {
        drop(sessionID, 'no account recorded for the session')
        return undefined
      }
      return active
    },
    verifyCredential: ({ target, mode }) => {
      if (target.meta.credentialMode !== mode)
        throw new Error(
          `a target captured in ${target.meta.credentialMode ?? 'an unknown'} mode is not warmed with a ${mode} credential`,
        )
    },
  })
  // Bundles from before the shape check also call `manager.track` on any
  // entry they find, with no send-order check, so a capture they finish late
  // would replace this bundle's newer target with an older body. Refuse them,
  // the way a retired entry refuses, and track this shape's captures through
  // the entry's own `track`.
  const track = manager.track.bind(manager)
  manager.track = () => ({ tracked: false, reason: 'unsupported' })
  return {
    registryShape,
    manager,
    track,
    settings,
    holders,
    joinTimeoutMs: setup.joinTimeoutMs ?? CACHE_KEEP_JOIN_MS,
    primarySessions: new Map(),
    primaryOrders: new WeakMap(),
    primaryTurns,
  }
}

/** OpenCode's model-visible keep-alive prompt is not user activity to capture. */
function isHostWarm(bodyText: string): boolean {
  try {
    const body = JSON.parse(bodyText)
    const last = Array.isArray(body.input) ? body.input.at(-1) : undefined
    if (last?.role !== 'user') return false
    const text =
      typeof last.content === 'string'
        ? last.content
        : Array.isArray(last.content)
          ? last.content
              .map((part: { text?: unknown }) =>
                typeof part?.text === 'string' ? part.text : '',
              )
              .join('')
          : ''
    return text.startsWith('This is a keep-alive request.')
  } catch {
    return false
  }
}

/** The headers a warm replays from a captured request. */
function replayHeadersOf(headers: Headers): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const name of REPLAY_HEADERS) {
    const value = headers.get(name)
    if (value) kept[name] = value
  }
  return kept
}

/**
 * Stops another bundle's entry for good. Its leases can still finish captures
 * after stop(), and tracking would rearm its manager, so refuse those first.
 */
function retire(entry: Entry) {
  entry.manager.track = () => ({ tracked: false, reason: 'unsupported' })
  entry.manager.stop()
}

/**
 * Gives one location a hold on the keep-warm manager this process keeps for
 * the account store. The first holder builds it; later ones share it.
 */
export function acquireCacheKeep(
  paths: AccountPaths,
  location: CacheKeepLocation,
  setup: CacheKeepManagerSetup,
): CacheKeepLease {
  // Relative and absolute paths to the same store give the same key, as for
  // the session pins and the session-account registry.
  const key = JSON.stringify([
    resolve(paths.configPath),
    resolve(paths.statePath),
  ])
  let entry = entries.get(key)
  if (entry?.registryShape !== registryShape) {
    if (entry) retire(entry)
    entry = createEntry(setup, location.settings())
    entries.set(key, entry)
  }
  const owned = entry
  const { primarySessions, primaryOrders, primaryTurns } = owned
  const heldTurns = new Set<() => void>()
  const endPrimary = (sessionID: string) => {
    for (const release of primaryTurns.get(sessionID) ?? []) release()
  }
  const mirror = acquireFrameMirror(paths)
  mirror.setEnabled(owned.settings.enabled)
  const holder: Holder = {
    location: { ...location, settings: () => owned.settings },
    registryShape,
  }
  owned.holders.push(holder)
  let released = false
  // An entry of another shape in the registry means an older bundle started
  // after this one and retired this entry; `reclaim` takes it back.
  const active = () => {
    if (released) return false
    const current = entries.get(key)
    return current === owned || current?.registryShape !== registryShape
  }
  // During an in-place update an older bundle can start a location after this
  // one. If it checks the shape, it retires this entry at that start and
  // publishes its own; its send-order check covers only its own sends, so a
  // capture it finishes late could become the warm target over this bundle's
  // newer one. The newer bundle wins instead: its next capture retires that
  // entry the same way and publishes this one again. The older location then
  // loses keep-warm until it reloads, which the update brings anyway. It
  // cannot take the entry back, because it retires only when a location
  // starts and its captures stop once the registry no longer holds its
  // entry. Only one manager ever warms. While retired, this manager kept its
  // targets, and the older bundle may have captured newer bodies for those
  // sessions meanwhile, so it starts again empty.
  const reclaim = () => {
    const current = entries.get(key)
    if (current === owned) return
    if (current) retire(current)
    for (const target of owned.manager.status().targets)
      owned.manager.remove(target.sessionKey)
    entries.set(key, owned)
  }

  const capture = async (
    input: CacheKeepCaptureInput,
    order: symbol | undefined,
  ) => {
    const { request, sessionID } = input
    const send = order === undefined ? undefined : primaryOrders.get(order)
    if (order !== undefined) primaryOrders.delete(order)
    const currentPrimary = () =>
      input.kind === 'primary' &&
      send !== undefined &&
      primarySessions.get(sessionID) === send.session &&
      send.sent >= send.session.latest
    try {
      const settings = holder.location.settings()
      if (
        !active() ||
        !shouldCaptureSessionCache(input.sessionID, settings.enabled)
      )
        return
      if (input.kind !== 'primary' && input.kind !== 'generate') return
      if (input.kind !== 'primary') {
        if ('clone' in request && isHostWarm(await request.clone().text())) {
          if (!active()) return
          // The shared manager cannot defer an existing target without resetting
          // its idle and retry counters. Let the host own warming until the next
          // real request instead of replaying the same cache twice.
          owned.manager.remove(input.sessionID)
        }
        return
      }
      if (!currentPrimary()) return
      const url = new URL(request.url)
      if (url.username || url.password) return
      const data = input.attempt.data
      const credentialMode =
        data?.kind === 'pool'
          ? 'local'
          : data?.kind === 'vault'
            ? 'vault'
            : undefined
      if (!credentialMode) return
      const headers = request.headers
      const isSubagent =
        PARENT_HEADERS.some((name) => headers.has(name)) ||
        (location.parentOf !== undefined &&
          (await location.parentOf(input.sessionID)) !== undefined)
      if (isSubagent && !settings.subagents) return
      const replay =
        'clone' in request
          ? { bodyText: await request.clone().text(), modelHint: undefined }
          : request
      const body =
        'body' in replay ? { body: replay.body } : { bodyText: replay.bodyText }
      const modelHint =
        replay.modelHint ??
        ('bodyText' in replay ? readModelFromBody(replay.bodyText) : undefined)
      if (!active() || !send || !currentPrimary()) return
      reclaim()
      send.session.latest = send.sent
      const chatgptAccountId = headers.get('chatgpt-account-id') ?? undefined
      const bearer = headers.get('authorization')
      const chatgptSeat = bearer?.startsWith('Bearer ')
        ? chatgptSeatOfToken(bearer.slice('Bearer '.length))
        : undefined
      owned.track({
        sessionKey: input.sessionID,
        ...body,
        accountId: input.attempt.accountId,
        isSubagent,
        meta: {
          replayHeaders: replayHeadersOf(headers),
          ...(modelHint !== undefined ? { modelHint } : {}),
          ...(chatgptAccountId ? { chatgptAccountId } : {}),
          ...(chatgptSeat ? { chatgptSeat } : {}),
          routingSessionId: input.sessionID,
          url: request.url,
          credentialMode,
        },
      })
    } catch (error) {
      location.log?.warn('cachekeep capture failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    manager: owned.manager,
    configure: (settings) => {
      Object.assign(owned.settings, settings)
      mirror.setEnabled(owned.settings.enabled)
    },
    holdPrimary(sessionID, signal) {
      if (!active() || signal?.aborted) return () => {}
      const turns = primaryTurns.get(sessionID) ?? new Set<() => void>()
      const release = () => {
        signal?.removeEventListener('abort', release)
        heldTurns.delete(release)
        if (turns.delete(release) && turns.size === 0)
          primaryTurns.delete(sessionID)
      }
      turns.add(release)
      primaryTurns.set(sessionID, turns)
      heldTurns.add(release)
      signal?.addEventListener('abort', release, { once: true })
      return release
    },
    endPrimary,
    beginPrimary: (sessionID, transport) => {
      if (!active()) return undefined
      // While the WebSocket builds a new baseline, do not warm the old body.
      if (transport === 'ws') owned.manager.remove(sessionID)
      if (!shouldCaptureSessionCache(sessionID, owned.settings.enabled)) {
        if (transport === 'ws') primarySessions.delete(sessionID)
        return undefined
      }
      const session = primarySessions.get(sessionID) ?? { sent: 0, latest: 0 }
      const sent = ++session.sent
      // HTTP only advances the baseline when the host reports its response.
      // A WebSocket send still retires the previous baseline immediately.
      if (transport === 'ws') session.latest = sent
      const order = Symbol()
      primaryOrders.set(order, { session, sent })
      primarySessions.delete(sessionID)
      primarySessions.set(sessionID, session)
      if (primarySessions.size > DEFAULT_MAX_RECORDS) {
        const oldest = primarySessions.keys().next().value
        if (oldest !== undefined) primarySessions.delete(oldest)
      }
      return order
    },
    capture,
    forget: (sessionID) => {
      endPrimary(sessionID)
      primarySessions.delete(sessionID)
      owned.manager.remove(sessionID)
    },
    async release() {
      if (released) return
      released = true
      for (const release of heldTurns) release()
      const index = owned.holders.indexOf(holder)
      if (index >= 0) owned.holders.splice(index, 1)
      // Holders an older bundle pushed do not keep this manager running.
      if (owned.holders.some((held) => held.registryShape === registryShape))
        return
      if (entries.get(key) === owned) entries.delete(key)
      // Stopping aborts a warm in flight; the tick it runs in then ends at
      // its next step. `tick()` returns that running tick, so awaiting it
      // joins the warm. With none running it is an empty tick.
      owned.manager.stop()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          owned.manager.tick().catch(() => {}),
          new Promise<void>((done) => {
            timer = setTimeout(done, owned.joinTimeoutMs)
            timer.unref?.()
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
