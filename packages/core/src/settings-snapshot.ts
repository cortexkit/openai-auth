import { isDeepStrictEqual } from 'node:util'
import type {
  ReportEntry,
  SettingsHandle,
  ValueOf,
} from '@cortexkit/common-auth/settings'
import { type AccountStorage, KILLSWITCH_FLOORS_SCHEMA } from './accounts.js'
import { openaiSettings } from './settings-definition.js'

type Declaration = typeof openaiSettings.settings
export type SnapshotSetting = keyof Declaration
export type SnapshotValues = {
  [K in SnapshotSetting]: ValueOf<Declaration[K]['value']>
}
export type SnapshotHost = 'opencode' | 'pi'
export type OpenAiSettingsHandle = SettingsHandle<Declaration>

/** Transport preferences aren't fields of the legacy account-store type. */
export type SettingsView = AccountStorage & {
  waitForReset: boolean
  dumpDir: string
  dumpMaxBytes: number
  webSockets: boolean
  rawWebSocket: boolean
  responsesLite: boolean
  codexApiEndpoint: string
}

export interface SettingsSnapshot {
  /** Memory only, including after disposal. Shared preferences are frozen; supplied account state stays caller-owned. */
  view(store?: AccountStorage | null): SettingsView
  get<K extends SnapshotSetting>(name: K): SnapshotValues[K]
  report(): ReportEntry[]
  /** For menus and list edits, not requests. Also notifies live-setting readers. */
  refresh(): Promise<void>
  onChange(callback: () => void): () => void
  dispose(): void
}

type ListSetting =
  | 'killswitch_account_floors'
  | 'quota_minimum_remaining'
  | 'cache_keep_window'

const protectedSettings = [
  'killswitch_enabled',
  'killswitch_default_primary',
  'killswitch_default_secondary',
  'killswitch_account_floors',
  'quota_minimum_remaining',
  'cache_keep_window',
] as const

function startupDefault<K extends SnapshotSetting>(
  setting: K,
  unread: boolean,
): SnapshotValues[K] {
  // A missing or unreadable policy must not disable protection before it is read.
  return structuredClone(
    unread && setting === 'killswitch_enabled'
      ? true
      : openaiSettings.settings[setting].default,
  ) as SnapshotValues[K]
}

function semanticChecks(values: SnapshotValues, file: string): ReportEntry[] {
  const entries: ReportEntry[] = []
  const invalid = (setting: ListSetting, detail: string) => {
    entries.push({
      file: { kind: 'user', path: file },
      keyPath: [setting],
      reason: 'invalid-value',
      detail,
    })
  }
  const floors = values.killswitch_account_floors
  const pairs = floors.map(({ account, host }) =>
    JSON.stringify([account, host]),
  )
  if (new Set(pairs).size !== pairs.length)
    invalid('killswitch_account_floors', 'Duplicate account and host pair')
  if (
    floors.some(
      ({ account, host }) => host === 'both' && !account.startsWith('vault:'),
    )
  )
    invalid(
      'killswitch_account_floors',
      'Only vault accounts may use host both',
    )
  const windows = values.quota_minimum_remaining.map(({ window }) => window)
  if (new Set(windows).size !== windows.length)
    invalid('quota_minimum_remaining', 'Duplicate quota window')
  const warm = values.cache_keep_window
  if (
    warm.length > 1 ||
    warm.some(({ start_hour, end_hour }) => start_hour === end_hour)
  )
    invalid('cache_keep_window', 'Use at most one window with unequal hours')
  return entries
}

function preferences(values: SnapshotValues, host: SnapshotHost): SettingsView {
  // Apply both-host entries first so a host-specific entry wins regardless of order.
  const floors = values.killswitch_account_floors
  const accounts = Object.fromEntries(
    [
      ...floors.filter((entry) => entry.host === 'both'),
      ...floors.filter((entry) => entry.host === host),
    ].map(({ account, primary, secondary }) => [
      account,
      { primary, secondary },
    ]),
  )
  const window = values.cache_keep_window[0]
  return {
    version: 1,
    accounts: [],
    routing: {
      mode: values.routing_mode,
      maxSameAccountWait: ({ off: 0, '15m': 15, cache: 'max' } as const)[
        values.max_same_account_wait
      ],
    },
    waitForReset: values.wait_for_reset,
    fallbackOn: [...values.fallback_on],
    refresh: {
      enabled: values.refresh_enabled,
      refreshBeforeExpiryMinutes: values.refresh_before_expiry_minutes,
    },
    quota: {
      enabled: values.quota_enabled,
      checkIntervalMinutes: values.quota_check_interval_minutes,
      minimumRemaining: Object.fromEntries(
        values.quota_minimum_remaining.map(({ window, floor }) => [
          window,
          floor,
        ]),
      ),
      failClosedOnUnknownQuota: values.quota_fail_closed_on_unknown,
    },
    costZeroing: { enabled: values.cost_zeroing },
    killswitch: {
      schema: KILLSWITCH_FLOORS_SCHEMA,
      enabled: values.killswitch_enabled,
      defaults: {
        primary: values.killswitch_default_primary,
        secondary: values.killswitch_default_secondary,
      },
      accounts,
    },
    // An absent saved level must let the host consult its environment again.
    logging: {
      level: values.log_level === 'default' ? undefined : values.log_level,
    },
    cachekeep: undefined,
    cacheKeep: {
      enabled: values.cache_keep_enabled,
      subagents: values.cache_keep_subagents,
      sustain: values.cache_keep_sustain,
      startHour: window?.start_hour,
      endHour: window?.end_hour,
    },
    dump: { enabled: values.request_dumps },
    dumpDir: values.dump_dir,
    dumpMaxBytes: values.dump_max_bytes,
    webSockets: values.web_sockets,
    rawWebSocket: values.raw_web_socket,
    responsesLite: values.responses_lite,
    codexApiEndpoint: values.codex_api_endpoint,
  }
}

function withAccountState(
  prefs: SettingsView,
  store?: AccountStorage | null,
): SettingsView {
  return {
    ...store,
    ...prefs,
    accounts: store?.accounts ?? [],
    main: store?.main,
    // These objects mix preferences and state. Copy only their state fields
    // from the store, never a preference omitted by the shared file.
    refresh: {
      ...prefs.refresh,
      mainLastRefreshError: store?.refresh?.mainLastRefreshError,
      mainRefreshLeaseId: store?.refresh?.mainRefreshLeaseId,
      mainRefreshLeaseUntil: store?.refresh?.mainRefreshLeaseUntil,
      mainRefreshLeaseTokenHash: store?.refresh?.mainRefreshLeaseTokenHash,
    },
    quota: {
      ...prefs.quota,
      mainQuota: store?.quota?.mainQuota,
      mainQuotaCheckedAt: store?.quota?.mainQuotaCheckedAt,
      mainQuotaToken: store?.quota?.mainQuotaToken,
      mainLastQuotaApiError: store?.quota?.mainLastQuotaApiError,
    },
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/** Shared authority without a snapshot uses the same protections as a failed startup read. */
export function unreadSettingsView(
  host: SnapshotHost,
  store?: AccountStorage | null,
): SettingsView {
  const defaults = Object.fromEntries(
    (Object.keys(openaiSettings.settings) as SnapshotSetting[]).map((name) => [
      name,
      startupDefault(name, true),
    ]),
  ) as SnapshotValues
  return withAccountState(preferences(defaults, host), store)
}

/**
 * Own one snapshot per shared instance. common-auth's get() refreshes files, so
 * only startup, explicit menu refreshes and watch callbacks may call it here.
 */
export async function createSettingsSnapshot(options: {
  handle: OpenAiSettingsHandle
  host: SnapshotHost
  file: string
}): Promise<SettingsSnapshot> {
  const { handle, host, file } = options
  let values: SnapshotValues
  let current: SettingsView
  let report: ReportEntry[] = []
  let disposed = false
  let pending = Promise.resolve()
  const callbacks = new Set<() => void>()

  const reload = async () => {
    if (disposed) return
    await handle.read()
    if (disposed) return
    const unconfiguredLists = new Set<SnapshotSetting>()
    const next = Object.fromEntries(
      await Promise.all(
        (Object.keys(openaiSettings.settings) as SnapshotSetting[]).map(
          async (name) => {
            if (
              name === 'cache_keep_window' ||
              name === 'quota_minimum_remaining'
            ) {
              const value = await handle.get(name, { host, fallback: false })
              if (value !== undefined) return [name, value]
              unconfiguredLists.add(name)
              return [name, startupDefault(name, false)]
            }
            return [name, await handle.get(name, { host })]
          },
        ),
      ),
    ) as SnapshotValues
    // A read may have been in flight at disposal. Leave the last applied view
    // intact for readers that still hold this snapshot.
    if (disposed) return
    const readReport = handle.report()
    const semanticReport = semanticChecks(next, file)
    report = [...readReport, ...semanticReport]
    const fileFailed = readReport.some(
      (entry) =>
        entry.file.path === file &&
        (entry.reason === 'unreadable' || entry.reason === 'unparseable'),
    )
    const invalid = (setting: SnapshotSetting) =>
      semanticReport.some((entry) => entry.keyPath[0] === setting) ||
      readReport.some((entry) => {
        if (entry.reason !== 'invalid-value' || entry.keyPath[0] !== setting)
          return false
        if (
          setting === 'cache_keep_window' ||
          setting === 'quota_minimum_remaining'
        ) {
          const level = entry.keyPath[1]
          if (level === 'opencode' || level === 'pi') {
            if (level !== host) return false
          } else if (setting === 'cache_keep_window' && host === 'pi') {
            // Pi gets keep-warm hours only from its explicit override.
            return false
          }
          // Keep the applied list only when no configured level survived.
          if (level === 'default' || level === host)
            return unconfiguredLists.has(setting)
        }
        return true
      })
    const retain = <K extends SnapshotSetting>(setting: K) => {
      next[setting] = values
        ? structuredClone(values[setting])
        : startupDefault(setting, fileFailed)
    }
    // Invalid edits and whole-file failures keep the applied protection policy.
    for (const setting of protectedSettings)
      if (fileFailed || invalid(setting)) retain(setting)
    if (invalid('killswitch_account_floors')) {
      // Retain the complete applied policy, including defaults: a corrupt list
      // must not quietly remove an account's protection or lower its fallback.
      next.killswitch_default_primary =
        values?.killswitch_default_primary ?? next.killswitch_default_primary
      next.killswitch_default_secondary =
        values?.killswitch_default_secondary ??
        next.killswitch_default_secondary
    }
    values = next
    const nextView = withAccountState(preferences(next, host))
    if (!isDeepStrictEqual(current, nextView)) current = deepFreeze(nextView)
    if (!disposed) for (const callback of callbacks) callback()
  }
  const refresh = () => {
    // Serialize watch and menu reloads so an older read cannot publish last.
    pending = pending.then(reload, reload)
    return pending
  }
  const unwatch = handle.watch(() => {
    void refresh()
  })
  try {
    await refresh()
  } catch (error) {
    unwatch()
    throw error
  }
  return {
    view(store) {
      return store ? withAccountState(current, store) : current
    },
    get(name) {
      return structuredClone(values[name])
    },
    report() {
      return structuredClone(report)
    },
    refresh,
    onChange(callback) {
      callbacks.add(callback)
      return () => {
        callbacks.delete(callback)
      }
    },
    dispose() {
      disposed = true
      unwatch()
      callbacks.clear()
    },
  }
}
