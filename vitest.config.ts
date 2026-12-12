import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const require = createRequire(import.meta.url)

export default defineConfig({
  resolve: {
    alias: {
      '@gat/core': resolve(__dirname, 'packages/core/src/index.ts'),
      '@gat/ui': resolve(__dirname, 'packages/ui/src/index.ts'),
      'libsodium-wrappers': require.resolve('libsodium-wrappers'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    environment: 'node',
  },
})
