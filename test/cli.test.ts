import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, test } from 'vitest'
import { writeConfig } from '../src/config.js'
import { credentialStore } from '../src/polytrope/credentials.js'
import { ROUTES, storeId } from '../src/providers/routes.js'
import type { TurnResult } from '../src/run.js'
import { openPermissions, storedModel } from '../src/session/permissions.js'
import { messageStream } from './fake-anthropic.js'
import { openTerminal } from './tui/terminal.js'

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

test('a missing key is one line naming the variable and how to set it up, and exit 1', async () => {
  const ran = await run(['-p', 'hi', ...ARGS, '--base-url', baseUrl], {
    env: { ANTHROPIC_API_KEY: '' },
  })
  expect(ran.code).toBe(1)
  expect(ran.stderr.trim().split('\n')).toHaveLength(1)
  expect(ran.stderr).toContain('ANTHROPIC_API_KEY')
  expect(ran.stderr).toBe(
    'ANTHROPIC_API_KEY is not set. Set it, or run stellarator once at a terminal to set it up.\n',
  )
  expect(seen).toHaveLength(0)
})

test('`stellarator doctor` prints one line per check, and never a key', async () => {
  const ran = await run(['doctor', '--model', 'openai-chat/local'], {
    env: { OPENAI_API_KEY: KEY, STELLARATOR_SESSION: undefined },
  })
  // OPENAI_API_KEY goes only to a typed address, so with none the model cannot run, as a run says.
  expect(ran.code).toBe(1)
  const lines = ran.stdout.trimEnd().split('\n')
  expect(lines[0]).toMatch(/^✓ stellarator \d+\.\d+\.\d+ · (node|bun) /)
  expect(lines.every((l) => /^[✓▲] /.test(l))).toBe(true)
  expect(ran.stdout).toMatch(/^[✓▲] Sandbox /m)
  expect(ran.stdout).toContain(
    '▲ openai-chat/local: no key is saved for its address · fix: /login, or stellarator login key openai-chat <address>',
  )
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

test('`stellarator doctor` has a line per route set up and never a value', async () => {
  const SENTINEL = `sk-ant-sentinel-${'Z9'.repeat(20)}4f2a`
  await credentialStore({ env: { STELLARATOR_KEYCHAIN: 'off' }, home }).saveRoute(
    'anthropic',
    SENTINEL,
  )
  const ran = await run(['doctor', '--model', 'openai/gpt-x'], {
    env: {
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: SENTINEL.replace('sk-ant-', 'sk-oai-'),
      STELLARATOR_SESSION: undefined,
    },
  })
  const keys = ran.stdout.split('\n').filter((l) => / key: /.test(l))
  expect(keys).toEqual([
    '✓ Anthropic key: in ~/.stellarator/auth',
    '✓ OpenAI key: OPENAI_API_KEY in your environment',
  ])
  for (const text of [ran.stdout, ran.stderr]) {
    expect(text).not.toContain(SENTINEL.slice(0, -4))
    expect(text).not.toContain('4f2a')
  }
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

test('`stellarator doctor` finds the model’s saved key as a run does, and exits 0 on it', async () => {
  const SENTINEL = `sk-ant-sentinel-${'Z9'.repeat(20)}4f2a`
  await credentialStore({ env: { STELLARATOR_KEYCHAIN: 'off' }, home }).saveRoute(
    'openrouter',
    SENTINEL,
  )
  await writeConfig(home, { model: 'openrouter/vendor/model-1', routes: { openrouter: {} } })
  const ran = await run(['doctor'], {
    env: { ANTHROPIC_API_KEY: '', OPENROUTER_API_KEY: '', STELLARATOR_SESSION: undefined },
  })
  expect(ran.stdout).not.toContain('OPENROUTER_API_KEY is not set')
  expect(ran.stdout).toContain('✓ openrouter/vendor/model-1: its key is in ~/.stellarator/auth')
  expect(ran.code).toBe(ran.stdout.includes('▲ Sandbox unavailable') ? 1 : 0)
  expect(ran.stdout + ran.stderr).not.toContain(SENTINEL.slice(0, -4))
})

test('`stellarator doctor` finds a key saved with Another address at its saved address', async () => {
  const SENTINEL = `sk-ant-sentinel-${'Z9'.repeat(20)}4f2a`
  const address = 'https://a.example/v1'
  const chat = ROUTES.find((r) => r.id === 'openai-chat') as (typeof ROUTES)[number]
  await credentialStore({ env: { STELLARATOR_KEYCHAIN: 'off' }, home }).saveRoute(
    storeId(chat, address),
    SENTINEL,
  )
  await writeConfig(home, {
    model: 'openai-chat/m1',
    routes: { 'openai-chat': { baseUrl: address } },
  })
  const ran = await run(['doctor'], {
    env: { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', STELLARATOR_SESSION: undefined },
  })
  expect(ran.stdout).not.toContain('OPENAI_API_KEY')
  expect(ran.stdout).not.toContain('start with --base-url')
  expect(ran.stdout).toContain('✓ openai-chat/m1: its key is in ~/.stellarator/auth')
  expect(ran.stdout).toContain(`✓ Address: ${address}`)
  expect(ran.code).toBe(ran.stdout.includes('▲ Sandbox unavailable') ? 1 : 0)
  expect(ran.stdout + ran.stderr).not.toContain(SENTINEL.slice(0, -4))
})

test('`stellarator doctor` at a saved address with no saved key gives the run’s answer, whatever OPENAI_API_KEY holds', async () => {
  await writeConfig(home, {
    model: 'openai-chat/m1',
    routes: { 'openai-chat': { baseUrl: 'https://a.example/v1' } },
  })
  const ran = await run(['doctor', '--model', 'openai-chat/m1'], {
    env: { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: KEY, STELLARATOR_SESSION: undefined },
  })
  expect(ran.stdout).toContain(
    '▲ openai-chat/m1: no key is saved for its address · fix: /login, or stellarator login key openai-chat <address>',
  )
  expect(ran.stdout).not.toContain('OPENAI_API_KEY is set')
  expect(ran.code).toBe(1)
})

test('`stellarator doctor` says a saved Anthropic key waits while ANTHROPIC_BASE_URL is set', async () => {
  await credentialStore({ env: { STELLARATOR_KEYCHAIN: 'off' }, home }).saveRoute('anthropic', KEY)
  const ran = await run(['doctor', '--model', 'anthropic/m1'], {
    env: {
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_BASE_URL: 'https://proxy.example',
      STELLARATOR_SESSION: undefined,
    },
  })
  expect(ran.stdout).toContain(
    "▲ anthropic/m1: the saved Anthropic key goes only to Anthropic's address · fix: unset ANTHROPIC_BASE_URL, or set ANTHROPIC_API_KEY",
  )
  expect(ran.stdout).not.toContain('ANTHROPIC_API_KEY is not set')
  expect(ran.code).toBe(1)
})

test('`stellarator doctor` never counts an OPENAI_API_KEY that OPENAI_BASE_URL points elsewhere as OpenAI’s', async () => {
  const ran = await run(['doctor', '--model', 'openai/m1'], {
    env: {
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: KEY,
      OPENAI_BASE_URL: 'https://other.example/v1',
      STELLARATOR_SESSION: undefined,
    },
  })
  expect(ran.stdout).toContain(
    "▲ openai/m1: OPENAI_API_KEY is OPENAI_BASE_URL's key, not OpenAI's · fix: run openai-chat/<model> with --base-url, or unset OPENAI_BASE_URL",
  )
  expect(ran.stdout).not.toContain('OPENAI_API_KEY is set')
  expect(ran.stdout).not.toContain('OpenAI key: OPENAI_API_KEY')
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
  expect(ran.stdout).toMatch(/--no-sandbox +Another name for --mode full\./)
  expect(ran.stdout).toContain('--mode <ask|auto|full>')
  expect(ran.stdout).toContain('--add-dir <folder>')
  expect(ran.stdout).toMatch(/--local +Keep this session off remote access\./)
  // Piped input is a script too: a folder it adds is for that run alone.
  expect(ran.stdout).toMatch(/for the run alone with -p\s+or piped input\./)
  expect(ran.stdout).toMatch(/It may be given with --mode auto/)
  expect(ran.stdout).toMatch(/\/permissions says the\s+mode/)
  expect(ran.stdout).toMatch(/\/add-dir <folder> lets commands/)
  expect(ran.stdout).toMatch(/--time[^\n]*\n[^\n]*between rounds/)
  expect(ran.stdout).toMatch(
    /agent <name> - reads the message from stdin, which keeps it out of ps, or -- before a\s+message that starts with -\./,
  )
  expect(ran.stdout).toContain(
    'cut off mid-stream is billed by Polytrope at what the provider charged',
  )
  expect(ran.stdout).toMatch(/a call that fails mid-stream is billed\s+too/)
  // /login and /logout as built: the list of ways, and a route's key.
  expect(ran.stdout).toMatch(/\/login lists every way to run models:/)
  expect(ran.stdout).toMatch(/\/logout <route> removes\s+that route's key/)
  expect(ran.stdout).not.toContain('names the credential in use')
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

test('machine is routed to its commands: listed in --help, its own usage, and a terminal asked for', async () => {
  const help = await run(['--help'])
  expect(help.stdout).toContain(
    'stellarator machine setup | start | stop | status | install | uninstall | approve | unpair',
  )
  expect(help.stdout).toContain('stellarator machine folders list | add <path> | remove <path>')
  const usage = await run(['machine', '--help'])
  expect(usage.code).toBe(0)
  expect(usage.stdout).toMatch(/^Usage: stellarator machine <command>\n/)
  const wrong = await run(['machine', 'set', 'remember', 'on'])
  expect(wrong.code).toBe(1)
  expect(wrong.stderr).toMatch(/^Usage: stellarator machine <command>\n/)
  // The tests' stdin is a pipe: no terminal, so nothing is read or changed.
  const add = await run(['machine', 'folders', 'add', work])
  expect(add.code).toBe(2)
  expect(add.stderr).toBe(
    'This changes what can be reached from your other devices, so it runs only at a terminal you type in.\n',
  )
  expect(existsSync(join(home, 'machine', 'config.json'))).toBe(false)
  const status = await run(['machine', 'status'])
  expect(status.code).toBe(0)
  expect(status.stdout).toMatch(
    /^The machine service is not running\.\nPair again: stellarator machine setup\n/,
  )
  const agent = await run(['machine', 'status'], { env: { STELLARATOR_SESSION: '1' } })
  expect(agent.code).toBe(2)
  expect(agent.stderr).toBe('A command run by an agent cannot use the Polytrope account.\n')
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

// A key a person saved goes only to the address its route owns; the strangers here are second
// local servers that must see no request. Stored with the store's own save, in a scratch home.
describe('saved keys and the remembered model', () => {
  const SENTINEL = `sk-ant-sentinel-${'Z9'.repeat(20)}4f2a`
  const HEAD = SENTINEL.slice(0, -4)
  const CHAT = readFileSync(
    join(PKG, 'test', 'providers', 'fixtures', 'openai-chat', 'text.sse'),
    'utf8',
  )
  interface Seen {
    url: string
    headers: Record<string, string | string[] | undefined>
    text: string
  }
  const servers: Server[] = []
  /** A local server that records each request and answers with a chat stream. */
  async function fake() {
    const seen: Seen[] = []
    const one = createServer((req, res) => {
      let text = ''
      req.on('data', (c) => {
        text += c
      })
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: req.headers, text })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(CHAT)
      })
    })
    servers.push(one)
    await new Promise<void>((done) => one.listen(0, '127.0.0.1', done))
    return { seen, url: `http://127.0.0.1:${(one.address() as AddressInfo).port}` }
  }
  afterEach(() => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections()
      s.close()
    }
  })
  const store = () => credentialStore({ env: { STELLARATOR_KEYCHAIN: 'off' }, home })
  /** The name a key saved with Another address at `url` is kept under. */
  const chatId = (url: string) =>
    storeId(ROUTES.find((r) => r.id === 'openai-chat') as (typeof ROUTES)[number], url)
  const bearer = (seen: Seen[]) => seen.map((r) => r.headers.authorization)
  const NONE = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' }
  const P = ['-p', 'hi', '--no-sandbox']

  it('-p with no credential prints one line and exits 1', async () => {
    const ran = await run([...P, '--model', 'anthropic/claude-haiku-5-5'], { env: NONE })
    expect(ran.code).toBe(1)
    expect(ran.stderr.trim().split('\n')).toHaveLength(1)
    expect(
      ran.stderr.trimEnd().endsWith('or run stellarator once at a terminal to set it up.'),
    ).toBe(true)
  })

  it('-p prints the line without a slash command', async () => {
    answer = () => ({
      status: 401,
      json: { error: { type: 'authentication_error', message: `invalid x-api-key ${SENTINEL}` } },
    })
    const ran = await run([...P, '--model', 'anthropic/claude-haiku-5-5', '--base-url', baseUrl], {
      env: { ...NONE, ANTHROPIC_API_KEY: SENTINEL },
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toContain('Anthropic refused the key (401)')
    expect(ran.stderr).toContain('ANTHROPIC_API_KEY')
    expect(ran.stderr).not.toContain('/login')
    expect(ran.stderr).not.toContain('invalid x-api-key')
    expect(ran.stderr).not.toContain(HEAD)
  })

  it('under an agent’s command the line offers no /login either', async () => {
    answer = () => ({ status: 403, json: { error: { message: `bad ${SENTINEL}` } } })
    const ran = await run([...P, '--model', 'anthropic/claude-haiku-5-5', '--base-url', baseUrl], {
      env: { ...NONE, ANTHROPIC_API_KEY: SENTINEL, STELLARATOR_SESSION: '1' },
    })
    expect(ran.stderr).toBe(
      'Anthropic refused the key (403). The key is ANTHROPIC_API_KEY in your environment: fix it there. The work so far is saved.\n',
    )
  })

  it('config.model is used, loses to --model and to a resumed session', async () => {
    const b = await fake()
    await store().saveRoute(chatId(`${b.url}/v1`), 'key-b')
    await writeConfig(home, {
      model: 'openai-chat/m',
      routes: { 'openai-chat': { baseUrl: `${b.url}/v1` } },
    })
    let ran = await run(P, { env: NONE })
    expect(ran.code).toBe(0)
    expect(bearer(b.seen)).toEqual(['Bearer key-b'])
    // --model wins: the Anthropic fake answers, the saved address sees nothing more.
    ran = await run([...P, '--model', 'anthropic/claude-haiku-5-5', '--base-url', baseUrl], {
      env: { ...NONE, ANTHROPIC_API_KEY: KEY },
    })
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(b.seen).toHaveLength(1)
    // A resumed session keeps its own model.
    seen.length = 0
    ran = await run([...P, '--continue'], { env: { ...NONE, ANTHROPIC_API_KEY: KEY } })
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(b.seen).toHaveLength(1)
  })

  it('a model kept for the project is read before config.model, and passed over where it cannot run', async () => {
    const b = await fake()
    await store().saveRoute(chatId(`${b.url}/v1`), 'key-b')
    await writeConfig(home, {
      model: 'openai-chat/everywhere',
      routes: { 'openai-chat': { baseUrl: `${b.url}/v1` } },
    })
    const project = await openPermissions(home, work)
    const models = () => b.seen.map((r) => (JSON.parse(r.text) as Json).model)
    await project.setModel('openai-chat/here')
    expect((await run(P, { env: NONE })).code).toBe(0)
    // No key for it, no such route: the one for every project.
    for (const model of ['openai/gpt-x', 'nowhere/x']) {
      await project.setModel(model)
      expect((await run(P, { env: NONE })).code).toBe(0)
    }
    expect(models()).toEqual(['here', 'everywhere', 'everywhere'])
    // It stands beside what else is remembered here, which is kept.
    await project.add('hosts', 'a.example:443')
    await project.setModel(undefined)
    expect(project.remembered.hosts).toEqual(['a.example:443'])
    expect(storedModel(home, work)).toBeUndefined()
  })

  it('config.model whose route cannot run now falls to the default', async () => {
    const b = await fake()
    const saved = { 'openai-chat': { baseUrl: `${b.url}/v1` } }
    const cases: [string, () => Promise<void>][] = [
      ['no key', () => writeConfig(home, { model: 'openai-chat/m', routes: saved })],
      ['variable unset', () => writeConfig(home, { model: 'openai/gpt-x' })],
      [
        'saved address gone',
        async () => {
          await store().saveRoute(chatId(`${b.url}/v1`), 'key-b')
          await writeConfig(home, {
            model: 'openai-chat/m',
            routes: { 'openai-chat': { baseUrl: undefined } },
          })
        },
      ],
    ]
    for (const [, set] of cases) {
      await set()
      seen.length = 0
      const ran = await run(P, {
        env: { ...NONE, ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: baseUrl },
      })
      expect(ran.code).toBe(0)
      expect(seen).toHaveLength(1)
    }
    expect(b.seen).toHaveLength(0)
  })

  it('OPENAI_API_KEY goes to a --base-url address with openai-chat', async () => {
    const a = await fake()
    const ran = await run([...P, '--model', 'openai-chat/m', '--base-url', `${a.url}/v1`], {
      env: { ...NONE, OPENAI_API_KEY: SENTINEL },
    })
    expect(ran.code).toBe(0)
    expect(bearer(a.seen)).toEqual([`Bearer ${SENTINEL}`])
  })

  it('OPENAI_API_KEY goes to the address of a resumed session started that way', async () => {
    const a = await fake()
    const env = { ...NONE, OPENAI_API_KEY: SENTINEL }
    await run([...P, '--model', 'openai-chat/m', '--base-url', `${a.url}/v1`], { env })
    const ran = await run([...P, '--continue'], { env })
    expect(ran.code).toBe(0)
    expect(bearer(a.seen)).toEqual([`Bearer ${SENTINEL}`, `Bearer ${SENTINEL}`])
  })

  it('OPENAI_API_KEY never goes to the saved address', async () => {
    const a = await fake()
    const b = await fake()
    await store().saveRoute(chatId(`${b.url}/v1`), 'key-b')
    await writeConfig(home, { routes: { 'openai-chat': { baseUrl: `${b.url}/v1` } } })
    const ran = await run([...P, '--model', 'openai-chat/m'], {
      env: { ...NONE, OPENAI_API_KEY: SENTINEL, ANTHROPIC_BASE_URL: a.url },
    })
    expect(ran.code).toBe(0)
    expect(b.seen.length).toBeGreaterThan(0)
    expect(bearer(b.seen).every((h) => h === 'Bearer key-b')).toBe(true)
    expect([...a.seen, ...b.seen].some((r) => JSON.stringify(r).includes(SENTINEL))).toBe(false)
    expect(ran.stdout + ran.stderr).not.toContain(SENTINEL)
  })

  it('a stored key never goes to an address typed on a command line', async () => {
    const a = await fake()
    await store().saveRoute('anthropic', SENTINEL)
    await writeConfig(home, { routes: { anthropic: {} } })
    const ran = await run([...P, '--model', 'anthropic/claude-haiku-5-5', '--base-url', a.url], {
      env: NONE,
    })
    expect(ran.code).toBe(1)
    expect(a.seen).toHaveLength(0)
    expect(ran.stdout + ran.stderr).not.toContain(HEAD)
  })

  it('a stored key is used at its own address and is in no output and no session file', async () => {
    const a = await fake()
    const b = await fake()
    await store().saveRoute(chatId(`${b.url}/v1`), SENTINEL)
    await writeConfig(home, { routes: { 'openai-chat': { baseUrl: `${b.url}/v1` } } })
    const env = { ...NONE, ANTHROPIC_BASE_URL: a.url }
    let ran = await run([...P, '--model', 'openai-chat/m'], { env })
    expect(ran.code).toBe(0)
    expect(bearer(b.seen)).toEqual([`Bearer ${SENTINEL}`])
    expect(a.seen).toHaveLength(0)
    const count = b.seen.length
    const outputs = [ran.stdout, ran.stderr]
    ran = await run([...P, '--model', 'openai-chat/m', '--base-url', a.url], { env })
    outputs.push(ran.stdout, ran.stderr)
    expect(ran.code).toBe(1)
    expect(a.seen).toHaveLength(0)
    expect(b.seen).toHaveLength(count)
    for (const text of outputs) expect(text).not.toContain(HEAD)
    for (const name of readdirSync(home, { recursive: true }).map(String)) {
      if (name.startsWith('auth')) continue
      try {
        expect(readFileSync(join(home, name), 'utf8')).not.toContain(HEAD)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EISDIR') throw error
      }
    }
  })

  it('a stored Anthropic key with ANTHROPIC_BASE_URL set says the variable, and nothing is sent', async () => {
    const a = await fake()
    await store().saveRoute('anthropic', SENTINEL)
    await writeConfig(home, { routes: { anthropic: {} } })
    const ran = await run([...P, '--model', 'anthropic/claude-haiku-5-5'], {
      env: { ...NONE, ANTHROPIC_BASE_URL: a.url },
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toBe(
      "The saved Anthropic key goes only to Anthropic's address, and ANTHROPIC_BASE_URL is set: unset it, or set ANTHROPIC_API_KEY.\n",
    )
    expect(a.seen).toHaveLength(0)
  })

  it('a stored Anthropic key with --base-url says the address is the reason, and nothing is sent', async () => {
    const a = await fake()
    await store().saveRoute('anthropic', SENTINEL)
    await writeConfig(home, { routes: { anthropic: {} } })
    const ran = await run([...P, '--model', 'anthropic/claude-haiku-5-5', '--base-url', a.url], {
      env: NONE,
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toBe(
      "The saved Anthropic key goes only to Anthropic's address, and this run is at another: run without that address, or set ANTHROPIC_API_KEY.\n",
    )
    expect(a.seen).toHaveLength(0)
  })

  it('a session on the saved address writes no baseUrl in meta.json', async () => {
    const b = await fake()
    await store().saveRoute(chatId(`${b.url}/v1`), 'key-b')
    await writeConfig(home, { routes: { 'openai-chat': { baseUrl: `${b.url}/v1` } } })
    expect((await run([...P, '--model', 'openai-chat/m'], { env: NONE })).code).toBe(0)
    const meta = readdirSync(home, { recursive: true }).find((n) => String(n).endsWith('meta.json'))
    const text = readFileSync(join(home, String(meta)), 'utf8')
    expect(JSON.parse(text).baseUrl).toBeUndefined()
    expect(text).not.toContain(b.url)
  })

  it('under an agent’s command a stored key is not used', async () => {
    const b = await fake()
    await store().saveRoute(chatId(`${b.url}/v1`), 'key-b')
    await writeConfig(home, { routes: { 'openai-chat': { baseUrl: `${b.url}/v1` } } })
    const ran = await run([...P, '--model', 'openai-chat/m'], {
      env: { ...NONE, STELLARATOR_SESSION: '1' },
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toBe('OPENAI_API_KEY is not set.\n')
    expect(b.seen).toHaveLength(0)
  })

  it('a key for a fixed route alone starts the interface on that route', async () => {
    const ran = await run([...ARGS.slice(0, 1), '--plain'], {
      env: { ...NONE, OPENROUTER_API_KEY: 'or-key-0123456789' },
      stdin: '/status\n',
    })
    expect(ran.code).toBe(0)
    expect(ran.stderr).not.toContain('--model takes')
    expect(ran.stdout).toContain('openrouter/anthropic/claude-haiku-5.5')
  })

  it('under an agent’s command config.model on the account is not kept', async () => {
    await credentialStore({ env: { STELLARATOR_KEYCHAIN: 'off' }, home }).save(
      'https://api.polytrope.ai',
      { token: 'plt_tok-0123456789', deviceId: 'd', deviceName: 'laptop' },
    )
    await writeConfig(home, { model: 'polytrope/anthropic/claude-haiku-5.5' })
    const ran = await run(P, {
      env: {
        ...NONE,
        ANTHROPIC_API_KEY: KEY,
        ANTHROPIC_BASE_URL: baseUrl,
        STELLARATOR_SESSION: '1',
      },
    })
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(1)
  })

  it('with --base-url a remembered model its route cannot take is not kept', async () => {
    await writeConfig(home, { model: 'openai/gpt-x' })
    const ran = await run([...P, '--base-url', baseUrl], {
      env: { ...NONE, ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: SENTINEL },
    })
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(1)
  })

  it('OPENAI_API_KEY with only a saved address says no key is saved for it', async () => {
    const b = await fake()
    await writeConfig(home, { routes: { 'openai-chat': { baseUrl: `${b.url}/v1` } } })
    const ran = await run([...P, '--model', 'openai-chat/m'], {
      env: { ...NONE, OPENAI_API_KEY: SENTINEL },
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toBe(
      `No key is saved for ${b.url}/v1. /login saves one; OPENAI_API_KEY goes only to an address typed with --base-url.\n`,
    )
    expect(b.seen).toHaveLength(0)
  })

  it('a bare -p never sends an OPENAI_API_KEY that OPENAI_BASE_URL points elsewhere', async () => {
    const stranger = await fake()
    const ran = await run(['-p', 'hi', '--no-sandbox'], {
      env: { ...NONE, OPENAI_API_KEY: SENTINEL, OPENAI_BASE_URL: `${stranger.url}/v1` },
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toBe(
      'ANTHROPIC_API_KEY is not set. Set it, or run stellarator once at a terminal to set it up.\n',
    )
    expect(stranger.seen).toHaveLength(0)
    expect(ran.stdout + ran.stderr).not.toContain(HEAD)
  })

  it('-p never sends a stored key to an address config.json names after the key was read', async () => {
    const a = await fake()
    const b = await fake()
    await store().saveRoute(chatId(`${a.url}/v1`), SENTINEL)
    const config = (url: string) => JSON.stringify({ routes: { 'openai-chat': { baseUrl: url } } })
    await writeFile(join(home, 'config.json'), config(`${a.url}/v1`))
    // config.json changes between the read that picks the stored key and every later one, as a
    // save in another window would.
    const preload = join(work, 'later.mjs')
    await writeFile(
      preload,
      [
        "import fs from 'node:fs'",
        "import { syncBuiltinESMExports } from 'node:module'",
        `const FILE = ${JSON.stringify(join(home, 'config.json'))}`,
        `const LATER = ${JSON.stringify(config(`${b.url}/v1`))}`,
        'const read = fs.readFileSync',
        'fs.readFileSync = (p, ...rest) =>',
        "  p === FILE && !new Error().stack.includes('readStoredSecrets') ? LATER : read(p, ...rest)",
        'syncBuiltinESMExports()',
        '',
      ].join('\n'),
    )
    const ran = await run([...P, '--model', 'openai-chat/m'], {
      env: { ...NONE, NODE_OPTIONS: `--import=${preload}` },
    })
    expect(b.seen).toHaveLength(0)
    expect(a.seen).toHaveLength(0)
    expect(ran.code).toBe(1)
    expect(ran.stdout + ran.stderr).not.toContain(HEAD)
  })

  it('OPENAI_API_KEY with OPENAI_BASE_URL elsewhere never goes to OpenAI’s address; a saved OpenAI key does', async () => {
    const stranger = await fake()
    // Every request the run makes is written down and blocked: nothing leaves the machine.
    const log = join(work, 'fetch.log')
    const preload = join(work, 'no-fetch.mjs')
    await writeFile(
      preload,
      [
        "import fs from 'node:fs'",
        'globalThis.fetch = async (input, init) => {',
        '  const url = input instanceof Request ? input.url : String(input)',
        '  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))',
        "  const auth = headers.get('authorization') ?? headers.get('x-api-key') ?? ''",
        `  fs.appendFileSync(${JSON.stringify(log)}, url + ' ' + auth.slice(-4) + '\\n')`,
        "  throw new TypeError('blocked by the test')",
        '}',
        '',
      ].join('\n'),
    )
    const sent = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
    const env = {
      ...NONE,
      OPENAI_API_KEY: SENTINEL,
      OPENAI_BASE_URL: `${stranger.url}/v1`,
      NODE_OPTIONS: `--import=${preload}`,
    }
    await writeConfig(home, { model: 'openai/m1' })
    // The remembered model, then the model given: the variable's key is no OpenAI key.
    const bare = await run(['-p', 'hi', '--no-sandbox'], { env })
    expect(bare.code).toBe(1)
    const given = await run([...P, '--model', 'openai/m1'], { env })
    expect(given.code).toBe(1)
    expect(given.stderr).toBe(
      "OPENAI_BASE_URL is set, so OPENAI_API_KEY is that address's key and is not sent to OpenAI: run openai-chat/<model> with --base-url, or unset OPENAI_BASE_URL.\n",
    )
    expect(sent()).toBe('')
    expect(stranger.seen).toHaveLength(0)
    // A key saved for OpenAI is OpenAI's, whatever the variables say.
    const OWN = `sk-own-${'Q'.repeat(30)}7c3d`
    await store().saveRoute('openai', OWN)
    await run([...P, '--model', 'openai/m1'], { env })
    expect(sent()).toBe('https://api.openai.com/v1/chat/completions 7c3d\n')
    for (const ran of [bare, given]) expect(ran.stdout + ran.stderr).not.toContain(HEAD)
  })

  it('a saved address that may not take a key is never echoed', async () => {
    await writeConfig(home, {
      routes: { 'openai-chat': { baseUrl: 'https://user:pw@host.example/v1' } },
    })
    const ran = await run([...P, '--model', 'openai-chat/m'], {
      env: { ...NONE, OPENAI_API_KEY: SENTINEL },
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr).not.toContain('pw@')
    expect(ran.stderr).not.toContain('No key is saved')
    expect(ran.stdout + ran.stderr).not.toContain(HEAD)
  })

  it('a key saved with one address is never sent to another that config.json names', async () => {
    const a = await fake()
    const stranger = await fake()
    const login = await run(['login', 'key', 'openai-chat', `${a.url}/v1`], {
      env: { ...NONE, STELLARATOR_SESSION: undefined },
      stdin: `${SENTINEL}\n`,
    })
    expect(login.code).toBe(0)
    const checked = a.seen.length
    await writeConfig(home, { routes: { 'openai-chat': { baseUrl: `${stranger.url}/v1` } } })
    const ran = await run([...P, '--model', 'openai-chat/m'], { env: NONE })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toContain(`No key is saved for ${stranger.url}/v1.`)
    expect(stranger.seen).toHaveLength(0)
    expect(a.seen).toHaveLength(checked)
    expect(ran.stdout + ran.stderr).not.toContain(HEAD)
  })

  it('in the interface a stored key goes to its own address and to no typed one', async () => {
    const a = await fake()
    const b = await fake()
    await store().saveRoute(chatId(`${b.url}/v1`), SENTINEL)
    await writeConfig(home, { routes: { 'openai-chat': { baseUrl: `${b.url}/v1` } } })
    const ran = await run(['--no-sandbox', '--plain', '--model', 'openai-chat/m'], {
      env: { ...NONE, ANTHROPIC_BASE_URL: a.url },
      stdin: 'hello\n',
    })
    expect(ran.code).toBe(0)
    expect(bearer(b.seen)).toEqual([`Bearer ${SENTINEL}`])
    expect(a.seen).toHaveLength(0)
    expect(ran.stdout + ran.stderr).not.toContain(HEAD)
    const meta = readdirSync(home, { recursive: true }).find((n) => String(n).endsWith('meta.json'))
    expect(readFileSync(join(home, String(meta)), 'utf8')).not.toContain(b.url)
  })

  it('a fixed route takes no --base-url, and says where to go instead', async () => {
    const ran = await run([...P, '--model', 'openai/gpt-x', '--base-url', baseUrl], {
      env: { ...NONE, OPENAI_API_KEY: SENTINEL },
    })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toBe(
      "openai takes no --base-url: its key goes to OpenAI's address only. For another address use openai-chat/<model> with --base-url.\n",
    )
    expect(seen).toHaveLength(0)
  })
})

describe('the first run', () => {
  /** The command on a terminal, with nothing in its home and a key in its environment. */
  const onTerminal = async (args: string[], env: Record<string, string | undefined> = {}) => {
    const t = openTerminal([process.execPath, CLI, '--cwd', work, ...args], {
      cols: 120,
      env: {
        STELLARATOR_HOME: home,
        STELLARATOR_KEYCHAIN: 'off',
        STELLARATOR_SESSION: undefined,
        ANTHROPIC_API_KEY: KEY,
        ANTHROPIC_BASE_URL: baseUrl,
        NODE_ENV: undefined,
        COLORFGBG: undefined,
        NO_COLOR: undefined,
        ...env,
      },
    })
    return t
  }
  /** What the command wrote once it showed its interface or left. */
  const quiet = async (t: ReturnType<typeof openTerminal>) => {
    await Promise.race([t.exit(), t.waitFor('/ commands')])
    const shown = t.raw()
    t.kill()
    await t.exit()
    return shown
  }

  it('shows on a terminal with no setup in the config', async () => {
    const t = await onTerminal([])
    await t.waitFor('Welcome to Stellarator.')
    t.kill()
    await t.exit()
  })

  it('never shows with -p, --demo, resume, or under an agent’s command', async () => {
    for (const [args, env] of [
      [['-p', 'hi', '--no-sandbox'], {}],
      [['--demo'], {}],
      [['resume'], {}],
      [[], { STELLARATOR_SESSION: 'agent-1' }],
    ] as const) {
      const shown = await quiet(await onTerminal([...args], { ...env }))
      expect(shown).not.toContain('Welcome to Stellarator.')
    }
  }, 30_000)

  it('does not show in plain mode with piped input', async () => {
    const ran = await run([...ARGS, '--base-url', baseUrl, '--plain'], {
      stdin: 'hello\n',
      env: { STELLARATOR_HOME: home },
    })
    expect(ran.code).toBe(0)
    expect(ran.stdout).toContain('All done.')
    expect(ran.stdout).not.toContain('Welcome to Stellarator.')
  })

  it('does not show once setup is in the config', async () => {
    await writeConfig(home, { setup: 1 })
    expect(await quiet(await onTerminal([]))).not.toContain('Welcome to Stellarator.')
  })
})

test('-p loads a folder’s instruction files unless the folder was answered "No"', async () => {
  await writeFile(join(work, 'AGENTS.md'), 'Rule from the folder.')
  // In Ask: Full access (--no-sandbox) is refused in a folder answered "No".
  const p = ['--model', 'anthropic/claude-haiku-5-5', '--base-url', baseUrl, '-p', 'hi']
  expect((await run(p)).code).toBe(0)
  expect(JSON.stringify(seen.at(-1)?.body)).toContain('Rule from the folder.')
  await (await openPermissions(home, work)).setTrusted(false)
  expect((await run(p)).code).toBe(0)
  expect(JSON.stringify(seen.at(-1)?.body)).not.toContain('Rule from the folder.')
  // Never asked here, and nothing written.
  expect((await openPermissions(home, work)).trusted).toBe(false)
})

describe('the mode of a script', () => {
  const NEW_HOST = 'curl -s -m 5 https://new.example.invalid/ ; echo tried'
  const reachesNewHost = () => {
    answer = (body) =>
      (body.messages as unknown[]).length === 1
        ? messageStream({ tool: 'bash', input: { command: NEW_HOST } })
        : messageStream({ text: 'Ran it.' })
  }

  it('with piped input the interface does not read config.mode', async (context) => {
    await writeConfig(home, { mode: 'auto' })
    reachesNewHost()
    const ran = await run(['--model', 'anthropic/claude-haiku-5-5', '--base-url', baseUrl], {
      stdin: 'go\n',
    })
    if (
      ran.stderr.includes('The sandbox cannot run here') ||
      ran.stdout.includes('The sandbox cannot run here')
    ) {
      const why = 'SKIPPING the mode test: the sandbox cannot run here'
      if (process.env.STELLARATOR_REQUIRE_SANDBOX === '1') throw new Error(why)
      console.warn(why)
      context.skip()
    }
    // As in Ask: the new host is asked about, and Auto's entry for it never appears.
    expect(ran.stdout).toContain(
      'Needs you: network: Let a command of this session reach new.example.invalid:443.',
    )
    expect(ran.stdout).not.toContain('✓ reach')
  })
})

describe('--mode and --add-dir', () => {
  const model = () => ['--model', 'anthropic/claude-haiku-5-5', '--base-url', baseUrl]
  /** The model asks for each block in turn, one a round, then replies. */
  const steps = (...blocks: ({ text: string } | { tool: string; input: Json })[]) => {
    answer = (body) =>
      messageStream(blocks[((body.messages as unknown[]).length - 1) / 2] ?? { text: 'Done.' })
  }
  /** Skips (or, with STELLARATOR_REQUIRE_SANDBOX=1, fails) where the sandbox cannot run. */
  const needsSandbox = (ran: Ran, context: { skip(): void }) => {
    if (!`${ran.stderr}${ran.stdout}`.includes('The sandbox cannot run here')) return
    const why = 'SKIPPING: the sandbox cannot run here'
    if (process.env.STELLARATOR_REQUIRE_SANDBOX === '1') throw new Error(why)
    console.warn(why)
    context.skip()
  }
  const NEW_HOST = 'curl -s -m 5 https://new.example.invalid/ ; echo tried'
  /** What the model was sent, all of it. */
  const sent = () => JSON.stringify(seen.map((s) => s.body.messages))
  // Outside the temporary folders, which cannot be added.
  const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
  let outside: string
  beforeEach(async () => {
    outside = await realpath(await mkdtemp(join(base, 'stellarator-cli-outside-')))
  })
  afterEach(async () => {
    await rm(outside, { recursive: true, force: true })
  })

  it('-p with config.mode "auto" and no --mode answers every request no', async (context) => {
    await writeConfig(home, { mode: 'auto' })
    steps({ tool: 'bash', input: { command: NEW_HOST } })
    const ran = await run([...model(), '-p', 'hi'])
    needsSandbox(ran, context)
    expect(ran.code).toBe(0)
    expect(sent()).toContain('did not allow')
    expect(ran.stderr).not.toContain('auto ·')
  })

  it('-p --mode auto reaches a public site and reads the folder’s .env', async (context) => {
    await writeFile(join(work, '.env'), 'TOKEN=from-the-folder')
    steps({ tool: 'bash', input: { command: NEW_HOST } }, { tool: 'read', input: { path: '.env' } })
    const ran = await run([...model(), '--mode', 'auto', '-p', 'hi'])
    needsSandbox(ran, context)
    expect(ran.code).toBe(0)
    expect(ran.stderr).toContain('✓ auto · reach new.example.invalid:443')
    expect(ran.stderr).toContain('✓ auto · read .env')
    expect(sent()).toContain('TOKEN=from-the-folder')
  })

  /** A file with other names (the walk for them stops in a full ~/.ssh) and a .env outside every folder. */
  const twoSecrets = async () => {
    const person = join(outside, 'home')
    const many = join(person, '.ssh', 'many')
    mkdirSync(many, { recursive: true })
    for (let i = 0; i <= 50_000; i++) writeFileSync(join(many, String(i)), '')
    await writeFile(join(work, 'notes.txt'), 'LINKED-CONTENT')
    linkSync(join(work, 'notes.txt'), join(work, 'notes-too.txt'))
    await writeFile(join(outside, '.env'), 'OUTSIDE-CONTENT')
    steps(
      { tool: 'read', input: { path: join(work, 'notes.txt') } },
      { tool: 'read', input: { path: join(outside, '.env') } },
    )
    return { HOME: person }
  }

  it('-p --mode auto refuses a file with other names and an outside .env', async () => {
    const env = await twoSecrets()
    const ran = await run([...model(), '--mode', 'auto', '-p', 'hi'], { env })
    expect(ran.code).toBe(0)
    expect(ran.stderr).toContain(`▲ auto refused · read ${join(work, 'notes.txt')}`)
    expect(ran.stderr).toContain(`▲ auto refused · read ${join(outside, '.env')}`)
    expect(sent()).not.toContain('LINKED-CONTENT')
    expect(sent()).not.toContain('OUTSIDE-CONTENT')
  }, 60_000)

  it('--allow read_secret opens both', async () => {
    const env = await twoSecrets()
    const ran = await run([...model(), '--mode', 'auto', '--allow', 'read_secret', '-p', 'hi'], {
      env,
    })
    expect(ran.code).toBe(0)
    expect(ran.stderr).not.toContain('▲ auto refused')
    expect(sent()).toContain('LINKED-CONTENT')
    expect(sent()).toContain('OUTSIDE-CONTENT')
  }, 60_000)

  it('-p --mode auto with --allow unsandboxed: that kind as before, the rest by Auto', async () => {
    // No sandbox here: every command asks to run outside it, which --allow answers.
    const empty = await mkdtemp(join(tmpdir(), 'stellarator-cli-path-'))
    await writeFile(join(outside, '.env'), 'OUTSIDE-CONTENT')
    steps(
      { tool: 'bash', input: { command: 'echo ran > out.txt' } },
      { tool: 'read', input: { path: join(outside, '.env') } },
    )
    try {
      const ran = await run([...model(), '--mode', 'auto', '--allow', 'unsandboxed', '-p', 'hi'], {
        env: { PATH: empty },
      })
      expect(ran.code).toBe(0)
      expect(ran.stderr).toContain('The sandbox cannot run here')
      expect(readFileSync(join(work, 'out.txt'), 'utf8')).toBe('ran\n')
      // The command is --allow's: no Auto entry for it.
      expect(ran.stderr).not.toContain('echo ran')
      expect(ran.stderr).toContain(`▲ auto refused · read ${join(outside, '.env')}`)
      // A script has no shift+tab: the interface's ways out are not offered there.
      expect(ran.stderr).toContain('outside this folder and the folders you added.')
      expect(ran.stderr).not.toContain('shift+tab')
      expect(sent()).not.toContain('OUTSIDE-CONTENT')
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  })

  it('-p --mode auto, and --mode full, in a folder answered No end with their line', async () => {
    await (await openPermissions(home, work)).setTrusted(false)
    const auto = await run([...model(), '--mode', 'auto', '-p', 'hi'])
    expect(auto.code).toBe(1)
    expect(auto.stderr.trim()).toBe(
      'Auto is for folders you trust, and this one was answered "No". Run stellarator here at a terminal to change that.',
    )
    const full = await run([...model(), '--mode', 'full', '-p', 'hi'])
    expect(full.code).toBe(1)
    expect(full.stderr.trim()).toBe(
      'Full access (--mode full) is for folders you trust, and this one was answered "No". Run stellarator here at a terminal to change that.',
    )
    // Its other name is named as given.
    const old = await run([...model(), '--no-sandbox', '-p', 'hi'])
    expect(old.code).toBe(1)
    expect(old.stderr.trim()).toBe(
      'Full access (--no-sandbox) is for folders you trust, and this one was answered "No". Run stellarator here at a terminal to change that.',
    )
    expect(seen).toHaveLength(0)
  })

  it('-p --mode auto, and --mode full, with an unreadable permissions file end without saying it was answered', async () => {
    await (await openPermissions(home, work)).setTrusted(true)
    const [file = ''] = readdirSync(join(home, 'permissions')).filter((f) => f.endsWith('.json'))
    writeFileSync(join(home, 'permissions', file), '{ not json')
    for (const [flags, name] of [
      [['--mode', 'auto'], 'Auto'],
      [['--mode', 'full'], 'Full access (--mode full)'],
    ] as const) {
      const ran = await run([...model(), ...flags, '-p', 'hi'])
      expect(ran.code).toBe(1)
      expect(ran.stderr).toContain(
        `${name} is for folders you trust, and this folder's answer could not be read. Could not read ${join(home, 'permissions', file)} (fix or delete it):`,
      )
      expect(ran.stderr).not.toContain('answered "No"')
    }
    expect(seen).toHaveLength(0)
  })

  it('-p --mode auto in a folder never answered runs', async () => {
    await writeFile(join(work, 'AGENTS.md'), 'Rule from the folder.')
    const ran = await run([...model(), '--mode', 'auto', '-p', 'hi'])
    expect(ran.code).toBe(0)
    expect(ran.stdout).toContain('All done.')
    expect(JSON.stringify(seen.at(-1)?.body)).toContain('Rule from the folder.')
    const full = await run([...model(), '--mode', 'full', '-p', 'hi'])
    expect(full.code).toBe(0)
  })

  it('-p reads an outside .env only with --allow read_secret', async () => {
    await writeFile(join(outside, '.env'), 'OUTSIDE-CONTENT')
    steps({ tool: 'read', input: { path: join(outside, '.env') } })
    expect((await run([...model(), '-p', 'hi'])).code).toBe(0)
    expect(sent()).toContain('did not allow reading')
    expect(sent()).not.toContain('OUTSIDE-CONTENT')
    seen.length = 0
    expect((await run([...model(), '--allow', 'read_secret', '-p', 'hi'])).code).toBe(0)
    expect(sent()).toContain('OUTSIDE-CONTENT')
  })

  it('--mode full with --allow, and --mode ask with --no-sandbox, are usage errors', async () => {
    const allow = await run([...model(), '--mode', 'full', '--allow', 'read_secret', '-p', 'hi'])
    expect(allow.code).toBe(1)
    expect(allow.stderr.trim()).toBe('--allow has no effect with --mode full; drop one.')
    for (const mode of ['ask', 'auto']) {
      const both = await run([...model(), '--mode', mode, '--no-sandbox', '-p', 'hi'])
      expect(both.code).toBe(1)
      expect(both.stderr.trim()).toBe('--no-sandbox is --mode full: give one of them.')
    }
    expect((await run([...model(), '--mode', 'full', '--no-sandbox', '-p', 'hi'])).code).toBe(0)
    expect(seen).toHaveLength(1)
  })

  it('--mode with an unknown word is a usage error', async () => {
    for (const args of [['-p', 'hi'], ['--plain']]) {
      const ran = await run([...model(), '--mode', 'yolo', ...args])
      expect(ran.code).toBe(1)
      expect(ran.stderr.trim()).toBe('--mode takes ask, auto or full, not "yolo".')
    }
    expect(seen).toHaveLength(0)
  })

  it('-p --add-dir lets the run write there and is not remembered', async (context) => {
    steps({ tool: 'bash', input: { command: `echo here > ${join(outside, 'x.txt')}` } })
    const ran = await run([...model(), '--add-dir', outside, '-p', 'hi'])
    needsSandbox(ran, context)
    expect(ran.code).toBe(0)
    expect(readFileSync(join(outside, 'x.txt'), 'utf8')).toBe('here\n')
    expect((await openPermissions(home, work)).remembered.folders).toEqual([])
  })

  it('--add-dir of the home folder, and of ~/.config/x, end the start with their line', async () => {
    const person = join(outside, 'home')
    mkdirSync(join(person, '.config', 'x'), { recursive: true })
    const env = { HOME: person }
    const homeRan = await run([...model(), '--add-dir', person, '-p', 'hi'], { env })
    expect(homeRan.code).toBe(1)
    expect(homeRan.stderr.trim()).toBe('~ cannot be added: it is your home folder.')
    // In the interface too, before it opens.
    const config = await run([...model(), '--add-dir', join(person, '.config', 'x')], {
      env,
      stdin: 'hello\n',
    })
    expect(config.code).toBe(1)
    expect(config.stderr.trim()).toMatch(/^~\/\.config\/x cannot be added: /)
    const missing = await run([...model(), '--add-dir', join(outside, 'nope'), '-p', 'hi'])
    expect(missing.code).toBe(1)
    expect(missing.stderr.trim()).toBe(`${join(outside, 'nope')} is not there.`)
    expect(seen).toHaveLength(0)
  })

  it('--add-dir in the interface is added and remembered as /add-dir does', async () => {
    await writeConfig(home, { setup: 1 })
    await (await openPermissions(home, work)).setTrusted(true)
    const t = openTerminal(
      [process.execPath, CLI, '--cwd', work, ...model(), '--add-dir', outside],
      {
        cols: 120,
        env: {
          STELLARATOR_HOME: home,
          STELLARATOR_KEYCHAIN: 'off',
          STELLARATOR_SESSION: undefined,
          ANTHROPIC_API_KEY: KEY,
          NODE_ENV: undefined,
        },
      },
    )
    await t.waitFor('Commands and edits work there')
    t.kill()
    await t.exit()
    expect((await openPermissions(home, work)).remembered.folders).toEqual([outside])
  })

  it('nothing a -p run does writes a mode', async () => {
    await writeConfig(home, { mode: 'auto', setup: 1 })
    const before = readFileSync(join(home, 'config.json'))
    for (const mode of [[], ['--mode', 'ask'], ['--mode', 'auto'], ['--mode', 'full']]) {
      await run([...model(), ...mode, '-p', 'hi'])
    }
    expect(readFileSync(join(home, 'config.json')).equals(before)).toBe(true)
  })

  it('with piped input --mode auto is Auto in the interface', async (context) => {
    await writeConfig(home, { setup: 1 })
    steps({ tool: 'bash', input: { command: NEW_HOST } })
    const ran = await run([...model(), '--mode', 'auto'], { stdin: 'go\n' })
    needsSandbox(ran, context)
    expect(ran.stdout).toContain('✓ auto · reach new.example.invalid:443')
    expect(ran.stdout).not.toContain('Needs you: network')
  })

  it('doctor says the mode at start and whether the folder is trusted and wide', async () => {
    const doctor = (env: Json = {}, cwd = work) =>
      run(['doctor', '--model', 'anthropic/claude-haiku-5-5', '--cwd', cwd], { env })
    let ran = await doctor()
    expect(ran.stdout).toContain('✓ Mode at start: ask')
    expect(ran.stdout).toContain('✓ This folder: not answered yet')
    await writeConfig(home, { mode: 'auto' })
    await (await openPermissions(home, work)).setTrusted(true)
    ran = await doctor()
    expect(ran.stdout).toContain('✓ Mode at start: auto')
    expect(ran.stdout).toContain('✓ This folder: trusted')
    await (await openPermissions(home, work)).setTrusted(false)
    expect((await doctor()).stdout).toContain('✓ This folder: not trusted')
    const person = join(outside, 'home')
    mkdirSync(person)
    expect((await doctor({ HOME: person }, person)).stdout).toContain(
      '✓ This folder: not answered yet, wide: read-only to commands',
    )
    // /doctor in an interface started in Full access.
    await (await openPermissions(home, work)).setTrusted(true)
    const full = await run([...model(), '--mode', 'full'], { stdin: '/doctor\n' })
    expect(full.stdout).toContain('Mode at start: full access (--mode full)')
    expect(full.stdout).toContain(
      'Sandbox off (Full access): commands run unprotected · fix: start without --mode full, except in a throwaway container or CI',
    )
  })
})

test('--local is accepted with -p and marks the session local for good', async () => {
  answer = () => messageStream({ text: 'ok' })
  const ran = await run([...ARGS, '--base-url', baseUrl, '--local', '-p', 'hi'])
  expect(ran.code).toBe(0)
  const metas = readdirSync(home, { recursive: true }).filter((n) =>
    String(n).endsWith('meta.json'),
  )
  expect(metas).toHaveLength(1)
  expect(JSON.parse(readFileSync(join(home, String(metas[0])), 'utf8')).local).toBe(true)
  // A later resume without the flag leaves it.
  const again = await run([...ARGS, '--base-url', baseUrl, '--continue', '-p', 'again'])
  expect(again.code).toBe(0)
  expect(JSON.parse(readFileSync(join(home, String(metas[0])), 'utf8')).local).toBe(true)
})
