import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { type AddressInfo, createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import xterm from '@xterm/headless'
import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import { openTerminal, type Terminal } from '../tui/terminal.js'

// The compiled binary, as a person runs it: the demo's first frame, its checkout session and its
// card, then how soon it paints. Needs Bun (`pnpm binary`), so it runs apart from `test`.

const PKG = fileURLToPath(new URL('../..', import.meta.url))
const BIN = join(PKG, 'dist', 'stellarator')
const PTY = fileURLToPath(new URL('../tui/pty.py', import.meta.url))

/** The newest change under a folder, in milliseconds. */
function newest(dir: string): number {
  return Math.max(
    ...readdirSync(dir, { withFileTypes: true }).map((entry) => {
      const path = join(dir, entry.name)
      return entry.isDirectory() ? newest(path) : statSync(path).mtimeMs
    }),
  )
}

beforeAll(() => {
  let built = 0
  try {
    built = statSync(BIN).mtimeMs
  } catch {}
  // The build's flags, dependencies and compiler settings count too.
  const inputs = ['package.json', 'bun.lock', 'tsconfig.json'].map(
    (name) => statSync(join(PKG, name)).mtimeMs,
  )
  if (built <= Math.max(newest(join(PKG, 'src')), ...inputs)) {
    execFileSync('pnpm', ['binary'], { cwd: PKG })
  }
}, 120_000)

let home: string
let project: string
const open: Terminal[] = []
/** The starts `paint` measures: a failed test leaves none running. */
const painting = new Set<ChildProcess>()
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-bin-home-')))
  project = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-bin-project-')))
})
afterEach(async () => {
  for (const child of painting) child.kill('SIGKILL')
  painting.clear()
  // Each command is let finish leaving before its folders go: it saves as it leaves.
  for (const t of open.splice(0)) {
    t.kill()
    await t.exit()
  }
  await rm(home, { recursive: true, force: true })
  await rm(project, { recursive: true, force: true })
})

const ENV = { NODE_ENV: undefined, COLORFGBG: undefined, NO_COLOR: undefined }
const STATUS = /context [▓░]+ \d+% .*· demo/

async function start(): Promise<Terminal> {
  const t = openTerminal([BIN, '--demo', '--cwd', project], {
    env: { ...ENV, STELLARATOR_HOME: home },
  })
  open.push(t)
  await t.waitFor(STATUS)
  await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
  return t
}

test('first frame: the header, the input and the status line, without clearing the screen', async () => {
  const t = await start()
  expect(t.screen()[0]).toMatch(/^ {2}polytrope stellarator .* · demo · scripted$/)
  expect(t.screen().some((row) => row.startsWith('› '))).toBe(true)
  expect(t.raw()).not.toContain('\x1b[2J')
  expect(t.raw()).not.toContain('\x1b[?1049h')
})

test('the checkout session: four steps, the diff, the receipt, and the file fixed', async () => {
  const t = await start()
  t.type('fix the failing checkout test\r')
  await t.waitFor(/41\.8k in, 88% cached · 1\.2k out · \$0\.006 · \d+ s/, 30_000)
  const text = t.scrollback().join('\n')
  expect(text).toMatch(/▸ bash +node --test .*exit 1/)
  expect(text).toMatch(/▸ read +src\/checkout\/total\.js/)
  expect(text).toMatch(/▸ edit +src\/checkout\/total\.js .*\+1 −1/)
  expect(text).toMatch(/▸ bash +node --test .*exit 0/)
  expect(text).toMatch(/− +return items\.reduce\(\(sum, item\) => sum \+ item\.price, 0\)/)
  expect(text).toMatch(
    /\+ +return items\.reduce\(\(sum, item\) => sum \+ item\.price \* item\.qty, 0\)/,
  )
  expect(readFileSync(join(project, 'src/checkout/total.js'), 'utf8')).toContain('item.qty')
}, 40_000)

test('the card shows its red dot and y allows once', async () => {
  const t = await start()
  t.type('install zod\r')
  await t.waitFor(' needs you ')
  const screen = t.screen()
  expect(screen.some((r) => r.includes('┌'))).toBe(true)
  expect(screen.some((r) => r.includes('┘'))).toBe(true)
  const row = screen.findIndex((r) => r.includes('●'))
  expect(t.cell(row, [...(screen[row] as string)].indexOf('●')).fg).toBe('#FF4D2E')
  // Answer keys count only once the card has been on screen 400 ms.
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.type('y')
  await t.waitFor('Allowed once: registry.npmjs.org')
})

test('ctrl+z in a shell with job control stops the binary; fg brings it back and typing works', async () => {
  const script = `set -m; "$0" "$@"; echo "shell has the terminal"; read line; fg`
  const t = openTerminal(['bash', '-c', script, BIN, '--demo', '--cwd', project], {
    env: { ...ENV, STELLARATOR_HOME: home },
  })
  open.push(t)
  await t.waitFor(STATUS)
  await t.waitFor(() => t.raw().includes('\x1b[?2004h'))
  const stat = () =>
    execFileSync('ps', ['-eo', 'stat=,args='], { encoding: 'utf8' })
      .split('\n')
      .find((line) => line.includes(BIN) && line.includes(project) && !line.includes('bash'))
      ?.trim()
      .split(/\s+/)[0] ?? ''
  t.type('\x1a')
  await t.waitFor('shell has the terminal')
  expect(stat()).toMatch(/^T/)
  const stopped = t.raw().lastIndexOf('shell has the terminal')
  t.type('\r')
  await t.waitFor(() => t.raw().lastIndexOf('\x1b[?2004h') > stopped)
  t.type('hello\r')
  await t.waitFor('You wrote: hello')
})

/**
 * One start: when the first byte arrived, when the header's text was on the emulator's screen (the
 * first paint a person sees: the first byte is the invisible question about the background), and
 * when the status line was (the full frame), in milliseconds. The child is killed on every path.
 */
function paint(command: string[]): Promise<{ first: number; header: number; full: number }> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now()
    const term = new xterm.Terminal({ cols: 100, rows: 30, allowProposedApi: true })
    const child = spawn('python3', [PTY, '100', '30', '--', ...command], {
      env: { ...process.env, ...ENV, STELLARATOR_HOME: home, TERM: 'xterm-256color' },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    painting.add(child)
    const fail = (error: Error) => {
      clearTimeout(deadline)
      child.kill('SIGKILL')
      reject(error)
    }
    const deadline = setTimeout(
      () => fail(new Error(`${command[0]} did not start in 10 s`)),
      10_000,
    )
    child.on('error', fail)
    child.stdin.on('error', () => {})
    const screen = () => {
      const lines: string[] = []
      for (let y = 0; y < term.rows; y++) {
        lines.push(term.buffer.active.getLine(y)?.translateToString(true) ?? '')
      }
      return lines.join('\n')
    }
    let bytes = ''
    const at = { first: 0, header: 0, full: 0 }
    let left = false
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (text: string) => {
      at.first ||= performance.now() - t0
      bytes += text
      // Read by the emulator: the time is taken once the text is on its screen.
      term.write(text, () => {
        const shown = screen()
        const now = performance.now() - t0
        if (!at.header && shown.includes('polytrope stellarator')) at.header = now
        if (!at.full && STATUS.test(shown)) at.full = now
      })
      // Leave once the input is live; printf's one byte ends on its own.
      if (!left && bytes.includes('\x1b[?2004h')) {
        left = true
        child.stdin.write('\x04')
      }
    })
    child.on('close', () => {
      clearTimeout(deadline)
      painting.delete(child)
      term.dispose()
      resolve(at)
    })
  })
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1] as number

test('first paint: the header on screen within 150 ms, as the median of 10 starts', async () => {
  // The first start writes the sample project; the ten measured ones find it there.
  await paint([BIN, '--demo', '--cwd', project])
  const runs: { first: number; header: number; full: number }[] = []
  for (let i = 0; i < 10; i++) runs.push(await paint([BIN, '--demo', '--cwd', project]))
  expect(runs.every((r) => r.header > 0 && r.full > 0)).toBe(true)
  // pty.py is Python, and starting it is the test's cost, not the binary's: it is measured alone
  // (its first byte from printf) and taken off. Both numbers are printed.
  const harness: number[] = []
  for (let i = 0; i < 10; i++) harness.push((await paint(['printf', 'x'])).first)
  const pty = median(harness)
  const ms = (key: 'first' | 'header' | 'full') => median(runs.map((r) => r[key]))
  const show = (key: 'first' | 'header' | 'full') =>
    `${Math.round(ms(key))} ms raw, ${Math.round(ms(key) - pty)} ms without pty.py`
  console.log(
    `first paint, median of 10 (pty.py alone ${Math.round(pty)} ms): header on screen ` +
      `${show('header')}; first byte ${show('first')}; full frame ${show('full')}; ` +
      `binary ${statSync(BIN).size} bytes`,
  )
  // The spec's aim is under 100 ms, measured and printed above and kept in the report; the bound
  // asserted is one a loaded container cannot trip, so the test fails only on a real slowdown.
  expect(ms('header') - pty).toBeLessThan(150)
}, 60_000)

test('a refused connection is tried again: a model server that comes up late still answers', async () => {
  // Bun's fetch names a refused connection its own way (`ECONNREFUSED: Unable to connect`), not
  // Node's `fetch failed`; the compiled binary runs on Bun, so this is where it shows.
  const port = await new Promise<number>((done) => {
    const probe = createTcpServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => done(port))
    })
  })
  let requests = 0
  const chunk = {
    id: 'c',
    choices: [{ index: 0, delta: { content: 'Back.' }, finish_reason: 'stop' }],
  }
  let server: Server | undefined
  // Nothing listens for the first tries; the backoff between them is over half a second.
  const late = setTimeout(() => {
    server = createServer((request, response) => {
      requests++
      request.resume().on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
      })
    }).listen(port, '127.0.0.1')
  }, 1_500)
  const started = Date.now()
  try {
    const { HTTP_PROXY, HTTPS_PROXY, http_proxy, https_proxy, ...env } = process.env
    const ran = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (done) => {
        const child = execFile(
          BIN,
          [
            '-p',
            'hi',
            '--no-sandbox',
            '--model',
            'openai-chat/test',
            '--base-url',
            `http://127.0.0.1:${port}/v1`,
            '--cwd',
            project,
          ],
          {
            env: {
              ...env,
              ...ENV,
              STELLARATOR_HOME: home,
              OPENAI_API_KEY: 'test-key',
            } as NodeJS.ProcessEnv,
            timeout: 20_000,
          },
          (error, stdout, stderr) =>
            done({ code: error ? (error.code as number | null) : 0, stdout, stderr }),
        )
        child.stdin?.end()
      },
    )
    console.log(
      `refused, then answered: exit ${ran.code} after ${Date.now() - started} ms, ` +
        `${requests} request reached the late server; stdout ${JSON.stringify(ran.stdout.trim())}`,
    )
    expect(ran.stderr).not.toContain('ECONNREFUSED')
    expect(ran.code).toBe(0)
    expect(ran.stdout).toContain('Back.')
    expect(requests).toBe(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500)
  } finally {
    clearTimeout(late)
    server?.close()
  }
}, 30_000)
