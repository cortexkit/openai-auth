import { createHmac, randomBytes } from 'node:crypto'
import {
  DEFAULT_ROUTE_PREFIX,
  readVaultRoster,
  type VaultRosterRow,
} from '@cortexkit/common-auth/claustrum'
import {
  type ActionDefinition,
  type BuiltinSettingsPort,
  CommandError,
  type CommandInvocation,
  type CommandMenu,
  type CommandMenuModel,
  type CommandMenuOptions,
  createCommandMenu,
  type MenuAction,
  type MenuItem,
  type SectionContent,
  type StoreSectionSlot,
} from '@cortexkit/common-auth/commands'
import {
  formatQuota,
  isQuotaMap,
  projectQuota,
  quotaCreditsText,
} from '@cortexkit/common-auth/quota'
import type { PoolRow, PoolStore } from '@cortexkit/common-auth/store'
import {
  type AccountStorage,
  getKillswitchThresholdsForAccount,
} from './accounts'
import { vaultMainRouteId } from './pool-routing'
import { isRecord } from './util/record'
import {
  isVaultMenuConnected,
  type MenuVault,
  readVaultMenu,
  refreshVaultMenu,
  VAULT_HELD_SIGN_IN_TEXT,
  VAULT_LOCAL_ACTION_REFUSAL,
  VAULT_MODE_LOCAL_NOTE,
  vaultAccountName,
  vaultHeldSignIns,
} from './vault-account-menu'

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {}
}

const vaultEpochKey = randomBytes(32)
const selectionChanged = {
  ok: false as const,
  code: 'changed',
  text: 'That selection changed. Choose again from the refreshed menu.',
}
const vaultFloorAction = /^row:floors:[\w-]+$/

function vaultRowEpoch(row: VaultRosterRow, authority: string): number {
  // Use a keyed number because common-auth's row generation is numeric, and
  // its action id must not reveal the vault credential name or account identity.
  return createHmac('sha256', vaultEpochKey)
    .update(
      JSON.stringify([
        authority,
        row.routeId,
        row.credentialId,
        row.accountIdentity,
        row.addedAt,
      ]),
    )
    .digest()
    .readUIntBE(0, 6)
}

function vaultFloorSettings(
  settings: BuiltinSettingsPort,
  vault: MenuVault,
  shown: VaultRosterRow,
  authority: string,
): BuiltinSettingsPort {
  const { routeId } = shown
  const expectedEpoch = vaultRowEpoch(shown, authority)
  return {
    read: () => settings.read(),
    update: (mutator) =>
      settings.update(async (draft) => {
        const next = await mutator(draft)
        const currentAuthority = await vault.authority()
        const row = (await readVaultRoster(vault.paths.rosterPath))?.rows.find(
          (row) => row.routeId === routeId,
        )
        // The separate settings write leaves a small window: a re-added row
        // with the same route could still receive the floor chosen for it.
        if (!row || vaultRowEpoch(row, currentAuthority) !== expectedEpoch)
          throw new CommandError(selectionChanged.code, selectionChanged.text)
        return next
      }),
  }
}

/**
 * `text` followed by the account's prepaid credits (` · prepaid Unlimited`,
 * ` · prepaid 120 credits`, ` · prepaid Available`) when its quota map holds
 * credits worth showing; `text` unchanged otherwise. `quota` is a pool or
 * vault row's quota map.
 */
export function withPrepaidCredits(text: string, quota: unknown): string {
  const credits = isQuotaMap(quota)
    ? quotaCreditsText(quota.credits)
    : undefined
  return credits ? `${text} · prepaid ${credits}` : text
}

/**
 * The menu with each Quota item's detail followed by its account's prepaid
 * credits, looked up by item id in `quotaById` (the rows' quota maps). The
 * shared Quota section does not show credits itself.
 */
export function withQuotaSectionCredits(
  menu: CommandMenuModel,
  quotaById: ReadonlyMap<string, unknown>,
): CommandMenuModel {
  return {
    ...menu,
    sections: menu.sections.map((section) =>
      section.id !== 'quota'
        ? section
        : {
            ...section,
            items: section.items.map((item) =>
              item.detail === undefined
                ? item
                : {
                    ...item,
                    detail: withPrepaidCredits(
                      item.detail,
                      quotaById.get(item.id),
                    ),
                  },
            ),
          },
    ),
  }
}

/** Delegate built-in actions without changing their input validation or confirmation requirements. */
function forwardAction(
  menu: CommandMenu,
  sectionId: string,
  action: MenuAction,
  itemId?: string,
): ActionDefinition {
  const confirmation = action.confirm?.irreversible
    ? { irreversible: true as const, confirm: action.confirm.message }
    : { ...(action.confirm ? { confirm: action.confirm.message } : {}) }
  return {
    id: action.id,
    label: action.label,
    ...(action.description ? { description: action.description } : {}),
    ...(action.group ? { group: action.group } : {}),
    knobs: action.knobs,
    ...confirmation,
    run: async ({ values, invocation }) => {
      const result = await menu.apply(
        {
          command: menu.command,
          sectionId,
          ...(itemId ? { itemId } : {}),
          actionId: action.id,
          values,
          confirmed: true,
        },
        invocation,
      )
      return {
        ok: result.ok,
        text: result.text,
        ...(result.code ? { code: result.code } : {}),
      }
    },
  }
}

/**
 * Show the id from the local account list when its label is missing, without
 * writing that display name back to the account files. Vault accounts are
 * display-only entries because their credentials belong to the vault. Their
 * killswitch floors (the minimum quota left before the account stops being
 * used) are plugin settings under `killswitch.accounts`, keyed by the vault
 * route id, which is the key the request path reads them by.
 */
export function menuStore(store: PoolStore, vault?: MenuVault): PoolStore {
  return new Proxy(store, {
    get(target, key) {
      if (key === 'read')
        return async () => {
          if (vault) {
            const view = await readVaultMenu(vault)
            const rows: PoolRow[] = isVaultMenuConnected(view)
              ? view.status.accounts.map((row) => ({
                  id: row.routeId,
                  label: vaultAccountName(row),
                  type: 'oauth',
                  enabled: row.enabled,
                  identity: row.accountIdentity,
                  quota: row.quota,
                  credentialEpoch: vaultRowEpoch(row, view.authority),
                  hasEntry: false,
                  needsFirstReading: false,
                  candidate: false,
                }))
              : []
            return { status: 'ready', schemaVersion: 1, rows } as const
          }
          const load = await target.read()
          if (load.status !== 'ready') return load
          return {
            ...load,
            rows: load.rows.map((row) => ({
              ...row,
              label: row.label ?? row.id,
            })),
          }
        }
      if (key === 'updateSettings' && vault) {
        const update: PoolStore['updateSettings'] = (mutator, options) => {
          const { expectedRow, ...locks } = options ?? {}
          if (!expectedRow) return target.updateSettings(mutator, options)
          // This is a settings-only write. Check the shown generation in the
          // vault, not against a credential row in the dormant local store.
          return target.updateSettings(async (settings) => {
            const view = await readVaultMenu(vault)
            const row = view.status.accounts.find(
              (row) => row.routeId === expectedRow.id,
            )
            if (
              !isVaultMenuConnected(view) ||
              !row ||
              vaultRowEpoch(row, view.authority) !== expectedRow.credentialEpoch
            )
              throw new CommandError(
                selectionChanged.code,
                selectionChanged.text,
              )
            return mutator(settings)
          }, locks)
        }
        return update
      }
      if (key === 'readSettings')
        return async () => {
          const read = await target.readSettings()
          if (read.status === 'error' || !vault) return read
          const view = await readVaultMenu(vault)
          const killswitch = record(read.settings.killswitch)
          if (!isVaultMenuConnected(view) || !read.settings.killswitch)
            return read
          const accounts = record(killswitch.accounts)
          for (const row of view.status.accounts) {
            accounts[row.routeId] = getKillswitchThresholdsForAccount(
              { version: 1, accounts: [], ...read.settings } as AccountStorage,
              row.routeId,
            )
          }
          return {
            ...read,
            settings: {
              ...read.settings,
              killswitch: { ...killswitch, accounts },
            },
          }
        }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export function createVaultCommandMenu(
  options: CommandMenuOptions & { store: PoolStore },
  vault: MenuVault,
  projectedStore: PoolStore,
  reads: {
    refresh?: boolean
    refuseApply?: { code: string; text: string }
  } = {},
): CommandMenu {
  const localMenu = createCommandMenu(options)
  const projection = (mainId: string | null, settings = options.settings) =>
    createCommandMenu({
      command: options.command,
      title: options.title,
      store: projectedStore,
      accounts: options.accounts,
      quota: options.quota,
      limits: options.limits,
      ...(settings ? { settings } : {}),
      routing: {
        ...options.routing,
        formerMainId: mainId ?? '',
        vaultOrder: async () => {
          const view = await readVaultMenu(vault)
          if (!isVaultMenuConnected(view)) return undefined
          return {
            rows: view.status.accounts.map((row) => ({
              id: row.routeId,
              label: vaultAccountName(row),
            })),
            reorder: async (ids, reorderOptions) => {
              if (!isVaultMenuConnected(await readVaultMenu(vault)))
                throw new CommandError(
                  'vault-local-action',
                  VAULT_LOCAL_ACTION_REFUSAL,
                )
              return vault.reorder(ids, reorderOptions)
            },
          }
        },
      },
      ...(options.extraLocks ? { extraLocks: options.extraLocks } : {}),
      ...(options.now ? { now: options.now } : {}),
    })
  const build = async (
    slot: StoreSectionSlot,
    invocation: CommandInvocation,
  ): Promise<SectionContent> => {
    const view = await readVaultMenu(vault)
    // Connected means vault mode: the projection lists the vault's accounts
    // alone, and no local row is shown, set aside or polled.
    const connected = isVaultMenuConnected(view)
    const mainId = vaultMainRouteId(
      view.status.accounts.map((row) => ({
        id: row.routeId,
        credentialId: row.credentialId,
      })),
    )
    const source = connected ? projection(mainId) : localMenu
    const model = (await source.open(invocation)).menu
    const section = model.sections.find((section) => section.id === slot)
    if (!section)
      throw new CommandError('unavailable', 'The account menu is unavailable.')
    if (!connected)
      return {
        lines: section.lines,
        items: section.items.map((item: MenuItem) => ({
          ...item,
          actions: item.actions.map((action) =>
            forwardAction(source, slot, action, item.id),
          ),
        })),
        actions: section.actions.map((action) =>
          forwardAction(source, slot, action),
        ),
      }
    const vaultById = new Map(
      view.status.accounts.map((row) => [row.routeId, row]),
    )
    const now = (options.now ?? Date.now)()
    const checkQuota = (id?: string): ActionDefinition => ({
      id: 'check',
      label: id ? 'Check this account' : 'Check now',
      group: 'Actions',
      run: async () => {
        // Re-read the routes before polling so a disabled account is not checked.
        const current = await readVaultMenu(vault)
        const ids = [...current.routes].filter(
          (routeId) => !id || routeId === id,
        )
        if (id && ids.length === 0)
          throw new CommandError(
            'unavailable',
            'This vault account cannot be checked right now.',
          )
        for (const routeId of ids) {
          const result = await vault.pollQuota(routeId)
          if (!result.ok)
            throw new CommandError(
              'quota-check-failed',
              `${routeId}: ${result.error ?? 'vault unavailable'}`,
            )
        }
        return `Checked quota for ${ids.length} account${ids.length === 1 ? '' : 's'}.`
      },
    })
    if (slot === 'quota') {
      const quotaText = (
        row: (typeof view.status.accounts)[number],
        form: 'compact' | 'full',
      ) =>
        formatQuota(projectQuota(row.quota, options.quota?.scope), {
          now,
          form,
        })
      return {
        lines: view.status.accounts
          .filter((row) => !view.routes.has(row.routeId))
          .map(
            (row) =>
              `${vaultAccountName(row)} (${row.enabled ? row.state : 'disabled'}): ${withPrepaidCredits(quotaText(row, 'compact'), row.quota)}`,
          ),
        items: view.status.accounts
          .filter((row) => view.routes.has(row.routeId))
          .map((row) => ({
            id: row.routeId,
            label: vaultAccountName(row),
            group: 'Accounts',
            status: quotaText(row, 'compact'),
            detail: withPrepaidCredits(quotaText(row, 'full'), row.quota),
            actions: [checkQuota(row.routeId)],
          })),
        actions: view.routes.size > 0 ? [checkQuota()] : [],
      }
    }
    const items = section.items.map((item: MenuItem) => {
      const remote = vaultById.get(item.id)
      const floorSource =
        remote && slot === 'limits' && options.settings
          ? projection(
              mainId,
              vaultFloorSettings(
                options.settings,
                vault,
                remote,
                view.authority,
              ),
            )
          : source
      const detail =
        remote && slot === 'accounts'
          ? `Vault · ${remote.credentialType === 'oauth' ? 'login' : 'API key'} · ${remote.state} · ${remote.enabled ? 'enabled' : 'declined'}`
          : item.detail
      return {
        id: item.id,
        label: item.label,
        detail,
        group: item.group,
        status:
          remote && slot === 'accounts'
            ? remote.enabled
              ? remote.state
              : 'disabled'
            : item.status,
        ...(item.facts ? { facts: item.facts } : {}),
        // A vault account is managed in the vault; only its killswitch
        // floors (Limits) are this plugin's settings.
        actions:
          remote && slot !== 'limits'
            ? []
            : item.actions.map((action) =>
                forwardAction(
                  vaultFloorAction.test(action.id) ? floorSource : source,
                  slot,
                  action,
                  item.id,
                ),
              ),
      }
    })
    // Account management stays in the vault. Routing order uses the vault
    // roster, never this host's dormant local pool.
    const actions = section.actions
      .filter(
        (action) =>
          view.status.accounts.length > 0 &&
          (slot === 'limits' ||
            (slot === 'routing' &&
              (action.id === 'mode' ||
                /^order:[\w-]{43}$/.test(action.id) ||
                action.id === 'maxSameAccountWait'))),
      )
      .map((action) => forwardAction(source, slot, action))
    const mode = section.actions
      .find((action) => action.id === 'mode')
      ?.knobs.find((knob) => knob.id === 'mode')
    const noDefault =
      slot === 'routing' &&
      mainId === null &&
      mode?.kind === 'choice' &&
      (mode.value === 'main-first' || mode.value === 'fallback-first')
    return {
      lines:
        slot === 'accounts'
          ? [
              ...(view.status.discovered
                ? [
                    `${view.status.accounts.length} vault account${view.status.accounts.length === 1 ? '' : 's'}`,
                    `${view.routes.size} can route`,
                  ]
                : ["Connected · waiting for the vault's first answer"]),
              VAULT_MODE_LOCAL_NOTE,
            ]
          : [
              ...section.lines,
              ...(noDefault
                ? ['No default vault account, so this mode orders like Ordered']
                : []),
            ],
      items:
        slot === 'accounts'
          ? [
              ...items,
              // A held sign-in is not an account: it is listed so the
              // operator can see why it does not route, and offers no action.
              ...vaultHeldSignIns(view.status).map(({ id, label }) => ({
                id,
                label,
                group: 'Accounts',
                status: 'waiting',
                detail: VAULT_HELD_SIGN_IN_TEXT,
                actions: [],
              })),
            ]
          : items,
      actions,
    }
  }
  const connectedMenu = createCommandMenu({
    ...options,
    accounts: undefined,
    quota: undefined,
    routing: undefined,
    limits: undefined,
    replace: {
      accounts: {
        title: 'Accounts',
        build: (invocation) => build('accounts', invocation),
      },
      quota: {
        title: 'Quota',
        build: (invocation) => build('quota', invocation),
      },
      routing: {
        title: 'Routing',
        build: (invocation) => build('routing', invocation),
      },
      limits: {
        title: 'Limits',
        build: (invocation) => build('limits', invocation),
      },
    },
    extras: options.extras?.map((section) =>
      section.id !== 'reset'
        ? section
        : {
            ...section,
            build: async (invocation) => {
              const view = await readVaultMenu(vault)
              // Reset credits use local credentials; even a preview can
              // refresh a token or write a quota reading to the local pool.
              if (isVaultMenuConnected(view))
                return { lines: [VAULT_MODE_LOCAL_NOTE] }
              return section.build(invocation)
            },
          },
    ),
  })
  const current = async () => {
    if (!isVaultMenuConnected(await readVaultMenu(vault)))
      return { menu: localMenu, error: undefined }
    const error =
      reads.refresh === false ? undefined : await refreshVaultMenu(vault)
    return { menu: connectedMenu, error }
  }
  const open = async (
    state: Awaited<ReturnType<typeof current>>,
    invocation: CommandInvocation,
  ) => {
    const payload = await state.menu.open(invocation)
    if (state.error) {
      const section = payload.menu.sections.find(
        (section) => section.id === 'vault',
      )
      section?.lines.push(`Last error: ${state.error}`)
    }
    return payload
  }
  return {
    command: options.command,
    open: async (invocation) => open(await current(), invocation),
    apply: async (request, invocation) => {
      const state = await current()
      const { menu } = state
      const vaultFloor =
        request.command === options.command &&
        request.sectionId === 'limits' &&
        request.itemId?.startsWith(DEFAULT_ROUTE_PREFIX) &&
        vaultFloorAction.test(request.actionId)
      if (
        menu === connectedMenu &&
        (request.sectionId === 'accounts' ||
          request.sectionId === 'reset' ||
          (request.sectionId === 'quota' &&
            (await readVaultMenu(vault)).routes.size === 0) ||
          (request.sectionId === 'limits' &&
            request.itemId !== undefined &&
            !vaultFloor &&
            !(await readVaultMenu(vault)).status.accounts.some(
              (row) => row.routeId === request.itemId,
            )))
      )
        return {
          ...(await open(state, invocation)),
          ok: false,
          code: 'vault-local-action',
          text: VAULT_LOCAL_ACTION_REFUSAL,
        }
      if (reads.refuseApply)
        return {
          ...(await open(state, invocation)),
          ok: false,
          ...reads.refuseApply,
        }
      const result = await menu.apply(request, invocation)
      // The connected wrapper's Limits section is custom, so an id it no
      // longer advertises would otherwise be reported as merely unavailable.
      return menu === connectedMenu &&
        vaultFloor &&
        result.code === 'unavailable'
        ? { ...result, ...selectionChanged }
        : result
    },
  }
}
