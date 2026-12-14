import { defineConfig } from 'vitest/config'

// The tests do not need the dev server, so this file does not load the show folder server of vite.config.ts.
export default defineConfig({ test: { include: ['src/**/*.test.ts'] } })
