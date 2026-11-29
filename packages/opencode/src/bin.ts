#!/usr/bin/env node
import { runSetup } from '@cortexkit/common-auth/setup'
import packageInfo from '../package.json'
import { prepareRuntimeLayout } from './core/runtime-layout'
import { createSetupPlugin } from './setup'

if (process.argv[2] !== 'setup') {
  console.log('Usage: opencode-openai-auth setup [options]')
} else {
  try {
    const args = process.argv.slice(3)
    // The shared setup parser accepts only this spelling of the switch and
    // validates the other options in runSetup.
    if (args.includes('--dry-run')) {
      console.log(
        "Dry run: real setup prepares OpenCode's runtime layout first and moves the runtime files if eligible.",
      )
    } else {
      // Settle where OpenCode's vault enrollment lives before setup writes it.
      await prepareRuntimeLayout({ version: packageInfo.version })
    }
    await runSetup(createSetupPlugin(), args)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
