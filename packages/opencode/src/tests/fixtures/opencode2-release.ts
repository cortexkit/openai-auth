import { isAbsolute } from 'node:path'
import type { createOpenAIAuthPlugin } from '../../v2/server'

/**
 * Published releases of this plugin that can stay loaded next to this
 * checkout in one process while OpenCode 2 updates the plugin in place.
 * Each points at that release's installed `dist/v2/server.js` through an
 * environment variable; tests that need a release skip when its variable is
 * unset. `checksKeepWarmShape` records how the release treats a keep-warm
 * registry entry it did not write: 1.23.6 joins any entry it finds, 1.23.7
 * retires one of another shape.
 */
export const legacyReleases = [
  {
    version: '1.23.6',
    env: 'OPENAI_AUTH_1236_SERVER',
    checksKeepWarmShape: false,
  },
  {
    version: '1.23.7',
    env: 'OPENAI_AUTH_1237_SERVER',
    checksKeepWarmShape: true,
  },
].map((release) => ({ ...release, serverPath: process.env[release.env] }))

export type LegacyRelease = (typeof legacyReleases)[number]

export async function loadLegacyOpenCode2(release: LegacyRelease) {
  const { serverPath, env, version } = release
  if (!serverPath || !isAbsolute(serverPath))
    throw new Error(`${env} must name the absolute v${version} server entry`)
  const exported: unknown = (await import(serverPath)).createOpenAIAuthPlugin
  if (typeof exported !== 'function')
    throw new Error(
      `The v${version} server entry does not export createOpenAIAuthPlugin`,
    )
  return exported as typeof createOpenAIAuthPlugin
}
