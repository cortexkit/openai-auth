// The OpenCode 2 server plugin: openai-auth's account pool on OpenCode 2's own
// OpenAI driver, through `@cortexkit/common-auth/opencode2`.
//
// What setup wires, in order:
// 1. The pool source (`core/pool-account-source.ts`) over the same config and
//    state files OpenCode 1 uses: the pool is the one authority for accounts
//    on both hosts.
// 2. This process's heartbeat and, while the migration switch
//    (`POOL_MIGRATION_ENABLED` in `../index.ts`, the one OpenCode 1 obeys)
//    is on, the background pool migration (`core/pool-lifecycle.ts`), with
//    OpenCode 1's `auth.json` as the login slot (`host-slot.ts`). An install
//    that has not migrated yet then migrates on the first OpenCode 2 start,
//    behind the same version fence as on OpenCode 1; until then the pool
//    serves nothing and pool requests are refused locally.
//
//    While the switch is off nothing migrates. An install that is already
//    migrated is served from its pool as below, without adoptions of later
//    slot logins (OpenCode 1 runs none either). On one that is not, the
//    plugin still sets the OpenAI reply idle default and installs gated hooks
//    to refuse a cached pool placeholder: no login methods, model rules or
//    vault. That install's accounts live in OpenCode 1's `auth.json` and
//    openai-auth's legacy roster, which only OpenCode 1's request path can
//    serve; OpenCode 2 keeps serving the ChatGPT login in
//    its own credential table through its built-in OpenAI plugin, and no
//    credential is read, copied or moved. Real host credentials pass through.
// 3. This host's Claustrum vault connection (`OpenAiVault` in the core
//    package, enrolled as `openai-auth-opencode`, the name OpenCode 1 uses),
//    While this host is enrolled (vault mode) its OpenAI accounts are the
//    only ones routed: no pool row is sent with, refreshed or polled. Nothing
//    above waits for its first roster read; the lifecycle's adoptions wait
//    for it in the background, and a vault-mode request for at most two
//    seconds before it is refused.
// 4. The hooks recipe (`installOpenCode2Auth`) with openai-auth's adapter
//    (`adapter.ts`): account choice, credential headers, request rewrites,
//    quota, refusals.
// 5. The ChatGPT logins (`login.ts`), writing into the pool; OpenCode 2's
//    credential table only ever receives a placeholder.
// 6. The model rules (`models.ts`).

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import {
  type Attempt,
  type ChooseAccountResult,
  installOpenCode2Auth,
  type OpenCode2AuthAdapter,
  OpenCode2AuthError,
  type OpenCode2HookContext,
  placeholderSecret,
  type RequestScope,
  registerOpenCode2AuthMethods,
} from '@cortexkit/common-auth/opencode2'
import {
  type AccountPaths,
  acquireBackgroundRefreshLock,
  assertCatalogTrusted,
  BackgroundQuotaRefresh,
  beginAccountLogin,
  type CatalogTrustRefusal,
  type CertificateError,
  catalogTrusted,
  certificateTextIn,
  codexRefreshFn,
  deferSessionCacheResponseTouch,
  extractChatgptSeat,
  hasVaultRoutingAccessor,
  isCatalogTrustRefusal,
  isCatalogTrustRefusalText,
  isCertificateError,
  loadAccountSettings,
  loadAccounts,
  type OpenAiVaultOptions,
  redactCredentialError,
  redactCredentialFrame,
  redactCredentialResponse,
  redactCredentialText,
  refreshPoolInBackground,
  reportSessionCacheResponse,
  vaultStateDir,
} from '@cortexkit/openai-auth-core/internal'
import { createBuiltinSettingsPort } from '@cortexkit/openai-auth-core/settings-port'
import type { Plugin } from '@opencode/plugin'
import type { SessionHooks } from '@opencode/plugin/promise/session'
import {
  getConfigPath,
  getResolvedSettingsView,
  getSettings,
  registerSettingsSnapshot,
} from '../config'
import { getAccountPaths } from '../core/account-paths'
import { OpenCodeLimitSource } from '../core/limit-source'
import {
  PoolAccountSource,
  settlesWithin,
  VAULT_FIRST_ROSTER_BACKGROUND_WAIT_MS,
  VAULT_FIRST_ROSTER_WAIT_MS,
} from '../core/pool-account-source'
import { poolMigrated } from '../core/pool-accounts'
import {
  createPoolLifecycle,
  type PoolLifecycleDeps,
} from '../core/pool-lifecycle'
import { POOL_LOGIN_REQUIRED_MESSAGE } from '../core/pool-main'
import {
  adoptHostSlotLogin,
  type HostSlotAdapter,
  migrateToPool,
  poolPlaceholderWithoutMain,
} from '../core/pool-migration'
import { startProcessHeartbeat } from '../core/process-heartbeat'
import {
  prepareRuntimeLayout,
  type RuntimeLayoutOptions,
  takeRuntimeLayoutNotice,
} from '../core/runtime-layout'
import { prepareSettingsStartup } from '../core/settings-startup'
import { acquireOpenCodeVault } from '../core/shared-vault'
import { migrationFenceOpen } from '../core/version-fence'
import { POOL_MIGRATION_ENABLED } from '../index'
import { createLogger, setLogLevel } from '../logger'
import { PackageVersion } from '../version'
import {
  createOpenAIAdapter,
  OPENAI_HOST_RETRY_LIMIT,
  OPENAI_PROVIDER_ID,
  type OpenAIAdapterLogger,
  type OpenAIAttemptData,
} from './adapter'
import {
  acquireCacheKeep,
  type CacheKeepBody,
  type CacheKeepCaptureInput,
  type CacheKeepLease,
  type CacheKeepManagerSetup,
  cacheKeepSettingsOf,
  cacheKeepWarming,
} from './cache-keep'
import { acquireCodexSessions } from './codex-sessions'
import {
  CodexHttpState,
  observePreparedCodexFrame,
  prepareCodexReplayCapture,
  takePreparedCacheKeepBody,
} from './codex-wire'
import { type ControlPlaneMenu, installControlPlane } from './control-plane'
import {
  acquireFrameMirror,
  type FrameMirror,
  type FrameMirrorCapture,
  type PreparedMirrorFrame,
} from './frame-mirror'
import { opencode1HostSlot } from './host-slot'
import {
  assertLocalPoolLogin,
  type BeginLogin,
  chatgptLoginMethods,
  isLeftoverCredential,
  type PoolLoginResult,
  vaultLoginMethod,
  writeLoginToPool,
} from './login'
import { createControlPlaneMenu } from './menu'
import { registerCodexModelRules } from './models'
import { RequestDumps } from './request-dumps'
import {
  createPoolQuotaPull,
  createPoolResetDeps,
  ResetCreditCounts,
} from './reset-credits'
import { acquireSessionAccounts } from './session-accounts'
import { setupTrace } from './setup-trace'
import { acquireSessionPins } from './shared-pins'
import { acquireSidebarPublisher } from './sidebar-publisher'
import { installSocketWatch, isCodexSocket } from './socket-watch'
import {
  type ObservedStreamFrame,
  StreamDeltas,
  withObservedStreamFrame,
} from './stream-deltas'

/**
 * The plugin id both hosts list this plugin under: the OpenCode 1 plugin's
 * own id, since OpenCode 1 reads the `./server` entry as well.
 */
export const OPENAI_AUTH_PLUGIN_ID = 'cortexkit-openai-auth'

/** Longest shutdown waits for any one release or drain. */
const CLEANUP_STEP_TIMEOUT_MS = 5_000

const CLEANUP_PHASES = [
  ['control plane'],
  ['migration lifecycle'],
  ['limits and pool'],
  ['sidebar'],
  ['auth methods', 'model rules', 'provider settings', 'socket watch'],
  ['migration drain', 'pool drain', 'session saves', 'cache keep'],
  ['settings registration'],
  ['settings snapshot'],
] as const

type CleanupStep =
  | (typeof CLEANUP_PHASES)[number][number]
  | 'background quota'
  | 'session events'
  | 'pool hooks'
  | 'prompt hook'
  | 'adapter'
  | 'vault lease'
  | 'process heartbeat'

function createSetupCleanup(log: Pick<OpenAIAdapterLogger, 'warn'>) {
  const releases = new Map<CleanupStep, () => unknown>()
  let closing = false
  let cleanup: Promise<void> | undefined

  async function release(step: CleanupStep): Promise<void> {
    const dispose = releases.get(step)
    if (!dispose) return
    releases.delete(step)
    let failed = false
    const work = (async () => dispose())().catch(() => {
      failed = true
    })
    if (!(await settlesWithin(work, CLEANUP_STEP_TIMEOUT_MS)))
      log.warn('OpenCode 2 cleanup step timed out', { step })
    else if (failed) log.warn('OpenCode 2 cleanup step failed', { step })
  }

  async function close(): Promise<void> {
    closing = true
    try {
      await release('background quota')
      await release('session events')
      // Stop new selections and abort pending hooks before dropping the
      // choices and recoveries they can still write.
      await Promise.all([release('pool hooks'), release('prompt hook')])
      await release('adapter')
      // Drop the keep-warm hold before closing the pool and vault it uses.
      // Wait for any in-flight cache-warming request alongside the other drains.
      const cacheKeep = release('cache keep')
      // Close the menu and stop migration before releasing the limits and pool
      // they can write to. Join transfers, reads and session saves before
      // letting go of their shared settings and vault.
      for (const phase of CLEANUP_PHASES) {
        await Promise.all(
          phase.map((step) =>
            step === 'cache keep' ? cacheKeep : release(step),
          ),
        )
      }
    } finally {
      // Keep the process version visible until its vault work has drained or
      // reached its deadline. Neither release depends on the other's success.
      try {
        await release('vault lease')
      } finally {
        await release('process heartbeat')
      }
    }
  }

  return {
    get closing() {
      return closing
    },
    defer(step: CleanupStep, dispose: () => unknown) {
      releases.set(step, dispose)
    },
    run: () => (cleanup ??= close()),
  }
}

/** Test and embedding seams; every field has a production default. */
export interface OpenAIAuthV2Options {
  /** Overrides HTTP identity and clock sources for deterministic wire fixtures. */
  codex?: import('./codex-wire').CodexHttpState
  /** Binds this location's sidebar output; defaults to the shared sidebar state file. */
  sidebarStateFile?: string
  /**
   * Test-only interval in milliseconds for checking settings/enrollment file
   * metadata and cached vault rosters. Tests can shorten the 2,000 ms default
   * to observe changes quickly.
   */
  sidebarObservationIntervalMs?: number
  /** Overrides the production menu for transport fixtures. */
  controlPlane?: ControlPlaneMenu
  /**
   * Test overrides for the keep-warm manager: its interval timer, and how
   * long the last location's release waits for a warm request in flight.
   * Only the location that builds the store's manager applies them;
   * production uses the global timers and `CACHE_KEEP_JOIN_MS`.
   */
  cacheKeep?: Pick<
    CacheKeepManagerSetup,
    'setIntervalImpl' | 'clearIntervalImpl' | 'joinTimeoutMs'
  >
  /** The account config and state files; read on every use. */
  paths?: () => AccountPaths
  /** Test seam for the idle pool refresh timer. */
  backgroundQuota?: ConstructorParameters<typeof BackgroundQuotaRefresh>[0]
  /** OpenCode 1's login slot the migration reads; its `auth.json` by default. */
  slot?: HostSlotAdapter
  /** This build's version, for the heartbeat and the version fence. */
  version?: string
  /** Used for token refreshes and quota polls. */
  fetch?: typeof fetch
  /**
   * The clock for token refreshes, quota polls and the readings they record,
   * rate-limit marks, and reset credits; `Date.now` by default.
   */
  now?: () => number
  /** Starts one ChatGPT login (`beginAccountLogin`). */
  beginLogin?: BeginLogin
  /** The migration's version fence; `migrationFenceOpen` for `version` by default. */
  fence?: PoolLifecycleDeps['fence']
  /** Overrides `POOL_MIGRATION_ENABLED`, so tests can run the migration. */
  poolMigration?: boolean
  /** Whether to write this process's heartbeat (other processes' fence reads it). */
  heartbeat?: boolean
  /** Test seams for the one-time move of the runtime files (`core/runtime-layout.ts`). */
  runtimeLayout?: Partial<Omit<RuntimeLayoutOptions, 'version'>>
  /** The vault's directory and connections; the production ones by default. */
  vault?: Partial<
    Pick<
      OpenAiVaultOptions,
      | 'stateDir'
      | 'connectionFile'
      | 'connectScoped'
      | 'connectEnrollment'
      | 'pollIntervalMs'
      | 'now'
      | 'setTimeoutImpl'
      | 'clearTimeoutImpl'
    >
  > & {
    /**
     * Longest an adoption or the pool source's first quota polls wait for
     * the vault's first roster; `VAULT_FIRST_ROSTER_BACKGROUND_WAIT_MS` by
     * default.
     */
    firstRosterWaitMs?: number
  }
}

type SetupContext = Pick<
  Plugin.Context,
  'session' | 'event' | 'integration' | 'model' | 'provider'
> &
  Partial<Pick<Plugin.Context, 'command' | 'location'>>

/**
 * Decides a retry without the installer when the model list is not trusted, or
 * when this plugin refused the request over a certificate, and reports whether
 * it did. The installer would ask routing for another account.
 */
async function settleUntrustedRetry(
  retry: SessionHooks['retry'],
): Promise<boolean> {
  if (
    isCatalogTrustRefusalText(retry.error.message) ||
    certificateTextIn(retry.error.message)
  ) {
    retry.decision = { retry: false }
    return true
  }
  if (await catalogTrusted()) return false
  // The failed send had another cause. Let a planned retry run at once: its
  // request hook refuses it, so the turn ends with the reason nothing was sent.
  if (retry.decision.retry) retry.decision = { retry: true, delay: 0 }
  return true
}

export async function installPoolHooks<Q, A extends OpenAIAttemptData>(
  ctx: SetupContext,
  adapter: OpenCode2AuthAdapter<Q, A, ChooseAccountResult>,
  log: Pick<OpenAIAdapterLogger, 'warn' | 'info'>,
  codex = new CodexHttpState(),
  // Keep-warm sees the final owned request and the attempt that served it.
  onOwnedRequest?: (
    input: CacheKeepCaptureInput<A>,
    order: symbol | undefined,
  ) => Promise<void>,
  mirror?: FrameMirror,
  onPrimarySend?: CacheKeepLease['beginPrimary'],
  primary?: Pick<CacheKeepLease, 'holdPrimary' | 'endPrimary'>,
) {
  const dumps = new RequestDumps(log)
  const refusals = new WeakMap<
    Attempt<A>,
    { original: Response; credential?: string; redacted?: Promise<Response> }
  >()
  // installOpenCode2Auth supplies an Attempt to the rewrite callbacks before it
  // constructs the final Request. Async-local storage carries that handle to
  // this hook's final snapshot without sharing a latest attempt across requests.
  type HookObservation = {
    attempt?: Attempt<A>
    preparedBody?: CacheKeepBody
    preparedFrame?: PreparedMirrorFrame
    signal?: AbortSignal
    endPrimary?: () => void
    transportSelection: boolean
    /** Holds for every account, so its text replaces the installer's own. */
    finalRefusal?: CatalogTrustRefusal | CertificateError
  }
  const observing = new AsyncLocalStorage<HookObservation>()
  const primaryAttempts = new WeakMap<Attempt<A>, () => void>()
  const httpDeltas = new WeakMap<Attempt<A>, StreamDeltas | null>()
  const endHttpDeltas = (attempt: Attempt<A>) => {
    const stream = httpDeltas.get(attempt)
    // The SSE reader can still see frames after a terminal event.
    httpDeltas.set(attempt, null)
    stream?.log(log)
  }
  // The installer and host use the final Request's identity to match a reply to
  // its attempt. A request that never gets a reply must not replace a baseline.
  let provisionalHttp = new WeakMap<Request, () => Promise<void> | undefined>()
  const rememberHttp = async (
    request: Request,
    sessionID: string,
    attempt: Attempt<A>,
    order: symbol,
    preparedBody: CacheKeepBody | undefined,
  ) => {
    const { signal, url } = request
    const endpoint = new URL(url)
    if (signal.aborted || endpoint.username || endpoint.password) return
    try {
      const headers = new Headers(request.headers)
      // Read the fallback now: the host may consume the stream before replying.
      const body = preparedBody ?? { bodyText: await request.clone().text() }
      if (signal.aborted) return
      let capture: CacheKeepCaptureInput<A> | undefined = {
        sessionID,
        kind: 'primary',
        request: { ...body, url, headers },
        attempt,
      }
      const discard = () => {
        capture = undefined
      }
      signal.addEventListener('abort', discard, { once: true })
      provisionalHttp.set(request, () => {
        signal.removeEventListener('abort', discard)
        const accepted = capture
        discard()
        if (accepted && !signal.aborted)
          return onOwnedRequest?.(accepted, order)
      })
    } catch (error) {
      if (!signal.aborted)
        log.warn('cachekeep capture failed', {
          error: error instanceof Error ? error.message : String(error),
        })
    }
  }
  type WebSocketTiming = {
    readyAt: number
    fields: {
      sessionID: string
      kind: SessionHooks['experimental.ws.send']['kind']
      sequence: number
      model: string
    }
  }
  let exchangeSequence = 0
  // Receive/retry hooks have no request object to identify the send they answer.
  // They answer the last handshake or send for this session, so remember its
  // bearer. A send using another integration's login is not ours to rewrite.
  type OwnedSocket = {
    bearer: string
    attempt: Attempt<A>
    url: string
    headers: Headers
    pending: boolean
    timing?: WebSocketTiming
    stream?: StreamDeltas
    initialPrimary?: () => void
  }
  const sockets = new Map<string, OwnedSocket>()
  const endWsDeltas = (socket: OwnedSocket | undefined) => {
    if (!socket?.stream) return
    const { stream } = socket
    delete socket.stream
    stream.log(log)
  }
  const forgetSocket = (key: string) => {
    endWsDeltas(sockets.get(key))
    sockets.delete(key)
  }
  const wsTurns = new Map<string, () => void>()
  const startWsTurn = (sessionID: string) => {
    if (!primary) return undefined
    const release = primary.holdPrimary(sessionID)
    const end = () => {
      release()
      if (wsTurns.get(sessionID) === end) wsTurns.delete(sessionID)
    }
    wsTurns.get(sessionID)?.()
    wsTurns.set(sessionID, end)
    return end
  }
  const latest = new Map<string, string>()
  const forget = (sessionID: string) => {
    wsTurns.get(sessionID)?.()
    latest.delete(sessionID)
    for (const key of sockets.keys())
      if (key.startsWith(`${sessionID}:`)) forgetSocket(key)
  }
  const context: OpenCode2HookContext = {
    session: {
      hook: (name, callback, options) =>
        ctx.session.hook(
          name,
          async (draft) => {
            const request =
              name === 'http.request'
                ? (draft as SessionHooks['http.request'])
                : undefined
            if (name === 'http.response') {
              const { request } = draft as SessionHooks['http.response']
              const publish = provisionalHttp.get(request)
              provisionalHttp.delete(request)
              await publish?.()
            }
            const handshake =
              name === 'experimental.ws.handshake'
                ? (draft as SessionHooks['experimental.ws.handshake'])
                : undefined
            const sent =
              name === 'experimental.ws.send'
                ? (draft as SessionHooks['experimental.ws.send'])
                : undefined
            const received =
              name === 'experimental.ws.receive'
                ? (draft as SessionHooks['experimental.ws.receive'])
                : undefined
            // First, so a refused request asks routing nothing, reads no
            // credential and leaves the socket and turn records alone.
            if (request || handshake || sent) await assertCatalogTrusted()
            const retrySettled =
              name === 'retry' &&
              (await settleUntrustedRetry(draft as SessionHooks['retry']))
            const receivedSocket =
              received && sockets.get(`${received.sessionID}:${received.kind}`)
            if (receivedSocket?.timing) {
              const { readyAt, fields } = receivedSocket.timing
              delete receivedSocket.timing
              log.info?.('first_frame_hook', {
                ...fields,
                elapsedMs: Math.round(performance.now() - readyAt),
              })
            }
            // Socket reuse can outlive the installer's account attempt, so
            // count at the receive hook even when no adapter inspection runs.
            const observedFrame: ObservedStreamFrame | undefined =
              received && receivedSocket?.stream
                ? { data: received.frame }
                : undefined
            if (observedFrame && receivedSocket?.stream?.receive(observedFrame))
              endWsDeltas(receivedSocket)
            const receivedTurn = received && wsTurns.get(received.sessionID)
            const sentSocket =
              sent && sockets.get(`${sent.sessionID}:${sent.kind}`)
            const observeFrame =
              mirror && sent?.kind === 'primary' && sentSocket
            const prepared = request
              ? request.request.headers
              : handshake
                ? new Headers(handshake.headers)
                : undefined
            const owned =
              prepared?.get('authorization') ===
              `Bearer ${placeholderSecret(adapter.providerID)}`
            // Keep the host's HTTP signal separate from the installer's signal
            // so placement can distinguish request cancellation from shutdown.
            const signal = request?.request.signal
            let endPrimary: (() => void) | undefined
            if (request?.kind === 'primary' && owned)
              endPrimary = primary?.holdPrimary(request.sessionID, signal)
            else if (handshake?.kind === 'primary' && owned)
              endPrimary = startWsTurn(handshake.sessionID)
            else if (sent?.kind === 'primary' && sentSocket) {
              // The first send inherits its handshake's hold. A receive hook
              // already in progress keeps its own release callback.
              const initial = sentSocket.initialPrimary
              delete sentSocket.initialPrimary
              endPrimary =
                initial && wsTurns.get(sent.sessionID) === initial
                  ? initial
                  : startWsTurn(sent.sessionID)
            }
            const observation: HookObservation = {
              signal,
              endPrimary,
              transportSelection: Boolean(request || handshake),
            }
            if (handshake)
              forgetSocket(`${handshake.sessionID}:${handshake.kind}`)
            let preparedBody: CacheKeepBody | undefined
            let preparedFrame: PreparedMirrorFrame | undefined
            try {
              const rewrite = observedFrame
                ? () =>
                    withObservedStreamFrame(observedFrame, () =>
                      callback(draft),
                    )
                : () => (retrySettled ? undefined : callback(draft))
              await observing.run(
                observation,
                observeFrame
                  ? () => observePreparedCodexFrame(observation, rewrite)
                  : rewrite,
              )
              preparedBody = observation.preparedBody
              preparedFrame = observation.preparedFrame
            } catch (error) {
              endPrimary?.()
              // After partial output the installer replaces an account error
              // with its own no-account text. Show the real reason instead.
              if (observation.finalRefusal) throw observation.finalRefusal
              // Preserve cancellation without exposing a custom abort reason.
              if (owned && signal?.aborted && error === signal.reason)
                throw new DOMException(
                  'The operation was aborted.',
                  'AbortError',
                )
              if (owned && !(error instanceof OpenCode2AuthError))
                throw redactCredentialError(error)
              throw error
            } finally {
              delete observation.preparedBody
              if (observeFrame) delete observation.preparedFrame
            }
            // A rate-limit reply generated by the installer never runs the
            // request rewrite or sends a request to the provider.
            if (request && !observation.attempt) endPrimary?.()
            if (request && owned && observation.attempt) {
              // accountHeaders runs after the HTTP rewrite and restores the host
              // session id. Keep the same Request object: installOpenCode2Auth
              // uses its identity to attribute responses to the account attempt.
              const threadID = request.request.headers.get('thread-id')
              if (threadID) request.request.headers.set('session-id', threadID)
              // Order the final primary request before diagnostic I/O can yield.
              const order =
                request.kind === 'primary'
                  ? onPrimarySend?.(request.sessionID, 'http')
                  : undefined
              await dumps.captureHttp(request.request, observation.attempt)
              if (request.kind === 'primary') {
                if (order !== undefined && onOwnedRequest)
                  await rememberHttp(
                    request.request,
                    request.sessionID,
                    observation.attempt,
                    order,
                    preparedBody,
                  )
              } else {
                await onOwnedRequest?.(
                  {
                    sessionID: request.sessionID,
                    kind: request.kind,
                    request: request.request,
                    attempt: observation.attempt,
                  },
                  undefined,
                )
              }
            }
            if (handshake && owned && observation.attempt) {
              // A stable thread id lets WebSocket and HTTP fallback share the
              // same cache without changing the host's socket key between turns.
              handshake.headers['session-id'] = codex.get(
                handshake.sessionID,
              ).threadID
            }
            if (sent) {
              const socket = sockets.get(`${sent.sessionID}:${sent.kind}`)
              if (socket) socket.pending = true
              if (socket && sent.kind === 'primary')
                mirror?.send(
                  sent.sessionID,
                  sent.frame,
                  () => onPrimarySend?.(sent.sessionID, 'ws'),
                  preparedFrame,
                )
              if (socket) {
                await dumps.frame(sent.frame, socket.attempt)
                // Log when our send hook is ready, not when the host writes.
                const fields = {
                  sessionID: sent.sessionID,
                  kind: sent.kind,
                  sequence: ++exchangeSequence,
                  model: sent.model.id,
                }
                socket.timing = { readyAt: performance.now(), fields }
                if (sent.kind === 'primary' && log.info) {
                  endWsDeltas(socket)
                  socket.stream = new StreamDeltas(fields)
                }
                log.info?.('send_hook_ready', fields)
              }
            }
            if (request || handshake) {
              const scope = request ?? handshake
              if (!scope) return
              const headers = request
                ? request.request.headers
                : new Headers(
                    (scope as SessionHooks['experimental.ws.handshake'])
                      .headers,
                  )
              const bearer = headers
                .get('authorization')
                ?.replace(/^Bearer /, '')
              if (owned && bearer) latest.set(scope.sessionID, bearer)
              else latest.delete(scope.sessionID)
              if (handshake) {
                const key = `${handshake.sessionID}:${handshake.kind}`
                if (owned && bearer && observation.attempt)
                  sockets.set(key, {
                    bearer,
                    attempt: observation.attempt,
                    pending: false,
                    ...(endPrimary ? { initialPrimary: endPrimary } : {}),
                    url: handshake.url,
                    headers: new Headers(
                      Object.entries(handshake.headers).filter(([name]) =>
                        [
                          'chatgpt-account-id',
                          'x-opencode-parent-session-id',
                          'x-parent-session-id',
                        ].includes(name.toLowerCase()),
                      ),
                    ),
                  })
                else sockets.delete(key)
              }
              if (latest.size > 512) {
                const oldest = latest.keys().next().value
                if (oldest) latest.delete(oldest)
              }
              if (sockets.size > 512) {
                const oldest = sockets.keys().next().value
                if (oldest) forgetSocket(oldest)
              }
            } else if (received) {
              const socket = sockets.get(
                `${received.sessionID}:${received.kind}`,
              )
              if (socket) {
                if (received.kind === 'primary') {
                  codex.frameReceived(received.sessionID, received.frame)
                  let capture: FrameMirrorCapture | undefined
                  mirror?.receive(
                    received.sessionID,
                    received.frame,
                    (head) => {
                      capture = head
                    },
                  )
                  if (capture?.order !== undefined) {
                    try {
                      const request = prepareCodexReplayCapture(
                        capture,
                        socket.url,
                        socket.headers,
                        codex,
                      )
                      if (request)
                        await onOwnedRequest?.(
                          {
                            sessionID: received.sessionID,
                            kind: 'primary',
                            request,
                            attempt: socket.attempt,
                          },
                          capture.order,
                        )
                    } catch (error) {
                      log.warn('cachekeep WebSocket capture failed', {
                        error:
                          error instanceof Error
                            ? error.message
                            : String(error),
                      })
                    }
                  }
                }
                received.frame = redactCredentialFrame(
                  received.frame,
                  socket.bearer,
                )
                if (
                  received.kind === 'primary' &&
                  (receivedTurn ||
                    (socket.pending && hasVaultRoutingAccessor())) &&
                  (received.frame.includes('"response.completed"') ||
                    received.frame.includes('"response.failed"') ||
                    received.frame.includes('"response.incomplete"') ||
                    received.frame.includes('"error"'))
                ) {
                  try {
                    const event = JSON.parse(received.frame)
                    if (
                      [
                        'response.completed',
                        'response.failed',
                        'response.incomplete',
                        'error',
                      ].includes(event.type)
                    ) {
                      const current = wsTurns.get(received.sessionID)
                      if (current === undefined || current === receivedTurn) {
                        if (
                          event.type === 'response.completed' &&
                          socket.pending &&
                          hasVaultRoutingAccessor()
                        )
                          deferSessionCacheResponseTouch(
                            received.sessionID,
                            Date.now(),
                          )
                        socket.pending = false
                      }
                      receivedTurn?.()
                    }
                  } catch {
                    // A malformed frame cannot prove the reply ended.
                  }
                }
              }
            } else if (name === 'retry') {
              const retry = draft as SessionHooks['retry']
              const socket = sockets.get(`${retry.sessionID}:primary`)
              if (socket) delete socket.timing
              if (retry.error.type === 'provider.transport') endWsDeltas(socket)
              const token = latest.get(retry.sessionID)
              if (token)
                Object.assign(retry.error, {
                  message: redactCredentialText(retry.error.message, token),
                })
            }
          },
          options,
        ),
    },
    event: {
      subscribe: (options) =>
        (async function* () {
          for await (const event of ctx.event.subscribe(options)) {
            if (event.type === 'session.deleted') forget(event.data.sessionID)
            // The host has no socket-close hook, and a failed fetch can skip
            // http.response. Execution endings release those unobserved sends.
            if (
              event.type === 'session.execution.failed' ||
              event.type === 'session.execution.interrupted' ||
              event.type === 'session.execution.succeeded'
            ) {
              endWsDeltas(sockets.get(`${event.data.sessionID}:primary`))
              wsTurns.get(event.data.sessionID)?.()
              primary?.endPrimary(event.data.sessionID)
            }
            yield event
          }
        })(),
    },
  }
  setupTrace('before installOpenCode2Auth', ctx.location?.directory)
  const keepFinalRefusal = async <T>(step: Promise<T> | T): Promise<T> => {
    try {
      return await step
    } catch (error) {
      const observation = observing.getStore()
      if (
        observation &&
        (isCatalogTrustRefusal(error) || isCertificateError(error))
      )
        observation.finalRefusal = error
      throw error
    }
  }
  const installation = await installOpenCode2Auth(
    context,
    {
      ...adapter,
      chooseAccount: (input) => {
        const choice = { ...input, requestSignal: observing.getStore()?.signal }
        return keepFinalRefusal(adapter.chooseAccount(choice))
      },
      dropChoice: (input) => {
        const choice = {
          ...input,
          duringTransportSelection:
            observing.getStore()?.transportSelection === true,
        }
        return adapter.dropChoice?.(choice)
      },
      accountHeaders: (input) =>
        keepFinalRefusal(adapter.accountHeaders(input)),
      answeredBy: async (input) => {
        const answered = await adapter.answeredBy?.(input)
        const data =
          answered &&
          answered.accountId !== input.attempt.accountId &&
          'data' in answered
            ? answered.data
            : input.attempt.data
        const { status } = input.response
        if (
          (status === 403 || status === 429) &&
          data?.kind === 'vault' &&
          hasVaultRoutingAccessor()
        )
          refusals.set(input.attempt, {
            original: input.response,
            credential: input.request.headers
              .get('authorization')
              ?.replace(/^Bearer /, ''),
          })
        return answered
      },
      limitFromResponse:
        adapter.limitFromResponse &&
        ((input) => {
          const refusal = refusals.get(input.attempt)
          if (!refusal || input.attempt.data?.kind !== 'vault')
            return adapter.limitFromResponse?.(input)
          // The installer classifies before rewriteResponse. Give both hooks
          // the same bounded diagnostic instead of using its unbounded body supplier.
          return adapter.limitFromResponse?.({
            ...input,
            body: async () => {
              refusal.redacted ??= redactCredentialResponse(
                refusal.original.clone(),
                refusal.credential,
                'event-stream',
                { boundRefusal: true },
              )
              return (await refusal.redacted).clone().text()
            },
          })
        }),
      rewriteRequest: async (input) => {
        const observation = observing.getStore()
        if (observation) observation.attempt = input.attempt
        if (observation?.endPrimary)
          primaryAttempts.set(input.attempt, observation.endPrimary)
        // Reading the credential can take seconds; this is the last step before
        // the host sends over HTTP. A WebSocket frame has its own hook.
        await assertCatalogTrusted()
        const rewritten = await adapter.rewriteRequest?.(input)
        // The installer calls the rewrite once and copies only headers from
        // this point. The final Request still has exactly these body bytes.
        if (observation)
          observation.preparedBody =
            rewritten instanceof Request
              ? takePreparedCacheKeepBody(rewritten)
              : undefined
        return rewritten
      },
      rewriteHandshakeURL: (input) => {
        const observation = observing.getStore()
        if (observation) observation.attempt = input.attempt
        if (observation?.endPrimary)
          primaryAttempts.set(input.attempt, observation.endPrimary)
        return adapter.rewriteHandshakeURL?.(input)
      },
      inspectEvent:
        adapter.inspectEvent &&
        ((input) => {
          const { attempt, data, transport } = input
          if (transport !== 'http' || attempt.kind !== 'primary' || !log.info)
            return adapter.inspectEvent?.(input)
          let stream = httpDeltas.get(attempt)
          if (stream === null) return adapter.inspectEvent?.(input)
          if (!stream) {
            stream = new StreamDeltas({
              sessionID: attempt.sessionID,
              kind: attempt.kind,
              attemptId: attempt.attemptId,
              model: attempt.modelID,
            })
            httpDeltas.set(attempt, stream)
          }
          const frame = { data }
          if (stream.receive(frame)) endHttpDeltas(attempt)
          return withObservedStreamFrame(frame, () =>
            adapter.inspectEvent?.(input),
          )
        }),
      onAttemptEnd: async (attempt, outcome, context) => {
        if (
          attempt.transport === 'http' &&
          attempt.kind === 'primary' &&
          log.info
        )
          endHttpDeltas(attempt)
        primaryAttempts.get(attempt)?.()
        primaryAttempts.delete(attempt)
        await dumps.end(attempt, outcome)
        await adapter.onAttemptEnd?.(attempt, outcome, context)
      },
      rewriteResponse: async (input) => {
        await dumps.response(input.request, input.response.status)
        const response =
          (await adapter.rewriteResponse?.(input)) ?? input.response
        // Bound the read even when classification never asked for the body.
        const refusal = refusals.get(input.attempt)
        if (refusal)
          refusal.redacted ??= redactCredentialResponse(
            refusal.original.clone(),
            refusal.credential,
            'event-stream',
            { boundRefusal: true },
          )
        const bounded = await refusal?.redacted
        refusals.delete(input.attempt)
        if (bounded) void response.body?.cancel().catch(() => {})
        const redacted =
          bounded ??
          (await redactCredentialResponse(
            response,
            input.request.headers.get('authorization')?.replace(/^Bearer /, ''),
            'event-stream',
          ))
        return reportSessionCacheResponse(
          redacted,
          input.kind === 'primary' ? input.sessionID : undefined,
        )
      },
    },
    {
      gateOnPlaceholder: {
        credential: (headers) => {
          const authorization = headers.get('authorization')
          return authorization?.startsWith('Bearer ')
            ? authorization.slice('Bearer '.length)
            : undefined
        },
      },
      hostRetryLimit: OPENAI_HOST_RETRY_LIMIT,
      logger: {
        info: (message, data) => log.info?.(message, { data }),
        warn: (message, data) => log.warn(message, { data }),
      },
    },
  )
  const dispose = installation.dispose
  setupTrace('after installOpenCode2Auth', ctx.location?.directory)
  return {
    ...installation,
    dispose: async () => {
      for (const end of wsTurns.values()) end()
      latest.clear()
      for (const socket of sockets.values()) endWsDeltas(socket)
      sockets.clear()
      provisionalHttp = new WeakMap()
      await dispose()
      await dumps.settle()
      dumps.clear()
    },
  }
}

export function createOpenAIAuthPlugin(
  options: OpenAIAuthV2Options = {},
): Plugin.Plugin {
  return {
    id: OPENAI_AUTH_PLUGIN_ID,
    setup: (ctx) => setupOpenAIAuth(ctx, options),
  }
}

export async function setupOpenAIAuth(
  ctx: SetupContext,
  options: OpenAIAuthV2Options = {},
): Promise<Plugin.Cleanup> {
  const log = createLogger('opencode2')
  const cleanup = createSetupCleanup(log)
  try {
    await initializeOpenAIAuth(ctx, options, log, cleanup)
  } catch (error) {
    await cleanup.run()
    throw error
  }
  return cleanup.run
}

async function initializeOpenAIAuth(
  ctx: SetupContext,
  options: OpenAIAuthV2Options,
  log: ReturnType<typeof createLogger>,
  cleanup: ReturnType<typeof createSetupCleanup>,
): Promise<void> {
  const directory = ctx.location?.directory
  setupTrace('setup enter', directory)
  const logQ = createLogger('quota')
  const version = options.version ?? PackageVersion
  // Before anything resolves a runtime path: where this process keeps its
  // state file, vault folder and sessions file for its whole life, moving
  // them out of OpenCode's config folder first when that is safe.
  setupTrace('before prepareRuntimeLayout', directory)
  await prepareRuntimeLayout({ version, ...options.runtimeLayout })
  setupTrace('after prepareRuntimeLayout', directory)
  const paths = options.paths ?? (() => getAccountPaths(getConfigPath()))
  const configPath = paths().configPath
  setupTrace('before prepareSettingsStartup', directory)
  const settingsStartup = await prepareSettingsStartup({
    version,
    paths: paths(),
    log,
  })
  setupTrace('after prepareSettingsStartup', directory)
  const snapshot = settingsStartup.snapshot
  if (snapshot) {
    cleanup.defer('settings snapshot', () => snapshot.dispose())
    cleanup.defer(
      'settings registration',
      registerSettingsSnapshot(configPath, snapshot),
    )
  }
  // The logger starts with the environment floor. A saved choice overrides it,
  // just as it does on OpenCode 1, before setup writes any diagnostic lines.
  setupTrace('before loadAccountSettings', directory)
  const storage = await loadAccountSettings(paths())
  setupTrace('after loadAccountSettings', directory)
  const storedLevel = getResolvedSettingsView(storage, configPath).logging
    ?.level
  if (!snapshot && storedLevel && typeof storedLevel === 'string') {
    setLogLevel(storedLevel as Parameters<typeof setLogLevel>[0])
  }
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const migrationEnabled = options.poolMigration ?? POOL_MIGRATION_ENABLED

  const providerSettings = await ctx.provider.transform((editor) => {
    editor.update(OPENAI_PROVIDER_ID, (provider) => {
      // Match Codex's 300 s stream_idle_timeout_ms. OpenCode can only set the
      // limit provider-wide, not per credential.
      if (provider.settings?.chunkTimeout === undefined) {
        provider.settings ??= {}
        provider.settings.chunkTimeout = 300_000
      }
    })
  })
  cleanup.defer('provider settings', () => providerSettings.dispose())

  if (!migrationEnabled && !poolMigrated(paths().configPath)) {
    log.info(
      'openai-auth stands aside on OpenCode 2: this install has not moved into the account pool and the migration is switched off, so OpenCode 2 serves its own ChatGPT login',
    )
    // A cached pool placeholder must still be refused locally even when this
    // store cannot migrate. Real host credentials bypass the shared gate.
    const refuse = (input: RequestScope): never => {
      throw new OpenCode2AuthError({
        kind: 'no-account',
        providerID: OPENAI_PROVIDER_ID,
        sessionID: input.sessionID,
        requestKind: input.kind,
        message: POOL_LOGIN_REQUIRED_MESSAGE,
      })
    }
    setupTrace('before installPoolHooks (stand-aside)', directory)
    const installation = await installPoolHooks(
      ctx,
      {
        providerID: OPENAI_PROVIDER_ID,
        chooseAccount: refuse,
        accountHeaders: refuse,
      },
      log,
    )
    cleanup.defer('pool hooks', () => installation.dispose())
    setupTrace('after installPoolHooks (stand-aside)', directory)
    setupTrace('setup exit (stand-aside)', directory)
    return
  }

  // The vault serves nothing until this host is enrolled through
  // /openai → Vault → Connect or setup.
  // Each poll reads the shared enrollment authority, so an enrollment
  // completed by another process is picked up. It is built before the
  // pool source, whose first load already asks which accounts it holds, and
  // started further down.
  //
  // `vaultFirstRoster` settles once the vault's first roster read has,
  // successfully or not. Until then the vault reports no accounts, so a
  // local row signing in as a vault account looks like this host's own: the
  // pool source's first-sight quota polls and the lifecycle's adoptions wait
  // for it in the background, and a request's token step waits for it for a
  // bounded time (`PoolAccountSource`). Setup itself never waits for it.
  const vaultRosterWaitMs =
    options.vault?.firstRosterWaitMs ?? VAULT_FIRST_ROSTER_BACKGROUND_WAIT_MS
  const vaultLease = acquireOpenCodeVault(
    {
      host: 'opencode',
      stateDir: options.vault?.stateDir ?? vaultStateDir(paths().statePath),
      reservedRouteIds: () => source.peek().rows.map((row) => row.id),
      ...(options.vault?.connectionFile
        ? { connectionFile: options.vault.connectionFile }
        : {}),
      ...(options.vault?.connectScoped
        ? { connectScoped: options.vault.connectScoped }
        : {}),
      ...(options.vault?.connectEnrollment
        ? { connectEnrollment: options.vault.connectEnrollment }
        : {}),
      ...(options.vault?.pollIntervalMs !== undefined
        ? { pollIntervalMs: options.vault.pollIntervalMs }
        : {}),
      ...(options.vault?.now ? { now: options.vault.now } : {}),
      ...(options.vault?.setTimeoutImpl
        ? { setTimeoutImpl: options.vault.setTimeoutImpl }
        : {}),
      ...(options.vault?.clearTimeoutImpl
        ? { clearTimeoutImpl: options.vault.clearTimeoutImpl }
        : {}),
      fetchImpl: () => fetchImpl,
    },
    paths(),
  )
  cleanup.defer('vault lease', () => vaultLease.release())
  const vault = vaultLease.vault
  const loadStorage = async () =>
    (await vault.authority()) === 'local'
      ? loadAccounts(paths())
      : loadAccountSettings(paths())
  setupTrace('before vault.authority', directory)
  await vault.authority()
  setupTrace('after vault.authority', directory)
  const vaultFirstRoster = vaultLease.firstRoster
  const canPollLocal = async () =>
    !cleanup.closing &&
    (await vault.authority()) === 'local' &&
    !cleanup.closing

  const resetCounts = new ResetCreditCounts()
  const pullQuota = createPoolQuotaPull({
    fetchImpl,
    now,
    counts: resetCounts,
    logger: logQ,
  })
  const source = new PoolAccountSource({
    paths,
    refreshProvider: async (credential) => {
      if (!(await canPollLocal()))
        throw new Error('Local token refresh is unavailable')
      const tokens = await codexRefreshFn({
        refreshToken: credential.refresh,
        fetchImpl,
        now,
      })
      // The seat: a row saved with only its workspace id matches it and is
      // restamped to it once the refresh is stored.
      const identity = extractChatgptSeat({
        id_token: '',
        access_token: tokens.access,
        refresh_token: tokens.refresh,
      })
      return { ...tokens, ...(identity ? { identity } : {}) }
    },
    // Each usage poll's windows and available reset-credit count go into
    // the row's quota map (what routing reads). The poll's applicable count,
    // which the reset result reports and the map has no field for, goes
    // into `resetCounts`.
    pullQuota: (request) =>
      cleanup.closing ? Promise.resolve(undefined) : pullQuota(request),
    now,
    // One ChatGPT account has one owner. A local pool row signing in as an
    // account the vault holds for this host belongs to the vault, so this
    // source neither refreshes that row's token nor polls quota with it
    // (request routing already skips it). OpenCode 1 wires the same set.
    vaultIdentities: () => vault.identities(),
    // In vault mode (this host enrolled with the vault) no pool row is
    // refreshed, polled or sent with; disconnecting restores them.
    vaultMode: () => vault.enrolled(),
    vaultAuthority: () => vault.authority(),
    vaultFirstRoster,
    vaultFirstRosterBackgroundWaitMs: vaultRosterWaitMs,
    log: createLogger('pool'),
  })
  cleanup.defer('limits and pool', () => source.dispose())
  cleanup.defer('pool drain', () => source.settled())
  setupTrace('before vault.authority (source)', directory)
  const authority = await vault.authority()
  setupTrace('after vault.authority (source)', directory)
  if (authority === 'local') {
    setupTrace('before source.load', directory)
    await source.load()
    setupTrace('after source.load', directory)
  }
  const backgroundQuota = new BackgroundQuotaRefresh(options.backgroundQuota)
  cleanup.defer('background quota', () => backgroundQuota.stop())
  backgroundQuota.start(
    async () => {
      if (!(await canPollLocal())) return
      const accountPaths = paths()
      await refreshPoolInBackground(
        source,
        await loadAccounts(accountPaths),
        () => acquireBackgroundRefreshLock(accountPaths.configPath),
        canPollLocal,
      )
    },
    (error) => logQ.warn('Background pool quota refresh failed', { error }),
  )
  // The limits source selects the pool or vault-roster namespace after a
  // pool-routed request waits for account readiness. Setup and polls acquire none.
  const limits = new OpenCodeLimitSource({
    pool: source,
    vault,
    log: (message) => log.warn(message),
  })
  // The limits source now owns disposal of the pool as well.
  cleanup.defer('limits and pool', () => limits.dispose())

  setupTrace('before startProcessHeartbeat', directory)
  const heartbeat =
    options.heartbeat === false
      ? undefined
      : await startProcessHeartbeat({
          version,
          logger: createLogger('heartbeat'),
        })
  if (heartbeat) cleanup.defer('process heartbeat', () => heartbeat.release())
  setupTrace('after startProcessHeartbeat', directory)

  // Only while the migration is switched on. With it off, setup gets here
  // only on an already migrated install, and no adoption of a later login in
  // OpenCode 1's slot runs, as on OpenCode 1 with the switch off.
  const fence =
    options.fence ?? (() => migrationFenceOpen({ currentVersion: version }))
  const migrationSlot = options.slot ?? opencode1HostSlot()
  const slotPlaceholderWithoutMain = async () =>
    poolPlaceholderWithoutMain(
      paths(),
      await migrationSlot.get({ path: { id: 'openai' } }),
    )
  let migrationRefused = false
  const lifecycle = migrationEnabled
    ? createPoolLifecycle({
        paths,
        slot: migrationSlot,
        version,
        fence,
        runDeps: { vaultServes: () => vault.serves() },
        // In vault mode neither the migration nor an adoption runs: a login
        // in OpenCode 1's slot stays there, unused, and the local files stay
        // as they are until the host disconnects.
        paused: async () => (await vault.authority()) !== 'local',
        // A run may leave the pool holding a row this process has never
        // polled (or turn the install migrated); re-reading starts those
        // polls at once.
        migrate: async (deps) => {
          const outcome = await migrateToPool(deps)
          migrationRefused = outcome.status === 'refused'
          if (!cleanup.closing) await source.load()
          return outcome
        },
        // `vaultServes` is false until the vault's first roster read has
        // settled, so an adoption waits for it, in the background and for a
        // bounded time: past it the run adopts nothing and ends retryable,
        // so the lifecycle (and a login waiting for it to go idle) is never
        // held, and the next scheduled run tries again.
        adopt: async (deps) => {
          if (cleanup.closing) return { status: 'retry', reason: 'unsettled' }
          if (!(await settlesWithin(vaultFirstRoster, vaultRosterWaitMs)))
            return { status: 'retry', reason: 'vault-roster-pending' }
          if (cleanup.closing) return { status: 'retry', reason: 'unsettled' }
          const outcome = await adoptHostSlotLogin(deps)
          if (!cleanup.closing) await source.load()
          return outcome
        },
      })
    : undefined
  if (lifecycle) {
    cleanup.defer('migration lifecycle', () => lifecycle.dispose())
    cleanup.defer('migration drain', () => lifecycle.idle())
    lifecycle.start()
  }

  vaultLease.start()

  const pins = acquireSessionPins(paths())
  const sidebar = acquireSidebarPublisher(
    { paths: paths(), source, pins, vault },
    options.sidebarStateFile,
    options.sidebarObservationIntervalMs,
  )
  cleanup.defer('sidebar', () => sidebar.release())
  // Disk publication must not hold up the host's location-ready lifecycle.
  void sidebar.publish()
  // Thread ids are saved per host session so the prompt cache key survives a
  // server restart; every location in this process shares the one map.
  const codex =
    options.codex ??
    new CodexHttpState(undefined, undefined, acquireCodexSessions())
  const sessionStore = codex.store
  if (sessionStore) cleanup.defer('session saves', () => sessionStore.settled())
  // One keep-warm manager per process and account store; this location lends
  // it its own pool source, vault, settings and request capture.
  const cacheKeepSettings = cacheKeepSettingsOf(storage, configPath)
  const mirror = acquireFrameMirror(paths())
  const cacheKeep = acquireCacheKeep(
    paths(),
    {
      source,
      limits,
      storage: loadStorage,
      vault,
      // The same process-wide registry the adapter below records into.
      accounts: acquireSessionAccounts(paths()),
      settings: () => cacheKeepSettings,
      parentOf: async (sessionID) =>
        (await ctx.session.get({ sessionID }))?.parentID ?? undefined,
      fetch: fetchImpl,
      log: createLogger('cachekeep'),
    },
    {
      now,
      codexResponsesUrl: getSettings(configPath).codexApiEndpoint,
      ...options.cacheKeep,
    },
  )
  cleanup.defer('cache keep', () => cacheKeep.release())
  snapshot?.onChange(() => {
    cacheKeep.configure(cacheKeepSettingsOf(storage, configPath))
  })
  const openai = createOpenAIAdapter({
    cacheWarming: (sessionId) => cacheKeepWarming(paths(), sessionId),
    limits,
    codex,
    onRoute: sidebar.route,
    source,
    slotPlaceholderWithoutMain,
    storage: loadStorage,
    configPath,
    pins,
    sessionAccounts: acquireSessionAccounts(paths()),
    vault,
    awaitVaultRoster: async () => {
      await settlesWithin(
        vault.awaitRequestRoster(),
        VAULT_FIRST_ROSTER_WAIT_MS,
      )
    },
    responsesLite: () => getSettings(configPath).responsesLite,
    codexEndpoint: () => getSettings(configPath).codexApiEndpoint,
    now,
    log,
  })
  cleanup.defer('adapter', () => openai.dispose())
  cleanup.defer(
    'socket watch',
    installSocketWatch({
      owns: (url) =>
        isCodexSocket(url, getSettings(configPath).codexApiEndpoint),
      onDead: (fields) =>
        log.info('codex socket lost its network path; closing it', fields),
    }),
  )
  setupTrace('before installPoolHooks', directory)
  const installation = await installPoolHooks(
    ctx,
    openai.adapter,
    log,
    codex,
    cacheKeep.capture,
    mirror,
    cacheKeep.beginPrimary,
    cacheKeep,
  )
  cleanup.defer('pool hooks', () => installation.dispose())
  setupTrace('after installPoolHooks', directory)
  openai.attach(installation)
  setupTrace('before session.hook (prompt)', directory)
  const turns = await ctx.session.hook('prompt', (draft) => {
    openai.beginTurn(draft.sessionID)
  })
  cleanup.defer('prompt hook', () => turns.dispose())
  setupTrace('after session.hook (prompt)', directory)

  /** Waits for a migration run when the install has not migrated yet. */
  const ensureMigrated = async (login: PoolLoginResult) => {
    await assertLocalPoolLogin(vault)
    if (poolMigrated(paths().configPath)) return
    await lifecycle?.idle()
    if (poolMigrated(paths().configPath)) return
    if (
      migrationRefused &&
      !isLeftoverCredential(login) &&
      (await fence()).open
    ) {
      // The migration was refused because the placeholder in the login slot
      // came from another store. A real login made for this setup can start
      // this store: write it as `main` first, then let the migration finish
      // from that row, leaving the shared slot as the other store left it.
      await source.poolStore().initialize()
      return
    }
    throw new Error(
      'OpenAI accounts move to the shared account pool once every OpenCode process on this machine runs this version of openai-auth; the login was not stored. Update or close the older processes and sign in again.',
    )
  }

  const storeLogin = async (login: PoolLoginResult) => {
    await ensureMigrated(login)
    const outcome = await writeLoginToPool(source.poolStore(), paths(), login, {
      vault,
    })
    if (!poolMigrated(paths().configPath)) await lifecycle?.requestAdoption()
    await source.load()
    log.info('ChatGPT login stored in the account pool', outcome)
  }

  setupTrace('before registerOpenCode2AuthMethods', directory)
  const methods = await registerOpenCode2AuthMethods(ctx, {
    integrationID: OPENAI_PROVIDER_ID,
    methods: chatgptLoginMethods({
      beginLogin: options.beginLogin ?? beginAccountLogin,
      version,
      vault,
    }),
    onLogin: (login) => storeLogin(login),
    label: 'ChatGPT (openai-auth account pool)',
    vault: vaultLoginMethod(vault),
  })
  cleanup.defer('auth methods', () => methods.dispose())
  setupTrace('after registerOpenCode2AuthMethods', directory)
  setupTrace('before registerCodexModelRules', directory)
  const models = await registerCodexModelRules(ctx)
  cleanup.defer('model rules', () => models.dispose())
  setupTrace('after registerCodexModelRules', directory)
  if (options.controlPlane && (!ctx.command || !ctx.location))
    throw new Error(
      'OpenCode 2 control plane requires command and location APIs',
    )
  setupTrace('before installControlPlane', directory)
  const controlPlane =
    ctx.command && ctx.location
      ? await installControlPlane(
          {
            session: ctx.session,
            command: ctx.command,
            location: ctx.location,
          },
          options.controlPlane ??
            createControlPlaneMenu({
              // Reset credits over the pool: a missing row is refused, and
              // no host login is read in its place.
              ...createPoolResetDeps({
                rateLimitMarks: () => limits.marks(),
                source,
                storage: loadStorage,
                counts: resetCounts,
                now,
                authority: () => vault.authority(),
              }),
              fetchImpl,
              now,
              randomUUID,
              accountStoragePath: paths().configPath,
              accountStatePath: paths().statePath,
              configPath,
              ...(snapshot
                ? {
                    settingsSnapshot: snapshot,
                    settings: createBuiltinSettingsPort({
                      file: settingsStartup.authority.install.target,
                      host: 'opencode',
                      snapshot,
                      log,
                    }),
                  }
                : {}),
              packageVersion: version,
              layoutNotice: takeRuntimeLayoutNotice,
              loadAccounts,
              store: () => source.poolStore(),
              migration: async () => {
                if (poolMigrated(paths().configPath)) return { migrated: true }
                const state = await fence()
                return {
                  migrated: false,
                  blockers: state.open ? [] : state.blockers,
                }
              },
              beginAccountLogin: options.beginLogin ?? beginAccountLogin,
              quotaCheckFailure: (id) => source.certificateFailure('check', id),
              refreshAllQuota: async () =>
                (await source.pollRows(await loadAccounts(paths()))).map(
                  (row) => ({ ...row, account: row.id }),
                ),
              getStickyRouting: async (sessionId) => pins.get(sessionId),
              cacheKeepManager: cacheKeep.manager,
              setCacheKeepEnabled: (enabled) =>
                cacheKeep.configure({ enabled }),
              setCacheKeepSubagents: (subagents) =>
                cacheKeep.configure({ subagents }),
              setCacheKeepSustain: (sustain) =>
                cacheKeep.configure({ sustain }),
              setCacheKeepWindow: (window) => cacheKeep.configure({ window }),
              afterWrite: () => source.load(),
              refreshSidebar: () => sidebar.publish(),
              clearStickyRouting: async (sessionId, expected) => {
                if (expected === undefined || pins.get(sessionId) !== expected)
                  return false
                pins.forget(sessionId)
                return true
              },
              vault,
            }),
        )
      : undefined
  if (controlPlane) cleanup.defer('control plane', controlPlane)
  setupTrace('after installControlPlane', directory)

  // A deleted session's pin, remembered account, mirror and keep-warm target
  // go with it. An interrupted run ends its wait for an account. The host
  // filters the subscription at its bus, so all other bus traffic is never
  // encoded for this listener. Hosts that predate the filter ignore it and
  // deliver everything; the checks below still apply.
  const abort = new AbortController()
  cleanup.defer('session events', () => abort.abort())
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ['session.deleted', 'session.execution.interrupted'],
        signal: abort.signal,
      })) {
        if (event.type === 'session.execution.interrupted')
          openai.interruptSession(event.data.sessionID)
        if (event.type === 'session.deleted') {
          openai.forgetSession(event.data.sessionID)
          cacheKeep.forget(event.data.sessionID)
          mirror.forget(event.data.sessionID)
        }
      }
    } catch (error) {
      if (!abort.signal.aborted)
        log.warn('stopped listening for session events', {
          error: error instanceof Error ? error.message : String(error),
        })
    }
  })()

  setupTrace('setup exit', directory)
}
