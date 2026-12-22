import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer as createHttp, type Server as HttpServer } from 'node:http'
import { createRequire } from 'node:module'
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { machineDir } from '../../src/machine-service/config.js'
import {
  type FromSession,
  fromSessionSchema,
  socketPath,
} from '../../src/machine-service/socket.js'
import { openPermissions } from '../../src/session/permissions.js'
import { openSession, projectDir } from '../../src/session/session.js'
import { messageStream } from '../fake-anthropic.js'

// The built command as `stellarator machine session`, a child with no terminal, as the service starts it: the start
// on its stdin, a fake of Anthropic's API as the model, and a Unix socket server on the home's socket as the service.

const PKG = fileURLToPath(new URL('../..', import.meta.url))
const OUT = join(PKG, 'node_modules', '.served-dist')
const CLI = join(OUT, 'cli.js')
const KEY = 'sk-ant-fake-0123456789-served-session'
const MODEL = 'anthropic/claude-haiku-5-5'
vi.setConfig({ testTimeout: 40_000 })

type Of<T extends FromSession['type']> = Extract<FromSession, { type: T }>

let model: HttpServer
let modelUrl: string
/** Each request's body, as the model got it. */
const asked: string[] = []
/** The answer to the `n`th request. */
let answer: (n: number) => string = () => messageStream({ text: 'Done.' })

beforeAll(async () => {
  const tsc = createRequire(join(PKG, 'package.json')).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '-p', PKG, '--outDir', OUT])
  model = createHttp((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      asked.push(body)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(answer(asked.length - 1))
    })
  })
  await new Promise<void>((done) => model.listen(0, '127.0.0.1', done))
  modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}`
}, 120_000)
afterAll(() => {
  model.close()
})

let home: string
let work: string
let outside: string
let service: Server | undefined
const conns: { socket: Socket; got: FromSession[]; say(m: unknown): void }[] = []
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'st-sv-')))
  // The project and the folder outside it, both outside the temporary folder, which any project may write.
  const base = (await realpath(tmpdir())).startsWith('/var/tmp') ? homedir() : '/var/tmp'
  work = await realpath(await mkdtemp(join(base, 'stellarator-served-work-')))
  outside = await realpath(await mkdtemp(join(base, 'stellarator-served-outside-')))
  asked.length = 0
  answer = () => messageStream({ text: 'Done.' })
  conns.length = 0
  machineDir(home)
  service = createServer((socket) => {
    const conn = {
      socket,
      got: [] as FromSession[],
      say: (m: unknown) => void socket.write(`${JSON.stringify(m)}\n`),
    }
    conns.push(conn)
    let rest = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      rest += chunk
      for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
        const line = fromSessionSchema.parse(JSON.parse(rest.slice(0, at)))
        rest = rest.slice(at + 1)
        conn.got.push(line)
        if (line.type === 'hello') conn.say({ type: 'attached', online: true })
      }
    })
    socket.on('error', () => {})
  })
  await new Promise<void>((done) => service?.listen(socketPath(home), done))
})
/** Every child started; one a failed test left running is killed after it. */
const children: ReturnType<typeof spawn>[] = []
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL')
  for (const conn of conns) conn.socket.destroy()
  await new Promise<void>((done) => (service ? service.close(() => done()) : done()))
  service = undefined
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const until = async (check: () => unknown, ms = 20_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${check.toString()}`)
    await sleep(20)
  }
}
const of = <T extends FromSession['type']>(type: T): Of<T>[] =>
  conns.flatMap((c) => c.got).filter((m): m is Of<T> => m.type === type)
const hello = async () => {
  await until(() => of('hello').length)
  return of('hello')[0] as Of<'hello'>
}

/** The environment a session from the service gets: the model's key and address, the test home, no terminal. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const { ANTHROPIC_BASE_URL: _a, STELLARATOR_SESSION: _b, ...rest } = process.env
  return {
    ...rest,
    ANTHROPIC_API_KEY: KEY,
    ANTHROPIC_BASE_URL: modelUrl,
    STELLARATOR_HOME: home,
    STELLARATOR_KEYCHAIN: 'off',
    ...extra,
  }
}

/** `stellarator machine session` with `start` as its first line on stdin. */
function serve(start: Record<string, unknown>, extra: Record<string, string> = {}) {
  const child = spawn(process.execPath, [CLI, 'machine', 'session'], {
    cwd: work,
    env: env(extra),
  })
  children.push(child)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  child.stdin.end(`${JSON.stringify(start)}\n`)
  const code = new Promise<number | null>((done) => child.on('close', done))
  return {
    child,
    code,
    out: () => stdout,
    err: () => stderr,
  }
}

/** Every session folder under the home. */
const sessionsIn = (cwd: string) =>
  existsSync(projectDir(home, cwd))
    ? readdirSync(projectDir(home, cwd)).filter((name) => !name.includes('.'))
    : []

/** Tells the session to leave and waits for it to end. */
async function leave(run: ReturnType<typeof serve>) {
  for (const conn of conns) conn.say({ type: 'leave' })
  return run.code
}

let reads = 0
/** The session's items from 0, read over the socket. */
async function items() {
  const id = `r${++reads}`
  conns[0]?.say({ type: 'read', id, from: 0 })
  await until(() => of('page').some((p) => p.re === id))
  return (of('page').find((p) => p.re === id) as Of<'page'>).items
}

it('starts, takes the first message as from iPhone, and its hello carries the ticket and served', async () => {
  // A folder never answered: its instruction files stay out of a session started from afar.
  await writeFile(join(work, 'AGENTS.md'), 'MARKER-OF-THE-PROJECT-FILE\n')
  answer = () => messageStream({ text: 'Hello back.' })
  const run = serve({ ticket: 't-1', cwd: work, text: 'hello there', from: 'iPhone', model: MODEL })
  const said = await hello()
  expect(said).toMatchObject({ type: 'hello', v: 1, cwd: work, served: true, ticket: 't-1' })
  expect(said.pid).toBe(run.child.pid)
  await until(() => of('summary').some((s) => s.state === 'done' && s.costUsd))
  expect(asked).toHaveLength(1)
  expect(asked[0]).toContain('hello there')
  expect(asked[0]).not.toContain('MARKER-OF-THE-PROJECT-FILE')
  expect(await items()).toEqual(
    expect.arrayContaining([
      { kind: 'user', text: 'hello there', images: 0, from: 'iPhone' },
      { kind: 'text', markdown: 'Hello back.' },
    ]),
  )
  expect(await leave(run)).toBe(0)
  // Nothing of the session is printed: the service keeps no text of it.
  expect(run.out()).toBe('')
  expect(run.err()).toBe('')

  // Once the folder is trusted at the terminal, they load.
  await (await openPermissions(home, work)).setTrusted(true)
  conns.length = 0
  const trusted = serve({ ticket: 't-2', cwd: work, text: 'again', model: MODEL })
  await hello()
  await until(() => asked.length === 2)
  expect(asked[1]).toContain('MARKER-OF-THE-PROJECT-FILE')
  expect(await leave(trusted)).toBe(0)
})

it('holds the lock as served, and a terminal resume is told the service holds it', async () => {
  const run = serve({ ticket: 't', cwd: work, text: 'hi', model: MODEL })
  const { session } = await hello()
  const lock = readFileSync(join(projectDir(home, work), `${session}.lock`), 'utf8')
  expect(JSON.parse(lock)).toMatchObject({ served: true })
  const terminal = spawn(process.execPath, [CLI, 'resume', session, '--plain'], {
    cwd: work,
    env: env(),
  })
  let stderr = ''
  terminal.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  terminal.stdin.end()
  expect(await new Promise((done) => terminal.on('close', done))).toBe(1)
  expect(stderr).toContain('held by the machine service for remote access')
  expect(await leave(run)).toBe(0)
})

it('a write outside the project is a card on the socket, and answering it once lets it through', async () => {
  const target = join(outside, 'note.txt')
  answer = (n) =>
    n === 0
      ? messageStream({ tool: 'write', input: { path: target, content: 'from afar\n' } })
      : messageStream({ text: 'Written.' })
  const run = serve({ ticket: 't', cwd: work, text: 'write the note', model: MODEL })
  await hello()
  await until(() => of('summary').some((s) => s.card))
  const card = of('summary').find((s) => s.card)?.card as { id: string; title: string }
  expect(card.title).toContain('outside the project')
  expect(existsSync(target)).toBe(false)
  conns[0]?.say({ type: 'answer', id: 'a1', card: card.id, answer: 'once' })
  await until(() => of('done').some((d) => d.re === 'a1'))
  expect(of('done').find((d) => d.re === 'a1')?.error).toBeUndefined()
  await until(() => asked.length === 2)
  expect(readFileSync(target, 'utf8')).toBe('from afar\n')
  expect(await leave(run)).toBe(0)
})

it('a resume with no text sends nothing to the model', async () => {
  const kept = await openSession({ home, cwd: work })
  await kept.setModel(MODEL)
  await kept.close()
  const run = serve({ ticket: 't', cwd: work, resume: kept.id })
  expect((await hello()).session).toBe(kept.id)
  await sleep(1500)
  expect(asked).toEqual([])
  expect(await leave(run)).toBe(0)
})

it('plan mode is on when asked', async () => {
  const run = serve({ ticket: 't', cwd: work, text: 'look around', plan: true, model: MODEL })
  const { session } = await hello()
  const meta = JSON.parse(readFileSync(join(projectDir(home, work), session, 'meta.json'), 'utf8'))
  expect(meta.plan).toBe(true)
  expect(await leave(run)).toBe(0)
})

it('exits 1 with one line, before any hello, for a model that does not exist and for a session in use', async () => {
  const bad = serve({ ticket: 't', cwd: work, text: 'hi', model: 'nowhere/at-all' })
  expect(await bad.code).toBe(1)
  expect(bad.err().trim().split('\n')).toHaveLength(1)
  expect(bad.err()).toContain('nowhere/at-all')

  const held = await openSession({ home, cwd: work })
  const busy = serve({ ticket: 't', cwd: work, resume: held.id, text: 'hi', model: MODEL })
  expect(await busy.code).toBe(1)
  expect(busy.err().trim().split('\n')).toHaveLength(1)
  expect(busy.err()).toContain(`Session ${held.id} is in use`)
  await held.close()

  const refused = serve({ ticket: 't', cwd: work, text: '!rm -rf .', model: MODEL })
  expect(await refused.code).toBe(1)
  expect(refused.err()).toBe('A ! command runs only at this terminal.\n')

  await sleep(200)
  expect(of('hello')).toEqual([])
  expect(asked).toEqual([])
})

it('refuses under a session', async () => {
  const run = serve(
    { ticket: 't', cwd: work, text: 'hi', model: MODEL },
    { STELLARATOR_SESSION: '1' },
  )
  expect(await run.code).toBe(1)
  expect(run.err().trim().split('\n')).toHaveLength(1)
  expect(sessionsIn(work)).toEqual([])
  expect(of('hello')).toEqual([])
  expect(asked).toEqual([])
})

it('a start in the home folder runs with the folder read-only: a write is a card', async () => {
  answer = (n) =>
    n === 0
      ? messageStream({ tool: 'write', input: { path: join(work, 'a.txt'), content: 'x\n' } })
      : messageStream({ text: 'Stopped.' })
  const run = serve({ ticket: 't', cwd: work, text: 'write a', model: MODEL }, { HOME: work })
  await hello()
  await until(() => of('summary').some((s) => s.card))
  expect(existsSync(join(work, 'a.txt'))).toBe(false)
  expect(await leave(run)).toBe(0)
  expect(existsSync(join(work, 'a.txt'))).toBe(false)
})

it('a start in a folder that is a link exits 1 before any session is opened', async () => {
  const link = join(outside, 'link')
  await symlink(work, link)
  const run = serve({ ticket: 't', cwd: link, text: 'hi', model: MODEL })
  expect(await run.code).toBe(1)
  expect(run.err().trim().split('\n')).toHaveLength(1)
  expect(sessionsIn(link)).toEqual([])
  expect(sessionsIn(work)).toEqual([])
  expect(of('hello')).toEqual([])
})

it('leaves when told to', async () => {
  const run = serve({ ticket: 't', cwd: work, model: MODEL })
  const { session } = await hello()
  const lock = join(projectDir(home, work), `${session}.lock`)
  expect(existsSync(lock)).toBe(true)
  expect(await leave(run)).toBe(0)
  expect(existsSync(lock)).toBe(false)
})

it('machine env prints its environment as JSON between the two markers and nothing else', () => {
  const out = execFileSync(process.execPath, [CLI, 'machine', 'env', 'MARK'], {
    env: {
      PATH: process.env.PATH,
      FROM_TEST: 'a\nb',
      STELLARATOR_KEYCHAIN: 'off',
      STELLARATOR_HOME: home,
    },
    encoding: 'utf8',
  })
  expect(out.startsWith('MARK{')).toBe(true)
  expect(out.endsWith('}MARK')).toBe(true)
  expect(JSON.parse(out.slice(4, -4)).FROM_TEST).toBe('a\nb')
})
