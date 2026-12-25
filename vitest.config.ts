import { configDefaults, defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    // The binary's tests need Bun and run on their own (vitest.binary.config.ts).
    exclude: [...configDefaults.exclude, 'test/binary/**'],
    // As the api's and the app's: the limit only finds what never comes. What a test says of time it
    // measures itself, and the shared checks runner took over the default 5 s for work that takes
    // 2.7 s at rest (2026-12-23, a long open code block).
    testTimeout: 30_000,
  },
})
