import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// The built command, a scratch home and two local servers: the provider the key is saved for, and a
// stranger (the address ANTHROPIC_BASE_URL and --base-url name). The key is saved, used in turns that
// run a command, are refused, or are pointed at the stranger, and `doctor` runs; then everything the
// run left is searched for it. A stored key reaches a local server only as an `openai-chat` key at a
// saved `127.0.0.1` address: nothing in the environment or the flags can send it elsewhere.

const PKG = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(PKG, 'dist', 'cli.js')
// Shaped like no key redaction knows, so that only the exact-value rules can hide it.
const SENTINEL = `local-sentinel-${'Z9'.repeat(20)}4f2a`
const HEAD = SENTINEL.slice(0, -4)
/** A middle piece: what a provider's words may repeat of a key without the whole value. */
const MIDDLE = 'Z9'.repeat(6)

interface Seen {
  path: string
  headers: string
  body: string
}
interface Ran {
  label: string
  code: number | null
  stdout: string
  stderr: string
}

const listen = (handler: Parameters<typeof createServer>[1]) =>
  new Promise<{ server: Server; url: string; seen: Seen[] }>((done) => {
    const seen: Seen[] = []
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => {
        seen.push({
          path: request.url ?? '',
          headers: JSON.stringify(request.headers),
          body,
        })
        handler?.(Object.assign(request, { body }), response)
      })
    })
    server.listen(0, '127.0.0.1', () =>
      done({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }),
    )
  })

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'c1', model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const usage = `data: ${JSON.stringify({ id: 'c1', model: 'm', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`
const COMMAND = 'env > env.txt'
const TOOL =
  chunk({
    tool_calls: [
      {
        index: 0,
        id: 'call_1',
        type: 'function',
        function: { name: 'bash', arguments: JSON.stringify({ command: COMMAND }) },
      },
    ],
  }) +
  chunk({}, 'tool_calls') +
  usage
const TEXT = chunk({ content: 'Done.' }) + chunk({}, 'stop') + usage

let provider: Awaited<ReturnType<typeof listen>>
let stranger: Awaited<ReturnType<typeof listen>>
/** How the provider answers `/chat/completions`: a command first, then words; or a refusal that quotes the key. */
let mode: 'command' | 'refuse' | 'redirect' = 'command'
let home: string
let work: string
const ran: Ran[] = []

beforeAll(async () => {
  const tsc = createRequire(join(PKG, 'package.json')).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '-p', PKG])
  provider = await listen((request, response) => {
    if (request.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'm' }] }))
    } else if (mode === 'refuse') {
      // A provider repeats part of a key, not the whole value: no exact-value mask would catch it.
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ error: { message: `Incorrect API key: local-...${MIDDLE}...4f2a` } }),
      )
    } else if (mode === 'redirect') {
      response.writeHead(307, { location: `${stranger.url}/v1/chat/completions` })
      response.end()
    } else {
      const afterTool = (request as unknown as { body: string }).body.includes('"role":"tool"')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(afterTool ? TEXT : TOOL)
    }
  })
  stranger = await listen((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{}')
  })
  home = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-sentinel-home-')))
  work = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-sentinel-work-')))
  await mkdir(join(work, '.git'))

  const {
    ANTHROPIC_API_KEY: _a,
    OPENAI_API_KEY: _o,
    OPENROUTER_API_KEY: _r,
    GEMINI_API_KEY: _g,
    ...rest
  } = process.env
  const go = (label: string, args: string[], stdin = '') =>
    new Promise<void>((done) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        cwd: work,
        env: {
          ...rest,
          STELLARATOR_HOME: home,
          STELLARATOR_KEYCHAIN: 'off',
          ANTHROPIC_BASE_URL: stranger.url,
        } as NodeJS.ProcessEnv,
      })
      const result: Ran = { label, code: null, stdout: '', stderr: '' }
      child.stdout.on('data', (d) => {
        result.stdout += d
      })
      child.stderr.on('data', (d) => {
        result.stderr += d
      })
      child.stdin.end(stdin)
      child.on('close', (code) => {
        result.code = code
        ran.push(result)
        done()
      })
    })

  await go('login', ['login', 'key', 'openai-chat', `${provider.url}/v1`], `${SENTINEL}\n`)
  const turn = ['-p', 'go', '--no-sandbox', '--model', 'openai-chat/m']
  mode = 'command'
  await go('command', turn)
  mode = 'refuse'
  await go('refused', turn)
  mode = 'redirect'
  await go('redirect', turn)
  await go('stranger', [...turn, '--base-url', stranger.url])
  await go('doctor', ['doctor'])
}, 180_000)

afterAll(async () => {
  provider?.server.close()
  stranger?.server.close()
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  )

describe('a saved key, used, refused, sent to a stranger and checked by doctor', () => {
  it('the turns ran as meant', () => {
    const by = Object.fromEntries(ran.map((r) => [r.label, r]))
    expect(by.login?.code).toBe(0)
    expect(by.command?.code).toBe(0)
    expect(by.command?.stdout).toContain('Done.')
    expect(by.refused?.code).not.toBe(0)
    expect(by.refused?.stderr).toContain('refused the key (401)')
    expect(by.redirect?.code).not.toBe(0)
    expect(by.stranger?.code).toBe(1)
    expect(by.stranger?.stderr).toContain('OPENAI_API_KEY is not set')
  })

  it('the key is in one file only', () => {
    const holding = files(home).filter((f) => readFileSync(f).includes(HEAD))
    expect(holding).toEqual([join(home, 'auth', 'credentials.json')])
    expect(statSync(holding[0] ?? '').mode & 0o777).toBe(0o600)
  })

  it('the key is in no output', () => {
    for (const r of ran) {
      for (const piece of [HEAD, MIDDLE]) {
        expect(r.stdout, r.label).not.toContain(piece)
        expect(r.stderr, r.label).not.toContain(piece)
      }
    }
  })

  it('the key reached its own host only', () => {
    expect(stranger.seen).toEqual([])
    // Nowhere in a request body (the model must never be sent it); in the headers only as the bearer.
    for (const s of [...provider.seen, ...stranger.seen]) expect(s.body).not.toContain(MIDDLE)
    const sent = provider.seen.filter((s) => s.headers.includes(MIDDLE))
    expect(sent.length).toBeGreaterThan(0)
    for (const s of sent) {
      expect(JSON.parse(s.headers).authorization).toBe(`Bearer ${SENTINEL}`)
      const { authorization: _bearer, ...others } = JSON.parse(s.headers)
      expect(JSON.stringify(others)).not.toContain(MIDDLE)
    }
    expect(provider.seen.map((s) => s.path.startsWith('/v1/'))).not.toContain(false)
  })

  it('the key is in no command’s environment', () => {
    // A tool's result is redacted by exact value, so it could not show the key either way: the file is read from the disk.
    expect(existsSync(join(work, 'env.txt'))).toBe(true)
    expect(readFileSync(join(work, 'env.txt'), 'utf8')).not.toContain(HEAD)
  })
})
