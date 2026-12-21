/**
 * Refuses model sends once the model list this process was started with is no
 * longer trusted.
 *
 * Thalamus starts a host with the path of the model catalog's trust file in its
 * environment. Without that path the check is off and reads nothing. Every
 * model send, a retry or resend included, awaits the check before it picks an
 * account or reads a credential. Quota polls and vault reads don't use it.
 */
import {
  CATALOG_TRUST_REFUSED_MESSAGE,
  CATALOG_TRUST_UNCHECKED_MESSAGE,
  CatalogTrustRefusal,
  createCatalogTrustCheck,
} from '@cortexkit/common-auth/catalog-trust'
import { createLogger } from './logger'

export type { CatalogTrustRefusal }

type CatalogTrustCheck = ReturnType<typeof createCatalogTrustCheck>

const log = createLogger('catalog-trust')

// One check per process, so every session and transport shares its file read.
let shared: CatalogTrustCheck = createCatalogTrustCheck()
let reportedReason: CatalogTrustRefusal['reason'] | undefined
// Errors from a provider or caller can run code when inspected, even by
// `instanceof`, so refusals are recognised by identity.
const refusals = new WeakSet<object>()

export function catalogTrustEnabled(): boolean {
  return shared.enabled
}

/** Throws the final refusal the host shows when nothing may be sent. */
export async function assertCatalogTrusted(): Promise<void> {
  if (!shared.enabled) return
  const result = await shared.check()
  if (result.ok) {
    reportedReason = undefined
    return
  }
  // Hosts can ask many times about one withdrawal, so only a change is logged.
  if (result.reason !== reportedReason) {
    reportedReason = result.reason
    log.info('model requests refused: the model list is not trusted', {
      reason: result.reason,
    })
  }
  const refusal = new CatalogTrustRefusal(result.reason)
  refusals.add(refusal)
  throw refusal
}

/** Whether an error is a refusal thrown by `assertCatalogTrusted`. */
export function isCatalogTrustRefusal(
  error: unknown,
): error is CatalogTrustRefusal {
  return typeof error === 'object' && error !== null && refusals.has(error)
}

/** The same check for background sends, which are skipped without an info line. */
export async function catalogTrusted(): Promise<boolean> {
  return !shared.enabled || (await shared.check()).ok
}

/** Recognises the refusal after a host has reduced the error to its text. */
export function isCatalogTrustRefusalText(message: string): boolean {
  return (
    message.includes(CATALOG_TRUST_REFUSED_MESSAGE) ||
    message.includes(CATALOG_TRUST_UNCHECKED_MESSAGE)
  )
}

/** @internal Test seam: replaces the process's check; no argument reads the environment again. */
export function setCatalogTrustCheckForTest(
  check: CatalogTrustCheck = createCatalogTrustCheck(),
): void {
  shared = check
  reportedReason = undefined
}
