import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/plugins/**/*.test.ts',
      'apps/player/src/**/*.test.ts',
      'apps/node/src/**/*.test.ts',
      'apps/vault/src/**/*.test.ts',
      'apps/desktop/src/**/*.test.ts',
      'tooling/cli/**/*.test.ts',
    ],
  },
})
