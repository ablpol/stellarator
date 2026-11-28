import { configDefaults, defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    // The binary's tests need Bun and run on their own (vitest.binary.config.ts).
    exclude: [...configDefaults.exclude, 'test/binary/**'],
  },
})
