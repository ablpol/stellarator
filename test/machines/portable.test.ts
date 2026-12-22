import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const dir = new URL('../../src/machines/', import.meta.url)
const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))

const NODE = /['"]node:|\bBuffer\b|\bprocess\.|require\(/

describe('portable', () => {
  it('the protocol imports nothing of Node and index.ts exports every file', () => {
    for (const line of [
      "import { a } from 'node:fs'",
      'import "node:fs"',
      "await import('node:fs')",
    ]) {
      expect(line).toMatch(NODE)
    }
    expect(files).toContain('index.ts')
    for (const file of files) {
      const text = readFileSync(new URL(file, dir), 'utf8')
      expect(text, file).not.toMatch(NODE)
    }
    const index = readFileSync(new URL('index.ts', dir), 'utf8')
    for (const file of files.filter((f) => f !== 'index.ts'))
      expect(index, file).toContain(`'./${file.replace(/\.ts$/, '.js')}'`)
  })
})
