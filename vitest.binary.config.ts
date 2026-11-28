import { defineConfig } from 'vitest/config'
// The compiled binary's tests: they need Bun to build it, so `test` leaves them out. Not silent:
// the first-paint test prints what it measured.
export default defineConfig({
  test: { include: ['test/binary/**/*.test.ts'], testTimeout: 30_000, silent: false },
})
