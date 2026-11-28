import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { canOsc52, copyText, osc52 } from '../../src/tui/clipboard.js'

/** The system's folders, where the clipboard tools are looked for: a test's own folder of stand-ins. */
const dirs = vi.hoisted(() => [] as string[])
vi.mock('../../src/safety/sandbox.js', async (load) => ({
  ...(await load<typeof import('../../src/safety/sandbox.js')>()),
  SYSTEM_DIRS: dirs,
}))
afterEach(() => {
  dirs.length = 0
})

const ESC = '\x1b'
/** A project outside the temporary directory, whose load paths only knowing the project strips. */
const base = homedir()

test('OSC 52 carries the text as base64 only, ended by BEL', () => {
  const raw = osc52('a\x1b]0;x\x07 ключ', {})
  expect(raw).toBe(`${ESC}]52;c;${Buffer.from('a\x1b]0;x\x07 ключ').toString('base64')}\x07`)
  // Between its opening and its end nothing but base64: no escape of the text reaches the terminal.
  expect(raw.slice(7, -1)).toMatch(/^[A-Za-z0-9+/=]*$/)
})

test('under tmux it is wrapped in a passthrough, its escapes doubled', () => {
  const inner = osc52('hi', {})
  expect(osc52('hi', { TMUX: 'x' })).toBe(`${ESC}Ptmux;${inner.replaceAll(ESC, ESC + ESC)}${ESC}\\`)
})

test('under GNU screen it is passed through in DCS pieces short enough for screen to take', () => {
  const text = 'y'.repeat(300)
  const inner = osc52(text, {})
  const wrapped = osc52(text, { STY: '1234.pts-0.host' })
  const pieces = wrapped.split(`${ESC}\\`).slice(0, -1)
  expect(pieces.every((p) => p.startsWith(`${ESC}P`) && p.length <= 2 + 76)).toBe(true)
  expect(pieces.map((p) => p.slice(2)).join('')).toBe(inner)
})

test('a terminal known not to take OSC 52 is not sent it', () => {
  expect(canOsc52({ TERM: 'xterm-256color' })).toBe(true)
  expect(canOsc52({ TERM: 'dumb' })).toBe(false)
  expect(canOsc52({ TERM: 'linux' })).toBe(false)
  expect(canOsc52({ TERM: 'xterm-256color', TERM_PROGRAM: 'Apple_Terminal' })).toBe(false)
  expect(canOsc52({ TERM: 'xterm-256color', VTE_VERSION: '7600' })).toBe(false)
})

test('off ssh a local tool takes the text; over ssh the terminal does, and without a writer nothing', async () => {
  const bin = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-clip-')))
  try {
    const out = join(bin, 'got')
    await writeFile(join(bin, 'xclip'), `#!/bin/sh\necho "$@" > ${out}.args\n/bin/cat > ${out}\n`)
    await chmod(join(bin, 'xclip'), 0o755)
    const env = { PATH: bin, TERM: 'xterm' }
    const written: string[] = []
    const write = (raw: string) => written.push(raw)
    dirs.push(bin)
    expect(await copyText('copied text', { env, write })).toBe('xclip')
    expect(await readFile(out, 'utf8')).toBe('copied text')
    expect(await readFile(`${out}.args`, 'utf8')).toBe('-selection clipboard\n')
    expect(written).toEqual([])
    // Over ssh the local tool would fill the far machine's clipboard: the terminal's is the one.
    expect(await copyText('over ssh', { env: { ...env, SSH_TTY: '/dev/pts/1' }, write })).toBe(
      'OSC 52',
    )
    expect(written).toEqual([osc52('over ssh', {})])
    // No tool, no writer (plain mode): nothing, and nothing written.
    dirs.splice(0, 1, join(bin, 'none'))
    expect(await copyText('none', { env: { PATH: bin, TERM: 'xterm' } })).toBeNull()
    // OSC 52 refuses more than 100 KB: terminals cut it.
    const big = 'x'.repeat(100 * 1024 + 1)
    expect(await copyText(big, { env: { ...env, SSH_TTY: '/dev/pts/1' }, write })).toBeNull()
    expect(written).toHaveLength(1)
  } finally {
    await rm(bin, { recursive: true, force: true })
  }
})

test('the clipboard tool gets no load path into the project, which commands can write', async () => {
  const bin = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-clip-')))
  const project = await realpath(await mkdtemp(join(base, 'stellarator-clip-project-')))
  try {
    const out = join(bin, 'env')
    await writeFile(join(bin, 'xclip'), `#!/bin/sh\n/usr/bin/env > ${out}\n/bin/cat > /dev/null\n`)
    await chmod(join(bin, 'xclip'), 0o755)
    const env = { PATH: bin, TERM: 'xterm', LD_LIBRARY_PATH: join(project, 'lib') }
    dirs.push(bin)
    expect(await copyText('x', { env, project })).toBe('xclip')
    expect(await readFile(out, 'utf8')).toContain('TERM=xterm')
    expect(await readFile(out, 'utf8')).not.toContain('LD_LIBRARY_PATH')
  } finally {
    await rm(bin, { recursive: true, force: true })
    await rm(project, { recursive: true, force: true })
  }
})
