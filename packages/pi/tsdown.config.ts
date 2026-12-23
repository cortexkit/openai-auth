import { defineConfig } from 'tsdown'
import { dtsOptions } from '../../scripts/tsdown-dts.mjs'

export default defineConfig({
  entry: { index: 'src/index.ts' },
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
