import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

// First paint needs the binary compiled to bytecode: both build lines must say so, whatever the
// machine's load does to the timing test.

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('the binary script and the release build both compile to bytecode', () => {
  const binary = (JSON.parse(read('package.json')) as { scripts: { binary: string } }).scripts
    .binary
  const release = read('release/build.sh')
    .split('\n')
    .find((line) => /^\s*bun build /.test(line))
  for (const line of [binary, release]) {
    expect(line).toMatch(/^\s*bun build .*--compile --bytecode --format=esm /)
  }
})
