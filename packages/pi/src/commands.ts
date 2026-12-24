// Pi's one `/openai` command: the same menu OpenCode opens (`createOpenAiMenu`
// in the core), drawn with Pi's extension UI by the shared Pi renderer.
//
// The menu works on Pi's account pool. Pi's own `openai-codex` login is not a
// row of it: it is routed as `main` and replaced through Pi's `/login`, so the
// menu shows its quota in a section of its own and refuses to add that
// account again as a row. Its Vault section connects Pi to the Claustrum
// vault; while connected (vault mode) the vault's OpenAI accounts are the only
// ones routed. Connecting deletes Pi's saved login; the pool is untouched.
import {
  CommandError,
  type CommandMenu,
  createCommandMenu,
  runPiCommandMenu,
} from '@cortexkit/common-auth/commands'
import {
  formatQuota,
  projectQuota,
  quotaCreditsText,
  quotaTextParts,
} from '@cortexkit/common-auth/quota'
import {
  createOpenAiMenu,
  OPENAI_COMMAND_NAME,
  OPENAI_MENU_TITLE,
  quotaCheckFailureText,
  resetCreditsSection,
  sessionSection,
  vaultSection,
} from '@cortexkit/openai-auth-core'
import {
  beginAccountLogin,
  createLogger,
  type OAuthQuotaSnapshot,
  type VaultWaitOptions,
} from '@cortexkit/openai-auth-core/internal'
import { createBuiltinSettingsPort } from '@cortexkit/openai-auth-core/settings-port'
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from '@earendil-works/pi-coding-agent'

import packageJson from '../package.json' with { type: 'json' }
import { clearPiStickyRouting, getPiStickyRouting } from './routing.ts'
import type { PiPoolCommands } from './runtime.ts'
import { piSettingsSections } from './settings-menu.ts'
import type { PiSettingsStartup } from './settings-startup.ts'

export type PiCommandDependencies = {
  settingsStartup?: PiSettingsStartup
  beginAccountLogin?: typeof beginAccountLogin
  packageVersion?: string
  /** The account pool the request path routes across; the menu works on it. */
  pool?: PiPoolCommands
  /** How the Vault section's Connect polls for the approval (tests shorten it). */
  vaultWait?: VaultWaitOptions
  /**
   * Runs after every change the menu applies, for example a Connect or a
   * Disconnect in the Vault section (Pi reloads its auth snapshot).
   */
  afterApply?: () => unknown
  onContext?: (ctx: ExtensionCommandContext) => void
}

/** Pi's own login: its last quota reading. */
function piLoginSection(quota: () => OAuthQuotaSnapshot | undefined) {
  return {
    id: 'pi-login',
    title: 'Pi login',
    build: () => {
      const snapshot = quota()
      const now = Date.now()
      const projection = projectQuota({
        limits: (['primary', 'secondary'] as const).flatMap((label) => {
          const window = snapshot?.[label]
          return window
            ? [
                {
                  ...window,
                  kind: 'reading' as const,
                  scope: 'all',
                  label,
                  checkedAt: window.checkedAt ?? now,
                },
              ]
            : []
        }),
        ...(snapshot?.spendControl
          ? {
              budget: {
                ...snapshot.spendControl,
                kind: 'reading' as const,
                checkedAt: now,
              },
            }
          : {}),
      })
      const parts = quotaTextParts(projection, { now })
      const credits = quotaCreditsText(snapshot?.credits)
      return {
        lines: [
          'Managed by Pi /login',
          ...(parts.length > 0 ? parts : [formatQuota(projection, { now })]),
          ...(credits ? [`prepaid ${credits}`] : []),
        ],
      }
    },
  }
}

/** The `/openai` menu over Pi's pool. */
export function createPiMenu(
  pool: PiPoolCommands,
  dependencies: PiCommandDependencies = {},
): CommandMenu {
  const begin = dependencies.beginAccountLogin ?? beginAccountLogin
  const version = dependencies.packageVersion ?? packageJson.version
  const startup = dependencies.settingsStartup
  const reset = pool.resetCredits?.()
  const vaultMenu = vaultSection({
    vault: pool.vault,
    changed: dependencies.afterApply,
    ...(dependencies.vaultWait ? { wait: dependencies.vaultWait } : {}),
  })
  const menu = createOpenAiMenu({
    store: pool.store(),
    ...(startup
      ? {
          configPath: startup.paths.configPath,
          ...piSettingsSections(startup),
        }
      : {}),
    ...(startup?.authority?.decision === 'shared' && startup.snapshot
      ? {
          settings: createBuiltinSettingsPort({
            file: startup.authority.install.target,
            host: 'pi',
            snapshot: startup.snapshot,
            log: startup.log,
          }),
        }
      : {}),
    // The shared menu reads the vault's own enrollment authority, so an
    // unreadable or token-less enrollment still gets the vault-only view.
    vault: pool.vault,
    login: {
      begin: (options) => begin({ ...options, version }),
      mainIdentity: async () => pool.mainIdentity(),
    },
    quotaCheck: async (ids) => {
      if (ids.length === 1) {
        const store = pool.store()
        for (const id of ids) await store.requestReading(id)
        await store.pullsSettled()
        const certificate = pool.quotaCheckFailure?.(ids[0] ?? '')
        if (certificate)
          throw new CommandError('quota-check-failed', certificate.message)
        return
      }
      const failures = (await pool.refreshAllQuota()).filter(
        (result) => !result.ok,
      )
      // A CommandError, so the menu shows which accounts failed and why (it
      // shows a generic line for any other error); the text is still redacted.
      if (failures.length > 0)
        throw new CommandError(
          'quota-check-failed',
          quotaCheckFailureText(
            failures,
            (failure) =>
              `${failure.account}: ${failure.error ?? 'quota check failed'}`,
          ),
        )
    },
    extras: [
      ...(reset ? [resetCreditsSection(reset)] : []),
      piLoginSection(() => pool.mainQuota()),
      sessionSection({
        getPin: async (sessionId) => getPiStickyRouting(sessionId),
        clearPin: async (sessionId) => clearPiStickyRouting(sessionId),
      }),
      {
        ...vaultMenu,
        build: async (invocation) => {
          const view = await vaultMenu.build(invocation)
          if ((await pool.readAuthority()) === 'host') return view
          const disconnect = {
            id: 'disconnect',
            label: 'Disconnect',
            confirm:
              "Disconnect this Pi host from the vault? Pi's previous sign-in is not restored; sign in to Pi again if needed.",
            run: async () => {
              // Disconnect removes the enrollment state and its approved name.
              // status() reports unreadable state as blocked; do not guess a revoke target.
              const enrollment = (
                await pool.vault.status().catch(() => undefined)
              )?.enrollment
              const name =
                enrollment?.state === 'approved'
                  ? (enrollment.approvedName ?? pool.vault.name)
                  : pool.vault.name
              const revoke =
                enrollment && enrollment.state !== 'blocked'
                  ? `Run \`ck auth enroll revoke --name ${name}\` to revoke it in the vault too.`
                  : "Run ck auth enroll list to find this host's enrollment name, then ck auth enroll revoke --name <name>."
              try {
                await pool.disconnectVault?.()
              } catch {
                let reloadFailed = false
                try {
                  await dependencies.afterApply?.()
                } catch {
                  reloadFailed = true
                }
                const authority = await pool.readAuthority()
                throw new CommandError(
                  'vault-disconnect-failed',
                  [
                    authority === 'local'
                      ? "Disconnect did not finish cleanly; local accounts are active. Pi's previous sign-in is not restored. Sign in to Pi again if needed."
                      : 'Disconnect failed; Pi is still enrolled or enrollment is unreadable. Local accounts remain disabled; retry Disconnect to clear the vault placeholder.',
                    ...(reloadFailed
                      ? [
                          'Pi could not reload its auth snapshot; reopen the session.',
                        ]
                      : []),
                  ].join('\n'),
                )
              }
              await dependencies.afterApply?.()
              return [
                `Disconnected: ${name} no longer reads from the vault. ${revoke}`,
                "Pi's previous sign-in is not restored. Sign in to Pi again to use its own ChatGPT account.",
              ].join('\n')
            },
          }
          const actions = view.actions ?? []
          return {
            ...view,
            actions: [
              ...actions.map((action) =>
                action.id === 'disconnect' && pool.disconnectVault
                  ? {
                      ...action,
                      confirm: disconnect.confirm,
                      run: disconnect.run,
                    }
                  : action.id === 'connect'
                    ? {
                        ...action,
                        description: `${action.description ?? ''} Connecting deletes Pi's saved ChatGPT sign-in without keeping a copy. If it is missing from the vault, first run \`ck auth import --source pi\`.`,
                      }
                    : action,
              ),
              ...(pool.vaultMode() &&
              pool.disconnectVault &&
              !actions.some((action) => action.id === 'disconnect')
                ? [disconnect]
                : []),
            ],
          }
        },
      },
    ],
    afterApply: async () => {
      await dependencies.afterApply?.()
      return pool.reload()
    },
  })
  const hideLocalReset = <T extends Awaited<ReturnType<CommandMenu['open']>>>(
    result: T,
  ): T =>
    pool.vaultMode()
      ? {
          ...result,
          menu: {
            ...result.menu,
            sections: result.menu.sections.filter(
              (section) => section.id !== 'reset',
            ),
          },
        }
      : result
  return {
    command: menu.command,
    open: async (invocation) => {
      await pool.readAuthority()
      return hideLocalReset(await menu.open(invocation))
    },
    apply: async (request, invocation) => {
      await pool.readAuthority()
      return hideLocalReset(await menu.apply(request, invocation))
    },
  }
}

/** No store is attached: even opening a refused start must not read preferences. */
export function createRefusedPiMenu(startup: PiSettingsStartup): CommandMenu {
  const unavailable = () => ({
    lines: ["Unavailable: openai-auth didn't start. See Diagnostics."],
  })
  return createCommandMenu({
    command: OPENAI_COMMAND_NAME,
    title: OPENAI_MENU_TITLE,
    replace: {
      accounts: { title: 'Accounts', build: unavailable },
      quota: { title: 'Quota', build: unavailable },
      routing: { title: 'Routing', build: unavailable },
      limits: { title: 'Limits', build: unavailable },
    },
    diagnostics: startup.diagnostics,
  })
}

async function runOpenAiCommand(
  ctx: ExtensionCommandContext,
  dependencies: PiCommandDependencies,
): Promise<void> {
  if (dependencies.settingsStartup?.refusal) {
    await runPiCommandMenu(
      createRefusedPiMenu(dependencies.settingsStartup),
      ctx.ui,
      { sessionId: ctx.sessionManager.getSessionId() },
    )
    return
  }
  const pool = dependencies.pool
  if (!pool) {
    ctx.ui.notify('The OpenAI account pool is not available.', 'error')
    return
  }
  dependencies.onContext?.(ctx)
  try {
    if (dependencies.afterApply) await dependencies.afterApply()
    else await pool.syncVaultSlot?.(() => ctx.modelRegistry.refresh(), true)
  } catch (error) {
    createLogger('commands').warn(
      'Pi could not sync the vault login slot before opening /openai',
      { error },
    )
  }
  // Take the token Pi holds for its login now, as a request would, so the
  // menu knows which account Pi signs in with. Not in vault mode: asking Pi
  // for the key makes Pi refresh and store an expired login.
  if (!pool.vaultMode()) {
    try {
      await pool.observeLogin(
        await ctx.modelRegistry?.getApiKeyForProvider('openai-codex'),
      )
    } catch {
      // No login: the menu shows the pool's rows alone.
      await pool.observeLogin(undefined)
    }
  }
  await runPiCommandMenu(createPiMenu(pool, dependencies), ctx.ui, {
    sessionId: ctx.sessionManager.getSessionId(),
  })
}

export function registerCommands(
  pi: ExtensionAPI,
  dependencies: PiCommandDependencies = {},
): void {
  pi.registerCommand(OPENAI_COMMAND_NAME, {
    description:
      'OpenAI accounts: add and manage accounts, quota, routing and limits',
    handler: (_args, ctx) => runOpenAiCommand(ctx, dependencies),
  })
}
