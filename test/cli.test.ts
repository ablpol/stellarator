import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import type { TurnResult } from '../src/run.js'
import { messageStream } from './fake-anthropic.js'

// The built command as a child process, against a small fake of Anthropic's Messages API. Every
// run passes --base-url to it: no request ever leaves the machine.

const PKG = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(PKG, 'dist', 'cli.js')
const KEY = 'sk-ant-fake-0123456789-never-leaks'

type Json = Record<string, unknown>

let server: Server
let baseUrl: string
/** A stream to send back, or an error answer of that status and JSON body. */
type Answer = string | { status: number; json: Json }
let answer: (body: Json) => Answer | Promise<Answer>
let onRequest: () => void
const seen: { key: string | undefined; body: Json }[] = []

beforeAll(async () => {
  // The tests run what `build` makes, with the package's own TypeScript wherever it is installed.
  const tsc = createRequire(join(PKG, 'package.json')).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '-p', PKG])
  server = createServer((request, response) => {
    let data = ''
    request.on('data', (chunk) => {
      data += chunk
    })
    request.on('end', () => {
      onRequest()
      const body = JSON.parse(data) as Json
      const key =
        request.headers['x-api-key'] ?? request.headers.authorization?.replace(/^Bearer /, '')
      seen.push({ key: key as string | undefined, body })
      void Promise.resolve(answer(body)).then((text) => {
        if (typeof text !== 'string') {
          response.writeHead(text.status, { 'content-type': 'application/json' })
          response.end(JSON.stringify(text.json))
          return
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(text)
      })
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)
afterAll(() => {
  server.close()
})

let home: string
let work: string
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-cli-home-')))
  work = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-cli-work-')))
  seen.length = 0
  answer = () => messageStream({ text: 'All done.' })
  onRequest = () => {}
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

interface Ran {
  code: number | null
  stdout: string
  stderr: string
}

/**
 * Starts the command with the fake key and home; the container's own Anthropic address unset, and no
 * keychain, so a sign-in kept in a developer's own keychain cannot change the model or the result.
 */
function start(args: string[], o: { env?: Json; stdin?: string } = {}) {
  const { ANTHROPIC_BASE_URL: _unused, ...rest } = process.env
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: work,
    env: {
      ...rest,
      ANTHROPIC_API_KEY: KEY,
      STELLARATOR_HOME: home,
      STELLARATOR_KEYCHAIN: 'off',
      ...o.env,
    } as NodeJS.ProcessEnv,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  child.stdin.end(o.stdin ?? '')
  const ran = new Promise<Ran>((done) =>
    child.on('close', (code) => done({ code, stdout, stderr })),
  )
  return { pid: child.pid ?? 0, ran }
}
const run = (args: string[], o: { env?: Json; stdin?: string } = {}) => start(args, o).ran

const ARGS = ['--no-sandbox', '--model', 'anthropic/claude-haiku-5-5']

test('without --no-sandbox a turn runs with the sandbox on', async (context) => {
  answer = (body) =>
    (body.messages as unknown[]).length === 1
      ? messageStream({ tool: 'bash', input: { command: 'echo inside' } })
      : messageStream({ text: 'Ran it.' })
  const ran = await run([
    '-p',
    'hi',
    '--model',
    'anthropic/claude-haiku-5-5',
    '--base-url',
    baseUrl,
  ])
  if (ran.stderr.includes('The sandbox cannot run here')) {
    const why = 'SKIPPING the sandboxed command test: the sandbox cannot run here'
    if (process.env.STELLARATOR_REQUIRE_SANDBOX === '1') throw new Error(why)
    console.warn(why)
    context.skip()
  }
  expect(ran.code).toBe(0)
  expect(ran.stdout).toContain('Ran it.')
  expect(JSON.stringify(seen[0]?.body.tools)).toContain('Commands run in a sandbox.')
  expect(JSON.stringify(seen[1]?.body.messages)).toContain('inside')
})

test('--allow takes only the kinds a headless run may allow', async () => {
  const ran = await run([
    ...ARGS,
    '--base-url',
    baseUrl,
    '-p',
    'hi',
    '--allow',
    'network_host,bogus',
  ])
  expect(ran.code).toBe(1)
  expect(ran.stderr.trim().split('\n')).toHaveLength(1)
  expect(ran.stderr).toContain(
    '--allow takes write_outside, network_host, unsandboxed, read_secret or person_files, not "bogus".',
  )
  expect(seen).toHaveLength(0)
})

test('without a prompt the interface opens with the sandbox on, and refuses -p-only flags', async () => {
  const timed = await run([...ARGS, '--base-url', baseUrl, '--time', '10m'])
  expect(timed.code).toBe(1)
  expect(timed.stderr.trim()).toBe('--time is for -p; in the interface, esc stops the agent.')
  const allowed = await run(['--base-url', baseUrl, '--allow', 'write_outside'])
  expect(allowed.code).toBe(1)
  expect(allowed.stderr.trim()).toBe('--allow is for -p, where no one is there to ask.')
  expect(seen).toHaveLength(0)
  // Nothing was left behind for --continue to find.
  expect(readdirSync(home)).toHaveLength(0)
  const bare = await run(
    ['--model', 'anthropic/claude-haiku-5-5', '--base-url', baseUrl, '--plain'],
    {
      stdin: 'hello\n',
    },
  )
  expect(bare.code).toBe(0)
  expect(bare.stdout).toContain('All done.')
  // The sandbox was opened for the session: its folder for running commands is there.
  expect(readdirSync(home)).toContain('run')
})

test('--plain: a line on stdin gets the reply and the receipt, and the end of input leaves', async () => {
  const ran = await run([...ARGS, '--base-url', baseUrl, '--plain'], { stdin: 'hello\n' })
  expect(ran.code).toBe(0)
  expect(ran.stdout).toContain('All done.')
  expect(ran.stdout).toMatch(
    /haiku-5\.5 · 0 steps · .* in, \d+% cached · .* out · <?\$[\d.]+ · \d+ s/,
  )
  expect(ran.stdout).toMatch(/Resume with: stellarator --resume \S+\n$/)
  expect(ran.stdout).not.toContain('\x1b')
  expect(seen).toHaveLength(1)
  expect(JSON.stringify(seen[0]?.body)).toContain('hello')
})

test('the interface opens without a key and says what to set when a message is sent', async () => {
  const ran = await run([...ARGS, '--base-url', baseUrl, '--plain'], {
    stdin: 'hello\n',
    env: { ANTHROPIC_API_KEY: '' },
  })
  expect(ran.code).toBe(0)
  expect(ran.stdout).toContain(
    'Needs you: ANTHROPIC_API_KEY is not set. /login signs in to Polytrope instead, or set the key and start again.',
  )
  expect(seen).toHaveLength(0)
})

test('`resume <id>` goes on with that session; a second process on it is refused naming the first', async () => {
  const first = await run([...ARGS, '--base-url', baseUrl, '--plain'], { stdin: 'hello\n' })
  const id = /--resume (\S+)/.exec(first.stdout)?.[1] as string
  const again = await run(['resume', id, ...ARGS, '--base-url', baseUrl, '--plain'], {
    stdin: '',
  })
  expect(again.code).toBe(0)
  expect(again.stdout).toContain('Earlier in this session')
  expect(again.stdout).toContain('All done.')
  // Held by a live process (this test's own), the session is not opened a second time.
  const lock = join(home, 'sessions')
  const project = readdirSync(lock)[0] as string
  await writeFile(join(lock, project, `${id}.lock`), String(process.pid))
  const locked = await run(['resume', id, ...ARGS, '--base-url', baseUrl, '--plain'])
  expect(locked.code).toBe(1)
  expect(locked.stderr).toContain(String(process.pid))
  expect(locked.stderr.trim().split('\n')).toHaveLength(1)
})

test('--demo needs neither --no-sandbox nor a key, and leaves nothing in STELLARATOR_HOME', async () => {
  const ran = await run(['--demo', '--plain'], {
    env: { ANTHROPIC_API_KEY: '' },
    stdin: 'hello\n',
  })
  expect(ran.code).toBe(0)
  // Its folder goes when it leaves, so there is nothing to resume and no line saying how.
  expect(ran.stdout).not.toContain('Resume with')
  expect(readdirSync(home)).toEqual([])
})

test('--allow with --no-sandbox is refused: it would have no effect', async () => {
  const ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'hi', '--allow', 'write_outside'])
  expect(ran.code).toBe(1)
  expect(ran.stderr.trim()).toBe('--allow has no effect with --no-sandbox; drop one.')
  expect(seen).toHaveLength(0)
})

test('where no sandbox can run, the command says so and a headless command is refused', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'stellarator-cli-path-'))
  answer = (body) =>
    (body.messages as unknown[]).length === 1
      ? messageStream({ tool: 'bash', input: { command: 'echo outside > out.txt' } })
      : messageStream({ text: 'Refused.' })
  try {
    const ran = await run(
      ['-p', 'hi', '--model', 'anthropic/claude-haiku-5-5', '--base-url', baseUrl],
      {
        env: { PATH: empty },
      },
    )
    expect(ran.code).toBe(0)
    expect(ran.stderr).toMatch(
      /^The sandbox cannot run here: .+\. Every command asks first; with -p it is refused unless --allow unsandboxed\.$/m,
    )
    expect(JSON.stringify(seen[1]?.body.messages)).toContain(
      'The person did not allow this command to run outside the sandbox.',
    )
    expect(readdirSync(work)).not.toContain('out.txt')
  } finally {
    await rm(empty, { recursive: true, force: true })
  }
})

test('`resume -p` without an id is refused, pointing to --continue or resume <id>', async () => {
  const ran = await run(['resume', '-p', 'hi', ...ARGS, '--base-url', baseUrl])
  expect(ran.code).toBe(1)
  expect(ran.stderr.trim()).toBe(
    'resume with -p needs a session: stellarator resume <id> -p, or --continue for the last one.',
  )
  expect(seen).toHaveLength(0)
})

test('a missing key is one line naming the variable and how to sign in instead, and exit 1', async () => {
  const ran = await run(['-p', 'hi', ...ARGS, '--base-url', baseUrl], {
    env: { ANTHROPIC_API_KEY: '' },
  })
  expect(ran.code).toBe(1)
  expect(ran.stderr.trim().split('\n')).toHaveLength(1)
  expect(ran.stderr).toContain('ANTHROPIC_API_KEY')
  expect(ran.stderr).toContain('stellarator login')
  // A sign-in alone never changes a model given by name: the line says which to run, without
  // the address the gateway does not take.
  expect(ran.stderr).toBe(
    'ANTHROPIC_API_KEY is not set. Set it, or sign in with stellarator login and run with --model polytrope/anthropic/claude-haiku-5.5 and no --base-url.\n',
  )
  expect(seen).toHaveLength(0)
})

test('`stellarator doctor` prints one line per check, and never a key', async () => {
  const ran = await run(['doctor', '--model', 'openai-chat/local'], {
    env: { OPENAI_API_KEY: KEY, STELLARATOR_SESSION: undefined },
  })
  // A missing address is a warning, not a failure; only a sandbox that cannot run fails here.
  expect(ran.code).toBe(ran.stdout.includes('▲ Sandbox unavailable') ? 1 : 0)
  const lines = ran.stdout.trimEnd().split('\n')
  expect(lines[0]).toMatch(/^✓ stellarator \d+\.\d+\.\d+ · (node|bun) /)
  expect(lines.every((l) => /^[✓▲] /.test(l))).toBe(true)
  expect(ran.stdout).toMatch(/^[✓▲] Sandbox /m)
  expect(ran.stdout).toContain('✓ openai-chat/local: OPENAI_API_KEY is set')
  expect(ran.stdout).toContain(
    '▲ openai-chat has no address · fix: start with --base-url <address>',
  )
  expect(ran.stdout).toMatch(/^[✓▲] Polytrope: /m)
  expect(ran.stdout).toMatch(/^[✓▲] git/m)
  expect(ran.stdout + ran.stderr).not.toContain(KEY)
  // Nothing of the session is left: the doctor opens none.
  expect(readdirSync(home)).not.toContain('sessions')
})

test("`stellarator doctor` masks a key in use wherever a line holds it, an address's path too", async () => {
  const ran = await run(['doctor', '--model', 'anthropic/claude-haiku-5-5'], {
    env: {
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_BASE_URL: `https://proxy.example/${KEY}/v1?key=${KEY}`,
      STELLARATOR_SESSION: undefined,
    },
  })
  expect(ran.stdout).toContain(
    '✓ Address: https://proxy.example/****/v1 (query left out) (ANTHROPIC_BASE_URL)',
  )
  expect(ran.stdout + ran.stderr).not.toContain(KEY)
})

test('`stellarator doctor` exits 1 when the chosen model has no key or sign-in, so a script can tell', async () => {
  const ran = await run(['doctor', '--model', 'anthropic/claude-haiku-5-5'], {
    env: { ANTHROPIC_API_KEY: '', STELLARATOR_SESSION: undefined },
  })
  expect(ran.stdout).toContain(
    '▲ anthropic/claude-haiku-5-5: ANTHROPIC_API_KEY is not set · fix: set ANTHROPIC_API_KEY, or sign in with stellarator login to use polytrope/anthropic/claude-haiku-5.5',
  )
  expect(ran.code).toBe(1)
})

test('--version prints the package version', async () => {
  const ran = await run(['--version'])
  const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')) as { version: string }
  expect(ran.code).toBe(0)
  expect(ran.stdout.trim()).toBe(pkg.version)
})

test('json output is one object holding every TurnResult field; the prompt read from stdin', async () => {
  const ran = await run([...ARGS, '--base-url', baseUrl, '-p', '-', '--output-format', 'json'], {
    stdin: 'say hello',
  })
  expect(ran.stderr).toBe('')
  expect(ran.code).toBe(0)
  const result = JSON.parse(ran.stdout) as TurnResult
  for (const field of [
    'status',
    'reason',
    'text',
    'steps',
    'usage',
    'costUsd',
    'durationMs',
    'sessionId',
  ])
    expect(result).toHaveProperty(field)
  expect(result).toMatchObject({ status: 'done', reason: 'reply', text: 'All done.', steps: 0 })
  expect(result.usage).toEqual({ inputTokens: 1000, cachedTokens: 800, outputTokens: 30 })
  expect(result.costUsd).toBeGreaterThan(0)
  expect(JSON.stringify(seen[0]?.body.messages)).toContain('say hello')
  expect(seen[0]?.key).toBe(KEY)
})

// It reads the command's argv from /proc, which only Linux has.
test.runIf(process.platform === 'linux')(
  'a prompt file stays out of argv, and the key is in no output and no session file',
  async () => {
    const prompt = 'unique-task-words-zebra-quartz'
    await writeFile(join(work, '.prompt'), prompt)
    let argv = ''
    let pid = 0
    onRequest = () => {
      // The first request comes while the command runs.
      if (argv) return
      argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    }
    answer = (body) =>
      (body.messages as unknown[]).length === 1
        ? messageStream({ tool: 'bash', input: { command: 'env; echo made > made.txt' } })
        : messageStream({ text: 'Made it.' })
    const child = start([...ARGS, '--base-url', baseUrl, '--prompt-file', join(work, '.prompt')])
    pid = child.pid
    const ran = await child.ran

    expect(ran.code).toBe(0)
    expect(argv).toContain('--prompt-file')
    expect(argv).not.toContain(prompt)
    expect(JSON.stringify(seen[0]?.body.messages)).toContain(prompt)
    expect(await readFile(join(work, 'made.txt'), 'utf8')).toBe('made\n')
    // Text mode: the reply on stdout, the receipt on stderr.
    expect(ran.stdout).toContain('Made it.')
    expect(ran.stderr).toMatch(
      /^haiku-5\.5 · 1 step · 2\.0k in, 80% cached · 60 out · <\$0\.001 · /m,
    )
    expect(`${ran.stdout}${ran.stderr}`).not.toContain(KEY)
    const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((e) =>
      e.isFile(),
    )
    expect(files.length).toBeGreaterThan(2)
    for (const file of files)
      expect(readFileSync(join(file.parentPath, file.name), 'utf8')).not.toContain(KEY)
  },
)

test('a limit that stops the run exits 2', async () => {
  await writeFile(join(work, 'x.txt'), 'x\n')
  answer = (body) =>
    body.tool_choice
      ? messageStream({ text: 'Out of steps.' })
      : messageStream({ tool: 'read', input: { path: 'x.txt' } })
  const ran = await run([
    ...ARGS,
    '--base-url',
    baseUrl,
    '-p',
    'go',
    '--max-steps',
    '1',
    '--output-format',
    'json',
  ])
  expect(ran.code).toBe(2)
  expect(JSON.parse(ran.stdout)).toMatchObject({ status: 'done', reason: 'max_steps' })
})

test('without --base-url the anthropic provider takes ANTHROPIC_BASE_URL from the environment', async () => {
  const ran = await run([...ARGS, '-p', 'hi', '--output-format', 'json'], {
    env: { ANTHROPIC_BASE_URL: baseUrl },
  })
  expect(ran.code).toBe(0)
  expect(seen).toHaveLength(1)
})

test.each([
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const)(
  '%s during a long command ends it, prints the receipt and exits %i',
  async (signal, code) => {
    answer = () => messageStream({ tool: 'bash', input: { command: 'sleep 60', wait_sec: 120 } })
    const child = start([...ARGS, '--base-url', baseUrl, '-p', 'wait'])
    expect(child.pid).toBeGreaterThan(0)
    onRequest = () => {
      setTimeout(() => process.kill(child.pid, signal), 800)
    }
    const started = Date.now()
    const ran = await child.ran
    expect(ran.code).toBe(code)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(ran.stderr).toContain('Interrupted.')
    expect(ran.stderr).toMatch(/^haiku-5\.5 · 1 step · .* · <\$0\.001 · \d+ s$/m)
    const state = readdirSync(home, { recursive: true }).find((name) =>
      String(name).endsWith('state.json'),
    )
    const pid = Number(/pid (\d+)/.exec(readFileSync(join(home, String(state)), 'utf8'))?.[1])
    expect(pid).toBeGreaterThan(0)
    expect(() => process.kill(-pid, 0)).toThrow()
  },
)

/** The groups the command named on stderr as left running, by pid. */
const leftPids = (stderr: string) =>
  [...stderr.matchAll(/^Job \d+ is still running \(pid (\d+)\): .*kill -- -\d+/gm)].map((m) =>
    Number(m[1]),
  )
const alive = (pid: number) => {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}
const endGroup = (pid: number) => {
  if (pid > 0) process.kill(-pid, 'SIGKILL')
}

test('--budget is refused before any request when the price cannot be known', async () => {
  for (const args of [
    ['--model', 'openai-chat/some-model', '--base-url', baseUrl],
    ['--model', 'anthropic/claude-unpriced-9', '--base-url', baseUrl],
  ]) {
    const ran = await run(['--no-sandbox', '-p', 'hi', '--budget', '1', ...args], {
      env: { OPENAI_API_KEY: KEY },
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr.trim().split('\n')).toHaveLength(1)
    expect(ran.stderr).toContain(args[1]?.split('/')[1])
    expect(ran.stderr).toContain('--time or --max-steps')
  }
  expect(seen).toHaveLength(0)
})

test('a budget a priced model spends stops with max_usd and exit 2', async () => {
  await writeFile(join(work, 'x.txt'), 'x\n')
  answer = (body) =>
    body.tool_choice
      ? messageStream({ text: 'Out of money.' })
      : messageStream({ tool: 'read', input: { path: 'x.txt' } })
  const ran = await run([
    ...ARGS,
    '--base-url',
    baseUrl,
    '-p',
    'go',
    '--budget',
    '0.00001',
    '--output-format',
    'json',
  ])
  expect(ran.code).toBe(2)
  expect(JSON.parse(ran.stdout)).toMatchObject({ status: 'done', reason: 'max_usd' })
})

test('a job left running after a reply lives on and is named on stderr', async () => {
  answer = (body) =>
    (body.messages as unknown[]).length === 1
      ? messageStream({ tool: 'bash', input: { command: 'sleep 60', wait_sec: 1 } })
      : messageStream({ text: 'The sleeper runs.' })
  const ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'go', '--output-format', 'json'])
  const [pid = 0] = leftPids(ran.stderr)
  try {
    expect(ran.code).toBe(0)
    expect(ran.stderr).toMatch(
      /^Job 1 is still running \(pid \d+\): sleep 60\. Its output goes on into \/\S+\/shell\/job-1\.log\. Stop it with: kill -- -\d+$/m,
    )
    expect(alive(pid)).toBe(true)
  } finally {
    endGroup(pid)
  }
})

test('a job left running is named on stderr with its control characters made inert', async () => {
  answer = (body) =>
    (body.messages as unknown[]).length === 1
      ? messageStream({
          tool: 'bash',
          input: { command: 'sleep 60 # \x1b]0;owned\x07', wait_sec: 1 },
        })
      : messageStream({ text: 'The sleeper runs.' })
  const ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'go'])
  const [pid = 0] = leftPids(ran.stderr)
  try {
    expect(ran.stderr).toMatch(
      /^Job 1 is still running \(pid \d+\): sleep 60 # \^\[\]0;owned\^G\. /m,
    )
    expect(ran.stderr).not.toContain('\x1b')
  } finally {
    endGroup(pid)
  }
})

test('a step limit ends the jobs', async () => {
  answer = (body) =>
    body.tool_choice
      ? messageStream({ text: 'Out of steps.' })
      : messageStream({ tool: 'bash', input: { command: 'sleep 60', wait_sec: 1 } })
  const ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'go', '--max-steps', '1'])
  expect(ran.code).toBe(2)
  expect(leftPids(ran.stderr)).toEqual([])
  const state = readdirSync(home, { recursive: true }).find((name) =>
    String(name).endsWith('state.json'),
  )
  const pids = [...readFileSync(join(home, String(state)), 'utf8').matchAll(/pid (\d+)/g)]
  expect(pids.length).toBeGreaterThan(0)
  for (const [, pid] of pids) expect(alive(Number(pid))).toBe(false)
})

test('the time running out leaves the jobs running and names them', async () => {
  let asked = 0
  answer = async (body) => {
    asked += 1
    if (body.tool_choice) return messageStream({ text: 'Time is up.' })
    if (asked === 1)
      return messageStream({ tool: 'bash', input: { command: 'sleep 60', wait_sec: 1 } })
    // The second answer comes after the deadline.
    await new Promise((done) => setTimeout(done, 2500))
    return messageStream({ tool: 'bash', input: { command: 'true' } })
  }
  const ran = await run([
    ...ARGS,
    '--base-url',
    baseUrl,
    '-p',
    'go',
    '--time',
    '2s',
    '--output-format',
    'stream-json',
  ])
  const pids = leftPids(ran.stderr)
  try {
    expect(ran.code).toBe(2)
    expect(JSON.parse(ran.stdout.trim().split('\n').at(-1) ?? '')).toMatchObject({
      reason: 'max_time',
    })
    expect(pids).toHaveLength(1)
    expect(alive(pids[0] ?? 0)).toBe(true)
  } finally {
    for (const pid of pids) endGroup(pid)
  }
})

test('--continue after an interrupt goes on, and the earlier call’s result is sent', async () => {
  answer = () => messageStream({ tool: 'bash', input: { command: 'sleep 60', wait_sec: 120 } })
  const first = start([...ARGS, '--base-url', baseUrl, '-p', 'wait'])
  onRequest = () => {
    setTimeout(() => process.kill(first.pid, 'SIGINT'), 800)
  }
  expect((await first.ran).code).toBe(130)
  onRequest = () => {}
  seen.length = 0
  answer = () => messageStream({ text: 'Going on.' })
  const ran = await run([...ARGS, '--base-url', baseUrl, '--continue', '-p', 'go on'])
  expect(ran.code).toBe(0)
  const sent = JSON.stringify(seen[0]?.body.messages)
  expect(sent).toContain('wait')
  expect(sent).toContain('interrupted: the run was stopped while job 1')
  expect(sent).toContain('go on')
})

test('--continue with no session fails with one clear line', async () => {
  const ran = await run([...ARGS, '--base-url', baseUrl, '--continue', '-p', 'go on'])
  expect(ran.code).toBe(1)
  expect(ran.stderr.trim().split('\n')).toHaveLength(1)
  expect(ran.stderr).toMatch(/No session to resume/)
})

test('stream-json prints only lines that parse, ending with the result', async () => {
  answer = (body) =>
    (body.messages as unknown[]).length === 1
      ? messageStream({ tool: 'bash', input: { command: 'echo hi' } })
      : messageStream({ text: 'Said hi.' })
  const ran = await run([
    ...ARGS,
    '--base-url',
    baseUrl,
    '-p',
    'go',
    '--output-format',
    'stream-json',
  ])
  expect(ran.code).toBe(0)
  const lines = ran.stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Json)
  expect(lines.map((line) => line.type)).toEqual(['step', 'text', 'result'])
  expect(lines.at(-1)).toMatchObject({ status: 'done', reason: 'reply', text: 'Said hi.' })
})

test('a process a command backgrounded is named after a reply and lives on', async () => {
  answer = (body) =>
    (body.messages as unknown[]).length === 1
      ? messageStream({ tool: 'bash', input: { command: 'sleep 31.25 & echo started' } })
      : messageStream({ text: 'Started.' })
  const ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'go'])
  const [pid = 0] = leftPids(ran.stderr)
  try {
    expect(ran.code).toBe(0)
    expect(ran.stderr).toMatch(
      /^Job 1 is still running \(pid \d+\): sleep 31\.25 & echo started\. /m,
    )
    expect(alive(pid)).toBe(true)
  } finally {
    // Named or not, the backgrounded sleep does not outlive the test.
    spawnSync('pkill', ['-f', '^sleep 31\\.25$'])
  }
})

test('a refusal after the run spent something is its one line, with no receipt, as before', async () => {
  let n = 0
  answer = () =>
    n++ === 0
      ? messageStream({ tool: 'bash', input: { command: 'true' } })
      : {
          status: 400,
          json: { type: 'error', error: { type: 'invalid_request_error', message: 'Too long.' } },
        }
  const ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'hi'])
  expect(ran.code).toBe(1)
  const [line, spent, ...rest] = ran.stderr.split('\n')
  expect(line).toBe('stellarator: The model API answered 400: Too long.')
  expect(spent).toBe('')
  expect(rest).toEqual([])
})

test("a provider's refusal shows its reason on the failure line, never the key", async () => {
  const refusal = (message: string) => ({
    status: 400,
    json: { type: 'error', error: { type: 'invalid_request_error', message } },
  })
  answer = () => refusal('model: claude-nope-1 is not a model')
  let ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'hi'])
  expect(ran.code).toBe(1)
  expect(ran.stderr.trim()).toBe(
    'stellarator: The model API answered 400: model: claude-nope-1 is not a model',
  )
  // A provider that quotes the key back: it is masked.
  answer = () => refusal(`invalid x-api-key: ${KEY}`)
  ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'hi'])
  expect(ran.stderr.trim()).toBe('stellarator: The model API answered 400: invalid x-api-key: ****')
  // Both keys set: the one not in use is masked too, and a stand-in too short to be a key is not.
  const other = 'sk-openai-fake-9876543210-never-leaks'
  answer = () => refusal(`keys ${KEY} ${other} EMPTY`)
  ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'hi'], { env: { OPENAI_API_KEY: other } })
  expect(ran.stderr.trim()).toBe('stellarator: The model API answered 400: keys **** **** EMPTY')
})

test('--help prints the usage, and says --time is checked between rounds', async () => {
  const ran = await run(['--help'])
  expect(ran.code).toBe(0)
  expect(ran.stdout).toMatch(/^Usage: stellarator -p <prompt>/)
  expect(ran.stdout).toContain('--no-sandbox')
  expect(ran.stdout).toMatch(/--time[^\n]*\n[^\n]*between rounds/)
  expect(ran.stdout).toMatch(
    /agent <name> - reads the message from stdin, which keeps it out of ps, or -- before a\s+message that starts with -\./,
  )
  expect(ran.stdout).toContain(
    'cut off mid-stream is billed by Polytrope at what the provider charged',
  )
  expect(ran.stdout).toMatch(/a call that fails mid-stream is billed\s+too/)
  expect(seen).toHaveLength(0)
})

test('a mistyped --effort, and -p with --prompt-file, are refused before any request', async () => {
  await writeFile(join(work, '.prompt'), 'from the file')
  for (const args of [
    ['-p', 'hi', '--effort', 'hgih'],
    ['-p', 'hi', '--prompt-file', join(work, '.prompt')],
    ['-p', 'hi', '--plain'],
    ['-p', 'hi', '--demo'],
  ]) {
    const ran = await run([...ARGS, '--base-url', baseUrl, ...args])
    expect(ran.code).toBe(1)
    expect(ran.stderr.trim().split('\n')).toHaveLength(1)
  }
  expect(
    (await run([...ARGS, '--base-url', baseUrl, '-p', 'hi', '--effort', 'hgih'])).stderr,
  ).toContain('--effort takes low, medium, high, xhigh or max, not "hgih".')
  expect(seen).toHaveLength(0)
})

test('a reader that closes the pipe early ends the run quietly, with no stack trace', async () => {
  answer = () => messageStream({ text: 'x'.repeat(200_000) })
  const { ANTHROPIC_BASE_URL: _unused, ...rest } = process.env
  // Asynchronously: the fake API answers from this process.
  const child = spawn(
    'bash',
    [
      '-c',
      '"$0" "$@" | head -c 1 >/dev/null',
      process.execPath,
      CLI,
      ...ARGS,
      '--base-url',
      baseUrl,
      '-p',
      'go',
    ],
    { cwd: work, env: { ...rest, ANTHROPIC_API_KEY: KEY, STELLARATOR_HOME: home } },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  await new Promise((done) => child.on('close', done))
  expect(seen).toHaveLength(1)
  expect(stderr).not.toMatch(/EPIPE|\n\s+at /)
})

test('a second ^C still ends the jobs before it leaves', async () => {
  answer = () =>
    messageStream({
      tool: 'bash',
      input: { command: "trap '' TERM; sleep 271.5 & sleep 272.5", wait_sec: 60 },
    })
  const child = start([...ARGS, '--base-url', baseUrl, '-p', 'wait'])
  onRequest = () => {
    setTimeout(() => {
      process.kill(child.pid, 'SIGINT')
      setTimeout(() => process.kill(child.pid, 'SIGINT'), 300)
    }, 800)
  }
  try {
    const ran = await child.ran
    expect(ran.code).toBe(130)
    // Give a killed group a moment to be reaped.
    await new Promise((done) => setTimeout(done, 300))
    expect(spawnSync('pgrep', ['-f', '^sleep 27[12]\\.5$']).stdout.toString()).toBe('')
  } finally {
    spawnSync('pkill', ['-KILL', '-f', '^sleep 27[12]\\.5$'])
  }
})

test('--continue goes on with the model the session ran with; --model wins over it', async () => {
  const sonnet = ['--no-sandbox', '--model', 'anthropic/claude-sonnet-5-5', '--base-url', baseUrl]
  expect((await run([...sonnet, '--effort', 'high', '-p', 'one'])).code).toBe(0)
  // No --model, --effort or --base-url: the recorded ones (the fake is only reachable that way).
  expect((await run(['--no-sandbox', '--continue', '-p', 'two'])).code).toBe(0)
  expect((await run([...ARGS, '--base-url', baseUrl, '--continue', '-p', 'three'])).code).toBe(0)
  expect(seen.map((s) => s.body.model)).toEqual([
    'claude-sonnet-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
  ])
  expect(seen.map((s) => (s.body.output_config as Json | undefined)?.effort)).toEqual([
    'high',
    'high',
    'high',
  ])
  const meta = readdirSync(home, { recursive: true }).find((name) =>
    String(name).endsWith('meta.json'),
  )
  expect(JSON.parse(readFileSync(join(home, String(meta)), 'utf8'))).toMatchObject({
    model: 'anthropic/claude-haiku-5-5',
    effort: 'high',
    baseUrl,
  })
  // Each run kept the state before its turn and let go of the session when it ended.
  const names = readdirSync(home, { recursive: true }).map(String)
  expect(names.filter((name) => /turns\/\d+\.json$/.test(name))).toHaveLength(3)
  expect(names.filter((name) => name.endsWith('.lock'))).toEqual([])
})

test('a base URL goes only to the provider it was given for: --continue on another one does not reuse it', async () => {
  const openai = ['--no-sandbox', '--model', 'openai-chat/some-model', '--base-url', baseUrl]
  await run([...openai, '-p', 'one'], { env: { OPENAI_API_KEY: 'openai-key-0000' } })
  // Anthropic's own address here is a second server that refuses every request at once.
  const other = createServer((_, response) => {
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end('{"type":"error","error":{"type":"invalid_request_error","message":"no"}}')
  })
  await new Promise<void>((done) => other.listen(0, '127.0.0.1', done))
  const { port } = other.address() as { port: number }
  try {
    await run([...ARGS, '--continue', '-p', 'two'], {
      env: {
        ANTHROPIC_API_KEY: 'anthropic-key-1111',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      },
    })
  } finally {
    other.close()
  }
  expect(seen.map((s) => s.key)).not.toContain('anthropic-key-1111')
  const meta = readdirSync(home, { recursive: true }).find((name) =>
    String(name).endsWith('meta.json'),
  )
  expect(JSON.parse(readFileSync(join(home, String(meta)), 'utf8')).baseUrl).toBeUndefined()
})

test('export writes the session to a file in this folder and prints its path', async () => {
  const ran = await run([...ARGS, '--base-url', baseUrl, '-p', 'hi', '--output-format', 'json'])
  const { sessionId } = JSON.parse(ran.stdout) as TurnResult
  const exported = await run(['export', sessionId])
  expect(exported.stderr).toBe('')
  expect(exported.code).toBe(0)
  const path = exported.stdout.trim()
  expect(path.endsWith(`/stellarator-${sessionId}.json`)).toBe(true)
  expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
    format: 'stellarator-trajectory-1',
    id: sessionId,
    model: 'anthropic/claude-haiku-5-5',
  })
  const again = await run(['export', sessionId])
  expect(again.code).toBe(1)
  const missing = await run(['export'])
  expect(missing.code).toBe(1)
  expect(missing.stderr).toBe('Usage: stellarator export <id> [--out <path>]\n')
})

test('export --help, or a flag export does not take, prints the export usage', async () => {
  const help = await run(['export', '--help'])
  expect(help.code).toBe(0)
  expect(help.stdout).toBe('Usage: stellarator export <id> [--out <path>]\n')
  const wrong = await run(['export', 'x', '--bogus'])
  expect(wrong.code).toBe(1)
  expect(wrong.stderr).toBe('Usage: stellarator export <id> [--out <path>]\n')
})

test('-p on a session saved in plan mode runs read-only, as /plan does, and says so', async () => {
  expect((await run([...ARGS, '--base-url', baseUrl, '-p', 'one'])).code).toBe(0)
  const meta = join(
    home,
    String(
      readdirSync(home, { recursive: true }).find((name) => String(name).endsWith('meta.json')),
    ),
  )
  await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')), plan: true }))
  const ran = await run([...ARGS, '--base-url', baseUrl, '--continue', '-p', 'two'])
  expect(ran.code).toBe(0)
  const names = (body: Json) => (body.tools as { name: string }[]).map((tool) => tool.name)
  expect(names(seen[0]?.body as Json)).toContain('write')
  expect(names(seen[1]?.body as Json)).not.toContain('write')
  expect(names(seen[1]?.body as Json)).not.toContain('edit')
  expect(JSON.stringify(seen[1]?.body.messages)).toContain('Plan mode')
  expect(ran.stderr).toMatch(
    /This session is in plan mode: the run is read-only\. Leave plan mode with \/plan in the interface \(stellarator --resume \S+\)\./,
  )
})
