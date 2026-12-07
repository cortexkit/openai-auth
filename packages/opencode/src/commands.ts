/**
 * OpenCode's `/openai` command.
 *
 * The menu itself is the core's (`createOpenAiMenu`, over the shared command
 * menu); what stays here is what only this host has: the Cache section over
 * the live loader's keep-warm manager, the Diagnostics section over its dump
 * and logging settings, the Claustrum vault, reset credits wired to this
 * host's token resolution, and the not-migrated gate.
 *
 * Every payload comes out of the shared seam, which projects accounts field
 * by field and scrubs credential-shaped names, so nothing here builds a
 * payload of its own.
 */
import {
  type BuiltinSettingsPort,
  CommandError,
  type CommandMenuModel,
} from '@cortexkit/common-auth/commands'
import {
  openSettings,
  type SettingsEdit,
  SettingsRefusal,
} from '@cortexkit/common-auth/settings'
import type { PoolStore } from '@cortexkit/common-auth/store'
import {
  type ApplyRequest,
  type ApplyResult,
  type CacheKeepManager,
  createOpenAiMenu,
  type MenuMigrationState,
  OPENAI_COMMAND_NAME,
  type OpenAiMenuOptions,
  type OpenDialogPayload,
  type ResetTargetIdentity,
  resetCreditsSection,
  sessionSection,
  settingsMutateAccounts,
  vaultResetCreditsSection,
  vaultSection,
  writeSettings,
} from '@cortexkit/openai-auth-core'
import {
  type AccountPaths,
  type beginAccountLogin,
  cacheKeepSettings,
  formatDumpBytes,
  getDumpDirectorySize,
  type loadAccounts,
  normalizeResetState,
  type OpenAiVault,
  type QuotaManager,
  type RefreshAllQuotaResult,
  setLogLevel,
  shouldCaptureSessionCache,
} from '@cortexkit/openai-auth-core/internal'
import { getSettingsAuthority } from '@cortexkit/openai-auth-core/settings-authority'
import { getSettingsDecision } from '@cortexkit/openai-auth-core/settings-decisions'
import { openaiSettings } from '@cortexkit/openai-auth-core/settings-definition'
import {
  buildSettingsDiagnostics,
  settingsRefusalText,
} from '@cortexkit/openai-auth-core/settings-diagnostics'
import { createBuiltinSettingsPort } from '@cortexkit/openai-auth-core/settings-port'
import type { SettingsSnapshot } from '@cortexkit/openai-auth-core/settings-snapshot'
import { getSettings, isRequestDumpEnabled, refreshSettings } from './config'
import { poolRemovalRefusal, poolSettingsLocks } from './core/pool-accounts'
import { legacyRefreshLocks } from './core/pool-migration'
import { createLogger } from './logger'
import { pushNotification } from './rpc/notifications'

export { OPENAI_COMMAND_NAME } from '@cortexkit/openai-auth-core'

const log = createLogger('commands')

/** What the `/openai` menu reads and changes in this process. */
export interface OpenCodeMenuContext {
  readOnly?: boolean
  allowAction?: OpenAiMenuOptions['allowAction']
  unavailableSections?: OpenAiMenuOptions['unavailableSections']
  accountStoragePath: string
  /** Runtime-state file that goes with `accountStoragePath`. */
  accountStatePath: string
  /** Preference identity when the menu uses a different account-store adapter. */
  configPath?: string
  /** Resolved settings writer supplied by the runtime boundary. */
  settings?: BuiltinSettingsPort
  /** This instance's shared view; menu writes publish here before live effects. */
  settingsSnapshot?: SettingsSnapshot
  /** Host package version, sent as the version half of the OAuth `User-Agent`. */
  packageVersion: string
  /**
   * Each account's saved quota windows and applicable reset-credit count, and
   * whether it is rate limited now: what the Reset credits section judges
   * eligibility and reports a redemption with. OpenCode 2 backs it with its
   * account pool instead of a `QuotaManager`.
   */
  quotaManager?: Pick<QuotaManager, 'isRateLimited' | 'getMain' | 'getFallback'>
  loadAccounts: typeof loadAccounts
  /** The pool store the accounts live in. */
  store: () => PoolStore
  /** Whether the install is migrated, and what holds it back when not. */
  migration: () => Promise<MenuMigrationState>
  /** Starts an OAuth account-add flow; injected by the runtime boundary. */
  beginAccountLogin?: typeof beginAccountLogin
  /** Actively poll quota for every account. */
  refreshAllQuota?: () => Promise<RefreshAllQuotaResult[]>
  /** Refresh the sidebar-state file after a change. */
  refreshSidebar?: () => Promise<void>
  /** Re-read the pool so requests route across the changed rows at once. */
  afterWrite?: () => unknown
  cacheKeepManager?: Pick<
    CacheKeepManager,
    'status' | 'start' | 'stop' | 'remove'
  > | null
  /** Host-specific limits to show alongside the keep-warm status. */
  cacheKeepNotice?: string
  /** The native dialog labels toggle values as current rather than preselecting them. */
  cacheTogglesShowCurrent?: boolean
  /**
   * A one-time status line about the runtime files' location, such as old
   * files found again in OpenCode's config folder; undefined when there is
   * nothing to show (`takeRuntimeLayoutNotice`).
   */
  layoutNotice?: () => string | undefined
  setCacheKeepEnabled?: (enabled: boolean) => void
  setCacheKeepSubagents?: (enabled: boolean) => void
  setCacheKeepSustain?: (enabled: boolean) => void
  setCacheKeepWindow?: (
    window: { startHour: number; endHour: number } | undefined,
  ) => void
  clearStickyRouting?: (
    sessionId: string,
    expectedPin?: string,
  ) => Promise<boolean>
  getStickyRouting?: (sessionId: string) => Promise<string | undefined>
  sessionPinActionId?: (pin: string) => string
  resolveResetTarget?: (accountKey: string) => Promise<ResetTargetIdentity>
  refreshResetTargetQuota?: (
    accountKey: string,
  ) => Promise<RefreshAllQuotaResult>
  fetchImpl?: typeof fetch
  now?: () => number
  randomUUID?: () => string
  /** This host's connection to the Claustrum vault (the Vault section). */
  vault?: OpenAiVault
  vaultResetRateLimited?(accountKey: string): boolean
}

function storePaths(ctx: OpenCodeMenuContext): AccountPaths {
  return {
    configPath: ctx.accountStoragePath,
    statePath: ctx.accountStatePath,
  }
}

function menuConfigPath(ctx: OpenCodeMenuContext): string {
  return ctx.configPath ?? storePaths(ctx).configPath
}

async function sharedMenuSettings(ctx: OpenCodeMenuContext) {
  const snapshot = ctx.settingsSnapshot
  const configPath = menuConfigPath(ctx)
  if (!snapshot || getSettingsDecision(configPath) !== 'shared')
    return undefined
  const authority = await getSettingsAuthority(configPath)
  if (authority?.decision !== 'shared') return undefined
  const file = authority.install.target
  return {
    snapshot,
    file,
    writer: openSettings(openaiSettings, {
      file,
      log,
      separateInstall: false,
      createMissing: true,
    }),
  }
}

async function writeMenuSetting(
  ctx: OpenCodeMenuContext,
  edit: SettingsEdit,
  legacyWrite: () => Promise<unknown>,
) {
  const shared = await sharedMenuSettings(ctx)
  if (!shared) {
    await legacyWrite()
    return
  }
  try {
    if (edit.setting === 'cache_keep_window') {
      // Lists replace the whole value. Re-read before deciding it is safe to edit.
      await shared.snapshot.refresh()
      if (
        shared.snapshot
          .report()
          .some(
            (entry) =>
              (entry.reason === 'invalid-value' &&
                entry.keyPath[0] === edit.setting) ||
              entry.reason === 'unreadable' ||
              entry.reason === 'unparseable',
          )
      )
        throw new SettingsRefusal('settings-invalid-value', shared.file)
    }
    await shared.writer.update([edit], { host: 'opencode' })
    await shared.snapshot.refresh()
  } catch (error) {
    if (error instanceof SettingsRefusal)
      throw new CommandError(error.code, settingsRefusalText(error.code))
    throw error
  }
}

function hourLabel(window: { startHour: number; endHour: number }) {
  return `${String(window.startHour).padStart(2, '0')}-${String(window.endHour).padStart(2, '0')}`
}

/** Parses a clock-hour window `HH-HH`, such as `9-18` or `22-6`. */
export function parseCacheKeepWindow(
  input: string,
):
  | { ok: true; startHour: number; endHour: number }
  | { ok: false; reason: string } {
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(input.trim())
  if (!match) {
    return { ok: false, reason: 'expected HH-HH, e.g. 9-18 or 22-6' }
  }
  const startHour = Number(match[1])
  const endHour = Number(match[2])
  if (startHour > 23 || endHour > 23 || startHour === endHour) {
    return {
      ok: false,
      reason: 'hours must be integers 0-23 and start ≠ end',
    }
  }
  return { ok: true, startHour, endHour }
}

const SUSTAIN_ON_TEXT =
  'Sustain keeps main-agent sessions warming past the idle cap for this process. Clock windows still apply.\n\nBefore enabling sustain with Magic Context, set a non-expiring `cache_ttl` for models used by main sessions; elapsed-time cold-cache assumptions are no longer valid.'

/** The Cache section: prompt-cache keep-warm, over the live manager. */
function cacheSection(ctx: OpenCodeMenuContext) {
  const write = (
    setting: string,
    value: unknown,
    edit: (cacheKeep: Record<string, unknown>) => void,
  ) =>
    writeMenuSetting(ctx, { setting, value }, () =>
      writeSettings(ctx.store(), poolSettingsLocks(storePaths(ctx)), (s) => {
        const cacheKeep = { ...((s.cacheKeep as object | undefined) ?? {}) }
        edit(cacheKeep as Record<string, unknown>)
        s.cacheKeep = cacheKeep
      }),
    )
  return {
    title: 'Cache',
    build: async () => {
      const mgr = ctx.cacheKeepManager
      if (!mgr) return { lines: ['Keep-warm unavailable'] }
      const shared = await sharedMenuSettings(ctx)
      await shared?.snapshot.refresh()
      const stored = cacheKeepSettings(
        shared
          ? shared.snapshot.view()
          : await ctx.loadAccounts(storePaths(ctx)),
      )
      const enabled = stored?.enabled === true
      const subagents = stored?.subagents === true
      const status = mgr.status()
      const toggleValue = (current: boolean) =>
        ctx.cacheTogglesShowCurrent ? current : !current
      const windowLabel = status.window
        ? hourLabel(status.window)
        : 'always (no window)'
      return {
        lines: [
          `Keep-warm ${enabled ? 'on' : 'off'} · ${status.tracked === 0 ? 'no sessions' : `${status.tracked} session${status.tracked === 1 ? '' : 's'}`}`,
          `Timer ${status.running ? 'armed' : 'idle'} · subagents ${subagents ? 'on' : 'off'} · sustain ${status.sustain ? 'on' : 'off'}`,
          `Window ${windowLabel}`,
          ...(ctx.cacheKeepNotice ? [ctx.cacheKeepNotice] : []),
          `TTL ${Math.round(status.ttlMs / 1000)}s · lead ${Math.round(status.leadMs / 1000)}s · idle cap ${Math.round(status.maxIdleWarmMs / 60_000)}min (subagents ${Math.round(status.maxSubagentIdleMs / 60_000)}min)`,
        ],
        items: status.targets.map((target) => ({
          id: target.sessionKey,
          label: target.sessionKey,
          group: 'Sessions',
          detail: [
            target.accountId ?? 'main',
            `expires in ${Math.ceil((target.cacheExpiresAt - status.generatedAt) / 1000)}s`,
            ...(target.lastWarmedAt
              ? [
                  `last warm ${Math.ceil((status.generatedAt - target.lastWarmedAt) / 1000)}s ago`,
                ]
              : []),
            ...(target.backoffUntil && target.backoffUntil > status.generatedAt
              ? [
                  `backoff ${Math.ceil((target.backoffUntil - status.generatedAt) / 1000)}s`,
                ]
              : []),
          ].join(' · '),
        })),
        actions: [
          {
            id: 'enabled',
            label: enabled ? 'Turn keep-warm off' : 'Turn keep-warm on',
            knobs: [
              {
                kind: 'toggle' as const,
                id: 'enabled',
                label: 'Keep-warm',
                value: toggleValue(enabled),
              },
            ],
            run: async ({ values }: { values: Record<string, unknown> }) => {
              const on = values.enabled === true
              await write('cache_keep_enabled', on, (cacheKeep) => {
                cacheKeep.enabled = on
              })
              ctx.setCacheKeepEnabled?.(on)
              if (on) mgr.start()
              else {
                // Turning keep-warm off here keeps the sessions whose Thalamus
                // cache plan still asks for warming (shouldCaptureSessionCache).
                for (const target of mgr.status().targets) {
                  if (!shouldCaptureSessionCache(target.sessionKey, false))
                    mgr.remove(target.sessionKey)
                }
                if (mgr.status().tracked === 0) mgr.stop()
              }
              log.info(on ? 'cachekeep enabled' : 'cachekeep disabled')
              return on
                ? `Keep-warm is on. TTL ${Math.round(status.ttlMs / 1000)}s, idle cap ${Math.round(status.maxIdleWarmMs / 60_000)}min.`
                : 'Keep-warm is off.'
            },
          },
          {
            id: 'subagents',
            label: subagents
              ? 'Stop warming subagent sessions'
              : 'Warm subagent sessions too',
            knobs: [
              {
                kind: 'toggle' as const,
                id: 'subagents',
                label: 'Subagent warming',
                value: toggleValue(subagents),
              },
            ],
            run: async ({ values }: { values: Record<string, unknown> }) => {
              const on = values.subagents === true
              await write('cache_keep_subagents', on, (cacheKeep) => {
                cacheKeep.subagents = on
              })
              ctx.setCacheKeepSubagents?.(on)
              return `Subagent warming is ${on ? 'on' : 'off'}.`
            },
          },
          {
            id: 'sustain',
            label: status.sustain
              ? 'Stop sustaining main sessions'
              : 'Sustain main sessions past the idle cap',
            knobs: [
              {
                kind: 'toggle' as const,
                id: 'sustain',
                label: 'Sustain',
                value: toggleValue(status.sustain),
              },
            ],
            run: async ({ values }: { values: Record<string, unknown> }) => {
              const on = values.sustain === true
              await write('cache_keep_sustain', on, (cacheKeep) => {
                cacheKeep.sustain = on
              })
              ctx.setCacheKeepSustain?.(on)
              return on
                ? SUSTAIN_ON_TEXT
                : 'Main-agent sessions again stop warming at the configured idle cap.'
            },
          },
          {
            id: 'window',
            label: 'Set the warm window',
            description:
              'Warm only between these local hours, e.g. 9-18 or 22-6. Leave it empty to warm at any hour.',
            knobs: [
              {
                kind: 'text' as const,
                id: 'window',
                label: 'Window (HH-HH)',
                placeholder: '9-18',
                ...(status.window ? { value: hourLabel(status.window) } : {}),
              },
            ],
            run: async ({ values }: { values: Record<string, unknown> }) => {
              const raw = values.window
              if (typeof raw !== 'string' || raw.trim() === '') {
                await write('cache_keep_window', [], (cacheKeep) => {
                  delete cacheKeep.startHour
                  delete cacheKeep.endHour
                })
                ctx.setCacheKeepWindow?.(undefined)
                return 'Warm window cleared: keep-warm warms at any hour (within idle caps).'
              }
              const parsed = parseCacheKeepWindow(raw)
              if (!parsed.ok)
                return { ok: false, text: `Invalid window: ${parsed.reason}` }
              const { startHour, endHour } = parsed
              await write(
                'cache_keep_window',
                [{ start_hour: startHour, end_hour: endHour }],
                (cacheKeep) => {
                  cacheKeep.startHour = startHour
                  cacheKeep.endHour = endHour
                },
              )
              ctx.setCacheKeepWindow?.({ startHour, endHour })
              return `Warming limited to ${hourLabel(parsed)} local hours.`
            },
          },
        ],
      }
    },
  }
}

const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'] as const

/** The Diagnostics section: request dumps and the log level. */
function diagnosticsSection(ctx: OpenCodeMenuContext) {
  return {
    title: 'Diagnostics',
    build: async () => {
      const configPath = menuConfigPath(ctx)
      const diagnostics = getSettingsAuthority(configPath)
        ? await buildSettingsDiagnostics({
            configPath,
            snapshot: ctx.settingsSnapshot,
            log,
          })
        : { lines: [] }
      const shared = await sharedMenuSettings(ctx)
      const settings = getSettings(configPath)
      const dumping = isRequestDumpEnabled(configPath)
      // A broken account store may have prevented settings migration. Keep the
      // failure visible even when that store cannot load logging preferences.
      const storage = shared
        ? shared.snapshot.view()
        : await ctx.loadAccounts(storePaths(ctx)).catch(() => null)
      const savedLevel = storage?.logging?.level
      const level =
        !savedLevel || savedLevel === 'default' ? 'info' : savedLevel
      const size = dumping
        ? await getDumpDirectorySize(settings.dumpDir)
        : undefined
      const usage =
        size === undefined ? 'size unavailable' : formatDumpBytes(size)
      const cap =
        settings.dumpMaxBytes === 0
          ? 'no cap'
          : `${formatDumpBytes(settings.dumpMaxBytes)} cap`
      const layoutNotice = ctx.layoutNotice?.()
      return {
        lines: [
          dumping ? `Dumps on (${usage} / ${cap})` : 'Dumps off',
          `Dump directory: ${settings.dumpDir}`,
          `Log level: ${level}`,
          ...(layoutNotice ? [layoutNotice] : []),
          ...diagnostics.lines,
        ],
        actions: [
          {
            id: 'dump',
            label: dumping ? 'Turn request dumps off' : 'Turn request dumps on',
            knobs: [
              {
                kind: 'toggle' as const,
                id: 'enabled',
                label: 'Request dumps',
                value: !dumping,
              },
            ],
            run: async ({ values }: { values: Record<string, unknown> }) => {
              const on = values.enabled === true
              await writeMenuSetting(
                ctx,
                { setting: 'request_dumps', value: on },
                () =>
                  writeSettings(
                    ctx.store(),
                    poolSettingsLocks(storePaths(ctx)),
                    (s) => {
                      s.dump = {
                        ...((s.dump as object | undefined) ?? {}),
                        enabled: on,
                      }
                    },
                  ),
              )
              // The dump gates read memoized settings; without this the running
              // process keeps dumping nothing while the file says it is on.
              const updated = refreshSettings(configPath)
              log.info(on ? 'request dump enabled' : 'request dump disabled')
              return on
                ? `Request dumps are on, written to ${updated.dumpDir}.\n\nBody dumps may contain prompt and session content. Turn this off after debugging.`
                : 'Request dumps are off.'
            },
          },
          {
            id: 'logging',
            label: 'Set the log level',
            knobs: [
              {
                kind: 'choice' as const,
                id: 'level',
                label: 'Level',
                choices: LOG_LEVELS.map((value) => ({ value, label: value })),
                value: (LOG_LEVELS as readonly string[]).includes(level)
                  ? level
                  : 'info',
              },
            ],
            run: async ({ values }: { values: Record<string, unknown> }) => {
              const next = String(values.level) as (typeof LOG_LEVELS)[number]
              await writeMenuSetting(
                ctx,
                { setting: 'log_level', value: next },
                () =>
                  writeSettings(
                    ctx.store(),
                    poolSettingsLocks(storePaths(ctx)),
                    (s) => {
                      s.logging = {
                        ...((s.logging as object | undefined) ?? {}),
                        level: next,
                      }
                    },
                  ),
              )
              // Takes effect now, without a restart.
              setLogLevel(next)
              log.info('log level changed', { level: next })
              return `Log level set to ${next}.`
            },
          },
        ],
      }
    },
  }
}

/** The accounts a reset credit can be spent on: `main`, then the enabled OAuth rows. */
async function resetAccountKeys(ctx: OpenCodeMenuContext): Promise<string[]> {
  const load = await ctx.store().read()
  const rows = load.status === 'ready' ? load.rows : []
  return [
    ...new Set([
      'main',
      ...rows
        .filter((row) => row.enabled && row.type === 'oauth')
        .map((row) => row.id),
    ]),
  ]
}

/** The `/openai` menu over this process's context. */
export function createOpenCodeMenu(ctx: OpenCodeMenuContext) {
  const paths = storePaths(ctx)
  const configPath = ctx.configPath ?? paths.configPath
  const extraLocks = poolSettingsLocks(paths)
  const settings =
    ctx.settings ??
    (ctx.settingsSnapshot && getSettingsDecision(configPath) === 'shared'
      ? ({
          read: async () => {
            const shared = await sharedMenuSettings(ctx)
            if (!shared) throw new Error('Shared settings are unavailable')
            return createBuiltinSettingsPort({
              ...shared,
              host: 'opencode',
              log,
            }).read()
          },
          update: async (
            mutator: Parameters<BuiltinSettingsPort['update']>[0],
          ) => {
            const shared = await sharedMenuSettings(ctx)
            if (!shared) throw new Error('Shared settings are unavailable')
            await createBuiltinSettingsPort({
              ...shared,
              host: 'opencode',
              log,
            }).update(mutator)
          },
        } satisfies BuiltinSettingsPort)
      : undefined)
  const resetDeps =
    ctx.quotaManager &&
    ctx.resolveResetTarget &&
    ctx.refreshResetTargetQuota &&
    ctx.fetchImpl &&
    ctx.now &&
    ctx.randomUUID
      ? {
          configPath: paths.configPath,
          statePath: paths.statePath,
          quotaManager: ctx.quotaManager,
          loadAccounts: ctx.loadAccounts,
          mutateAccounts: settingsMutateAccounts(
            ctx.store(),
            extraLocks,
            configPath,
          ),
          resolveResetTarget: ctx.resolveResetTarget,
          refreshResetTargetQuota: ctx.refreshResetTargetQuota,
          fetchImpl: ctx.fetchImpl,
          now: ctx.now,
          randomUUID: ctx.randomUUID,
          accountKeys: () => resetAccountKeys(ctx),
        }
      : undefined
  const reset = resetDeps ? resetCreditsSection(resetDeps) : undefined
  const beginLogin = ctx.beginAccountLogin
  return createOpenAiMenu({
    store: ctx.store(),
    configPath,
    ...(settings ? { settings } : {}),
    ...(ctx.readOnly ? { readOnly: true } : {}),
    ...(ctx.allowAction ? { allowAction: ctx.allowAction } : {}),
    ...(ctx.unavailableSections
      ? { unavailableSections: ctx.unavailableSections }
      : {}),
    ...(ctx.vault ? { vault: ctx.vault } : {}),
    ...(resetDeps && ctx.vault && ctx.vaultResetRateLimited
      ? {
          vaultReset: vaultResetCreditsSection(
            {
              ...resetDeps,
              loadAccounts: async () => {
                const load = await ctx.store().readSettings()
                if (load.status === 'error')
                  throw new Error('Reset state is unreadable')
                return {
                  version: 1,
                  accounts: [],
                  reset: normalizeResetState(load.settings.reset),
                }
              },
            },
            ctx.vault,
            ctx.vaultResetRateLimited,
          ),
        }
      : {}),
    ...(ctx.now ? { now: ctx.now } : {}),
    extraLocks,
    rowLocks: (id) => legacyRefreshLocks(paths, id),
    migration: ctx.migration,
    ...(beginLogin
      ? {
          login: {
            begin: (options) =>
              beginLogin({ ...options, version: ctx.packageVersion }),
            mainIdentity: async () => {
              const load = await ctx.store().read()
              if (load.status !== 'ready') return undefined
              return load.rows.find((row) => row.id === 'main')?.identity
            },
          },
        }
      : {}),
    protect: (id, view) => poolRemovalRefusal(id, view),
    ...(ctx.refreshAllQuota
      ? {
          quotaCheck: async (ids) => {
            if (ids.length === 1) {
              const store = ctx.store()
              for (const id of ids) await store.requestReading(id)
              await store.pullsSettled()
              return
            }
            const results = (await ctx.refreshAllQuota?.()) ?? []
            const failures = results.filter((result) => !result.ok)
            // A CommandError, so the menu shows which accounts failed and
            // what to do (it shows a generic line for any other error).
            if (failures.length > 0)
              throw new CommandError(
                'quota-check-failed',
                failures
                  .map((failure) =>
                    failure.permanent
                      ? `${failure.account}: sign-in no longer accepted — remove and add this account again`
                      : `${failure.account}: fetch failed — check again to retry`,
                  )
                  .join('\n'),
              )
          },
        }
      : {}),
    cache: cacheSection(ctx),
    diagnostics: diagnosticsSection(ctx),
    extras: [
      ...(reset ? [reset] : []),
      sessionSection({
        ...(ctx.getStickyRouting ? { getPin: ctx.getStickyRouting } : {}),
        ...(ctx.clearStickyRouting ? { clearPin: ctx.clearStickyRouting } : {}),
        ...(ctx.sessionPinActionId
          ? { pinActionId: ctx.sessionPinActionId }
          : {}),
      }),
      ...(ctx.vault
        ? [vaultSection({ vault: ctx.vault, changed: ctx.afterWrite })]
        : []),
    ],
    afterApply: async () => {
      await ctx.afterWrite?.()
      await ctx.refreshSidebar?.().catch(() => {})
    },
  })
}

/** Messages from work a menu action left running, delivered to the session's TUI. */
function sessionNotify(sessionId: string | undefined) {
  return (message: string, kind: 'info' | 'warning' | 'error' = 'info') => {
    log.info('menu notification', { sessionId, kind })
    pushNotification(
      { command: OPENAI_COMMAND_NAME, notify: { message, kind } },
      sessionId,
    )
  }
}

/** Opens the `/openai` menu for one session. */
export function openOpenAiMenu(
  ctx: OpenCodeMenuContext,
  sessionId: string | undefined,
): Promise<OpenDialogPayload> {
  return createOpenCodeMenu(ctx).open({
    ...(sessionId !== undefined ? { sessionId } : {}),
    notify: sessionNotify(sessionId),
  })
}

/** Applies one action the TUI's drawer sent back. */
export function applyOpenAiMenu(
  ctx: OpenCodeMenuContext,
  request: ApplyRequest,
): Promise<ApplyResult> {
  return createOpenCodeMenu(ctx).apply(request, {
    ...(request.sessionId !== undefined
      ? { sessionId: request.sessionId }
      : {}),
    notify: sessionNotify(request.sessionId),
  })
}

/** The menu as plain text, for a session with no TUI attached. */
export function menuText(menu: CommandMenuModel): string {
  const lines = [`## ${menu.title}`]
  for (const section of menu.sections) {
    lines.push('', `### ${section.title}`)
    for (const line of section.lines) lines.push(line)
    for (const item of section.items) {
      const detail = item.detail ?? item.status
      lines.push(`- ${item.label}${detail ? `: ${detail}` : ''}`)
    }
  }
  lines.push('', 'Open the OpenCode TUI to change these settings.')
  return lines.join('\n')
}
