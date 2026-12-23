import { defineConfig } from 'tsdown'
import { dtsOptions } from '../../scripts/tsdown-dts.mjs'

const entries = {
  index: 'src/index.ts',
  'v2/server': 'src/v2/server.ts',
  'sidebar-state': 'src/sidebar-state.ts',
  'tui-preferences': 'src/tui-preferences.ts',
  'rpc/rpc-client': 'src/rpc/rpc-client.ts',
  'rpc/port-file': 'src/rpc/port-file.ts',
  'rpc/protocol': 'src/rpc/protocol.ts',
  'rpc/rpc-dir': 'src/rpc/rpc-dir.ts',
  tui: 'src/tui.tsx',
}

export default defineConfig({
  entry: entries,
  outDir: 'dist',
  clean: false,
  fixedExtension: false,
  tsconfig: 'tsconfig.types.json',
  dts: dtsOptions,
  deps: {
    neverBundle: ['@cortexkit/private-files', '@cortexkit/claustrum-client', '@cortexkit/subc-client'],
    dts: {
      alwaysBundle: ['@cortexkit/openai-auth-core'],
    },
  },
})
