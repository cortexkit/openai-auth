import { resolve } from 'node:path'
import { resolveClaustrumConnectionPath } from '@cortexkit/claustrum-client'
import {
  type AccountPaths,
  isVaultHosted,
  OpenAiVault,
  type OpenAiVaultOptions,
  VAULT_PLUGIN_NAME,
} from '@cortexkit/openai-auth-core/internal'
import { createLogger } from '../logger'
import { removeMovedVaultStateLeftover } from './runtime-layout'

const log = createLogger('vault')
const QUOTA_POLL_INTERVAL_MS = 60_000
const QUOTA_STALE_AFTER_MS = 4 * 60_000

type Holder = { reservedRouteIds: () => Iterable<string> }
type Entry = {
  protocol: 1
  vault: OpenAiVault
  holders: Set<Holder>
  firstRoster: PromiseWithResolvers<void>
  started: boolean
  quotaPoll?: ReturnType<typeof setInterval>
}

// OpenCode 1 (`index.ts`) and OpenCode 2 (`v2/setup.ts`) are separate bundle
// entries, and one process can load either of them once per project. The
// registry lives on a process-wide symbol so every copy finds the same entries.
const registryKey = Symbol.for('@cortexkit/openai-auth/opencode-vaults')
const processState = globalThis as typeof globalThis & {
  [registryKey]?: Map<string, Entry>
}
const entries = processState[registryKey] ?? new Map<string, Entry>()
processState[registryKey] = entries

function compatibleEntry(value: unknown): value is Entry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<Entry>
  // Method presence alone cannot identify old status/routes return shapes.
  // Only entries created with this protocol guarantee those shapes too.
  return (
    entry.protocol === 1 &&
    entry.holders instanceof Set &&
    typeof entry.firstRoster?.resolve === 'function' &&
    entry.firstRoster.promise instanceof Promise &&
    typeof entry.started === 'boolean' &&
    typeof entry.vault?.awaitRequestRoster === 'function' &&
    typeof entry.vault?.grantReach === 'function' &&
    typeof entry.vault?.reorder === 'function'
  )
}

/**
 * Gives one plugin instance (one project) a reference to the vault consumer
 * this process shares for the host's vault state. The instance releases only
 * its own reference: the consumer, its roster poll and its quota poll keep
 * running while any other project still holds one.
 */
export function acquireOpenCodeVault(
  options: OpenAiVaultOptions,
  poolPaths: AccountPaths,
) {
  const isolated = Boolean(options.connectScoped || options.connectEnrollment)
  const stateDir = resolve(options.stateDir)
  // Hosted processes need no native connection file. Keep their consumers
  // separate from native ones, with the plugin identity in the registry key.
  const connectionFile = isVaultHosted()
    ? 'host'
    : resolve((options.connectionFile ?? resolveClaustrumConnectionPath)())
  const key = JSON.stringify([
    VAULT_PLUGIN_NAME,
    options.host,
    stateDir,
    connectionFile,
    resolve(poolPaths.configPath),
    resolve(poolPaths.statePath),
  ])
  const holder: Holder = {
    reservedRouteIds: options.reservedRouteIds ?? (() => []),
  }
  let registry = entries
  const candidate = entries.get(key)
  if (!isolated && candidate !== undefined && !compatibleEntry(candidate)) {
    // Old consumers can still own timers and leases. Do not close them, enter
    // their methods, or replace their entries. Current copies share a separate
    // registry.
    const shared = entries as typeof entries & {
      compatibleV1?: Map<string, Entry>
    }
    shared.compatibleV1 ??= new Map()
    registry = shared.compatibleV1
  }
  let entry = isolated ? undefined : registry.get(key)
  if (!entry) {
    const holders = new Set<Holder>()
    const vault = new OpenAiVault({
      ...options,
      stateDir,
      connectionFile: () =>
        connectionFile === 'host'
          ? (options.connectionFile ?? resolveClaustrumConnectionPath)()
          : connectionFile,
      // Every holder of this entry reads the same pool store (the store paths
      // are part of the key), so a route id any current holder has loaded is
      // reserved. A released holder is no longer in the set and is never asked.
      reservedRouteIds: () =>
        new Set([...holders].flatMap((live) => [...live.reservedRouteIds()])),
      afterDisconnect: async () => {
        await options.afterDisconnect?.()
        // The runtime-file move leaves the approved enrollment state in the
        // config folder's old vault folder so older versions stay in vault
        // mode; once this host disconnects, that copy goes too. A failure
        // leaves older versions refusing, which is the safe side.
        try {
          await removeMovedVaultStateLeftover(stateDir)
        } catch (error) {
          log.warn('could not remove the old vault enrollment state', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      },
    })
    entry = {
      protocol: 1,
      vault,
      holders,
      firstRoster: Promise.withResolvers<void>(),
      started: false,
    }
    if (!isolated) registry.set(key, entry)
  }
  entry.holders.add(holder)
  const owned = entry
  let released = false
  let disposal: Promise<void> | undefined
  return {
    vault: owned.vault,
    firstRoster: owned.firstRoster.promise,
    start() {
      if (released || owned.started) return
      owned.started = true
      const pollQuota = async () => {
        try {
          if (owned.holders.size && (await owned.vault.authority()) !== 'local')
            await owned.vault.pollStale(QUOTA_STALE_AFTER_MS)
        } catch (error) {
          // Startup and interval callbacks have no awaiting caller. A failed
          // quota write must not escape this auxiliary background task.
          log.warn('vault background quota poll failed', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      // Start owns the first read; later holders join its completion rather
      // than refreshing, which would deliberately start another discovery.
      owned.vault.start()
      const first = owned.vault.firstRoster()
      void first.finally(() => owned.firstRoster.resolve())
      // The first list can fail (the vault is still starting) or name no
      // account. The startup quota pass waits for the first accounts instead,
      // so they don't show without quota until the interval below comes round.
      // A vault from an older plugin copy has no firstRoutes().
      const accounts =
        typeof owned.vault.firstRoutes === 'function'
          ? owned.vault.firstRoutes()
          : first
      void accounts.then(pollQuota)
      owned.quotaPoll = setInterval(pollQuota, QUOTA_POLL_INTERVAL_MS)
      owned.quotaPoll.unref?.()
    },
    release() {
      if (released) return disposal
      released = true
      owned.holders.delete(holder)
      if (owned.holders.size !== 0) return
      if (owned.quotaPoll) clearInterval(owned.quotaPoll)
      // A vault from an older plugin copy may expose close() instead of dispose().
      disposal =
        typeof owned.vault.dispose === 'function'
          ? owned.vault.dispose()
          : Promise.resolve(owned.vault.close())
      owned.firstRoster.resolve()
      if (!isolated && registry.get(key) === owned) registry.delete(key)
      return disposal
    },
  }
}
