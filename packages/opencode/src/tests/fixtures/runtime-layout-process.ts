// One plugin process deciding its runtime layout, for the runtime-layout
// tests: runs `prepareRuntimeLayout` with the inherited environment, prints
// the layout and the paths it resolved (or the error that stopped it) as one
// JSON line, and with `hold` stays alive until it is killed (a live process
// on that layout).
import { dirname } from 'node:path'
import { PrivateFileError } from '@cortexkit/common-auth/fs'
import { getAccountPaths, getCodexSessionsPath } from '../../core/account-paths'
import { prepareRuntimeLayout } from '../../core/runtime-layout'

export type LayoutPhaseMessage = { id: number; time: number } & (
  | { name: string; subject?: string }
  | { name?: undefined }
)

let nextId = 0
function report(message: LayoutPhaseMessage) {
  process.send?.(message)
}

const observePhase: Parameters<typeof prepareRuntimeLayout>[0]['observePhase'] =
  process.send
    ? (name, subject) => {
        const id = nextId++
        report({
          id,
          name,
          subject,
          time: performance.timeOrigin + performance.now(),
        })
        return () =>
          report({ id, time: performance.timeOrigin + performance.now() })
      }
    : undefined

const mode = process.argv[2] ?? 'once'
let line: Record<string, unknown>
try {
  const layout = await prepareRuntimeLayout({
    version: process.env.RUNTIME_LAYOUT_TEST_VERSION ?? '1.7.0',
    log: { info() {}, warn() {} },
    observePhase,
  })
  const statePath = getAccountPaths().statePath
  line = {
    layout,
    pid: process.pid,
    statePath,
    runtimeDir: dirname(getCodexSessionsPath('opencode2')),
  }
} catch (error) {
  const cause = error instanceof Error ? error.cause : undefined
  line = {
    error: error instanceof Error ? error.message : String(error),
    ...(cause instanceof PrivateFileError && {
      cause: {
        stage: cause.stage,
        path: cause.path,
        reason: cause.reason,
        win32Code: cause.win32Code,
      },
    }),
  }
}
process.stdout.write(`${JSON.stringify(line)}\n`)
if (mode === 'hold') setInterval(() => {}, 60_000)
