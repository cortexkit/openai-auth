import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { StickyPin } from '@cortexkit/common-auth/routing'
import {
  type AccountPaths,
  loadAccountSettings,
  loadAccounts,
  type OpenAiVault,
} from '@cortexkit/openai-auth-core/internal'
import { getSettingsDecision } from '@cortexkit/openai-auth-core/settings-decisions'
import { getResolvedSettingsView } from '../config'
import type { PoolAccountSource } from '../core/pool-account-source'
import {
  buildPoolSidebarMachineState,
  buildVaultSidebarMachineState,
} from '../core/pool-sidebar'
import { createLogger } from '../logger'
import {
  getSidebarStateFile,
  persistSidebarStickyAssignment,
  removeSidebarActiveRouting,
  type SidebarAccountState,
  setSidebarMachineState,
  upsertSidebarActiveRouting,
} from '../sidebar-state'
import type { SessionPins } from './pins'

interface Producer {
  paths: AccountPaths
  source: PoolAccountSource
  pins: SessionPins
  vault: OpenAiVault
  /**
   * Builds and writes this producer's sidebar state. The publisher is shared
   * process-wide and may have been created by an older plugin bundle that
   * OpenCode 2 reloaded in place, so the code that builds the file must come
   * from the producer's own bundle, not from the publisher's.
   */
  write?: SidebarWrite
}

type SidebarWrite = (
  file: string,
  producer: Producer,
  changes: ReadonlyMap<string, SessionChange>,
  written: Written,
  live: () => boolean,
  /** Read the accounts again. Otherwise only the sessions are written. */
  build: boolean,
) => Promise<void>

/** Everything published for one session since the last write, as one change. */
interface SessionChange {
  /** The session was forgotten. Applied before the fields below. */
  remove?: boolean
  pin?: StickyPin
  accountId?: string
  route?: string
  /** An existing pin that a new setup repeats. It counts only in sticky mode. */
  replay?: boolean
}

/** What this publisher last put in the file, so that unchanged content is not written again. */
interface Written {
  /** The file as the last write left it. Another writer's change makes the rest invalid. */
  file?: string
  /** The accounts without their reading times, and with them. */
  numbers?: string
  accounts?: string
  accountsAt: number
  activeId?: string
  routes: Map<string, { accountId: string; route: string; at: number }>
  /** The accounts of the last build, for session changes between two builds. */
  built: Map<string, { vaultMode: boolean; accounts: SidebarAccountState[] }>
  /** When the accounts have to be built again although no input changes. */
  due?: { key: string; at: number }
}

// The sidebar shows how old a reading is, so its time reaches the file even if
// every number stays the same, but not once for each answer.
const READING_TIME_REFRESH_MS = 30_000
// Entries that are not refreshed leave the file after an hour.
const ROUTE_REFRESH_MS = 5 * 60_000
const BUILD_INTERVAL_MS = 1_000

function stamp(paths: readonly string[]): string {
  return paths
    .map((path) => {
      try {
        const stat = statSync(path)
        return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
      } catch {
        return '?'
      }
    })
    .join('|')
}

/** Setups with the same inputs show the same accounts: one of them builds for all. */
function inputKey(producer: Producer): string {
  const { paths, vault } = producer
  return [
    paths.configPath,
    paths.statePath,
    vault.paths.tokenPath,
    vault.paths.statePath,
  ].join('\0')
}

function enrollmentStamp(producer: Producer): string {
  return stamp([producer.vault.paths.tokenPath, producer.vault.paths.statePath])
}

function observeInputs(producer: Producer) {
  const { configPath, statePath } = producer.paths
  const shared = getSettingsDecision(configPath) === 'shared'
  const settings = shared
    ? getResolvedSettingsView(null, configPath)
    : undefined
  return {
    stamp: stamp([configPath, statePath]) + enrollmentStamp(producer),
    settings: {
      mode: settings?.routing?.mode,
      killswitch: settings?.killswitch,
      quota: settings?.quota,
    },
    // Vault discovery can replace the cached roster with a fresh object even
    // if the account rows the sidebar displays have not changed.
    rows: producer.vault.snapshot()?.rows,
  }
}

type RoutingChange = {
  sessionId: string
  accountId?: string
  route?: string
  pin?: StickyPin
}

type Publication =
  RoutingChange | { replayPins: ReadonlyMap<string, StickyPin> }

function addChange(
  changes: Map<string, SessionChange>,
  publication: Publication,
): void {
  if ('replayPins' in publication) {
    for (const [sessionId, pin] of publication.replayPins)
      if (!changes.has(sessionId))
        changes.set(sessionId, { replay: true, pin, accountId: pin.accountId })
    return
  }
  const { sessionId, accountId, route, pin } = publication
  const earlier = changes.get(sessionId)
  // The last change of all is the file's active account, so it goes to the end.
  changes.delete(sessionId)
  changes.set(
    sessionId,
    accountId === undefined
      ? { remove: true }
      : { remove: earlier?.remove, pin: pin ?? earlier?.pin, accountId, route },
  )
}

class SidebarPublisher {
  private readonly producers = new Set<Producer>()
  private readonly subscriptions = new Map<
    SessionPins,
    { producers: Set<Producer>; stop: () => void }
  >()
  /** `undefined` after a failed build, so that the next tick builds again. */
  private readonly observations = new Map<
    string,
    ReturnType<typeof observeInputs> | undefined
  >()
  private readonly sessions = new Map<
    string,
    { producer: Producer; changes: Map<string, SessionChange> }
  >()
  private readonly builds = new Map<string, Producer>()
  private readonly written: Written = {
    accountsAt: 0,
    routes: new Map(),
    built: new Map(),
  }
  readonly protocol = PUBLISHER_PROTOCOL
  private readonly buildIntervalMs: number
  private chain = Promise.resolve()
  private nextSessions?: Promise<void>
  private nextBuild?: Promise<void>
  private builtAt = Number.NEGATIVE_INFINITY
  private endWait?: () => void
  private timer?: ReturnType<typeof setInterval>

  constructor(
    private readonly file: string,
    private readonly observationIntervalMs: number,
  ) {
    this.buildIntervalMs = Math.min(
      BUILD_INTERVAL_MS,
      observationIntervalMs / 2,
    )
  }

  add(producer: Producer): () => void {
    this.producers.add(producer)
    const key = inputKey(producer)
    // Keep an earlier observation: a change since then is still to be published.
    if (!this.observations.has(key))
      this.observations.set(key, observeInputs(producer))
    const unsubscribe = producer.source.subscribe(() => {
      void this.publish(producer)
    })
    let subscription = this.subscriptions.get(producer.pins)
    if (!subscription) {
      const producers = new Set<Producer>()
      subscription = {
        producers,
        stop: producer.pins.subscribe((sessionId, pin) => {
          const owner = producers.values().next().value
          if (owner)
            void this.publish(owner, {
              sessionId,
              pin,
              accountId: pin?.accountId,
            })
        }),
      }
      this.subscriptions.set(producer.pins, subscription)
    }
    subscription.producers.add(producer)
    // Observe effective settings, persisted local state and cached vault rows.
    // Publication must never call a quota poll, roster discovery or token refresh.
    this.timer ??= setInterval(() => this.observe(), this.observationIntervalMs)
    this.timer.unref?.()
    return () => {
      unsubscribe()
      this.producers.delete(producer)
      if (!this.liveProducer(key)) {
        this.observations.delete(key)
        this.written.built.delete(key)
      }
      subscription.producers.delete(producer)
      if (!subscription.producers.size) {
        subscription.stop()
        this.subscriptions.delete(producer.pins)
      }
      if (!this.producers.size) {
        clearInterval(this.timer)
        this.timer = undefined
      }
    }
  }

  private observe(): void {
    const observed = new Set<string>()
    for (const owner of this.producers) {
      const key = inputKey(owner)
      if (observed.has(key)) continue
      observed.add(key)
      const next = observeInputs(owner)
      const previous = this.observations.get(key)
      if (
        next.stamp !== previous?.stamp ||
        !isDeepStrictEqual(next.settings, previous?.settings) ||
        !isDeepStrictEqual(next.rows, previous?.rows)
      ) {
        this.observations.set(key, next)
        void this.publish(owner)
      }
    }
    const { due } = this.written
    if (!due || Date.now() < due.at) return
    this.written.due = undefined
    const owner =
      this.liveProducer(due.key) ?? this.producers.values().next().value
    if (owner) void this.publish(owner)
  }

  /**
   * A session's account and pin are written at once. The accounts with their
   * quota are built at most once a second for all setups together, because every
   * answer of every session brings a new reading. The promise settles when the
   * change is on disk.
   */
  publish(producer: Producer, publication?: Publication): Promise<void> {
    const key = inputKey(producer)
    if (!publication) {
      this.builds.set(key, producer)
      this.nextBuild ??= this.waitForBuild().then(() =>
        this.enqueue(() => {
          this.nextBuild = undefined
          this.builtAt = performance.now()
          return this.write(true)
        }),
      )
      return this.nextBuild
    }
    const pending = this.sessions.get(key) ?? { producer, changes: new Map() }
    pending.producer = producer
    addChange(pending.changes, publication)
    this.sessions.set(key, pending)
    this.nextSessions ??= this.enqueue(() => {
      this.nextSessions = undefined
      return this.write(false)
    })
    return this.nextSessions
  }

  /** Write everything published so far, without waiting for the rest of the second. */
  async settled(): Promise<void> {
    this.endWait?.()
    await this.nextBuild
    await this.chain
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(task)
    return this.chain
  }

  private async waitForBuild(): Promise<void> {
    const wait = this.builtAt + this.buildIntervalMs - performance.now()
    if (!(wait > 0)) return
    await new Promise<void>((done) => {
      const timer = setTimeout(done, wait)
      timer.unref?.()
      this.endWait = () => {
        clearTimeout(timer)
        done()
      }
    })
    this.endWait = undefined
  }

  private liveProducer(key: string): Producer | undefined {
    for (const producer of this.producers)
      if (inputKey(producer) === key) return producer
    return undefined
  }

  private async write(build: boolean): Promise<void> {
    const sessions = new Map(this.sessions)
    this.sessions.clear()
    const builds = new Map(build ? this.builds : [])
    if (build) this.builds.clear()
    for (const key of new Set([...builds.keys(), ...sessions.keys()])) {
      const latest = builds.get(key) ?? sessions.get(key)?.producer
      const changes = sessions.get(key)?.changes ?? new Map()
      const observation = this.observations.get(key)
      let producer =
        latest && this.producers.has(latest) ? latest : this.liveProducer(key)
      while (producer) {
        const writer: Producer = producer
        try {
          // A producer from an older bundle may arrive without `write`.
          await (writer.write ?? writeSidebar)(
            this.file,
            writer,
            changes,
            this.written,
            () => this.producers.has(writer),
            builds.has(key),
          )
        } catch {
          // Forget the observation of a failed build so the next tick builds
          // again with unchanged inputs, unless a newer observation is already
          // queued. A failed session change is not retried here; the next one
          // publishes again.
          if (
            builds.has(key) &&
            this.observations.has(key) &&
            this.observations.get(key) === observation
          )
            this.observations.set(key, undefined)
          // File writers report I/O failures; do not log account snapshots or credentials.
          createLogger('opencode2').warn('sidebar publication failed')
          break
        }
        // A setup that is released during its write cannot complete it, so
        // another one with the same inputs does.
        producer = this.producers.has(writer)
          ? undefined
          : this.liveProducer(key)
      }
    }
  }

  get empty(): boolean {
    return this.producers.size === 0
  }
}

function canServe(
  accounts: readonly SidebarAccountState[] | undefined,
  accountId: string | undefined,
): boolean {
  if (accountId === undefined || accountId === 'main') return true
  return !!accounts?.some(
    (row) => row.id === accountId && row.enabled !== false && !row.killed,
  )
}

const writeSidebar: SidebarWrite = async (
  file,
  producer,
  changes,
  written,
  live,
  build,
) => {
  const key = inputKey(producer)
  if (stamp([file]) !== written.file) {
    // Another process wrote the file, so nothing in it is known to be ours.
    written.numbers = written.accounts = written.activeId = undefined
    written.routes.clear()
    written.due = { key, at: 0 }
  }
  const now = Date.now()
  const latest = [...changes.keys()].at(-1)
  const sessions = [...changes].filter(([sessionId, change]) => {
    const before = written.routes.get(sessionId)
    return (
      !before ||
      change.remove ||
      change.pin ||
      before.accountId !== change.accountId ||
      before.route !== change.route ||
      now - before.at >= ROUTE_REFRESH_MS ||
      (sessionId === latest && written.activeId !== change.accountId)
    )
  })
  if (!build && !sessions.length) return

  const authority = await producer.vault.authority()
  const vaultMode = authority !== 'local'
  const authorityStamp = enrollmentStamp(producer)
  const canWrite = () =>
    live() &&
    producer.vault.enrolled() === vaultMode &&
    enrollmentStamp(producer) === authorityStamp
  const store = getResolvedSettingsView(
    await (vaultMode
      ? loadAccountSettings(producer.paths)
      : loadAccounts(producer.paths)),
    producer.paths.configPath,
  )
  const hooks = { canWrite, vaultMode }
  let built = written.built.get(key)
  // An entry for an account that can't serve is dropped from the file, so an
  // account that is new or usable again since the last build needs a new one.
  if (
    build ||
    built?.vaultMode !== vaultMode ||
    sessions.some(([, change]) => !canServe(built?.accounts, change.accountId))
  ) {
    const machine = vaultMode
      ? buildVaultSidebarMachineState(
          producer.vault.snapshot()?.rows,
          new Set(producer.vault.routes().map((route) => route.id)),
          store,
          now,
        )
      : buildPoolSidebarMachineState(
          (await producer.source.sidebarView()).rows,
          store,
          now,
        )
    const accounts = JSON.stringify({ ...machine, lastUpdated: 0 })
    const numbers = JSON.stringify(machine, (name, value) =>
      name === 'checkedAt' || name === 'lastUpdated' ? undefined : value,
    )
    const timesAt = written.accountsAt + READING_TIME_REFRESH_MS
    if (
      numbers !== written.numbers ||
      (accounts !== written.accounts && now >= timesAt)
    ) {
      await setSidebarMachineState(machine, file, hooks)
      // A refused write leaves the file as it was.
      if (!canWrite()) return
      Object.assign(written, { numbers, accounts, accountsAt: now })
    }
    written.due =
      accounts === written.accounts ? undefined : { key, at: timesAt }
    built = { vaultMode, accounts: machine.vaultAccounts ?? machine.fallbacks }
    written.built.set(key, built)
  }
  const mode = store?.routing?.mode ?? 'main-first'
  for (const [sessionId, change] of sessions) {
    if (change.replay && mode !== 'sticky-balanced') continue
    if (!canWrite()) return
    if (change.remove) {
      // Removing one session's active route also removes its projected pin.
      await removeSidebarActiveRouting(sessionId, built.accounts, file, hooks)
      written.routes.delete(sessionId)
    }
    const { accountId, pin } = change
    if (accountId === undefined) continue
    const route = change.route ?? mode
    await writeSidebarRouting(
      file,
      { sessionId, accountId, route, pin },
      built.accounts,
      hooks,
    )
    if (!canWrite()) return
    if (canServe(built.accounts, accountId))
      written.routes.set(sessionId, { accountId, route, at: now })
    else written.routes.delete(sessionId)
    written.activeId = accountId
  }
  for (const [sessionId, { at }] of written.routes)
    if (now - at >= ROUTE_REFRESH_MS) written.routes.delete(sessionId)
  written.file = stamp([file])
}

async function writeSidebarRouting(
  file: string,
  routing: {
    sessionId: string
    accountId: string
    route: string
    pin?: StickyPin
  },
  accounts: SidebarAccountState[],
  hooks: { canWrite: () => boolean; vaultMode: boolean },
) {
  if (routing.pin) {
    const now = Date.now()
    await persistSidebarStickyAssignment(
      {
        sessionId: routing.sessionId,
        assignment: {
          accountId: routing.pin.accountId,
          wireAccountId: routing.pin.wireIdentity,
          inputBytes: routing.pin.inputBytes ?? 0,
          quotaCheckedAt: routing.pin.quotaCheckedAt,
          assignedAt: now,
          lastSeenAt: now,
        },
        validPinnedAccountIds: [
          ...(hooks.vaultMode ? [] : ['main']),
          ...accounts.filter((row) => row.enabled).map((row) => row.id),
        ],
      },
      file,
      hooks,
    )
  }
  await upsertSidebarActiveRouting(
    {
      sessionId: routing.sessionId,
      activeId: routing.accountId,
      route: routing.route,
      updatedAt: Date.now(),
    },
    accounts,
    file,
    hooks,
  )
}

// The process registry makes separately loaded server bundles and project setups
// share one publication queue and file observer for each sidebar output path.
// Bump the protocol whenever SidebarPublisher's own behaviour changes: a
// publisher left by an older bundle (OpenCode 2 reloads plugins in place) is then
// replaced rather than reused, and it keeps serving only the producers it already
// has until they release. Changes to how the file is built need no bump, because
// each producer carries its own bundle's `write`.
const PUBLISHER_PROTOCOL = 5
const registryKey = Symbol.for(
  '@cortexkit/openai-auth/opencode2-sidebar-publishers',
)
const processState = globalThis as typeof globalThis & {
  [registryKey]?: Map<string, SidebarPublisher & { protocol?: number }>
}
const publishers =
  processState[registryKey] ??
  new Map<string, SidebarPublisher & { protocol?: number }>()
processState[registryKey] = publishers

export function acquireSidebarPublisher(
  producer: Producer,
  file = getSidebarStateFile(),
  observationIntervalMs = 2_000,
) {
  const key = resolve(file)
  let publisher = publishers.get(key)
  if (publisher?.protocol !== PUBLISHER_PROTOCOL) {
    publisher = new SidebarPublisher(key, observationIntervalMs)
    publishers.set(key, publisher)
  }
  const owner = publisher
  producer = { ...producer, write: producer.write ?? writeSidebar }
  const stop = owner.add(producer)
  let released = false
  const replayPins = producer.pins.snapshot()
  if (replayPins.size) void owner.publish(producer, { replayPins })
  return {
    /** For a change the user made: it does not wait for the next second. */
    publish: () => {
      const done = owner.publish(producer)
      void owner.settled()
      return done
    },
    route: (sessionId: string, accountId: string, route: string) => {
      void owner.publish(producer, { sessionId, accountId, route })
    },
    async release() {
      if (released) return
      released = true
      stop()
      await owner.settled()
      // Other project setups still using this file keep its queue and timer alive.
      if (owner.empty && publishers.get(key) === owner) publishers.delete(key)
    },
  }
}
