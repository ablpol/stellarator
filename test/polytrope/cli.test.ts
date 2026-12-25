import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { credentialStore } from '../../src/polytrope/credentials.js'
import { ROUTES, storeId } from '../../src/providers/routes.js'
import { messageStream } from '../fake-anthropic.js'

// The built command as a child process against a small fake of Polytrope's gateway. It is built
// into its own temp folder, so the build test/cli.test.ts makes in dist at the same time cannot
// rewrite a file one of these runs is loading, and a crashed run leaves nothing in the package.
// The folder is an ES module package that finds the package's dependencies through a link.

const PKG = fileURLToPath(new URL('../..', import.meta.url))
let OUT: string
let CLI: string
const TOKEN = 'plt_SECRET-device-token-never-leaks'
const MODEL = 'anthropic/claude-haiku-5-5'

type Json = Record<string, unknown>
type Answer = { status: number; json: Json } | string

/** The gateway's stream: the reply, then `response.completed` with a cost. */
const stream = (text: string) => {
  const response = {
    id: 'gen-1',
    status: 'completed',
    output: [
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      },
    ],
    usage: { input_tokens: 12, output_tokens: 3, cost: 0.00004 },
  }
  return [
    ': keep-alive',
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}`,
    `data: ${JSON.stringify({ type: 'response.completed', response })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

let server: Server
let url: string
let answer: () => Answer
const seen: { path: string; auth: string | undefined; body: Json }[] = []
/** The balance reads (`/v1/me`, `/v1/billing`), kept apart from the gateway calls in `seen`. */
const me: (string | undefined)[] = []
/** The gateway's model list (`/v1/gateway/models`), and the reads of it, kept apart from `seen`. */
let listed: Json[] = []
const lists: (string | undefined)[] = []

beforeAll(async () => {
  const tsc = createRequire(join(PKG, 'package.json')).resolve('typescript/bin/tsc')
  OUT = await mkdtemp(join(tmpdir(), 'stl-gw-cli-build-'))
  CLI = join(OUT, 'out', 'cli.js')
  await writeFile(join(OUT, 'package.json'), '{"type":"module"}\n')
  // The nearest node_modules above the package that holds its dependencies (hoisted or not).
  let modules = join(PKG, 'node_modules')
  while (!existsSync(join(modules, 'zod')) && dirname(dirname(modules)) !== dirname(modules))
    modules = join(dirname(dirname(modules)), 'node_modules')
  await symlink(modules, join(OUT, 'node_modules'), 'dir')
  execFileSync(process.execPath, [tsc, '-p', PKG, '--outDir', join(OUT, 'out')])
  server = createServer((request, response) => {
    let data = ''
    request.on('data', (chunk) => {
      data += chunk
    })
    request.on('end', () => {
      if (request.url === '/v1/gateway/models') {
        lists.push(request.headers.authorization)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ models: listed }))
        return
      }
      if (request.url === '/v1/billing') {
        me.push(request.headers.authorization)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({ balance: { leftCents: 1230, startedCents: 2000 }, usage: null }),
        )
        return
      }
      if (request.url === '/v1/me') {
        me.push(request.headers.authorization)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ email: 'a@example.com', balanceLeftUsd: 12.3 }))
        return
      }
      seen.push({
        path: request.url ?? '',
        auth: request.headers.authorization,
        body: JSON.parse(data || '{}') as Json,
      })
      const a = answer()
      if (typeof a === 'string') {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(a)
      } else {
        response.writeHead(a.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(a.json))
      }
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)
afterAll(async () => {
  server.close()
  // The link is removed, never what it points to.
  if (OUT) await rm(OUT, { recursive: true, force: true })
})

let home: string
let work: string
const store = () => credentialStore({ env: { STELLARATOR_KEYCHAIN: 'off' }, home })
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'stl-gw-cli-home-'))
  work = await mkdtemp(join(tmpdir(), 'stl-gw-cli-work-'))
  seen.length = 0
  me.length = 0
  lists.length = 0
  listed = []
  answer = () => stream('All done.')
  await store().save(url, { token: TOKEN, deviceId: 'dev-1', deviceName: 'ada-laptop' })
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

/**
 * Runs the command with the test home and gateway; no provider key or address of the container's.
 * `stdin` is written whole, or as steps: the first line at once, each next once stdout shows its
 * text, then the end.
 */
function run(
  args: string[],
  extra: Record<string, string> = {},
  stdin: string | [string, string][] = '',
) {
  const {
    ANTHROPIC_BASE_URL: _a,
    ANTHROPIC_API_KEY: _b,
    OPENAI_API_KEY: _c,
    STELLARATOR_SESSION: _d,
    ...rest
  } = process.env
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: work,
    env: {
      ...rest,
      STELLARATOR_HOME: home,
      STELLARATOR_KEYCHAIN: 'off',
      STELLARATOR_POLYTROPE_URL: url,
      ...extra,
    },
  })
  let stdout = ''
  let stderr = ''
  const steps = typeof stdin === 'string' ? [] : [...stdin]
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    const next = steps[0]
    if (!next || !stdout.includes(next[0])) return
    steps.shift()
    if (steps.length > 0) child.stdin.write(next[1])
    else child.stdin.end(next[1])
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  if (typeof stdin === 'string') child.stdin.end(stdin)
  else child.stdin.write(steps.shift()?.[1] ?? '')
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) =>
    child.on('close', (code) => done({ code, stdout, stderr })),
  )
}

/** Every file's text under the session folder. */
function sessionText(): string {
  const dir = join(home, 'sessions')
  if (!existsSync(dir)) return ''
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((name) => {
      const p = join(d, name)
      return statSync(p).isDirectory() ? walk(p) : [readFileSync(p, 'utf8')]
    })
  return walk(dir).join('\n')
}

const ARGS = ['-p', 'hi', '--no-sandbox', '--model', `polytrope/${MODEL}`]

/** The gateway's stream of a call to `read`, its context measured at `inputTokens`. */
const readCall = (inputTokens: number) => {
  const response = {
    id: 'gen-r',
    status: 'completed',
    output: [
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'read',
        arguments: JSON.stringify({ path: 'x.txt' }),
        status: 'completed',
      },
    ],
    usage: { input_tokens: inputTokens, output_tokens: 3, cost: 0.01 },
  }
  return `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`
}

describe('the stored device token, read by a command on a model of another provider', () => {
  const KEY = 'sk-ant-fake-0123456789-never-leaks'
  const ANTHROPIC = ['--no-sandbox', '--model', 'anthropic/claude-haiku-5-5', '--base-url']
  /** The first call prints the credentials file; the second replies. */
  const reads = () => {
    let n = 0
    answer = () =>
      n++ === 0
        ? messageStream({
            tool: 'bash',
            input: { command: `cat '${join(home, 'auth', 'credentials.json')}'` },
          })
        : messageStream({ text: 'Read it.' })
  }

  test('-p redacts it from the model, the session and the job log', async () => {
    reads()
    const ran = await run(['-p', 'hi', ...ANTHROPIC, url], { ANTHROPIC_API_KEY: KEY })
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(2)
    const sent = JSON.stringify(seen[1]?.body)
    expect(sent).toContain('deviceName')
    expect(sent).not.toContain(TOKEN)
    for (const text of [ran.stdout, ran.stderr, sessionText()]) expect(text).not.toContain(TOKEN)
  })

  test('another server’s token in the same file is redacted too, in -p and in export', async () => {
    // As after a /login with STELLARATOR_POLYTROPE_URL set to another server.
    const OTHER = 'plt_OTHER-server-token-never-leaks'
    await store().save('https://staging.polytrope.example', {
      token: OTHER,
      deviceId: 'dev-2',
      deviceName: 'ada-laptop',
    })
    reads()
    const ran = await run(['-p', `hi ${OTHER}`, ...ANTHROPIC, url], { ANTHROPIC_API_KEY: KEY })
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(2)
    const sent = JSON.stringify(seen[1]?.body)
    expect(sent).toContain('staging.polytrope.example')
    // The tool result the model is sent (the person typed the token into the prompt themselves).
    const result = JSON.stringify((seen[1]?.body as { messages?: unknown[] })?.messages?.at(-1))
    expect(result).toContain('deviceName')
    expect(result).not.toContain(OTHER)
    expect(result).not.toContain(TOKEN)
    // What the session keeps is exported with both redacted, the prompt's too.
    const [project = ''] = readdirSync(join(home, 'sessions'))
    const id = readdirSync(join(home, 'sessions', project)).find((n) => !n.includes('.')) ?? ''
    const exported = await run(['export', id, '--out', join(work, 'out.json')])
    expect(exported.code).toBe(0)
    const text = readFileSync(join(work, 'out.json'), 'utf8')
    expect(text).toContain('hi ')
    expect(text).not.toContain(OTHER)
  })

  test('the interface redacts it from the model, the session and /export', async () => {
    reads()
    const ran = await run(
      ['--plain', ...ANTHROPIC, url],
      { ANTHROPIC_API_KEY: KEY },
      'hi\n/export\n',
    )
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(2)
    const sent = JSON.stringify(seen[1]?.body)
    expect(sent).toContain('deviceName')
    expect(sent).not.toContain(TOKEN)
    const exported = readdirSync(work).filter((name) => name.startsWith('stellarator-'))
    expect(exported).toHaveLength(1)
    const texts = [
      ran.stdout,
      ran.stderr,
      sessionText(),
      readFileSync(join(work, exported[0] as string), 'utf8'),
    ]
    for (const text of texts) expect(text).not.toContain(TOKEN)
  })

  test('the interface redacts the token a /login just stored', async () => {
    await store().remove(url)
    let n = 0
    answer = () => {
      const path = seen.at(-1)?.path
      if (path === '/v1/device/code')
        return {
          status: 200,
          json: {
            userCode: 'BCDF-GHJK',
            pollToken: 'poll',
            // Not https, so the sign-in opens no browser on the machine running the tests.
            verificationUri: `${url}/device`,
            expiresIn: 600,
            interval: 1,
          },
        }
      if (path === '/v1/device/token')
        return { status: 200, json: { token: TOKEN, device: { id: 'dev-2', name: 'ada-laptop' } } }
      return n++ === 0
        ? messageStream({
            tool: 'bash',
            input: { command: `cat '${join(home, 'auth', 'credentials.json')}'` },
          })
        : messageStream({ text: 'Read it.' })
    }
    const ran = await run(['--plain', ...ANTHROPIC, url], { ANTHROPIC_API_KEY: KEY }, [
      ['', '/login\n'],
      // The key from the environment is set up, so it is listed first and Polytrope second.
      ['Type a number', '2\n'],
      ['Signed in to Polytrope', 'hi\n'],
    ])
    expect(ran.code).toBe(0)
    const calls = seen.filter((c) => c.path.startsWith('/v1/messages'))
    expect(calls).toHaveLength(2)
    const sent = JSON.stringify(calls[1]?.body)
    expect(sent).toContain('deviceName')
    expect(sent).not.toContain(TOKEN)
    for (const text of [ran.stdout, ran.stderr, sessionText()]) expect(text).not.toContain(TOKEN)
  })
})

test('a bad STELLARATOR_POLYTROPE_URL leaves other models alone, and a polytrope model says what is wrong', async () => {
  const bad = { STELLARATOR_POLYTROPE_URL: 'http://example.com' }
  const KEY = 'sk-ant-fake-0123456789-never-leaks'
  answer = () => messageStream({ text: 'Fine.' })
  const anthropic = ['--no-sandbox', '--model', 'anthropic/claude-haiku-5-5', '--base-url', url]
  const ran = await run(['-p', 'hi', ...anthropic], { ...bad, ANTHROPIC_API_KEY: KEY })
  expect(ran.code).toBe(0)
  expect(ran.stdout).toContain('Fine.')
  expect(ran.stderr).not.toMatch(/Unhandled|at .*\.js:\d+/)
  const ui = await run(['--plain', ...anthropic], { ...bad, ANTHROPIC_API_KEY: KEY }, 'hi\n')
  expect(ui.code).toBe(0)
  expect(ui.stdout).toContain('Fine.')
  expect(ui.stderr).not.toMatch(/Unhandled|at .*\.js:\d+/)
  const polytrope = await run(ARGS, bad)
  expect(polytrope.code).toBe(1)
  expect(polytrope.stderr).toBe(
    'STELLARATOR_POLYTROPE_URL must be an https address, or http on this machine, with nothing after the host.\n',
  )
})

describe('a device token an earlier version kept in the keychain, as base64 of the whole credential', () => {
  const KEY = 'sk-ant-fake-0123456789-never-leaks'
  const ANTHROPIC = ['--no-sandbox', '--model', 'anthropic/claude-haiku-5-5', '--base-url']
  const OLD = Buffer.from(
    JSON.stringify({ token: TOKEN, deviceId: 'dev-1', deviceName: 'ada-laptop' }),
  ).toString('base64')
  /**
   * The command, started with a stand-in keychain whose program (Linux's secret-tool, macOS's security)
   * answers the old value. The value is in the stand-in's source, so no variable of the command's
   * environment holds it.
   */
  const withKeychain = async (args: string[], stdin = '') => {
    const darwin = process.platform === 'darwin'
    const lookup = `process.stdout.write(${JSON.stringify(`${OLD}\n`)})`
    const preload = join(work, 'keychain.mjs')
    await writeFile(
      preload,
      [
        "import cp from 'node:child_process'",
        "import fs from 'node:fs'",
        "import { syncBuiltinESMExports } from 'node:module'",
        `const TOOL = '/usr/bin/${darwin ? 'security' : 'secret-tool'}'`,
        `const LOOKUP = ${JSON.stringify(lookup)}`,
        'const exists = fs.existsSync',
        'fs.existsSync = (p) => p === TOOL || exists(p)',
        'const spawn = cp.spawn',
        'cp.spawn = (cmd, args, o) => cmd === TOOL',
        `  ? spawn(process.execPath, ['-e', args[0] === '${darwin ? 'find-generic-password' : 'lookup'}' ? LOOKUP : ''], o)`,
        '  : spawn(cmd, args, o)',
        'syncBuiltinESMExports()',
        '',
      ].join('\n'),
    )
    // Only the keychain holds it: a file entry would win.
    await store().remove(url)
    return run(
      args,
      { ANTHROPIC_API_KEY: KEY, STELLARATOR_KEYCHAIN: 'on', NODE_OPTIONS: `--import=${preload}` },
      stdin,
    )
  }
  /** The first call prints a file holding the token and the old value; the second replies. */
  const reads = async () => {
    const printed = join(work, 'printed.txt')
    await writeFile(printed, `${TOKEN}\n${OLD}\n`)
    let n = 0
    answer = () =>
      n++ === 0
        ? messageStream({ tool: 'bash', input: { command: `cat '${printed}'` } })
        : messageStream({ text: 'Read it.' })
  }
  const neither = (texts: string[]) => {
    for (const text of texts) {
      expect(text).not.toContain(TOKEN)
      expect(text).not.toContain(OLD)
    }
  }

  test('-p redacts the token and the old value from the model, the session and the job log', async () => {
    await reads()
    const ran = await withKeychain(['-p', 'hi', ...ANTHROPIC, url])
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(2)
    expect(JSON.stringify(seen[1]?.body)).toContain('[redacted]')
    neither([JSON.stringify(seen[1]?.body), ran.stdout, ran.stderr, sessionText()])
  })

  test('the interface redacts both from the model, the session and /export', async () => {
    await reads()
    const ran = await withKeychain(['--plain', ...ANTHROPIC, url], 'hi\n/export\n')
    expect(ran.code).toBe(0)
    expect(seen).toHaveLength(2)
    expect(JSON.stringify(seen[1]?.body)).toContain('[redacted]')
    const exported = readdirSync(work).filter((name) => name.startsWith('stellarator-'))
    expect(exported).toHaveLength(1)
    neither([
      JSON.stringify(seen[1]?.body),
      ran.stdout,
      ran.stderr,
      sessionText(),
      readFileSync(join(work, exported[0] as string), 'utf8'),
    ])
  })

  test('export redacts both', async () => {
    answer = () => messageStream({ text: 'Noted.' })
    const ran = await withKeychain(['-p', `remember ${TOKEN} ${OLD}`, ...ANTHROPIC, url])
    expect(ran.code).toBe(0)
    const [project = ''] = readdirSync(join(home, 'sessions'))
    const id =
      readdirSync(join(home, 'sessions', project)).find((name) => !name.includes('.')) ?? ''
    const exported = await withKeychain(['export', id, '--out', join(work, 'out.json')])
    expect(exported.code).toBe(0)
    const text = readFileSync(join(work, 'out.json'), 'utf8')
    expect(text).toContain('remember')
    neither([text])
  })
})

test("-p compacts at 60% of the context window the gateway's list gives the model", async () => {
  listed = [
    {
      id: MODEL,
      name: 'Haiku',
      contextLength: 100_000,
      pricing: { promptPerMillion: 1, completionPerMillion: 5 },
    },
  ]
  expect((await run(ARGS)).code).toBe(0)
  expect((await run([...ARGS, '--continue'])).code).toBe(0)
  seen.length = 0
  // 80k tokens: under the 90k this model compacts at by its price, over 60% of its 100k window.
  let n = 0
  answer = () => (n++ === 0 ? readCall(80_000) : stream('All done.'))
  const ran = await run([...ARGS, '--continue'])
  expect(ran.code).toBe(0)
  // The call, the summary, then the reply.
  expect(seen).toHaveLength(3)
  expect(JSON.stringify(seen[1]?.body)).toContain('summar')
  expect(lists).toContain(`Bearer ${TOKEN}`)
})

test('a turn runs through the gateway with the device token, which is shown and kept nowhere', async () => {
  const ran = await run(ARGS)
  expect(ran.code).toBe(0)
  expect(ran.stdout).toBe('All done.\n')
  expect(ran.stderr).toMatch(
    / · cost is the provider's price, before Polytrope's markup; a call cut off mid-stream is billed by Polytrope at what the provider charged and is not counted here\n$/,
  )
  expect(seen).toHaveLength(1)
  expect(seen[0]?.path).toBe('/v1/gateway/responses')
  expect(seen[0]?.auth).toBe(`Bearer ${TOKEN}`)
  expect(seen[0]?.body.model).toBe(MODEL)
  const sessions = sessionText()
  expect(sessions).not.toBe('')
  for (const text of [ran.stdout, ran.stderr, sessions]) expect(text).not.toContain(TOKEN)
})

test('a refusal is its message on one plain line, exit 1', async () => {
  answer = () => ({
    status: 402,
    json: {
      error: {
        code: 'balance_empty',
        message: 'Your balance is $0. Top up in Polytrope to keep going.',
      },
    },
  })
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe('Your balance is $0. Top up in Polytrope to keep going.\n')
  expect(ran.stdout).toBe('')
})

test('a refusal is escaped before the terminal shows it', async () => {
  answer = () => ({
    status: 402,
    json: { error: { code: 'balance_empty', message: 'Top up\x1b]52;c;aGk=\x07 now.' } },
  })
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe('Top up\\x1b]52;c;aGk=\\x07 now.\n')
})

test('a refusal that quotes the token is masked', async () => {
  answer = () => ({
    status: 400,
    json: { error: { code: 'model_refused', message: `bad token ${TOKEN}` } },
  })
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe('bad token ****\n')
})

test('unauthenticated says to sign in and removes the stored token', async () => {
  answer = () => ({
    status: 401,
    json: { error: { code: 'unauthenticated', message: 'Sign in to continue.' } },
  })
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe('Sign in to continue. Run stellarator login.\n')
  expect(await store().load(url)).toBeNull()
})

test('with nothing stored the command says to sign in, before any request', async () => {
  await store().remove(url)
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe('Not signed in to Polytrope. Run stellarator login.\n')
  expect(seen).toHaveLength(0)
})

test('--base-url with polytrope is refused; --budget is not', async () => {
  let ran = await run([...ARGS, '--base-url', url])
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe('polytrope takes its address from STELLARATOR_POLYTROPE_URL.\n')
  ran = await run([...ARGS, '--budget', '1'])
  expect(ran.code).toBe(0)
  expect(ran.stdout).toContain('All done.')
})

test('a stream cut off before its completion ends the run with one line, asked once', async () => {
  answer = () => `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hel' })}\n\n`
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe(
    "The model's answer was cut off. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count.\n",
  )
  expect(seen).toHaveLength(1)
})

test("a stream that fails mid-stream ends the run with the provider's words and the bill, asked once", async () => {
  answer = () =>
    `data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'server_error', message: 'Upstream died.' } } })}\n\n`
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe(
    'Upstream died. Polytrope bills a call that fails mid-stream at what the provider charged, which this command cannot count.\n',
  )
  expect(seen).toHaveLength(1)
})

/** A completed call that runs one command, then whatever `then` answers. */
const toolThen = (then: string) => {
  let n = 0
  const response = {
    id: 'gen-0',
    status: 'completed',
    output: [
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call-1',
        name: 'bash',
        arguments: JSON.stringify({ command: 'true' }),
        status: 'completed',
      },
    ],
    usage: { input_tokens: 1200, output_tokens: 30, cost: 0.002 },
  }
  return () =>
    n++ === 0
      ? `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`
      : then
}
const NOTE =
  " · cost is the provider's price, before Polytrope's markup; a call cut off mid-stream is billed by Polytrope at what the provider charged and is not counted here"

test('a run cut off after it spent something shows what it spent, with the note', async () => {
  answer = toolThen(
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hel' })}\n\n`,
  )
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  const [line, spent, ...rest] = ran.stderr.split('\n')
  expect(line).toBe(
    "The model's answer was cut off. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count.",
  )
  expect(spent).toMatch(/^haiku-5\.5 · 1 step · 1\.2k in, 0% cached · 30 out · \$0\.002 · \d+ s/)
  expect(spent?.endsWith(NOTE)).toBe(true)
  expect(rest).toEqual([''])
  expect(seen).toHaveLength(2)
})

test('json output shows no receipt after an error, as before', async () => {
  answer = toolThen(
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hel' })}\n\n`,
  )
  const ran = await run([...ARGS, '--output-format', 'json'])
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe(
    "The model's answer was cut off. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count.\n",
  )
})

test('json output says what the cost is', async () => {
  const ran = await run([...ARGS, '--output-format', 'json'])
  expect(ran.code).toBe(0)
  expect(JSON.parse(ran.stdout).costIs).toBe("the provider's price, before Polytrope's markup")
})

const RESTARTING = `data: ${JSON.stringify({ type: 'error', code: 'restarting', message: 'Polytrope is restarting.' })}\n\n`

test('a Polytrope restart mid-stream is asked again once, and the receipt says so', async () => {
  let n = 0
  answer = () => (n++ === 0 ? RESTARTING : stream('All done.'))
  const ran = await run(ARGS)
  expect(ran.code).toBe(0)
  expect(ran.stdout).toBe('All done.\n')
  expect(ran.stderr).toMatch(/ · 1 call cut off by a Polytrope restart, billed separately\n$/)
  expect(seen).toHaveLength(2)
})

test('under --budget a restart ends the run with one line, never asked again', async () => {
  let n = 0
  answer = () => (n++ === 0 ? RESTARTING : stream('All done.'))
  const ran = await run([...ARGS, '--budget', '1'])
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe(
    'Polytrope restarted during a model call; it bills the call at what the provider charged, which this command cannot count.\n',
  )
  expect(seen).toHaveLength(1)
})

test('an error frame is escaped, masked and said to be billed before the terminal shows it', async () => {
  answer = () =>
    `data: ${JSON.stringify({ type: 'error', code: 400, message: `bad\x1b[2K ${TOKEN}` })}\n\n`
  const ran = await run(ARGS)
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe(
    'bad\\x1b[2K **** Polytrope bills a call that fails mid-stream at what the provider charged, which this command cannot count.\n',
  )
})

test('signed in with no key and no --model, -p runs on the gateway model; under an agent it sends nothing', async () => {
  const ran = await run(['-p', 'hi', '--no-sandbox'])
  expect(ran.code).toBe(0)
  expect(ran.stdout).toBe('All done.\n')
  expect(seen).toHaveLength(1)
  expect(seen[0]?.path).toBe('/v1/gateway/responses')
  expect(seen[0]?.body.model).toBe('anthropic/claude-haiku-5.5')
  seen.length = 0
  const guarded = await run(['-p', 'hi', '--no-sandbox'], { STELLARATOR_SESSION: '1' })
  expect(guarded.code).toBe(1)
  expect(guarded.stderr).toContain('ANTHROPIC_API_KEY is not set')
  expect(seen).toHaveLength(0)
})

test('signed in, a model that needs a missing key names the gateway model to run instead, never a sign-in', async () => {
  const gateway = 'polytrope/anthropic/claude-haiku-5.5'
  for (const [args, line] of [
    [['--model', MODEL], `ANTHROPIC_API_KEY is not set. Set it, or run with --model ${gateway}.`],
    [
      ['--base-url', 'https://proxy.example'],
      `ANTHROPIC_API_KEY is not set. Set it, or run with --model ${gateway} and no --base-url.`,
    ],
    [
      ['--model', 'openai-chat/x', '--base-url', 'https://openrouter.ai/api/v1'],
      `OPENAI_API_KEY is not set. Set it, or run with --model ${gateway} and no --base-url.`,
    ],
  ] as const) {
    const ran = await run(['-p', 'hi', '--no-sandbox', ...args])
    expect(ran.code).toBe(1)
    expect(ran.stderr).toBe(`${line}\n`)
  }
  // Under an agent's command the account cannot be used at all: only the key can help.
  const guarded = await run(['-p', 'hi', '--no-sandbox', '--model', MODEL], {
    STELLARATOR_SESSION: '1',
  })
  expect(guarded.code).toBe(1)
  expect(guarded.stderr).toBe('ANTHROPIC_API_KEY is not set.\n')
  expect(seen).toHaveLength(0)
})

test('`stellarator doctor` signed in with no key checks the gateway model, and passes', async () => {
  const ran = await run(['doctor'])
  expect(ran.stdout).toContain(
    '✓ polytrope/anthropic/claude-haiku-5.5: runs on the Polytrope sign-in',
  )
  expect(ran.code).toBe(ran.stdout.includes('▲ Sandbox unavailable') ? 1 : 0)
})

test('inside a command an agent runs, the polytrope provider refuses before any request', async () => {
  const ran = await run(ARGS, { STELLARATOR_SESSION: '1' })
  expect(ran.code).toBe(1)
  expect(ran.stderr).toBe('A command run by an agent cannot use the Polytrope account.\n')
  expect(seen).toHaveLength(0)
})

// ---- in the interface ----

const UI = ['--plain', '--model', `polytrope/${MODEL}`]
const NOT_HERE =
  "Signing in to Polytrope is not available here: in the demo, or under an agent's command."

test('the interface runs a polytrope model through the gateway, with the sandbox, and its receipt notes the markup', async () => {
  const ran = await run(UI, {}, 'hello\n')
  expect(ran.code).toBe(0)
  expect(ran.stdout).toContain('All done.')
  expect(ran.stdout).toMatch(/haiku-5\.5 · 0 steps · .* · \d+ s · cost is the provider's price/)
  expect(ran.stdout).toContain(NOTE)
  expect(seen).toHaveLength(1)
  expect(seen[0]?.auth).toBe(`Bearer ${TOKEN}`)
  expect(seen[0]?.body.model).toBe(MODEL)
  // The balance is read with the device token at start and after the turn.
  expect(me).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`])
  // The sandbox was opened for the session.
  expect(readdirSync(home)).toContain('run')
  for (const text of [ran.stdout, ran.stderr, sessionText()]) expect(text).not.toContain(TOKEN)
})

test("the interface refuses a polytrope model under an agent's command, and says to sign in when nothing is stored", async () => {
  const guarded = await run(UI, { STELLARATOR_SESSION: '1' }, 'hello\n')
  expect(guarded.code).toBe(0)
  expect(guarded.stdout).toContain(
    'Needs you: A command run by an agent cannot use the Polytrope account.',
  )
  await store().remove(url)
  const out = await run(UI, {}, 'hello\n')
  expect(out.stdout).toContain('Needs you: Not signed in to Polytrope. Run stellarator login.')
  expect(seen).toHaveLength(0)
})

test("under an agent's command the interface's /login and /logout are not available, and the token stays", async () => {
  const ran = await run(UI, { STELLARATOR_SESSION: '1' }, '/logout\n/login\n')
  expect(ran.stdout.split(NOT_HERE).length - 1).toBe(2)
  expect((await store().load(url))?.token).toBe(TOKEN)
  expect(seen).toHaveLength(0)
})

test("in the interface a refusal is Polytrope's own line, and unauthenticated removes the token", async () => {
  answer = () => ({
    status: 402,
    json: {
      error: {
        code: 'balance_empty',
        message: 'Your balance is $0. Top up in Polytrope to keep going.',
      },
    },
  })
  let ran = await run(UI, {}, 'hello\n')
  expect(ran.stdout).toContain(
    "Needs you: Your balance is $0. Top up in Polytrope to keep going. Polytrope's top-up page: https://polytrope.ai/receipts?add=credits; /model picks another model.\n",
  )
  expect(ran.stdout).not.toContain('The model API answered')
  answer = () => ({
    status: 401,
    json: { error: { code: 'unauthenticated', message: 'Sign in to continue.' } },
  })
  ran = await run(UI, {}, 'hello\n')
  expect(ran.stdout).toContain('Needs you: Sign in to continue. Run stellarator login.')
  expect(await store().load(url)).toBeNull()
})

test('export redacts the stored device token', async () => {
  const ran = await run([
    '-p',
    `remember ${TOKEN}`,
    '--no-sandbox',
    '--model',
    `polytrope/${MODEL}`,
  ])
  expect(ran.code).toBe(0)
  // The one session's folder: <home>/sessions/<project>/<id>.
  const [project = ''] = readdirSync(join(home, 'sessions'))
  const id = readdirSync(join(home, 'sessions', project)).find((name) => !name.includes('.')) ?? ''
  const exported = await run(['export', id, '--out', join(work, 'out.json')])
  expect(exported.code).toBe(0)
  const text = readFileSync(join(work, 'out.json'), 'utf8')
  expect(text).toContain('remember')
  expect(text).not.toContain(TOKEN)
})

test("--demo's /model reaches neither the stored token nor Polytrope", async () => {
  const ran = await run(['--demo', '--plain'], {}, '/model\n\n')
  expect(ran.stdout).toContain('Model')
  expect(ran.stdout).not.toContain('polytrope/')
  expect(seen).toHaveLength(0)
})

test("--demo's /model reads no stored key and lists no route for one", async () => {
  await store().saveRoute('openai', 'sk-demo-test-0123456789abcdef')
  const ran = await run(['--demo', '--plain'], {}, '/model\n\n')
  expect(ran.stdout).toContain('Model')
  expect(ran.stdout).not.toContain('openai/')
  expect(ran.stdout).not.toContain('OpenAI')
})

describe('stellarator login key, the built command', () => {
  const SENTINEL = `sk-ant-sentinel-${'Z9'.repeat(20)}4f2a`
  const HEAD = SENTINEL.slice(0, -4)
  const chat = () => ['login', 'key', 'openai-chat', `${url}/v1`]
  /** The name a key saved with Another address at `address` is kept under. */
  const chatId = (address: string) =>
    storeId(ROUTES.find((r) => r.id === 'openai-chat') as (typeof ROUTES)[number], address)
  const quiet = (ran: { stdout: string; stderr: string }) => {
    expect(ran.stdout).not.toContain(HEAD)
    expect(ran.stderr).not.toContain(HEAD)
  }

  test('the key is in no output and no argv, and goes only to its own address', async () => {
    answer = () => ({ status: 200, json: { data: [{ id: 'local-1' }] } })
    const ran = await run(chat(), {}, `${SENTINEL}\n`)
    expect(ran.code).toBe(0)
    expect(ran.stdout).toContain('✓ The key for 127.0.0.1:')
    quiet(ran)
    expect(seen.map((s) => [s.path, s.auth])).toEqual([['/v1/models', `Bearer ${SENTINEL}`]])
    expect(await store().readRoute(chatId(`${url}/v1`))).toBe(SENTINEL)
    expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))).toEqual({
      model: 'openai-chat/local-1',
      routes: { 'openai-chat': { baseUrl: `${url}/v1` } },
    })
    expect(statSync(join(home, 'auth', 'credentials.json')).mode & 0o777).toBe(0o600)
    expect(sessionText()).not.toContain(HEAD)
  })

  /**
   * A stand-in for Linux's secret-tool, one for the whole machine as the real keychain is: its entries
   * live in `work`, whatever STELLARATOR_HOME says. Answers the environment that turns it on, and the
   * log of its calls.
   */
  const fakeKeychain = async () => {
    const log = join(work, 'keychain.log')
    const tool = join(work, 'fake-secret-tool.mjs')
    await writeFile(
      tool,
      [
        "import fs from 'node:fs'",
        'const [verb, ...rest] = process.argv.slice(2)',
        `const slot = ${JSON.stringify(join(work, 'slot-'))} + Buffer.from(rest.at(-1) ?? '').toString('hex')`,
        "const input = verb === 'store' ? fs.readFileSync(0, 'utf8') : ''",
        `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), input }) + '\\n')`,
        "if (verb === 'store') fs.writeFileSync(slot, input)",
        "else if (verb === 'lookup') { if (!fs.existsSync(slot)) process.exit(1); process.stdout.write(fs.readFileSync(slot, 'utf8')) }",
        "else if (verb === 'clear') fs.rmSync(slot, { force: true })",
        'else process.exit(1)',
        '',
      ].join('\n'),
    )
    const preload = join(work, 'keychain.mjs')
    await writeFile(
      preload,
      [
        "import cp from 'node:child_process'",
        "import fs from 'node:fs'",
        "import { syncBuiltinESMExports } from 'node:module'",
        "const TOOL = '/usr/bin/secret-tool'",
        'const exists = fs.existsSync',
        'fs.existsSync = (p) => p === TOOL || exists(p)',
        'const spawn = cp.spawn',
        `cp.spawn = (cmd, args, o) => cmd === TOOL ? spawn(process.execPath, [${JSON.stringify(tool)}, ...args], o) : spawn(cmd, args, o)`,
        'syncBuiltinESMExports()',
        '',
      ].join('\n'),
    )
    return { env: { STELLARATOR_KEYCHAIN: 'on', NODE_OPTIONS: `--import=${preload}` }, log }
  }

  test('says which model it remembered, when the address’s list chose it', async () => {
    answer = () => ({ status: 200, json: { data: [{ id: 'embed-1' }, { id: 'chat-1' }] } })
    const ran = await run(chat(), {}, `${SENTINEL}\n`)
    expect(ran.code).toBe(0)
    expect(ran.stdout).toContain('Remembered openai-chat/embed-1; --model or /model changes it.')
    quiet(ran)
  })

  // The stand-in is Linux's secret-tool; macOS's `security` takes its value in its own script.
  test.runIf(process.platform === 'linux')(
    'the keychain program sees the key on its stdin only, never in its arguments',
    async () => {
      const { env, log } = await fakeKeychain()
      answer = () => ({ status: 200, json: { data: [{ id: 'local-1' }] } })
      const ran = await run(chat(), env, `${SENTINEL}\n`)
      expect(ran.code).toBe(0)
      expect(ran.stdout).toContain('It is in the keychain.')
      quiet(ran)
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { args: string[]; input: string })
      expect(calls.length).toBeGreaterThan(0)
      for (const call of calls) expect(call.args.join(' ')).not.toContain(HEAD)
      expect(calls.some((c) => c.input === SENTINEL)).toBe(true)
      expect(readFileSync(join(home, 'auth', 'credentials.json'), 'utf8')).not.toContain(HEAD)
    },
  )

  test.runIf(process.platform === 'linux')(
    'two homes saving two addresses in one keychain each send their own key, and a home naming another address sends none',
    async () => {
      const { env } = await fakeKeychain()
      const SECOND = `sk-oai-second-${'Y8'.repeat(20)}9c1b`
      const [b, c] = await Promise.all([
        mkdtemp(join(tmpdir(), 'stl-gw-cli-home-')),
        mkdtemp(join(tmpdir(), 'stl-gw-cli-home-')),
      ])
      try {
        answer = () => ({ status: 200, json: { data: [{ id: 'local-1' }] } })
        const login = (home: string, address: string, key: string) =>
          run(
            ['login', 'key', 'openai-chat', address],
            { ...env, STELLARATOR_HOME: home },
            `${key}\n`,
          )
        expect((await login(home, `${url}/a/v1`, SENTINEL)).code).toBe(0)
        expect((await login(b, `${url}/b/v1`, SECOND)).code).toBe(0)
        await writeFile(
          join(c, 'config.json'),
          JSON.stringify({ routes: { 'openai-chat': { baseUrl: `${url}/c/v1` } } }),
        )
        seen.length = 0
        const models = (home: string) =>
          run(['models', 'openai-chat'], { ...env, STELLARATOR_HOME: home })
        expect((await models(home)).code).toBe(0)
        expect((await models(b)).code).toBe(0)
        const stranger = await models(c)
        expect(stranger.code).toBe(1)
        quiet(stranger)
        expect(seen.map((s) => [s.path, s.auth])).toEqual([
          ['/a/v1/models', `Bearer ${SENTINEL}`],
          ['/b/v1/models', `Bearer ${SECOND}`],
        ])
      } finally {
        await Promise.all([b, c].map((d) => rm(d, { recursive: true, force: true })))
      }
    },
  )

  test.runIf(process.platform === 'linux')(
    'a key the keychain holds is masked in an export whether or not config.json lists its route',
    async () => {
      const { env } = await fakeKeychain()
      // No known key's shape, so only the list of stored values can mask them.
      const ANY = `qz${'Z9'.repeat(20)}4f2a`
      // The stand-in keeps each entry in a file named after its account.
      const slot = (account: string) => join(work, `slot-${Buffer.from(account).toString('hex')}`)
      await writeFile(slot('route:anthropic'), ANY)
      await writeFile(
        join(home, 'config.json'),
        JSON.stringify({ routes: { 'openai-chat': { baseUrl: `${url}/v1` } } }),
      )
      const ran = await run(
        ['-p', `remember ${ANY}`, '--no-sandbox', '--model', `polytrope/${MODEL}`],
        env,
      )
      expect(ran.code).toBe(0)
      // The one session's folder: <home>/sessions/<project>/<id>.
      const [project = ''] = readdirSync(join(home, 'sessions'))
      const id =
        readdirSync(join(home, 'sessions', project)).find((name) => !name.includes('.')) ?? ''
      const out = join(work, 'out.json')
      expect((await run(['export', id, '--out', out], env)).code).toBe(0)
      const text = readFileSync(out, 'utf8')
      expect(text).toContain('remember')
      expect(text).not.toContain(ANY.slice(0, -4))
    },
  )

  test('a key given as a word is refused without being printed', async () => {
    const ran = await run(['login', 'key', 'anthropic', SENTINEL], {}, `${SENTINEL}\n`)
    expect(ran.code).toBe(1)
    expect(ran.stderr).toMatch(/^Usage: stellarator login\b/)
    quiet(ran)
    expect(seen).toHaveLength(0)
    expect(await store().readRoute('anthropic')).toBeNull()
  })

  test('a provider that echoes the key in its 401 is not quoted', async () => {
    answer = () => ({ status: 401, json: { error: { message: `bad key ${SENTINEL}` } } })
    const ran = await run(chat(), {}, `${SENTINEL}\n`)
    expect(ran.code).toBe(1)
    expect(ran.stdout).toBe(`▲ ${new URL(url).host} refused this key (401).\n`)
    quiet(ran)
    expect(await store().readRoute(chatId(`${url}/v1`))).toBeNull()
  })

  test('a provider that echoes the key in a 429 is masked', async () => {
    answer = () => ({ status: 429, json: { error: { message: `slow down ${SENTINEL}` } } })
    const ran = await run(chat(), {}, `${SENTINEL}\n`)
    expect(ran.stdout).toContain('could not be checked.')
    quiet(ran)
  })

  test('logout <route> and logout --all through the command', async () => {
    await store().saveRoute('openai', SENTINEL)
    await writeFile(join(home, 'config.json'), '{"routes":{"openai":{}}}')
    const ran = await run(['logout', 'openai'])
    expect(ran.code).toBe(0)
    expect(ran.stderr).toBe('Removed the OpenAI key.\n')
    expect(await store().readRoute('openai')).toBeNull()
    answer = () => ({ status: 200, json: {} })
    const all = await run(['logout', '--all'])
    expect(all.code).toBe(0)
    expect(all.stderr).toContain('Signed out of Polytrope.')
    expect(all.stderr).not.toContain('Still set up')
  })
})
