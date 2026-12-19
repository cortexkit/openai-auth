import {
  type AccountMenuOptions,
  accountMenuActions,
  runMenu,
} from '@cortexkit/common-auth/auth-menu'
import type { VaultRosterRow } from '@cortexkit/common-auth/claustrum'
import {
  formatQuota,
  isQuotaMap,
  projectQuota,
  quotaTextParts,
} from '@cortexkit/common-auth/quota'
import type { PoolRow } from '@cortexkit/common-auth/store'
import {
  type OpenAiVault,
  VAULT_REQUEST_ROSTER_WAIT_MS,
  type VaultStatus,
} from './vault'

export type MenuVault = Pick<
  OpenAiVault,
  | 'authority'
  | 'refresh'
  | 'status'
  | 'paths'
  | 'identities'
  | 'routes'
  | 'pollQuota'
  | 'snapshot'
  | 'reorder'
>

export interface VaultMenuView {
  authority: 'host' | 'vault' | 'local' | 'unreadable'
  status: VaultStatus
  identities: ReadonlySet<string>
  routes: ReadonlySet<string>
}

export function isVaultMenuConnected(view: VaultMenuView): boolean {
  return view.authority !== 'local'
}

/**
 * Read the vault's account identities and active routes, as request routing
 * reads them. The identities include accounts the vault holds but will not
 * serve right now (cold: no usable credential; declined: switched off by the
 * operator), so their local copies still count as vault-owned.
 */
export async function readVaultMenu(vault: MenuVault): Promise<VaultMenuView> {
  return {
    authority: await vault.authority(),
    status: await vault.status(),
    identities: vault.identities(),
    routes: new Set(vault.routes().map((route) => route.id)),
  }
}

/** Stop waiting for the vault's account list so Disconnect remains accessible even if discovery hangs. */
export async function refreshVaultMenu(
  vault: MenuVault,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => vault.refresh())
        .then(
          () => undefined,
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        ),
      new Promise<string>((resolve) => {
        timer = setTimeout(
          () =>
            resolve(
              'Vault roster refresh did not finish within the roster wait budget.',
            ),
          VAULT_REQUEST_ROSTER_WAIT_MS,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The name a vault account shows in the sidebar and menus. The vault's default
 * credential `chatgpt:openai` plays main and has no third id segment, so its
 * default label is the bare credential id; show `main` instead, as local mode
 * does, unless the vault gave it an email or a label of its own.
 */
export function vaultAccountName(
  row: Pick<VaultRosterRow, 'email' | 'label' | 'routeId' | 'credentialId'>,
): string {
  if (row.email) return row.email
  if (
    row.credentialId === 'chatgpt:openai' &&
    (!row.label || row.label === row.credentialId)
  )
    return 'main'
  return row.label || row.routeId
}

/**
 * Status text of a vault sign-in held out of routing until the vault names its
 * person (see `VaultStatus.held`). It names no account, like every vault text
 * a host might show beside a refusal.
 */
export const VAULT_HELD_SIGN_IN_TEXT =
  'Waiting for the vault to identify this sign-in.'

/**
 * The held sign-ins of a vault status as menu entries: an id that cannot be
 * taken for a vault route id (those start with `vault:`), and the name the
 * sign-in would show as an account.
 */
export function vaultHeldSignIns(
  status: Pick<VaultStatus, 'held'>,
): { id: string; label: string }[] {
  return (status.held ?? []).map((credentialId) => ({
    id: `held:${credentialId}`,
    label: vaultAccountName({ credentialId, routeId: credentialId, label: '' }),
  }))
}

function datedQuotaLines(row: PoolRow, now: number): string[] {
  const projection = projectQuota(isQuotaMap(row.quota) ? row.quota : undefined)
  const parts = quotaTextParts(projection, { now })
  return (parts.length > 0 ? parts : [formatQuota(projection, { now })]).map(
    (line) => `  ${line}`,
  )
}

/** Shown in place of the local accounts while the host is in vault mode. */
export const VAULT_MODE_LOCAL_NOTE =
  'Accounts are managed in the vault with ck. Disconnect to use local accounts.'

/** Message refusing a local account action selected before vault enrollment. */
export const VAULT_LOCAL_ACTION_REFUSAL =
  'Nothing was changed: accounts are managed in the vault with ck. Disconnect to use local accounts.'

function localLine(row: PoolRow): string {
  const parts = [
    ...(row.label ? [row.label] : []),
    row.invalid
      ? `invalid ${row.invalid}`
      : row.enabled
        ? 'enabled'
        : `disabled${row.disabledReason ? `: ${row.disabledReason}` : ''}`,
  ]
  return `${row.id}: ${parts.join(', ')}`
}

/**
 * List and poll only vault accounts while enrolled. Local account management
 * returns after disconnecting; an action selected before enrollment is refused
 * before it can start a login, inspect credentials or repair the local store.
 */
export async function runVaultAccountMenu(
  options: AccountMenuOptions,
  vault: MenuVault,
) {
  const refreshError = await refreshVaultMenu(vault)
  const view = await readVaultMenu(vault)
  const { status } = view
  // In vault mode the local store is not read for the listing.
  const load = isVaultMenuConnected(view)
    ? undefined
    : await options.store.read()
  const localActions = await accountMenuActions(options)
  const vaultActionIds = new Set([
    'check-quotas',
    ...(options.extraActions ?? []).map((action) => action.id),
  ])
  const actions = localActions
    .filter(
      (action) => !isVaultMenuConnected(view) || vaultActionIds.has(action.id),
    )
    .map((action) => ({
      ...action,
      run: async (context: Parameters<typeof action.run>[0]) => {
        if (
          !vaultActionIds.has(action.id) &&
          isVaultMenuConnected(await readVaultMenu(vault))
        ) {
          context.print(VAULT_LOCAL_ACTION_REFUSAL)
          return
        }
        await vault.authority()
        await action.run(context)
      },
    }))
  const quotaAction = actions.find((action) => action.id === 'check-quotas')
  if (quotaAction) {
    quotaAction.run = async (context) => {
      await refreshVaultMenu(vault)
      const currentView = await readVaultMenu(vault)
      const before = isVaultMenuConnected(currentView)
        ? undefined
        : await options.store.read()
      if (!before) {
        context.print(VAULT_MODE_LOCAL_NOTE)
      } else if (before.status !== 'ready') {
        context.print('The local account store could not be read.')
      } else {
        for (const row of before.rows) {
          context.print(localLine(row))
          try {
            if (options.pollQuota && row.credentialEpoch !== undefined) {
              const observation = await options.pollQuota(row)
              await options.store.recordQuota(
                row.id,
                {
                  credentialEpoch: row.credentialEpoch,
                  ...(row.identity !== undefined
                    ? { identity: row.identity }
                    : {}),
                },
                observation,
              )
            }
          } catch (error) {
            context.print(
              `  quota check failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
          const after = await options.store.read()
          const current =
            after.status === 'ready'
              ? after.rows.find((item) => item.id === row.id)
              : undefined
          for (const line of datedQuotaLines(
            current ?? row,
            (options.now ?? Date.now)(),
          ))
            context.print(line)
        }
      }
      const routes = currentView.routes
      for (const row of vault.snapshot()?.rows ?? []) {
        context.print(
          `Vault ${vaultAccountName(row)}: ${row.enabled ? row.state : 'declined'}`,
        )
        if (!routes.has(row.routeId)) {
          context.print(
            '  quota check skipped: account is not enabled and active',
          )
          continue
        }
        const result = await vault.pollQuota(row.routeId)
        if (!result.ok)
          context.print(
            `  quota check failed: ${result.error ?? 'vault unavailable'}`,
          )
        const current = vault
          .snapshot()
          ?.rows.find((item) => item.routeId === row.routeId)
        for (const line of datedQuotaLines(
          {
            quota: current?.quota,
          } as PoolRow,
          (options.now ?? Date.now)(),
        ))
          context.print(line)
      }
      const after = await vault.status()
      if (after.lastError)
        context.print(`Claustrum vault unreachable: ${after.lastError}`)
    }
  }
  return runMenu({
    title: options.title,
    subtitle: 'Select an account action',
    status: [
      ...((await options.status?.()) ?? []),
      ...(refreshError ? [`Last error: ${refreshError}`] : []),
      ...(status.lastError
        ? [`Claustrum vault unreachable: ${status.lastError}`]
        : []),
      ...status.accounts.map(
        (row) =>
          `Vault ${vaultAccountName(row)}: ${row.enabled ? `enabled (${row.state})` : 'declined'}`,
      ),
      ...vaultHeldSignIns(status).map(
        ({ label }) => `Vault ${label}: ${VAULT_HELD_SIGN_IN_TEXT}`,
      ),
      ...(!load
        ? [VAULT_MODE_LOCAL_NOTE]
        : load.status === 'ready'
          ? load.rows.map((row) => localLine(row))
          : ['The local account store could not be read.']),
    ],
    actions,
    ...(options.terminal ? { terminal: options.terminal } : {}),
  })
}
