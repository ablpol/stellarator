import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { credentialStore } from '../../src/polytrope/credentials.js'
import { openContainment } from '../../src/safety/containment.js'
import { openPermissions } from '../../src/session/permissions.js'
import { projectDir } from '../../src/session/session.js'
import { messageStream } from '../fake-anthropic.js'
import { WRITE_REFUSED } from '../platform.js'
import { openTerminal, type Terminal } from './terminal.js'

// The built command in a real pseudo-terminal, read back by a terminal emulator: each test types as
// a person would and asserts on what the screen shows. `--demo` is the model, so nothing leaves the
// machine. The build goes to its own folder: test/cli.test.ts rebuilds dist/ at the same time.

const PKG = fileURLToPath(new URL('../..', import.meta.url))
const OUT = join(PKG, 'node_modules', '.e2e-dist')
const CLI = join(OUT, 'cli.js')
// A terminal session takes seconds: the demo's model types at a person's reading pace.
vi.setConfig({ testTimeout: 30_000 })

beforeAll(() => {
  const tsc = createRequire(join(PKG, 'package.json')).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '-p', PKG, '--outDir', OUT])
}, 120_000)

let home: string
let project: string
const open: Terminal[] = []
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-e2e-home-')))
  project = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-e2e-project-')))
})
afterEach(async () => {
  // Each command is let finish leaving before its folders go: it saves as it leaves.
  for (const t of open.splice(0)) {
    t.kill()
    await t.exit()
  }
  await rm(home, { recursive: true, force: true })
  await rm(project, { recursive: true, force: true })
})

/** The demo in its own home and project, as a person's terminal would start it. */
function start(
  args: string[] = [],
  o: {
    cols?: number
    rows?: number
    env?: Record<string, string>
    kitty?: boolean | 'first'
    onOutput?(text: string): void
  } = {},
) {
  const t = openTerminal([process.execPath, CLI, '--demo', '--cwd', project, ...args], {
    cols: o.cols,
    rows: o.rows,
    kitty: o.kitty,
    onOutput: o.onOutput,
    // The test runner's own settings are not the person's: React would run its development build,
    // and a colour hint from the machine would change the theme.
    env: {
      STELLARATOR_HOME: home,
      NODE_ENV: undefined,
      COLORFGBG: undefined,
      NO_COLOR: undefined,
      ...o.env,
    },
  })
  open.push(t)
  return t
}

// The band at the foot of the window: the wall first, always; the parts after it drop off when narrow.
const STATUS = /^ *(● wall up|▲ no wall · sandbox|◇ plan · |○ sandbox starting|● waiting for you)/m
const RECEIPT = /· \d+ steps · .* in, \d+% cached · .* out · \$[\d.]+ · \d+ s/

/** The interface is up and reading keys: Ink turns on bracketed paste once its input is live. */
async function started(t: Terminal): Promise<void> {
  await t.waitFor(STATUS)
  await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
}

/** Asserts the command never cleared the screen or the scrollback: what was there stays. */
function neverCleared(t: Terminal): void {
  expect(t.raw()).not.toContain('\x1b[2J')
  expect(t.raw()).not.toContain('\x1b[3J')
}

/** Every state.json saved under the home or the project: where a session keeps its conversation. */
function savedStates(): string[] {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name === 'state.json') found.push(readFileSync(path, 'utf8'))
    }
  }
  walk(home)
  walk(project)
  return found
}

/** Every window title written, in order (OSC 2). */
const titles = (t: Terminal) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the sequence is made of them.
  [...t.raw().matchAll(/\x1b\]2;([^\x07\x1b]*)\x1b\\/g)].map((m) => m[1])

const statusRows = (t: Terminal) => t.screen().filter((row) => STATUS.test(row))
/** The input's box holds a row of exactly this text. */
const holds = (t: Terminal, text: string) =>
  t.screen().some((row) => /│ (.*?) *│/.exec(row)?.[1] === text)
/** Nothing runs: the keys under the input are those of an idle one. */
const idle = (t: Terminal) => t.screen().some((row) => /^ +\/ commands {3}/.test(row))
/** The rows without the wall at their right, which stands where the sandbox runs. */
const bare = (rows: string[]) => rows.map((row) => row.replace(/ *▕⣿⣿ *$/, '').trimEnd())
const fileText = () => readFileSync(join(project, 'src/checkout/total.js'), 'utf8')

/** The checkout session, from the message to its receipt. */
async function checkout(t: Terminal): Promise<void> {
  t.type('fix the failing checkout test\r')
  await t.waitFor(RECEIPT, 30_000)
}

test('first frame: the header, the input and the status line, drawn without clearing the screen', async () => {
  // Wide enough for a long temporary folder, such as macOS's /private/var/folders/….
  const t = start([], { cols: 200 })
  await started(t)
  const screen = t.screen()
  expect(screen[0]).toMatch(/^ ◎ {4}polytrope stellarator \d+\.\d+\.\d+ · .* · demo · scripted$/)
  expect(screen.some((row) => row.startsWith(' ○  │ '))).toBe(true)
  expect(statusRows(t)).toHaveLength(1)
  neverCleared(t)
  expect(t.raw()).not.toContain('\x1b[?1049h')
})

// Ink draws nothing but its last frame where CI is set, terminal or not. A person's shell can carry
// CI (a devcontainer, a CI job opened to debug), and GitHub's runners do, where these tests run.
test('with CI set the interface still draws: the view opens only on a terminal', async () => {
  const t = start([], { cols: 200, env: { CI: 'true' } })
  await started(t)
  expect(statusRows(t)).toHaveLength(1)
})

const hasGit = spawnSync('git', ['--version']).status === 0

test.skipIf(!hasGit)(
  'the git branch in the band, after the model, kept current through a checkout elsewhere',
  async () => {
    const t = start()
    await started(t)
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: project })
      .toString()
      .trim()
    expect(statusRows(t)[0]).toMatch(new RegExp(` {3}demo {3}scripted {3}${branch}( |$)`))
    // Another terminal checks out a new branch: the status line follows within a few seconds.
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/x'], { cwd: project })
    await t.waitFor(() => statusRows(t).some((row) => row.includes('   scripted   feature/x')))
    neverCleared(t)
  },
)

test('the checkout session: four steps, the diff, the reply, the receipt, and the file fixed', async () => {
  const t = start()
  await started(t)
  expect(fileText()).toContain('sum + item.price, 0)')
  expect(statusRows(t)[0]).toMatch(/ {3}demo {3}scripted .*\$0\.000 *$/)
  t.type('fix the failing checkout test\r')
  // The cost moves with the first call, while the turn still runs.
  await t.waitFor(() => statusRows(t).some((row) => row.includes(' $0.001')))
  await t.waitFor(RECEIPT, 30_000)
  // The receipt is printed as the turn ends; the status line says it is idle a frame later.
  await t.waitFor(() => idle(t))
  expect(statusRows(t)[0]).toMatch(/ · 1 file changed .*\$0\.006 *$|scripted .*\$0\.006 *$/)
  const text = t.scrollback().join('\n')
  expect(text).toMatch(/ • +bash +node --test .*exit 1/)
  expect(text).toMatch(/ • +read +src\/checkout\/total\.js/)
  expect(text).toMatch(/ • +edit +src\/checkout\/total\.js .*\+1 −1/)
  expect(text).toMatch(/ • +bash +node --test .*exit 0/)
  expect(text).toMatch(/− +return items\.reduce\(\(sum, item\) => sum \+ item\.price, 0\)/)
  expect(text).toMatch(
    /\+ +return items\.reduce\(\(sum, item\) => sum \+ item\.price \* item\.qty, 0\)/,
  )
  expect(text).toContain('Fixed: the total ignored quantity')
  expect(text).toMatch(/41\.8k in, 88% cached · 1\.2k out · \$0\.006/)
  expect(fileText()).toContain('sum + item.price * item.qty, 0)')
  neverCleared(t)
})

test('the palette: /mo shows /model, esc closes it, /help prints the commands', async () => {
  const t = start()
  await started(t)
  t.type('/mo')
  await t.waitFor(() => t.screen().some((row) => row.includes('/model')))
  t.type('\x1b')
  // Closed: /model is no longer listed under the input, which still holds what was typed.
  await t.waitFor(() => !t.screen().some((row) => row.includes('/model')))
  t.type('\x15/help\r')
  await t.waitFor('Commands:')
  await t.waitFor('/rewind')
  await t.waitFor('opens /rewind')
})

test('alt+p opens the model picker over the draft; after a pick the draft is still in the input', async () => {
  const t = start()
  await started(t)
  t.type('half a thought')
  await t.waitFor(() => holds(t, 'half a thought'))
  t.type('\x1bp')
  // The demo holds no key, so the model in use is all the picker has.
  await t.waitFor('demo/scripted')
  t.type('\r')
  await t.waitFor('Now using demo/scripted.')
  await t.waitFor(() => holds(t, 'half a thought'))
})

test('a terminal with the kitty keyboard protocol: shift+enter starts a line, esc and ctrl+c still act, and the mode is put back', async () => {
  const t = start([], { kitty: true })
  await started(t)
  // Asked for, and turned on with disambiguated keys only once the terminal said it speaks it.
  await t.waitFor(() => t.raw().includes('\x1b[>1u'))
  t.type('one\x1b[13;2utwo')
  await t.waitFor(() => holds(t, 'two'))
  expect(holds(t, 'one')).toBe(true)
  expect(t.scrollback().join('\n')).not.toContain('You wrote')
  // esc as the protocol sends it clears the draft; ctrl+c twice leaves.
  t.type('\x1b[27u')
  await t.waitFor(() => !t.screen().some((row) => row.includes('two')))
  t.type('\x1b[99;5u')
  await t.waitFor(/ctrl\+c again/)
  t.type('\x1b[99;5u')
  expect(await t.exit()).toBe(0)
  // Popped on the way out, before the farewell: the shell gets its keys back as they were.
  const raw = t.raw()
  expect(raw.lastIndexOf('\x1b[<u')).toBeGreaterThan(raw.lastIndexOf('\x1b[>1u'))
  expect(raw.lastIndexOf('\x1b[<u')).toBeLessThan(raw.indexOf('Resume with'))
})

test('a terminal that does not answer the kitty query is left in its own mode', async () => {
  const t = start()
  await started(t)
  t.type('x')
  await t.waitFor(() => holds(t, 'x'))
  expect(t.raw()).not.toContain('\x1b[>1u')
  // Asked at the start and, with no answer once the interface had loaded, again by Ink.
  expect(t.raw().split('\x1b[?u')).toHaveLength(3)
})

test('a terminal that answers the kitty query only when asked first: shift+enter starts a line, and the mode is put back around the editor and on the way out', async () => {
  // Ink's own query comes once the interface has loaded and waits 200 ms: on a busy machine or a
  // slow line the answer comes later, and shift+enter is lost for the session.
  const t = start([], {
    kitty: 'first',
    env: { EDITOR: editorScript(`printf 'in the editor'\nprintf '\\nthree\\n' >> "$1"`) },
  })
  await started(t)
  await t.waitFor(() => t.raw().includes('\x1b[>1u'))
  t.type('one\x1b[13;2utwo')
  await t.waitFor(() => holds(t, 'two'))
  expect(holds(t, 'one')).toBe(true)
  // ctrl+g: the editor has the terminal in its own mode, and the keys are on again after it.
  t.type('\x07')
  await t.waitFor(() => holds(t, 'three'))
  const edited = t.raw()
  const editor = edited.indexOf('in the editor')
  expect(edited.lastIndexOf('\x1b[<u', editor)).toBeGreaterThan(edited.indexOf('\x1b[>1u'))
  expect(edited.indexOf('\x1b[>1u', editor)).toBeGreaterThan(editor)
  t.type('\x1b[27u')
  await t.waitFor(() => !t.screen().some((row) => row.includes('three')))
  t.type('\x1b[99;5u')
  await t.waitFor(/ctrl\+c again/)
  t.type('\x1b[99;5u')
  expect(await t.exit()).toBe(0)
  const raw = t.raw()
  expect(raw.lastIndexOf('\x1b[<u')).toBeGreaterThan(raw.lastIndexOf('\x1b[>1u'))
  expect(raw.lastIndexOf('\x1b[<u')).toBeLessThan(raw.indexOf('Resume with'))
})

test('with COLORFGBG set the background is not asked and the kitty query still is, first', async () => {
  const t = start([], { kitty: 'first', env: { COLORFGBG: '15;0' } })
  await started(t)
  await t.waitFor(() => t.raw().includes('\x1b[>1u'))
  expect(t.raw()).not.toContain('\x1b]11;?')
})

// The terminal's answers at the start, as the test sends them: to the kitty query (the flags now
// on) and to the background question (white).
const KEYS = '\x1b[?0u'
const WHITE = '\x1b]11;rgb:ffff/ffff/ffff\x07'
for (const [name, chunks, typed, day] of [
  ['alone', [KEYS], '', false],
  ['before the background, in one chunk', [KEYS + WHITE], '', true],
  ['after the background, in one chunk', [WHITE + KEYS], '', true],
  ['before the background, split', ['\x1b[?', '0u\x1b]11;rgb:ffff/', 'ffff/ffff\x07'], '', true],
  ['after the background, split', ['\x1b]11;', 'rgb:ffff/ffff/ffff\x07\x1b[', '?0u'], '', true],
  ['among keys typed meanwhile', [`a${KEYS}b${WHITE}c`], 'abc', true],
] as const) {
  test(`the terminal's answer to the kitty query, ${name}: the keys are on and it is not typed into the draft`, async () => {
    let answered = false
    const t = start([], {
      onOutput() {
        // Only a query made first is answered, as by the terminal above.
        if (answered || !t.raw().startsWith('\x1b[?u')) return
        answered = true
        chunks.forEach((chunk, i) => {
          setTimeout(() => t.type(chunk), i * 10)
        })
      },
    })
    await started(t)
    await t.waitFor(() => t.raw().includes('\x1b[>1u'))
    t.type('x')
    await t.waitFor(() => holds(t, `${typed}x`))
    const row = t.screen().findIndex((r) => r.includes(`│ ${typed}x `))
    const col = (t.screen()[row] ?? '').indexOf(`${typed}x`)
    // The background's answer still sets the colours: day's text on white, night's with none.
    expect(t.cell(row, col).fg).toBe(day ? '#0B0C0F' : '#EEECE6')
  })
}

for (const [name, env] of [
  ['its keyboard and its colours', {}],
  ['its keyboard, with COLORFGBG set', { COLORFGBG: '15;0' }],
] as const) {
  test(`a usage error while the terminal has yet to say ${name}: the answers are not left to the shell`, async () => {
    // The answers come once the error is on screen, as over a slow line. A shell holds the
    // terminal after the command, as a person's does: an answer the command did not read is
    // echoed there (as ^[ and the rest) and typed into the shell's next line.
    let answered = false
    const t = openTerminal(
      [
        'sh',
        '-c',
        '"$@"; echo "left $?"; sleep 0.3; echo over',
        'sh',
        process.execPath,
        CLI,
        '--demo',
        '--cwd',
        project,
        '--resume',
        'none',
      ],
      {
        env: { STELLARATOR_HOME: home, NODE_ENV: undefined, COLORFGBG: undefined, ...env },
        onOutput() {
          if (answered || !t.raw().includes('No session none')) return
          answered = true
          t.type(
            (t.raw().includes('\x1b[?u') ? KEYS : '') +
              (t.raw().includes('\x1b]11;?') ? WHITE : ''),
          )
        },
      },
    )
    open.push(t)
    await t.waitFor('over')
    expect(t.raw()).toContain('left 1')
    expect(t.raw()).not.toContain('^[')
  })
}

test('queue and steer: a message typed while it works queues, enter makes it a steer, the reply hears it', async () => {
  const t = start()
  await started(t)
  t.type('slow\r')
  await t.waitFor('sleep 2 && echo one')
  t.type('use two spaces\r')
  await t.waitFor(/queued +use two spaces/)
  t.type('\r')
  await t.waitFor(/steer +use two spaces/)
  await t.waitFor('You said: use two spaces', 20_000)
})

test('the queue taken back: two queued messages, up, and the input holds both, nothing left queued', async () => {
  const t = start()
  await started(t)
  t.type('slow\r')
  await t.waitFor('sleep 2 && echo one')
  // One write each: a line break inside a chunk is text, as in a paste the terminal did not bracket.
  t.type('first fix\r')
  await t.waitFor(/queued +first fix +↑ edits/)
  t.type('then test\r')
  await t.waitFor(/queued +then test/)
  t.type('\x1b[A')
  await t.waitFor(() => holds(t, 'first fix'))
  const screen = t.screen().map((row) => row.trimEnd())
  expect(screen[screen.findIndex((row) => row.includes('│ first fix ')) + 2]).toContain(
    '│ then test ',
  )
  expect(screen.some((row) => / {2}(queued|steer) /.test(row))).toBe(false)
  // The turn ends without sending them: they are the person's to edit and send.
  await t.waitFor(RECEIPT, 20_000)
  await t.waitFor(() => idle(t))
  expect(t.scrollback().join('\n')).not.toMatch(/You said: first fix/)
  expect(holds(t, 'first fix')).toBe(true)
  neverCleared(t)
})

test('interrupt and go on: esc stops the step, and the next message gets its own turn to the end', async () => {
  const t = start()
  await started(t)
  t.type('slow\r')
  await t.waitFor('sleep 2 && echo one')
  t.type('\x1b')
  await t.waitFor('Interrupted.')
  // A turn of several requests: each of them, not only the first, must follow the new message.
  await checkout(t)
  const text = t.scrollback().join('\n')
  expect(text).toContain('Fixed: the total ignored quantity')
  expect(text).not.toContain('Both commands ran')
})

for (const [key, said] of [
  ['y', 'Allowed once: raw.githubusercontent.com:443'],
  ['a', 'Allowed for this project: raw.githubusercontent.com:443'],
  ['n', 'Left the .gitignore out: you said no.'],
] as const) {
  test(`the card answered with ${key}: the red dot on screen, then "${said.split(':')[0]}"`, async () => {
    const t = start()
    await started(t)
    t.type('add a .gitignore for node\r')
    await t.waitFor('raw.githubusercontent.com:443')
    await t.waitFor('needs you  ')
    const screen = t.screen()
    // The box around it, both corners.
    expect(screen.some((r) => r.includes('╭'))).toBe(true)
    expect(screen.some((r) => r.includes('╯'))).toBe(true)
    const row = screen.findIndex((r) => r.startsWith(' ● '))
    expect(row).toBeGreaterThanOrEqual(0)
    const col = [...(screen[row] as string)].indexOf('●')
    expect(t.cell(row, col)).toMatchObject({ char: '●', fg: '#FF4D2E' })
    // A key the instant the card shows is taken as typing ahead, not an answer; after 400 ms it is.
    t.type(key)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(t.screen().join('\n')).toContain('needs you  ')
    expect(t.scrollback().join('\n')).not.toContain(said)
    t.type(key)
    await t.waitFor(said)
    neverCleared(t)
  })
}

test('tab on the card: the note is typed in the card, y and a in it answer nothing, enter refuses and the agent follows it', async () => {
  const t = start()
  await started(t)
  t.type('add a .gitignore for node\r')
  await t.waitFor('needs you  ')
  await t.waitFor(/tab {2}no, say instead/)
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.type('\t')
  await t.waitFor('instead › ')
  // Letters that would answer the card are the note's now.
  t.type('yes, any mirror')
  await t.waitFor('instead › yes, any mirror')
  // esc goes back to the card, which still waits; tab again starts a fresh note.
  t.type('\x1b')
  await t.waitFor(/tab {2}no, say instead/)
  expect(t.screen().join('\n')).toContain('needs you  ')
  t.type('\t')
  await t.waitFor(() => !t.screen().join('\n').includes('yes, any mirror'))
  await t.waitFor('enter refuses and says this')
  t.type('use the local mirror')
  await t.waitFor('instead › use the local mirror')
  t.type('\r')
  await t.waitFor('refused · said: use the local mirror')
  await t.waitFor('Going on as you said instead: use the local mirror.', 20_000)
  const text = t.scrollback().join('\n')
  expect(text).toContain('Left the .gitignore out: you said no.')
  expect(text).not.toContain('Allowed')
  neverCleared(t)
})

test('the bell: once when a card shows, none for a short turn, once for a turn past the threshold', async () => {
  const t = start()
  await started(t)
  await checkout(t)
  // The checkout takes a few seconds, well under the 20 s threshold: no bell.
  expect(t.bells()).toBe(0)
  // The title is written once, not with every frame.
  expect(titles(t)).toEqual([expect.stringMatching(/^stellarator — \S/)])
  t.type('add a .gitignore for node\r')
  await t.waitFor('needs you  ')
  await t.waitFor(() => t.bells() === 1)
  expect(titles(t).at(-1)).toMatch(/^needs you · stellarator — /)
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.type('n')
  await t.waitFor('Left the .gitignore out: you said no.')
  expect(titles(t).at(-1)).toMatch(/^stellarator — /)
  // That turn ended in under 20 s too: still the card's one bell.
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(t.bells()).toBe(1)
})

test('the bell after a long turn, with the threshold made short for the test', async () => {
  const t = start([], { env: { STELLARATOR_BELL_AFTER_MS: '1000' } })
  await started(t)
  await checkout(t)
  await t.waitFor(() => t.bells() === 1)
  // One turn, one bell; none while it ran.
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(t.bells()).toBe(1)
})

test('resize mid-reply: afterwards no row overflows and the status line shows once, at the bottom', async () => {
  const t = start([], { cols: 100, rows: 30 })
  await started(t)
  t.type('long\r')
  // The window narrows as soon as the reply begins, while its paragraphs are still coming in. Each
  // check below holds whether or not the reply has finished by then, so how soon this test sees the
  // first paragraph does not change its result.
  await t.waitFor('Paragraph 1 of the long reply')
  await t.resize(50, 20)
  // At 50 columns the receipt wraps, so its start is what is waited for.
  await t.waitFor(/scripted · 0 steps · /, 20_000)
  await t.waitFor(() => statusRows(t).length === 1)
  const screen = t.screen()
  // A row wider than the terminal goes on in the next row, which the emulator marks as wrapped:
  // none of the rows on screen may be one.
  const buffer = t.emulator.buffer.active
  const wrapped = screen.flatMap((row, y) =>
    buffer.getLine(buffer.viewportY + y)?.isWrapped ? [row] : [],
  )
  expect(wrapped).toEqual([])
  const last = screen.findLastIndex((row) => row.trim() !== '')
  expect(screen[last]).toMatch(STATUS)
  expect(statusRows(t)).toHaveLength(1)
  neverCleared(t)
})

test('a bracketed paste of 30 lines shows a stand-in, and enter sends the whole text', async () => {
  const t = start()
  await started(t)
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1} of the paste`)
  t.type(`\x1b[200~${lines.join('\n')}\x1b[201~`)
  await t.waitFor('[pasted 30 lines]')
  t.type('\r')
  await t.waitFor('You wrote: line 1 of the paste.')
  // The whole text was sent, not the stand-in: the saved conversation holds line 30, and no
  // '[pasted' is left in it.
  const whole = JSON.stringify(lines.join('\n')).slice(1, -1)
  await t.waitFor(() => savedStates().some((text) => text.includes(whole)))
  expect(savedStates().join('\n')).not.toContain('[pasted')
})

const pasteOf = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1} of the paste`)
const bracketed = (lines: string[]) => `\x1b[200~${lines.join('\n')}\x1b[201~`

test('one backspace takes a paste stand-in whole: no part of its label is sent', async () => {
  const t = start()
  await started(t)
  t.type('keep this ')
  t.type(bracketed(pasteOf(30)))
  await t.waitFor('[pasted 30 lines]')
  t.type('\x7f')
  await t.waitFor(() => !t.screen().join('\n').includes('[pasted'))
  t.type('\r')
  await t.waitFor('You wrote: keep this.')
  expect(savedStates().join('\n')).not.toContain('[pasted')
  expect(savedStates().join('\n')).not.toContain('pasted 30')
  expect(savedStates().join('\n')).not.toContain('line 30 of the paste')
})

test('ctrl+u cuts a paste and ctrl+y puts it back: the whole text arrives', async () => {
  const t = start()
  await started(t)
  const lines = pasteOf(30)
  t.type(bracketed(lines))
  await t.waitFor('[pasted 30 lines]')
  t.type('\x15')
  await t.waitFor(() => !t.screen().join('\n').includes('[pasted'))
  t.type('\x19')
  await t.waitFor('[pasted 30 lines]')
  t.type('\r')
  await t.waitFor('You wrote: line 1 of the paste.')
  const whole = JSON.stringify(lines.join('\n')).slice(1, -1)
  await t.waitFor(() => savedStates().some((text) => text.includes(whole)))
  expect(savedStates().join('\n')).not.toContain('[pasted')
})

test('ctrl+r: fix, ctrl+r, enter puts the newest match in the input, sending nothing', async () => {
  const dir = projectDir(home, realpathSync(project))
  mkdirSync(dir, { recursive: true })
  const sent = ['fix the cart total', 'add a test', 'fix the failing checkout test']
  writeFileSync(
    join(dir, 'history.jsonl'),
    sent.map((line) => `${JSON.stringify(line)}\n`).join(''),
  )
  const t = start()
  await started(t)
  t.type('fix')
  t.type('\x12')
  await t.waitFor(/› fix the failing checkout test/)
  expect(t.screen().some((row) => row.includes('add a test'))).toBe(false)
  t.type('\r')
  await t.waitFor(() => holds(t, 'fix the failing checkout test'))
  expect(t.screen().some((row) => row.includes('fix the cart total'))).toBe(false)
  expect(t.screen().some((row) => RECEIPT.test(row))).toBe(false)
  neverCleared(t)
})

test('ctrl+_ (the 0x1f byte) takes back the last edit', async () => {
  const t = start()
  await started(t)
  t.type('keep')
  await t.waitFor(() => holds(t, 'keep'))
  t.type(' drop')
  await t.waitFor(() => holds(t, 'keep drop'))
  t.type('\x1f')
  await t.waitFor(() => holds(t, 'keep'))
  t.type('\r')
  await t.waitFor('You wrote: keep.')
})

test('esc clears the draft and says so; up on the empty input brings it back with its paste', async () => {
  const t = start()
  await started(t)
  const lines = pasteOf(30)
  t.type('about ')
  t.type(bracketed(lines))
  await t.waitFor('[pasted 30 lines]')
  t.type('\x1b')
  await t.waitFor('Cleared · ↑ brings it back')
  expect(t.screen().join('\n')).not.toContain('[pasted 30 lines]')
  t.type('\x1b[A')
  await t.waitFor(() => holds(t, 'about [pasted 30 lines]'))
  t.type('\r')
  await t.waitFor('You wrote: about line 1 of the paste.')
  const whole = JSON.stringify(lines.join('\n')).slice(1, -1)
  await t.waitFor(() => savedStates().some((text) => text.includes(whole)))
})

test('a write is folded to its hunks: a gap row, numbers past it, changed words marked, files on the receipt', async () => {
  const t = start([], { rows: 45 })
  await started(t)
  t.type('tidy the tests\r')
  await t.waitFor(/1 file \+2 −1 /, 30_000)
  const screen = bare(t.screen())
  const at = screen.findIndex((row) => row.includes('+ // The checkout'))
  expect(screen.slice(at, at + 11).map((row) => row.slice(7))).toEqual([
    "      1 + // The checkout's tests: run them with node --test.",
    "      2   import assert from 'node:assert/strict'",
    "      3   import { test } from 'node:test'",
    "      4   import { total } from '../src/checkout/total.js'",
    '        … 6 unchanged lines',
    '     11     assert.equal(total([{ price: 250, qty: 1 }, { price: 100, qty: 1 }]), 350)',
    '     12   })',
    '     13',
    "     13 − test('the quantity counts', () => {",
    "     14 + test('the quantity multiplies the price', () => {",
    '     15     assert.equal(total([{ price: 250, qty: 2 }, { price: 100, qty: 3 }]), 800)',
  ])
  // The changed words, and only they, are bold and underlined: they read without colour.
  const marked = (row: number, word: string) => {
    const col = screen[row]?.indexOf(word) ?? -1
    expect(col).toBeGreaterThan(0)
    return [...word].map((_, i) => t.cell(row, col + i))
  }
  for (const [row, word] of [
    [at + 8, 'counts'],
    [at + 9, 'multiplies the price'],
  ] as const) {
    for (const cell of marked(row, word))
      expect(cell).toMatchObject({ bold: true, underline: true })
  }
  for (const cell of [...marked(at + 9, "test('the quantity "), ...marked(at + 9, "', () => {")]) {
    expect(cell).toMatchObject({ bold: false, underline: false })
  }
  // A line no other line replaced marks nothing: it is the change whole.
  for (const cell of marked(at, '// The checkout')) expect(cell.underline).toBe(false)
  expect(screen.some((row) => /^ ├╴ {3}scripted · 2 steps · /.test(row))).toBe(true)
  neverCleared(t)
})

test('the live tail: a running !command shows its last lines under its line, gone once it prints', async () => {
  const t = start()
  await started(t)
  t.type('!for i in 1 2 3 4 5 6; do echo tick$i; sleep 0.4; done\r')
  // While it runs: its line, then its newest output right under it.
  await t.waitFor(() => {
    const screen = bare(t.screen())
    const at = screen.findIndex((row) => /^.{3} {3}! +for i in .* running · \d+ s$/.test(row))
    return at >= 0 && /^.{3} {9}tick[1-5]$/.test(screen[at + 1] ?? '')
  })
  await t.waitFor(/exit 0/)
  await t.waitFor(() => idle(t))
  // Printed once, as the command's own output (indented six): the tail's rows (four) are gone.
  const rows = bare(t.scrollback())
  expect(rows.filter((row) => row.endsWith(' tick1'))).toEqual([' │          tick1'])
  expect(rows.filter((row) => row.endsWith(' tick5'))).toEqual([' │          tick5'])
  expect(rows.some((row) => / running · \d+ s$/.test(row))).toBe(false)
  neverCleared(t)
})

/** An editor for ctrl+g: it keeps a copy of the file it was given, then runs `body` on it. */
function editorScript(body: string): string {
  const path = join(home, 'editor.sh')
  writeFileSync(path, `#!/bin/sh\ncp "$1" "${home}/seen"\n${body}\n`, { mode: 0o755 })
  return path
}

test('ctrl+g: the draft opens in $EDITOR with its paste whole, and what it saved is the input', async () => {
  const temp = join(home, 'tmp')
  mkdirSync(temp)
  const t = start([], {
    env: { EDITOR: editorScript(`printf '\\nadded in the editor\\n' >> "$1"`), TMPDIR: temp },
  })
  await started(t)
  t.type('about ')
  t.type(bracketed(pasteOf(30)))
  await t.waitFor('[pasted 30 lines]')
  t.type('\x07')
  await t.waitFor('added in the editor')
  // The editor was given the paste itself, not its stand-in.
  const seen = readFileSync(join(home, 'seen'), 'utf8')
  expect(seen).toContain('line 30 of the paste')
  expect(seen).not.toContain('[pasted')
  // The private folder is gone.
  expect(readdirSync(temp)).toEqual([])
  t.type('\r')
  await t.waitFor('You wrote: about line 1 of the paste.')
  await t.waitFor(() => savedStates().some((text) => text.includes('added in the editor')))
  neverCleared(t)
})

test('ctrl+g: an editor that changes nothing, or fails, leaves the draft and its stand-in as they were', async () => {
  const t = start([], { env: { VISUAL: editorScript('true'), EDITOR: 'nano' } })
  await started(t)
  t.type('about ')
  t.type(bracketed(pasteOf(30)))
  await t.waitFor('[pasted 30 lines]')
  t.type('\x07')
  await t.waitFor('The editor left the draft unchanged.')
  expect(holds(t, 'about [pasted 30 lines]')).toBe(true)
  t.kill()
  await t.exit()
  const failing = start([], { env: { EDITOR: editorScript('exit 3') } })
  await started(failing)
  failing.type('keep this')
  await failing.waitFor(() => holds(failing, 'keep this'))
  failing.type('\x07')
  // The notice names the script by its temporary path, which may be long enough to wrap it.
  const flat = () =>
    bare(failing.screen())
      .join(' ')
      .replace(/[│\s]+/g, ' ')
  await failing.waitFor(() => flat().includes('ended with exit 3; the draft is kept'))
  expect(holds(failing, 'keep this')).toBe(true)
})

test('ctrl+z: stopped in a shell with job control, its modes put back; fg draws it again and typing works', async () => {
  // A shell with job control, as a person's is: the interface gets a group of its own, and when it
  // stops the shell takes the terminal back, says so, and waits for a line before running fg.
  // Interactive (-i), as a person's is too: the bash 3.2 a Mac ships never hears that its job stopped
  // when it is not, `set -m` or no.
  const script = `set -m; "$0" "$@"; echo "shell has the terminal"; read line; fg`
  const t = openTerminal(
    [
      'bash',
      '--noprofile',
      '--norc',
      '-i',
      '-c',
      script,
      process.execPath,
      CLI,
      '--demo',
      '--cwd',
      project,
    ],
    {
      kitty: true,
      env: {
        STELLARATOR_HOME: home,
        NODE_ENV: undefined,
        COLORFGBG: undefined,
        NO_COLOR: undefined,
      },
    },
  )
  open.push(t)
  await started(t)
  await t.waitFor(() => t.raw().includes('\x1b[>1u'))
  const stat = () => {
    const row = execFileSync('ps', ['-eo', 'stat=,args='], { encoding: 'utf8' })
      .split('\n')
      .find((line) => line.includes(CLI) && line.includes(project) && !line.includes('bash'))
    return row?.trim().split(/\s+/)[0] ?? ''
  }
  t.type('\x1a')
  await t.waitFor('shell has the terminal')
  expect(stat()).toMatch(/^T/)
  // Handed back before it stopped: the kitty keys popped, bracketed paste off, the cursor shown.
  const before = t.raw()
  const stopped = before.lastIndexOf('shell has the terminal')
  expect(before.lastIndexOf('\x1b[<u')).toBeGreaterThan(before.lastIndexOf('\x1b[>1u'))
  expect(before.lastIndexOf('\x1b[?2004l')).toBeGreaterThan(before.lastIndexOf('\x1b[?2004h'))
  expect(before.lastIndexOf('\x1b[?25h')).toBeLessThan(stopped)
  expect(before.lastIndexOf('\x1b[?25h')).toBeGreaterThan(before.lastIndexOf('\x1b[?25l'))
  t.type('\r')
  // fg: the modes come back and the input is drawn again.
  await t.waitFor(() => t.raw().lastIndexOf('\x1b[>1u') > stopped)
  await t.waitFor(() => t.raw().lastIndexOf('\x1b[?2004h') > stopped)
  expect(stat()).not.toMatch(/^T/)
  t.type('hello\r')
  await t.waitFor('You wrote: hello')
  await t.waitFor(() => statusRows(t).length === 1)
  const buffer = t.emulator.buffer.active
  const wrapped = t.screen().filter((_, y) => buffer.getLine(buffer.viewportY + y)?.isWrapped)
  expect(wrapped).toEqual([])
})

test('ctrl+z with no job control (the test terminal runs it as its own session): a notice, and it goes on', async () => {
  const t = start()
  await started(t)
  t.type('\x1a')
  await t.waitFor('ctrl+z did nothing: this shell has no job control.')
  t.type('hello\r')
  await t.waitFor('You wrote: hello')
})

test('plain mode: no escape sequence at all, and steps as words', async () => {
  const t = start(['--plain'])
  await t.waitFor(/^> /m)
  t.type('fix the failing checkout test\n')
  await t.waitFor(RECEIPT, 30_000)
  expect(t.raw()).not.toContain('\x1b')
  expect(t.scrollback().join('\n')).toContain('step: bash node --test')
})

const SSH = {
  SSH_TTY: '/dev/pts/9',
  TERM_PROGRAM: undefined,
  VTE_VERSION: undefined,
  TMUX: undefined,
}

test('/copy over ssh: the reply goes to the terminal as OSC 52, base64 only', async () => {
  const t = start([], { env: SSH })
  await started(t)
  t.type('hello\r')
  await t.waitFor(/You wrote: hello\./)
  await t.waitFor(() => idle(t))
  t.type('/copy\r')
  await t.waitFor(/Sent the last reply \(\d+ lines?\) to the terminal's clipboard/)
  const osc52 = new RegExp(
    `${String.fromCharCode(27)}\\]52;c;([A-Za-z0-9+/=]*)${String.fromCharCode(7)}`,
  )
  const sent = osc52.exec(t.raw())?.[1] ?? ''
  expect(Buffer.from(sent, 'base64').toString()).toMatch(
    /^You wrote: hello\. This is the scripted demo model/,
  )
})

test('/copy in plain mode writes no escape: with no clipboard over ssh, the reply goes to a file', async () => {
  const t = start(['--plain'], { env: SSH, cols: 240 })
  await t.waitFor(/^> /m)
  t.type('hello\n')
  await t.waitFor(/You wrote: hello\./)
  t.type('/copy\n')
  await t.waitFor(/No clipboard can be reached from here, so the last reply is in \S+copy\.md\./)
  const file = /so the last reply is in (\S+copy\.md)\./.exec(t.scrollback().join('\n'))?.[1] ?? ''
  expect(readFileSync(file, 'utf8')).toMatch(/^You wrote: hello\./)
  expect(t.raw()).not.toContain('\x1b')
})

test('plain mode rings no bell: not for a card, not for a turn past the threshold', async () => {
  const t = start(['--plain'], { env: { STELLARATOR_BELL_AFTER_MS: '1' } })
  await t.waitFor(/^> /m)
  t.type('add a .gitignore for node\n')
  await t.waitFor('raw.githubusercontent.com:443')
  // A line entered within 400 ms of the card is taken as typed ahead, not as its answer.
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.type('n\n')
  await t.waitFor('Left the .gitignore out: you said no.')
  expect(t.raw()).not.toContain('\x07')
  expect(t.bells()).toBe(0)
})

test('NO_COLOR: attributes only, no colour code in any byte', async () => {
  const t = start([], { env: { NO_COLOR: '1' } })
  await started(t)
  await checkout(t)
  // Every SGR sequence's parameters: none may set a foreground or background colour.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the bytes are escape sequences.
  const colours = [...t.raw().matchAll(/\x1b\[([\d;:]*)m/g)].flatMap((m) =>
    (m[1] ?? '').split(/[;:]/).filter((p) => /^(3[0-8]|4[0-8]|9[0-7]|10[0-7])$/.test(p)),
  )
  expect(colours).toEqual([])
  expect(t.raw()).not.toMatch(/38;|48;/)
})

test('ctrl+o lists every step newest first; typing filters; enter prints the one picked whole', async () => {
  const t = start()
  await started(t)
  await checkout(t)
  t.type('\x0f')
  await t.waitFor('Show a step whole')
  const screen = t.screen().join('\n')
  // Newest first: the second test run is listed before the read.
  expect(screen.indexOf('bash  node --test')).toBeLessThan(screen.indexOf('read  src/checkout'))
  t.type('read')
  await t.waitFor(() => t.screen().some((row) => row.includes('/read')))
  t.type('\r')
  await t.waitFor(/▾ +read +src\/checkout\/total\.js/)
  await t.waitFor(() => !t.screen().join('\n').includes('Show a step whole'))
  neverCleared(t)
})

test('/diff after the checkout session: the count, the file, and its diff against the bytes before', async () => {
  const t = start()
  await started(t)
  await checkout(t)
  t.type('/diff\r')
  await t.waitFor(/This session changed 1 file \(\+\d+ −\d+\)\./)
  await t.waitFor('src/checkout/total.js')
  t.type('\r')
  await t.waitFor(/▾ +diff\s+src\/checkout\/total\.js/)
  await t.waitFor('item.price * item.qty')
})

test('rewind: esc twice opens the picker on keeping everything; the turn below puts the file back, and undo brings the fix again', async () => {
  const t = start()
  await started(t)
  await checkout(t)
  expect(fileText()).toContain('item.price * item.qty')
  // Both escapes in one write, as a fast double press or a key sent over ssh can arrive.
  t.type('\x1b\x1b')
  await t.waitFor('move along the line')
  await t.waitFor('Keep everything as it is')
  // Enter on the row it opens on keeps everything: esc esc enter by habit loses nothing.
  t.type('\r')
  await t.waitFor(() => !t.screen().some((row) => row.includes('Keep everything as it is')))
  expect(fileText()).toContain('item.price * item.qty')
  expect(t.scrollback().join('\n')).not.toContain('Rewound to before')
  t.type('\x1b\x1b')
  await t.waitFor('Keep everything as it is')
  t.type('\x1b[B\r')
  await t.waitFor('Rewound to before: fix the failing checkout test.')
  await t.waitFor(/Restored 1 file:\s+│? *(▕⣿⣿\s+│ +)?src\/checkout\/total\.js\./)
  expect(fileText()).toContain('sum + item.price, 0)')
  // And undone: the fix is back. The rewound prompt is in the input, and esc would clear it first.
  t.type('\x15')
  await t.waitFor(() => !t.screen().some((row) => row.includes('│ fix the failing')))
  t.type('\x1b\x1b')
  await t.waitFor('Undo the last rewind (to before: fix')
  t.type('\x1b[B\r')
  await t.waitFor('Undid the rewind to before: fix the failing checkout test.')
  expect(fileText()).toContain('item.price * item.qty')
})

test('a screen takes the whole window and gives the transcript back as it was; at rest nothing is drawn', async () => {
  const t = start()
  await started(t)
  await checkout(t)
  await t.waitFor(() => idle(t))
  const before = t.scrollback().join('\n')
  t.type('/rewind\r')
  await t.waitFor('Keep everything as it is')
  expect(t.emulator.buffer.active.type).toBe('alternate')
  expect(t.screen().join('\n')).toContain('1  fix the failing checkout test')
  expect(t.screen().join('\n')).not.toContain('Fixed: the total ignored quantity')
  t.type('\x1b')
  await t.waitFor(() => t.emulator.buffer.active.type === 'normal')
  await t.waitFor(() => idle(t))
  const after = t.scrollback().join('\n')
  for (const words of ['fix the failing checkout test', 'Fixed: the total ignored quantity'])
    expect(after.split(words)).toHaveLength(before.split(words).length)
  // Nothing moves while nothing runs: not a byte in a second and a half.
  await new Promise((resolve) => setTimeout(resolve, 300))
  const written = t.raw().length
  await new Promise((resolve) => setTimeout(resolve, 1500))
  expect(t.raw().length).toBe(written)
  expect(t.raw()).not.toContain('\x1b[3J')
  // Left from inside a screen, the terminal is still given back.
  t.type('/rewind\r')
  await t.waitFor(() => t.emulator.buffer.active.type === 'alternate')
  t.type('\x03')
  await t.waitFor(/ctrl\+c again/)
  t.type('\x03')
  expect(await t.exit()).toBe(0)
  expect(t.emulator.buffer.active.type).toBe('normal')
  expect(t.scrollback().join('\n')).toContain('Resume with')
})

test('ctrl+s shows the run across, in the window alone; it is still at rest and gives the lines back', async () => {
  const t = start([], { cols: 132, rows: 36 })
  await started(t)
  t.type('\x13')
  await t.waitFor('at rest', 20_000)
  expect(t.emulator.buffer.active.type).toBe('alternate')
  // Every row of the window is the Section's, the band on the last but one at most.
  expect(t.screen().slice(-2).join('\n')).toMatch(/wall up|no wall|WALL DOWN/)
  await new Promise((resolve) => setTimeout(resolve, 500))
  const written = t.raw().length
  await new Promise((resolve) => setTimeout(resolve, 1500))
  expect(t.raw().length).toBe(written)
  t.type('fix the failing checkout test\r')
  await t.waitFor('LAP 1', 20_000)
  await t.waitFor(/on axis|nothing is left open/, 20_000)
  t.type('\x1b[D')
  await t.waitFor('unfold lap 1')
  t.type('\r')
  await t.waitFor('receipt')
  expect(t.screen().join('\n')).toContain('src/checkout/total.js')
  t.type('\x13')
  await t.waitFor(() => t.emulator.buffer.active.type === 'normal')
  // What was said meanwhile is there, once.
  await t.waitFor('Fixed: the total ignored quantity')
  expect(t.scrollback().join('\n').split('Fixed: the total ignored quantity')).toHaveLength(2)
})

test('an editor opened from the Section takes the main screen, and the Section comes back in its own', async () => {
  // As every full-screen editor does: the alternate screen on when it opens, off when it closes.
  const t = start([], {
    cols: 132,
    rows: 36,
    env: { EDITOR: editorScript(`printf '\\033[?1049h\\033[H\\033[2Jin the editor\\033[?1049l'`) },
  })
  await started(t)
  t.type('\x13')
  // The checks have run, so nothing is at work and the editor may open.
  await t.waitFor('Press enter alone', 20_000)
  await t.waitFor(/enter close/)
  const before = t.raw().length
  t.type('\x07')
  const back = () => t.raw().slice(before).split('in the editor')[1]
  await t.waitFor(() => /1049l[\s\S]*1049h[\s\S]*at rest/.test(back() ?? ''))
  expect(t.raw().slice(before).split('in the editor')[0]).toMatch(/1049l[\s\S]*1049h/)
  expect(t.emulator.buffer.active.type).toBe('alternate')
  t.type('\x13')
  await t.waitFor(() => t.emulator.buffer.active.type === 'normal')
  expect(t.scrollback().join('\n')).not.toContain('at rest')
})

/** The command itself, under pty.py. */
function cliPid(): number {
  const all = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n')
  const mine = all.find(
    (l) => l.includes(`${CLI} --demo --cwd ${project}`) && !l.includes('pty.py'),
  )
  return Number.parseInt(mine ?? '', 10)
}

test('a crash in the Section gives the lines back: the error alone is under them', async () => {
  const crash = `data:text/javascript,process.on('SIGUSR2',()=>{throw(new(Error)('it-broke'))})`
  const t = start([], { cols: 132, rows: 36, env: { NODE_OPTIONS: `--import ${crash}` } })
  await started(t)
  t.type('\x13')
  await t.waitFor('Press enter alone', 20_000)
  expect(titles(t).at(-1)).toMatch(/^stellarator — /)
  process.kill(cliPid(), 'SIGUSR2')
  expect(await t.exit()).not.toBe(0)
  expect(titles(t).at(-1)).toBe('')
  expect(t.emulator.buffer.active.type).toBe('normal')
  expect(t.raw().lastIndexOf('\x1b[?25h')).toBeGreaterThan(t.raw().lastIndexOf('\x1b[?25l'))
  const left = t.scrollback().join('\n')
  expect(left).toContain('it-broke')
  expect(left).not.toMatch(/Press enter alone|aim at a sector/)
})

test('in a window too small for it, ctrl+s says what it needs and nothing opens', async () => {
  const t = start([], { cols: 80, rows: 24 })
  await started(t)
  t.type('\x13')
  await t.waitFor('The Section needs a window of 100 × 30; this one is 80 × 24.')
  t.type('/race 2 x')
  await t.waitFor('/race 2 x')
  t.type('\r')
  await t.waitFor('The Section needs a window of 100 × 30; this one is 80 × 24.')
  expect(t.raw()).not.toContain('\x1b[?1049h')
})

test('a second process on a live session is refused, naming the first', async () => {
  const t = start()
  await started(t)
  const dir = join(home, 'sessions', readdirSync(join(home, 'sessions'))[0] as string)
  const lock = readdirSync(dir).find((name) => name.endsWith('.lock')) as string
  // The lock names the process that holds it; the refusal names it too.
  const pid = String(JSON.parse(readFileSync(join(dir, lock), 'utf8')).pid)
  const second = spawnSync(
    process.execPath,
    [CLI, '--demo', '--cwd', project, '--resume', lock.replace(/\.lock$/, '')],
    {
      env: { ...process.env, STELLARATOR_HOME: home },
      encoding: 'utf8',
      input: '',
      timeout: 15_000,
    },
  )
  expect(second.status).not.toBe(0)
  expect(second.stderr).toContain(pid)
})

test('leaving with ctrl+d prints how to come back', async () => {
  const t = start()
  await started(t)
  t.type('\x04')
  await t.waitFor('Resume with: stellarator --demo --cwd ')
  expect(await t.exit()).toBe(0)
})

test('closing the window mid-command leaves cleanly: exit 0, the session saved and unlocked', async () => {
  const t = start()
  await started(t)
  t.type('!echo started; sleep 30\r')
  await t.waitFor(/^.{3} {9}started /m)
  // The terminal hangs up: SIGHUP, then EIO on every read and write of it.
  t.kill()
  expect(await t.exit()).toBe(0)
  const dir = join(home, 'sessions', readdirSync(join(home, 'sessions'))[0] as string)
  expect(readdirSync(dir).filter((name) => name.endsWith('.lock'))).toEqual([])
  expect(readFileSync(join(dir, 'history.jsonl'), 'utf8')).toContain('echo started; sleep 30')
})

test('--demo refuses a --cwd folder with files of its own: its script runs commands and edits there', () => {
  writeFileSync(join(project, 'notes.txt'), 'mine\n')
  const ran = spawnSync(process.execPath, [CLI, '--demo', '--cwd', project], {
    env: { ...process.env, STELLARATOR_HOME: home },
    encoding: 'utf8',
    input: '',
    timeout: 15_000,
  })
  expect(ran.status).toBe(1)
  expect(ran.stderr).toContain('is not empty and holds no demo project')
  expect(readdirSync(project)).toEqual(['notes.txt'])
})

test('a plain --demo takes its sample project away when it leaves', async () => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-e2e-tmp-')))
  try {
    const t = openTerminal([process.execPath, CLI, '--demo'], {
      env: { STELLARATOR_HOME: home, TMPDIR: tmp, NODE_ENV: undefined, NO_COLOR: undefined },
    })
    open.push(t)
    await started(t)
    // The sample project and, beside it, the folder that keeps the demo's session out of the home.
    expect(readdirSync(tmp).filter((name) => name.startsWith('stellarator-demo-'))).toHaveLength(2)
    t.type('\x04')
    expect(await t.exit()).toBe(0)
    expect(readdirSync(tmp).filter((name) => name.startsWith('stellarator-demo-'))).toEqual([])
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

const PTY = fileURLToPath(new URL('pty.py', import.meta.url))

test('pty.py ignores a malformed resize line and still applies the next one', async () => {
  // The command prints the size it is told of, so the resize is seen from inside. It writes with os.write:
  // a resize sends the signal twice (the terminal's own, and pty.py's), and a print the second one interrupts
  // raises "reentrant call" and ends the command with 1.
  const t = openTerminal([
    'python3',
    '-c',
    'import os, signal, sys\n' +
      'signal.signal(signal.SIGWINCH, lambda *_: os.write(1, b"size %d %d\\n" % tuple(os.get_terminal_size(0))))\n' +
      'print("ready", flush=True)\n' +
      'sys.stdin.readline()',
  ])
  open.push(t)
  await t.waitFor('ready')
  t.control('not a size\n')
  await t.resize(40, 10)
  await t.waitFor('size 40 10')
  t.type('\r')
  expect(await t.exit()).toBe(0)
})

test('the test terminal answers a kitty query that reaches it in two chunks', async () => {
  // The command writes the first half of the query and the second only once told the first was
  // read, so the two halves cannot arrive together; then it says whether it was answered.
  const t = openTerminal(
    [
      'python3',
      '-c',
      'import os, tty\n' +
        'tty.setraw(0)\n' +
        'os.write(1, b"\\x1b[")\n' +
        'os.read(0, 1)\n' +
        'os.write(1, b"?u")\n' +
        'os.write(1, b"answered" if os.read(0, 16) == b"\\x1b[?0u" else b"wrong")',
    ],
    { kitty: true },
  )
  open.push(t)
  await t.waitFor(() => t.raw() === '\x1b[')
  t.type('g')
  await t.waitFor('answered')
  expect(await t.exit()).toBe(0)
})

test('pty.py leaves quietly when its reader is gone, and still hangs up and reaps the command', async () => {
  const child = spawn('python3', [PTY, '80', '24', '--', 'yes'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (text: string) => {
    stderr += text
  })
  // The first output read, the reader goes away: pty.py's next write finds the pipe broken.
  await new Promise((resolve) => child.stdout.once('data', resolve))
  child.stdout.destroy()
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
  expect(stderr).toBe('')
  // 128 + SIGHUP: the command was hung up, and its end was waited for.
  expect(code).toBe(129)
})

// ---- the real agent in the sandbox ----

type Json = Record<string, unknown>

// Not the demo: the built command against a fake of Anthropic's API on this machine, with the real
// containment. Bubblewrap must run here; with STELLARATOR_REQUIRE_SANDBOX=1 these fail rather than skip.
const required = process.env.STELLARATOR_REQUIRE_SANDBOX === '1'
const bwrap = await (async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-e2e-probe-')))
  mkdirSync(join(dir, 'project'))
  const probe = await openContainment({
    cwd: join(dir, 'project'),
    home: join(dir, 'home'),
    sessionDir: join(dir, 'home'),
  })
  await probe.close()
  rmSync(dir, { recursive: true, force: true })
  if ('unavailable' in probe.sandbox) {
    console.warn(`SKIPPING the sandboxed end-to-end tests: ${probe.sandbox.unavailable}`)
  }
  return 'platform' in probe.sandbox
})()

/** A fake of Anthropic's API answering each request with the next block of `script`, then "Done.". */
async function fakeModel(script: ({ text: string } | { tool: string; input: Json })[]) {
  const bodies: Json[] = []
  const server = createServer((request, response) => {
    let data = ''
    request.on('data', (chunk) => {
      data += chunk
    })
    request.on('end', () => {
      bodies.push(JSON.parse(data) as Json)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(messageStream(script[bodies.length - 1] ?? { text: 'Done.' }))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  servers.push(server)
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies }
}
const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

/** The interface on the fake model, with the sandbox on as a person starts it: no --no-sandbox. */
async function startReal(url: string, env: Record<string, string> = {}, o = { trusted: true }) {
  // Set up already, and the folder trusted, so neither the first run's welcome nor the trust question takes the keys.
  writeFileSync(join(home, 'config.json'), '{"setup":1}')
  if (o.trusted) await (await openPermissions(home, project)).setTrusted(true)
  const t = openTerminal(
    [
      process.execPath,
      CLI,
      '--cwd',
      project,
      '--model',
      'anthropic/claude-haiku-5-5',
      '--base-url',
      url,
    ],
    {
      cols: 120,
      env: {
        STELLARATOR_HOME: home,
        ANTHROPIC_API_KEY: 'sk-ant-e2e-0123456789-never-leaves',
        ANTHROPIC_BASE_URL: undefined,
        NODE_ENV: undefined,
        COLORFGBG: undefined,
        NO_COLOR: undefined,
        ...env,
      },
    },
  )
  open.push(t)
  return t
}

/** Started as a person first starts it: no --model, nothing in the home, the key from the environment. */
function fresh(url: string) {
  const t = openTerminal([process.execPath, CLI, '--cwd', project], {
    cols: 120,
    env: {
      STELLARATOR_HOME: home,
      STELLARATOR_KEYCHAIN: 'off',
      STELLARATOR_POLYTROPE_URL: undefined,
      STELLARATOR_SESSION: undefined,
      ANTHROPIC_API_KEY: 'sk-ant-e2e-0123456789-never-leaves',
      ANTHROPIC_BASE_URL: url,
      NODE_ENV: undefined,
      COLORFGBG: undefined,
      NO_COLOR: undefined,
    },
  })
  open.push(t)
  return t
}

test('a scratch home with no config shows the welcome', async () => {
  const model = await fakeModel([])
  const t = fresh(model.url)
  await t.waitFor('Welcome to Stellarator.')
  expect(t.screen().join('\n')).toContain('Use ANTHROPIC_API_KEY from your environment')
})

test('a second start does not', async () => {
  const model = await fakeModel([])
  const first = fresh(model.url)
  await first.waitFor('Welcome to Stellarator.')
  await first.waitFor(() => first.raw().includes('\x1b[?2004h'))
  first.type('\x1b')
  await first.waitFor(() => !first.screen().join('\n').includes('Welcome to Stellarator.'))
  first.kill()
  await first.exit()
  const second = fresh(model.url)
  await started(second)
  expect(second.screen().join('\n')).not.toContain('Welcome to Stellarator.')
})

test('the trust question follows the first run', async () => {
  const model = await fakeModel([])
  const t = fresh(model.url)
  await t.waitFor('Welcome to Stellarator.')
  expect(t.screen().join('\n')).not.toContain('Do you trust this folder?')
  await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
  t.type('\x1b')
  await t.waitFor('Do you trust this folder?')
  expect(t.screen().join('\n')).not.toContain('Welcome to Stellarator.')
})

/** A card has shown: its keys act only after a moment, so typing is not taken as an answer. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500))

test.skipIf(!bwrap && !required)(
  'in the sandbox: a command in the project runs without a card; a write outside shows one, and y and n do what they say',
  async () => {
    // Outside the project and the temporary folder, which the tools may write without asking.
    const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
    const outside = realpathSync(mkdtempSync(join(base, 'stellarator-e2e-outside-')))
    try {
      const allowed = join(outside, 'allowed.txt')
      const refused = join(outside, 'refused.txt')
      const model = await fakeModel([
        { tool: 'bash', input: { command: 'echo inside > in.txt' } },
        { tool: 'write', input: { path: allowed, content: 'outside\n' } },
        { tool: 'write', input: { path: refused, content: 'no\n' } },
      ])
      const t = await startReal(model.url)
      await t.waitFor('● wall up')
      await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
      t.type('go\r')
      // The first card is the write's: the command before it ran in the sandbox and asked nothing.
      await t.waitFor('needs you  ')
      const card = t.screen().join('\n')
      expect(card).toMatch(/│ needs you +held \d+:\d\d · .* │/)
      expect(card).toMatch(/│ write {2}Write a file outside the project\. +│/)
      expect(card).toContain(
        ' y  once    a  always for this project    n  no    tab  no, say instead',
      )
      expect(readFileSync(join(project, 'in.txt'), 'utf8')).toBe('inside\n')
      expect(t.scrollback().join('\n')).toMatch(/ • +bash +echo inside > in\.txt .*exit 0/)
      await settle()
      t.type('y')
      // Its bytes, not only its name: the file shows a moment before what is written in it.
      await t.waitFor(() => existsSync(allowed) && readFileSync(allowed, 'utf8') === 'outside\n')
      // The second write's card, answered no: nothing is written.
      await t.waitFor(() => t.screen().join('\n').includes('needs you  '))
      await settle()
      t.type('n')
      await t.waitFor('Done.', 20_000)
      expect(existsSync(refused)).toBe(false)
      expect(JSON.stringify(model.bodies[3])).toContain(
        `The person did not allow writing ${refused}.`,
      )
      expect(t.screen().join('\n')).not.toContain('needs you  ')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  },
)

test.skipIf(!bwrap && !required)(
  "this machine's own address: the card offers only a or n; a is remembered, and /sandbox forgets it",
  async () => {
    const dev = createServer((_request, response) => response.end('reached'))
    await new Promise<void>((done) => dev.listen(0, '127.0.0.1', done))
    servers.push(dev)
    const port = (dev.address() as AddressInfo).port
    // Through the proxy: NO_PROXY would otherwise send 127.0.0.1 to the sandbox's own loopback.
    const command = `curl -s -m 5 --noproxy '' --proxy "$HTTP_PROXY" http://127.0.0.1:${port}/`
    const model = await fakeModel([
      { tool: 'bash', input: { command } },
      { text: 'Done.' },
      { tool: 'bash', input: { command } },
    ])
    const t = await startReal(model.url)
    await t.waitFor('● wall up')
    await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
    t.type('go\r')
    await t.waitFor('needs you  ')
    const card = t.screen().join('\n')
    expect(card).toMatch(/│ network {2}Let a command of this session reach 127\.0\.0\.1:\d+, an/)
    expect(card).toContain(' a  always for this project    n  no    tab  no, say instead')
    expect(card).not.toContain(' y  once')
    await settle()
    // y is not offered: it answers nothing, and the card stays.
    t.type('y')
    await settle()
    expect(t.screen().join('\n')).toContain('needs you  ')
    t.type('a')
    await t.waitFor('Done.', 20_000)
    expect(JSON.stringify(model.bodies[1])).toContain('reached')
    const remembered = `127.0.0.1:${port} (local 127.0.0.1)`
    const permissions = () => {
      const dir = join(home, 'permissions')
      return JSON.parse(readFileSync(join(dir, readdirSync(dir)[0] as string), 'utf8')) as {
        hosts: string[]
      }
    }
    expect(permissions().hosts).toEqual([remembered])
    t.type('/sandbox\r')
    const sandbox = process.platform === 'darwin' ? 'seatbelt' : 'bwrap'
    await t.waitFor(`on (${sandbox}) · registries and the hosts below`)
    await t.waitFor(`network ·  ${remembered}`)
    // Below the mode, this folder and the sandbox.
    t.type('\x1b[B\x1b[B\x1b[B\r')
    await t.waitFor(`Forgot network · ${remembered}; it asks again next time.`)
    expect(permissions().hosts).toEqual([])
    // Forgotten: the same request shows its card again.
    t.type('again\r')
    await t.waitFor(() => t.screen().join('\n').includes('needs you  '))
    expect(t.screen().join('\n')).toMatch(
      /│ network {2}Let a command of this session reach 127\.0\.0\.1:\d+, an/,
    )
    await settle()
    t.type('n')
    await t.waitFor(() => model.bodies.length === 4, 20_000)
    const last = JSON.stringify(((model.bodies[3]?.messages ?? []) as unknown[]).at(-1))
    expect(last).toContain('the person did not allow it')
    expect(last).not.toContain('reached')
    expect(permissions().hosts).toEqual([])
  },
)

test.skipIf(!bwrap && !required)(
  "a sandboxed command that writes outside the project fails with the sandbox's error, and no card shows",
  async () => {
    // Outside the project and /tmp, which sandboxed commands may write.
    const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
    const outside = realpathSync(mkdtempSync(join(base, 'stellarator-e2e-outside-')))
    try {
      const target = join(outside, 'escaped.txt')
      const model = await fakeModel([{ tool: 'bash', input: { command: `echo out > ${target}` } }])
      const t = await startReal(model.url)
      await t.waitFor('● wall up')
      await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
      t.type('go\r')
      await t.waitFor('Done.', 20_000)
      expect(existsSync(target)).toBe(false)
      // bubblewrap mounts everything but the project and /tmp read-only, and Seatbelt refuses the write: the
      // shell says so.
      expect(JSON.stringify(model.bodies[1])).toContain(WRITE_REFUSED)
      expect(t.raw()).not.toContain('needs you  ')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  },
)

test.skipIf(!bwrap && !required)(
  "the person's uncommitted work: a sandboxed command cannot change it; person_files shows its card, y lets it through, and /rewind brings the person's lines back",
  async () => {
    // A git project outside the temporary folder: a repo there is not guarded, since commands can write its .git.
    const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
    await rm(project, { recursive: true, force: true })
    project = realpathSync(mkdtempSync(join(base, 'stellarator-e2e-hands-')))
    const file = join(project, 'src', 'a.py')
    const committed = 'def a(value):\n    return value\n'
    const mine = '\ndef mine(value):\n    return 1\n'
    mkdirSync(join(project, 'src'))
    writeFileSync(file, committed)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' })
    git('init', '-q')
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first')
    // The person's own work, not committed.
    writeFileSync(file, committed + mine)
    const model = await fakeModel([
      { tool: 'bash', input: { command: "printf 'x\\n' > src/a.py" } },
      {
        tool: 'bash',
        input: { command: 'git show HEAD:src/a.py > src/a.py', person_files: ['src/a.py'] },
      },
    ])
    const t = await startReal(model.url)
    await t.waitFor('● wall up')
    await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
    t.type('go\r')
    await t.waitFor('needs you  ', 20_000)
    // The first command failed without touching the file, and asked nothing.
    expect(JSON.stringify(model.bodies[1])).toContain(WRITE_REFUSED)
    expect(readFileSync(file, 'utf8')).toBe(committed + mine)
    const card = t.screen().join('\n')
    if (process.env.SHOW) console.log(card)
    expect(card).toMatch(/│ your files {2}Let this command change files that hold your uncommitted/)
    expect(card).toContain('src/a.py: 3 uncommitted lines.')
    expect(card).toContain(' y  once    n  no    tab  no, say instead')
    expect(card).not.toContain('always')
    await settle()
    t.type('y')
    await t.waitFor('Done.', 20_000)
    expect(readFileSync(file, 'utf8')).toBe(committed)
    expect(JSON.stringify(model.bodies[2])).toContain(
      "src/a.py: 3 of the person's lines are gone; a copy was kept first",
    )
    // The turn has ended once its receipt shows: /rewind waits for that.
    await t.waitFor(/ · 2 steps · /)
    t.type('/rewind\r')
    await t.waitFor('move along the line')
    // The first row keeps everything; the turn is the one below it.
    t.type('\x1b[B\r')
    await t.waitFor('Rewound to before: go.')
    await t.waitFor('Restored 1 file: src/a.py.')
    expect(readFileSync(file, 'utf8')).toBe(committed + mine)
  },
)

test.skipIf(!bwrap && !required)(
  'plan mode: a command cannot write the project, edit is not there to call, and leaving plan mode writes again',
  async () => {
    writeFileSync(join(project, 'a.txt'), 'one\n')
    const model = await fakeModel([
      { tool: 'bash', input: { command: 'touch x' } },
      { tool: 'edit', input: { path: 'a.txt', old_string: 'one', new_string: 'two' } },
      { text: 'The plan: change one to two.' },
      { tool: 'bash', input: { command: 'touch x' } },
      { tool: 'edit', input: { path: 'a.txt', old_string: 'one', new_string: 'two' } },
    ])
    const t = await startReal(model.url)
    await t.waitFor('● wall up')
    await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
    t.type('/plan\r')
    await t.waitFor('Plan mode: the agent investigates and proposes')
    await t.waitFor(/◇ plan · writes sealed {3}ask {3}haiku-5\.5/)
    t.type('plan it\r')
    await t.waitFor('The plan: change one to two.', 20_000)
    const tools = (n: number) =>
      ((model.bodies[n]?.tools ?? []) as { name: string }[]).map((tool) => tool.name)
    expect(tools(0)).not.toContain('edit')
    expect(tools(0)).not.toContain('write')
    expect(tools(0)).toContain('bash')
    // The command ran in the sandbox and failed read-only, asking nothing; the edit was refused.
    expect(JSON.stringify(model.bodies[1])).toContain(WRITE_REFUSED)
    expect(existsSync(join(project, 'x'))).toBe(false)
    expect(JSON.stringify(model.bodies[2])).toMatch(/There is no tool named \\+"edit/)
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('one\n')
    expect(t.screen().join('\n')).not.toContain('needs you  ')
    // The turn has ended once its receipt shows; /plan before that counts from the next turn.
    await t.waitFor(/ · 2 steps · /)
    t.type('/plan\r')
    await t.waitFor('Plan mode off: the agent may change files again.')
    t.type('do it\r')
    await t.waitFor(() => readFileSync(join(project, 'a.txt'), 'utf8') === 'two\n', 20_000)
    expect(existsSync(join(project, 'x'))).toBe(true)
    expect(tools(3)).toContain('edit')
    await t.waitFor('Done.', 20_000)
  },
)

/**
 * A fake Polytrope with one agent, scout: each message starts a run whose stream closes on a send
 * card; a decided card's run goes on to its end. Every decision is recorded.
 */
async function fakePolytrope() {
  const decided: string[] = []
  const isDecided = (id: string) => decided.some((d) => d.startsWith(`${id} `))
  let runs = 0
  const card = (n: number) => ({
    approvalId: `ap${n}`,
    name: 'gmail_send_email',
    category: 'send',
    summary: `Email ${n} to bob@example.com`,
    expiresAt: '2030-01-01T00:00:00.000Z',
  })
  const sse = (events: [number, string, unknown][]) =>
    events
      .map(([seq, type, p]) => `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(p)}\n\n`)
      .join('')
  const server = createServer((request, response) => {
    let data = ''
    request.on('data', (chunk) => {
      data += chunk
    })
    request.on('end', () => {
      const url = request.url ?? ''
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      if (url === '/v1/agents') return json(200, [{ id: 'ag1', name: 'scout', state: 'idle' }])
      if (url === '/v1/agents/ag1/messages') return json(201, { run: { id: `r${++runs}` } })
      const events = /^\/v1\/runs\/r(\d)\/events\?after=(\d+)$/.exec(url)
      if (events) {
        const n = Number(events[1])
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        if (Number(events[2]) === 0)
          return response.end(
            sse([
              [1, 'run.started', {}],
              [2, 'text.delta', { delta: `Reply ${n} from scout.` }],
              [3, 'approval.requested', card(n)],
            ]),
          )
        return response.end(
          isDecided(`ap${n}`)
            ? sse([
                [4, 'approval.decided', { approvalId: `ap${n}` }],
                [5, 'run.finished', {}],
              ])
            : '',
        )
      }
      if (url === '/v1/approvals') {
        const pending = [1, 2]
          .filter((n) => n <= runs && !isDecided(`ap${n}`))
          .map((n) => card(n))
          .map((c) => ({ id: c.approvalId, toolName: c.name, ...c }))
        return json(200, { pending, decided: [] })
      }
      const decide = /^\/v1\/approvals\/(ap\d)$/.exec(url)
      if (decide && request.method === 'POST') {
        decided.push(`${decide[1]} ${(JSON.parse(data) as { decision: string }).decision}`)
        return json(200, {})
      }
      if (/^\/v1\/runs\/r\d$/.test(url))
        return json(200, {
          id: 'r1',
          model: 'x/model-a',
          modelUsed: 'x/model-a',
          startedAt: null,
          finishedAt: null,
          stepCount: 1,
          costUsd: 0.001,
          usage: null,
        })
      json(404, { error: { code: 'not_found', message: 'Nothing here.' } })
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  servers.push(server)
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, decided }
}

test('@scout message: the reply streams, its card offers y or n, y at once does nothing, y later approves, esc decides nothing', async () => {
  const model = await fakeModel([])
  const polytrope = await fakePolytrope()
  await credentialStore({ env: { STELLARATOR_KEYCHAIN: 'off' }, home }).save(polytrope.url, {
    token: 'pt-e2e-token-0123456789',
    deviceId: 'dev-1',
    deviceName: 'e2e',
  })
  const t = await startReal(model.url, {
    STELLARATOR_KEYCHAIN: 'off',
    STELLARATOR_POLYTROPE_URL: polytrope.url,
  })
  await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
  t.type('@scout check the overnight run\r')
  await t.waitFor('Reply 1 from scout.')
  await t.waitFor('needs you  ')
  const card = t.screen().join('\n')
  expect(card).toContain('Email 1 to bob@example.com')
  expect(card).toContain(' y  approve    n  deny    esc  stop following')
  expect(card).not.toContain('always')
  // Typed at once, the key was meant for what came before: it answers nothing.
  t.type('y')
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(polytrope.decided).toEqual([])
  expect(t.screen().join('\n')).toContain('needs you  ')
  await settle()
  t.type('y')
  await t.waitFor(() => polytrope.decided.includes('ap1 approve'))
  await t.waitFor(/scout · /)
  t.type('@scout once more\r')
  await t.waitFor('Reply 2 from scout.')
  await t.waitFor('needs you  ')
  await settle()
  t.type('\x1b')
  await t.waitFor('Stopped following scout.')
  expect(polytrope.decided).toEqual(['ap1 approve'])
  // Nothing went to the model.
  expect(model.bodies).toEqual([])
})

test('a new folder asks whether it is trusted, and enter on Yes is remembered', async () => {
  writeFileSync(join(project, 'AGENTS.md'), 'Rule from the folder.')
  const model = await fakeModel([{ text: 'Hello.' }])
  const t = await startReal(model.url, {}, { trusted: false })
  await t.waitFor('Do you trust this folder?')
  await t.waitFor(
    'Stellarator reads AGENTS.md and the files here, and the agent acts on what they say.',
  )
  await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
  await settle()
  t.type('\r')
  await vi.waitFor(async () => expect((await openPermissions(home, project)).trusted).toBe(true))
  t.type('hi\r')
  await t.waitFor('Hello.', 20_000)
  expect(JSON.stringify(model.bodies[0])).toContain('Rule from the folder.')
})
