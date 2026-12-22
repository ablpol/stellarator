import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { selfCommand, selfFiles } from '../../src/machine-service/self.js'

const S = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-self-')))
afterAll(() => rmSync(S, { recursive: true, force: true }))

describe('self', () => {
  it('selfFiles are real paths: the program, and for a script its runtime, the script and the package folder', () => {
    const pkg = join(S, 'pkg')
    mkdirSync(join(pkg, 'dist'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), '{}')
    writeFileSync(join(pkg, 'dist', 'cli.js'), '')
    const runtime = join(S, 'rt')
    writeFileSync(runtime, '')
    const alias = join(S, 'alias')
    symlinkSync(pkg, alias)
    const files = selfFiles({
      self: [runtime, join(alias, 'dist', 'cli.js')],
      userHome: join(S, 'nohome'),
    })
    expect(files.sort()).toEqual([pkg, join(pkg, 'dist', 'cli.js'), runtime].sort())
  })

  it('a compiled program is only itself, and the installer link and its target are named when there', () => {
    const bin = join(S, 'versions', '1', 'stellarator')
    mkdirSync(join(S, 'versions', '1'), { recursive: true })
    writeFileSync(bin, '')
    const home = join(S, 'u')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    symlinkSync(bin, join(home, '.local', 'bin', 'stellarator'))
    const files = selfFiles({ self: [bin], userHome: home })
    expect(files).toContain(bin)
    expect(files).toContain(join(realpathSync(home), '.local', 'bin', 'stellarator'))
    expect(files).toHaveLength(2)
  })

  it('selfCommand names the runtime and the script when run from source', () => {
    const cmd = selfCommand()
    expect(cmd[0]).toBe(process.execPath)
    expect(cmd.length).toBeGreaterThan(1)
  })
})
