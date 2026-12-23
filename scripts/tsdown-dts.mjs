import fs from 'node:fs'
import module, { createRequire } from 'node:module'
import path from 'node:path'
import url, { pathToFileURL } from 'node:url'

// rolldown-plugin-dts 0.28 picks its tsgo generator automatically only when the
// installed TypeScript version starts with "7.0". On 7.1 and newer it falls back
// to the classic "tsc" JS API generator, but TypeScript 7's package entry point
// exports only the version (no ts.sys or compiler factory). Keep declaration
// emission on tsgo and point it at the native binary of the installed
// typescript package so the same compiler emits declarations that `tsc` uses.
const require = createRequire(import.meta.url)
const tsDir = path.dirname(require.resolve('typescript/package.json'))
const { default: getExePath } = await import(
  pathToFileURL(path.join(tsDir, 'lib/getExePath.js')).href
)
const tsgoPath = getExePath({ fs, module, path, url })

export const dtsOptions = {
  emitDtsOnly: true,
  generator: 'tsgo',
  tsgo: { path: tsgoPath },
}
