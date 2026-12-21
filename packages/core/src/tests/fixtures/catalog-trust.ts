import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CATALOG_TRUST_REFUSED_MESSAGE,
  CATALOG_TRUST_UNCHECKED_MESSAGE,
  createCatalogTrustCheck,
} from '@cortexkit/common-auth/catalog-trust'
import { setCatalogTrustCheckForTest } from '../../catalog-trust.ts'

const LAUNCH_ID = 'list-at-launch'

export type TrustCase = 'verified' | 'withdrawn' | 'changed' | 'missing'

/** What each refused case shows, as fixed by the shared check. */
export const TRUST_REFUSALS = [
  ['withdrawn', CATALOG_TRUST_REFUSED_MESSAGE],
  ['changed', CATALOG_TRUST_REFUSED_MESSAGE],
  ['missing', CATALOG_TRUST_UNCHECKED_MESSAGE],
] as const

/**
 * Points the process's check at a temporary trust file, as the environment
 * Thalamus sets would. Its clock moves only when the file changes, so a test
 * need not wait for the check to read the file again.
 */
export function installCatalogTrust(options: { launchId?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-trust-'))
  const file = join(dir, 'trust.json')
  let now = 0
  const set = (value: TrustCase) => {
    now += 1_000
    if (value === 'missing') {
      rmSync(file, { force: true })
      return
    }
    writeFileSync(
      file,
      JSON.stringify({
        format: 'cortexkit-catalog-trust/v1',
        state: value === 'withdrawn' ? 'withdrawn' : 'verified',
        id: value === 'changed' ? 'another-list' : LAUNCH_ID,
      }),
    )
  }
  set('verified')
  setCatalogTrustCheckForTest(
    createCatalogTrustCheck({
      env: {
        CORTEXKIT_MODEL_FACTS_TRUST: file,
        ...(options.launchId === false
          ? {}
          : { CORTEXKIT_MODEL_FACTS_TRUST_ID: LAUNCH_ID }),
      },
      now: () => now,
      sleep: async () => {},
    }),
  )
  return {
    file,
    set,
    restore() {
      setCatalogTrustCheckForTest(createCatalogTrustCheck({ env: {} }))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
