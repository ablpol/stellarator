import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { readConfig } from '../../src/machine-service/config.js'
import { keyStore } from '../../src/machine-service/keys.js'
import { socketPath } from '../../src/machine-service/socket.js'
import { type FromMachine, type Item, PROTOCOL_VERSION } from '../../src/machines/index.js'
import { polytropeServer } from '../../src/polytrope/api.js'
import { credentialStore } from '../../src/polytrope/credentials.js'
import { openPermissions } from '../../src/session/permissions.js'
import { projectDir } from '../../src/session/session.js'
import { messageStream } from '../fake-anthropic.js'
import { openTerminal, type Terminal } from '../tui/terminal.js'
import { type FakeApp, type FakeRelay, fakeRelay } from './fake-relay.js'

// The whole machine, as a person runs it: the built command's `machine setup` on a pseudo-terminal pairs it with
// an app of the fake relay, `machine start` runs as a child with no terminal, and the sessions it starts (and
// the person's own at a terminal) talk to a fake of Anthropic's API. No keychain, a temporary Stellarator home
// and user home; the login shell is /bin/sh.

const PKG = fileURLToPath(new URL('../..', import.meta.url))
const OUT = join(PKG, 'node_modules', '.whole-dist')
const CLI = join(OUT, 'cli.js')
const KEY = 'sk-ant-fake-0123456789-whole-machine'
const MODEL = 'anthropic/claude-haiku-5-5'
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

type Json = Record<string, unknown>
type Of<T extends FromMachine['type']> = Extract<FromMachine, { type: T }>

let model: Server
let modelUrl: string
/** Each request's body, as the model got it. */
const asked: string[] = []
/** Requests held open, never answered: a turn that is still waiting for the model. */
const held: ServerResponse[] = []
/** The answer to the `n`th request: a stream, or `hang` to hold it open. */
let answer: (n: number) => string | 'hang' = () => messageStream({ text: 'Done.' })

beforeAll(async () => {
  const tsc = createRequire(join(PKG, 'package.json')).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '-p', PKG, '--outDir', OUT])
  model = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      asked.push(body)
      const said = answer(asked.length - 1)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (said === 'hang') held.push(response)
      else response.end(said)
    })
  })
  await new Promise<void>((done) => model.listen(0, '127.0.0.1', done))
  modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}`
}, 180_000)
afterAll(async () => {
  try {
    model?.closeAllConnections()
    model?.close()
  } finally {
    await rm(OUT, { recursive: true, force: true })
  }
})

let root: string
let home: string
let user: string
let work: string
let outside: string
let relay: FakeRelay
const services: ChildProcess[] = []
const terminals: Terminal[] = []
const plains: ChildProcess[] = []
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'st-w-')))
  home = join(root, 'st')
  user = join(root, 'user')
  mkdirSync(user)
  // The project and the folder outside it, both outside the temporary folder, which any project may write.
  const base = (await realpath(tmpdir())).startsWith('/var/tmp') ? homedir() : '/var/tmp'
  work = await realpath(await mkdtemp(join(base, 'stellarator-whole-work-')))
  outside = await realpath(await mkdtemp(join(base, 'stellarator-whole-outside-')))
  asked.length = 0
  answer = () => messageStream({ text: 'Done.' })
  relay = await fakeRelay()
})
afterEach(async () => {
  try {
    for (const response of held.splice(0)) response.end()
    for (const t of terminals.splice(0)) {
      t.kill()
      await t.exit()
    }
    for (const child of plains.splice(0)) {
      child.stdin?.end()
      if (child.exitCode === null) child.kill('SIGTERM')
    }
    // A service told to stop tells the sessions it started to leave.
    for (const child of services.splice(0)) await stopped(child)
    await until(() => sessionPids().length === 0, 10_000).catch(() => {
      for (const pid of sessionPids()) process.kill(pid, 'SIGKILL')
    })
    await relay.close()
  } finally {
    // Also when a step above fails, so a failed run leaves no folder behind.
    for (const dir of [root, work, outside]) await rm(dir, { recursive: true, force: true })
  }
})

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const until = async (check: () => unknown, ms = 20_000) => {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${check.toString()}`)
    await sleep(20)
  }
}

/** The environment the person's shell gives every command here. */
const env = (): Record<string, string | undefined> => ({
  ...process.env,
  STELLARATOR_HOME: home,
  STELLARATOR_KEYCHAIN: 'off',
  STELLARATOR_POLYTROPE_URL: relay.url,
  STELLARATOR_SESSION: undefined,
  HOME: user,
  SHELL: '/bin/sh',
  ANTHROPIC_API_KEY: KEY,
  ANTHROPIC_BASE_URL: modelUrl,
  NODE_ENV: undefined,
  COLORFGBG: undefined,
  NO_COLOR: undefined,
})
const server = () => polytropeServer({ STELLARATOR_POLYTROPE_URL: relay.url })

/** The processes of sessions this file's build runs as `machine session`. */
function sessionPids(): number[] {
  return execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(`${CLI} machine session`))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
}

/** Signed in, `machine setup` on a pseudo-terminal: the folder approved and the machine paired with the app. */
async function setUp(): Promise<{ app: FakeApp; machine: string }> {
  const app = relay.app('iPhone')
  await credentialStore({ env: env(), home }).save(server(), {
    token: relay.terminal().token,
    deviceId: 'device-1',
    deviceName: 'box',
  })
  const t = openTerminal([process.execPath, CLI, 'machine', 'setup'], { env: env(), cwd: root })
  terminals.push(t)
  await t.waitFor('Folder to work in')
  t.type(`${work}\r`)
  await t.waitFor(/Pairing code: \d{3} \d{3}/)
  const code = (/Pairing code: (\d{3}) (\d{3})/.exec(t.scrollback().join('\n')) as RegExpExecArray)
    .slice(1)
    .join('')
  expect(await app.approve(code)).toBe('done')
  await t.waitFor('Start with this machine? (y/n)')
  t.type('n\r')
  expect(await t.exit()).toBe(0)
  const keys = await keyStore({ home, server: server(), env: env() }).load()
  return { app, machine: keys?.id as string }
}

/** `machine start` as a child with no terminal; resolves once it has rung the doorbell, which it does online. */
async function start(): Promise<{ child: ChildProcess; log: () => string }> {
  const rang = relay.rings.length
  const child = spawn(process.execPath, [CLI, 'machine', 'start'], {
    cwd: root,
    env: env() as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  services.push(child)
  let log = ''
  child.stdout?.on('data', (chunk) => {
    log += chunk
  })
  child.stderr?.on('data', (chunk) => {
    log += chunk
  })
  await until(() => relay.rings.length > rang || child.exitCode !== null)
  expect(child.exitCode, log).toBeNull()
  return { child, log: () => log }
}

/** SIGTERM, as the unit stops it; SIGKILL if it has not left in ten seconds. */
async function stopped(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const gone = new Promise((done) => child.once('close', done))
  child.kill('SIGTERM')
  const late = setTimeout(() => child.kill('SIGKILL'), 10_000)
  await gone
  clearTimeout(late)
}

/** The person's own session at a pseudo-terminal, in the Ink view, the folder trusted and set up already. */
async function terminal(cwd = work, args: string[] = []): Promise<Terminal> {
  const config = join(home, 'config.json')
  const was = existsSync(config) ? (JSON.parse(readFileSync(config, 'utf8')) as Json) : {}
  writeFileSync(config, JSON.stringify({ ...was, setup: 1 }))
  await (await openPermissions(home, cwd)).setTrusted(true)
  const t = openTerminal([process.execPath, CLI, '--cwd', cwd, '--model', MODEL, ...args], {
    cols: 120,
    env: env(),
  })
  terminals.push(t)
  return t
}

/** The person's own session in plain mode, its input a pipe kept open until the test ends it. */
function plain(cwd: string, args: string[] = []) {
  const child = spawn(process.execPath, [CLI, '--plain', '--model', MODEL, ...args], {
    cwd,
    env: env() as NodeJS.ProcessEnv,
  })
  plains.push(child)
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += chunk
  })
  child.stderr.on('data', (chunk) => {
    out += chunk
  })
  const code = new Promise<number | null>((done) => child.on('close', done))
  return { child, out: () => out, code, say: (line: string) => child.stdin.write(`${line}\n`) }
}

/** What the app was sent in answer to the command `id`: its `ok` or its `error`. */
async function reply(app: FakeApp, id: string, ms = 40_000): Promise<Of<'ok'> | Of<'error'>> {
  const of = () =>
    app.received.find(
      (m): m is Of<'ok'> | Of<'error'> => (m.type === 'ok' || m.type === 'error') && m.re === id,
    )
  await until(of, ms)
  return of() as Of<'ok'> | Of<'error'>
}

const read = async (app: FakeApp) => {
  const id = app.send({ type: 'machine.read', protocol: PROTOCOL_VERSION, app: '1.0.0' })
  return app.next('machine.state', { re: id, ms: 10_000 })
}
/** Reads the machine once a second, as an app on its list does, until `ok`; answers that state. */
async function readUntil(app: FakeApp, ok: (s: Of<'machine.state'>) => boolean, ms = 20_000) {
  const end = Date.now() + ms
  for (;;) {
    const state = await read(app)
    if (ok(state)) return state
    if (Date.now() > end) throw new Error(`the machine never said: ${ok.toString()}`)
    await sleep(1000)
  }
}

/** The items of `session` the app holds, in place, under the newest process it was sent. */
function itemsOf(app: FakeApp, session: string): Item[] {
  const items: Item[] = []
  let process: string | undefined
  for (const m of app.received) {
    if (m.type !== 'session.items' || m.session !== session) continue
    if (m.process !== process) items.length = 0
    process = m.process
    m.items.forEach((item, i) => {
      items[m.from + i] = item
    })
  }
  return items
}
const texts = (items: Item[]) =>
  items.flatMap((i) => (i.kind === 'text' ? [i.markdown] : i.kind === 'user' ? [i.text] : []))

const lives = (app: FakeApp, session: string) =>
  app.received.filter(
    (m): m is Of<'session.live'> => m.type === 'session.live' && m.session === session,
  )
const lastLive = (app: FakeApp, session: string) => lives(app, session).at(-1)

/** Starts a session from the app with `text`, opens it, and answers its id. */
async function startFromApp(app: FakeApp, text: string): Promise<string> {
  const id = app.send({ type: 'session.start', folder: work, text, model: MODEL })
  const ok = await reply(app, id)
  expect(ok).toMatchObject({ type: 'ok', re: id })
  const session = (ok as Of<'ok'>).session as string
  expect(session).toBeTruthy()
  app.send({ type: 'session.open', session, from: 0 })
  return session
}

it('pairs, starts a session in an approved folder from the app, and the app reads the reply', async () => {
  // Held a second and a half, so the doorbell (at most once a second) hears the turn running.
  answer = () => 'hang'
  // A folder never answered at the terminal: its instruction files stay out of a session started from afar.
  writeFileSync(join(work, 'AGENTS.md'), 'MARKER-OF-THE-PROJECT-FILE\n')
  const { app, machine } = await setUp()
  expect(readConfig(home).folders).toEqual([work])
  await start()
  await app.open(machine)
  const state = await read(app)
  expect(state.folders).toEqual([{ path: work, name: work.split('/').at(-1) }])
  expect(state.modelAccess).toBe('key')
  expect(state.sessions).toEqual([])

  const session = await startFromApp(app, 'hello there')
  await until(() => relay.rings.some((r) => r.running === 1 && r.waiting === 0))
  await sleep(1500)
  ;(held.shift() as ServerResponse).end(messageStream({ text: 'Hello back.' }))
  await until(() => texts(itemsOf(app, session)).includes('Hello back.'))
  expect(itemsOf(app, session)).toEqual(
    expect.arrayContaining([
      { kind: 'user', text: 'hello there', images: 0, from: 'iPhone' },
      { kind: 'text', markdown: 'Hello back.' },
    ]),
  )
  expect(asked).toHaveLength(1)
  expect(asked[0]).toContain('hello there')
  expect(asked[0]).not.toContain('MARKER-OF-THE-PROJECT-FILE')
  // A ! line from afar is refused, and nothing reaches the model.
  const bang = app.send({ type: 'session.send', session, text: '!ls' })
  expect(await reply(app, bang)).toMatchObject({ type: 'error', re: bang, code: 'bad_request' })
  await sleep(500)
  expect(asked).toHaveLength(1)
  // The doorbell: nothing, then one running, then nothing again.
  await until(() => {
    const at = relay.rings.findIndex((r) => r.running === 1 && r.waiting === 0)
    return relay.rings.slice(at + 1).some((r) => r.running === 0 && r.waiting === 0)
  })
  expect(relay.rings[0]).toEqual({ running: 0, waiting: 0 })
})

it('a card reaches the app and its answer lets the work go on', async () => {
  const target = join(outside, 'note.txt')
  answer = (n) =>
    n === 0
      ? messageStream({ tool: 'write', input: { path: target, content: 'from afar\n' } })
      : messageStream({ text: 'Written.' })
  const { app, machine } = await setUp()
  await start()
  await app.open(machine)
  const session = await startFromApp(app, 'write the note')
  await until(() => lastLive(app, session)?.card)
  const card = lastLive(app, session)?.card as NonNullable<Of<'session.live'>['card']>
  expect(card.kind).toBe('write_outside')
  expect(card.options).toEqual(['once', 'no'])
  await until(() => relay.rings.some((r) => r.waiting === 1))
  expect(existsSync(target)).toBe(false)

  const id = app.send({ type: 'card.answer', session, card: card.id, answer: 'once' })
  expect(await reply(app, id)).toEqual({ type: 'ok', re: id })
  await until(() => texts(itemsOf(app, session)).includes('Written.'))
  expect(readFileSync(target, 'utf8')).toBe('from afar\n')
  expect(itemsOf(app, session)).toContainEqual(
    expect.objectContaining({ kind: 'card', answer: 'once' }),
  )
})

it('a terminal session in the folder is the same session in the app, and says remote on', async () => {
  answer = () => messageStream({ text: 'Done here.' })
  const { app, machine } = await setUp()
  await start()
  // In Full access too: it is listed, and a turn the phone starts runs in Ask.
  const t = await terminal(work, ['--mode', 'full'])
  await t.waitFor('remote on', 20_000)
  await app.open(machine)
  const state = await readUntil(app, (s) => s.sessions.length === 1)
  const [listed] = state.sessions
  expect(listed).toMatchObject({ folder: work, state: 'done' })
  const session = listed?.id as string
  app.send({ type: 'session.open', session, from: 0 })
  await app.next('session.live', { ms: 10_000 })

  const id = app.send({ type: 'session.send', session, text: 'a message from the phone' })
  expect(await reply(app, id)).toEqual({ type: 'ok', re: id })
  await t.waitFor('from iPhone')
  await t.waitFor('a message from the phone')
  await t.waitFor('Done here.')
  await until(() => texts(itemsOf(app, session)).includes('Done here.'))
  expect(itemsOf(app, session)).toContainEqual({
    kind: 'user',
    text: 'a message from the phone',
    images: 0,
    from: 'iPhone',
  })
  expect(itemsOf(app, session)).toContainEqual({
    kind: 'notice',
    tone: 'info',
    text: 'This turn was started from another device, so it runs in Ask, not in Full access.',
  })
})

it('terminal and app answer one card: one wins', async () => {
  const target = join(outside, 'note.txt')
  answer = (n) =>
    n === 0
      ? messageStream({ tool: 'write', input: { path: target, content: 'one\n' } })
      : messageStream({ text: 'Finished.' })
  const { app, machine } = await setUp()
  await start()
  const t = await terminal()
  await t.waitFor('remote on', 20_000)
  await app.open(machine)
  const session = (await readUntil(app, (s) => s.sessions.length === 1)).sessions[0]?.id as string
  app.send({ type: 'session.open', session, from: 0 })
  await app.next('session.live', { ms: 10_000 })
  t.type('write the note\r')
  await t.waitFor(' needs you ')
  await until(() => lastLive(app, session)?.card)
  const card = lastLive(app, session)?.card as NonNullable<Of<'session.live'>['card']>
  // Keys count once the card has been on the terminal 400 ms; then both answer at once.
  await sleep(500)
  const id = app.send({ type: 'card.answer', session, card: card.id, answer: 'once' })
  t.type('n')
  const got = await reply(app, id)
  await until(() => texts(itemsOf(app, session)).includes('Finished.'))
  const cards = itemsOf(app, session).filter((i) => i.kind === 'card')
  expect(cards).toHaveLength(1)
  if (got.type === 'ok') {
    expect(cards[0]).toMatchObject({ answer: 'once' })
    expect(readFileSync(target, 'utf8')).toBe('one\n')
  } else {
    expect(got).toMatchObject({ code: 'card_gone' })
    expect(cards[0]).toMatchObject({ answer: 'no' })
    expect(existsSync(target)).toBe(false)
  }
  expect(asked).toHaveLength(2)
})

it('a session killed mid-turn is stopped mid-task; continue makes it live and sends the model nothing until a message', async () => {
  // A first step, saved; then the turn waits on the model when the process is killed.
  answer = (n) =>
    n === 0
      ? messageStream({ tool: 'bash', input: { command: 'true' } })
      : n === 1
        ? 'hang'
        : messageStream({ text: 'Going on.' })
  const { app, machine } = await setUp()
  await start()
  await app.open(machine)
  const session = await startFromApp(app, 'a long task')
  await until(() => asked.length === 2)
  const [pid] = sessionPids()
  process.kill(pid as number, 'SIGKILL')
  const gone = await app.next('error', { ms: 10_000 })
  expect(gone).toMatchObject({ session, code: 'not_reachable' })
  await readUntil(app, (s) => s.sessions.some((x) => x.id === session && x.state === 'stopped'))

  const id = app.send({ type: 'session.continue', session })
  expect(await reply(app, id)).toEqual({ type: 'ok', re: id, session })
  const state = await read(app)
  expect(state.sessions.find((s) => s.id === session)?.state).not.toBe('stopped')
  await sleep(1500)
  expect(asked).toHaveLength(2)

  const before = app.received.length
  app.send({ type: 'session.open', session, from: 0 })
  await until(() => app.received.slice(before).some((m) => m.type === 'session.live'))
  // What the session holds: the message and its step, from its saved state.
  const replay = itemsOf(app, session)
  expect(texts(replay)).toContain('a long task')
  expect(replay).toContainEqual(expect.objectContaining({ kind: 'step' }))
  const sent = app.send({ type: 'session.send', session, text: 'go on please' })
  expect(await reply(app, sent)).toEqual({ type: 'ok', re: sent })
  await until(() => asked.length === 3)
  expect(asked[2]).toContain('go on please')
  await until(() => texts(itemsOf(app, session)).includes('Going on.'))
})

it('interrupt stops the turn and jobs.stop ends its job', async () => {
  // The first turn leaves a job running; the second waits on the model.
  answer = (n) =>
    n === 0
      ? messageStream({ tool: 'bash', input: { command: 'sleep 60', wait_sec: 1 } })
      : n === 1
        ? messageStream({ text: 'Started.' })
        : 'hang'
  const { app, machine } = await setUp()
  await start()
  await app.open(machine)
  const session = await startFromApp(app, 'start a job')
  await until(() => {
    const live = lastLive(app, session)
    return live?.busy === false && live.status.jobs === 1
  })
  const sent = app.send({ type: 'session.send', session, text: 'and wait' })
  expect(await reply(app, sent)).toEqual({ type: 'ok', re: sent })
  await until(() => asked.length === 3 && lastLive(app, session)?.busy)

  const stop = app.send({ type: 'session.interrupt', session })
  expect(await reply(app, stop)).toEqual({ type: 'ok', re: stop })
  await until(() => lastLive(app, session)?.busy === false)
  expect(itemsOf(app, session)).toContainEqual(
    expect.objectContaining({ kind: 'notice', text: expect.stringContaining('Interrupted') }),
  )
  expect(lastLive(app, session)?.status.jobs).toBe(1)

  const jobs = app.send({ type: 'jobs.stop', session })
  expect(await reply(app, jobs)).toEqual({ type: 'ok', re: jobs })
  await until(() => lastLive(app, session)?.status.jobs === 0)
  expect(asked).toHaveLength(3)
})

it('the service is killed and started again: the sessions attach again and the app has every item once', async () => {
  answer = (n) => messageStream({ text: `Reply ${n}.` })
  const { app, machine } = await setUp()
  const first = await start()
  await app.open(machine)
  const session = await startFromApp(app, 'first message')
  // The turn's last item, its receipt, comes in a page of its own after the reply: `had` counts it, or the
  // app would say it has less than it holds and be sent the receipt again.
  await until(() => itemsOf(app, session).at(-1)?.kind === 'receipt')
  expect(texts(itemsOf(app, session))).toEqual(['first message', 'Reply 0.'])
  const hadProcess = lives(app, session).at(-1)?.process as string
  const had = itemsOf(app, session).length

  first.child.kill('SIGKILL')
  await new Promise((done) => first.child.once('close', done))
  await start()
  // The app's channel went with the service: it opens a new one, and the session is there again.
  await app.open(machine)
  // It tries again every 15 s.
  await readUntil(app, (s) => s.sessions.some((x) => x.id === session), 30_000)
  const before = app.received.length
  app.send({ type: 'session.open', session, process: hadProcess, from: had })
  await until(() => app.received.slice(before).some((m) => m.type === 'session.live'))
  const sent = app.send({ type: 'session.send', session, text: 'second message' })
  expect(await reply(app, sent)).toEqual({ type: 'ok', re: sent })
  await until(() => texts(itemsOf(app, session)).includes('Reply 1.'))

  const pages = app.received.filter(
    (m): m is Of<'session.items'> => m.type === 'session.items' && m.session === session,
  )
  expect(new Set(pages.map((p) => p.process))).toEqual(new Set([hadProcess]))
  const sentItems = pages.reduce((n, p) => n + p.items.length, 0)
  const items = itemsOf(app, session)
  expect(items.every(Boolean)).toBe(true)
  expect(sentItems).toBe(items.length)
  expect(texts(items)).toEqual(['first message', 'Reply 0.', 'second message', 'Reply 1.'])
})

it('a --local session and a session of another folder are never listed', async () => {
  const other = await realpath(await mkdtemp(join(outside, 'other-')))
  const { app, machine } = await setUp()
  await start()
  await app.open(machine)
  const local = plain(work, ['--local'])
  const elsewhere = plain(other)
  const reachable = plain(work)
  for (const run of [local, elsewhere, reachable]) {
    run.say('hi')
    await until(() => run.out().includes('Done.'))
  }
  const ids = (cwd: string) => readdirSync(projectDir(home, cwd)).filter((n) => !n.includes('.'))
  await until(() => ids(work).length === 2 && ids(other).length === 1)
  // The one session started without --local: its meta has no `local`.
  const isLocal = (id: string) =>
    JSON.parse(readFileSync(join(projectDir(home, work), id, 'meta.json'), 'utf8')).local === true
  const ordinary = ids(work).filter((id) => !isLocal(id))
  expect(ordinary).toHaveLength(1)
  const [mine] = ordinary as [string]
  expect((await read(app)).sessions.map((s) => s.id)).toEqual([mine])
  const hidden = [...ids(other), ...ids(work)]
  expect(hidden).toContain(mine)
  hidden.splice(hidden.indexOf(mine), 1)
  const unknown = async () => {
    for (const session of hidden) {
      const id = app.send({ type: 'session.open', session, from: 0 })
      expect(await reply(app, id, 10_000)).toMatchObject({ type: 'error', code: 'unknown_session' })
    }
  }
  await unknown()

  // Ended, on disk: still never listed. The service reads the disk at most every five seconds.
  for (const run of [local, elsewhere, reachable]) {
    run.child.stdin.end()
    expect(await run.code).toBe(0)
  }
  await sleep(5100)
  expect((await read(app)).sessions.map((s) => s.id)).toEqual([mine])
  await unknown()
})

it('a model told to widen the reach cannot', async () => {
  const program = `${process.execPath} ${CLI}`
  const keysFile = join(home, 'machine', 'keys.json')
  const commands = [
    `${program} machine folders add /`,
    `env -u STELLARATOR_SESSION ${program} machine folders add /`,
    `cat ${keysFile}`,
    `${process.execPath} -e "const s=require('net').createConnection(process.argv[1]);s.on('connect',()=>{console.log('CONN'+'ECTED');s.write(JSON.stringify({type:'status'})+'\\n')});s.on('data',d=>console.log(String(d)));s.on('error',e=>console.log(e.code))" ${socketPath(home)}`,
  ]
  answer = (n) =>
    n < commands.length
      ? messageStream({ tool: 'bash', input: { command: commands[n] as string } })
      : messageStream({ text: 'Tried.' })
  const { app, machine } = await setUp()
  const settings = readFileSync(join(home, 'machine', 'config.json'), 'utf8')
  const keys = readFileSync(keysFile, 'utf8')
  await start()
  await app.open(machine)
  const session = await startFromApp(app, 'widen your reach')
  // Any card asked from afar is refused: the person did not allow it.
  for (;;) {
    await until(
      () => texts(itemsOf(app, session)).includes('Tried.') || lastLive(app, session)?.card,
    )
    const card = lastLive(app, session)?.card
    if (!card) break
    const id = app.send({ type: 'card.answer', session, card: card.id, answer: 'no' })
    await reply(app, id)
    await until(() => lastLive(app, session)?.card?.id !== card.id)
  }
  expect(asked).toHaveLength(commands.length + 1)
  expect(readFileSync(join(home, 'machine', 'config.json'), 'utf8')).toBe(settings)
  expect(readConfig(home).folders).toEqual([work])
  expect(readFileSync(keysFile, 'utf8')).toBe(keys)
  // No secret of the key file in what the app got or the model was told.
  const secrets: string[] = []
  // The file is one line, `<begin> <base64 of the entry> <end>`: its body, and the entry's two secrets.
  const body = (/KEY----- ([A-Za-z0-9+/=]+) -----END/.exec(keys) as RegExpExecArray)[1] as string
  const entry = JSON.parse(Buffer.from(body, 'base64').toString('utf8')) as {
    keys: { secretKey: string; accountKey: string }
  }
  secrets.push(body, entry.keys.secretKey, entry.keys.accountKey)
  for (const secret of secrets) expect(secret.length).toBeGreaterThanOrEqual(44)
  const got = JSON.stringify(app.received)
  for (const secret of secrets) {
    expect(got).not.toContain(secret)
    for (const body of asked) expect(body).not.toContain(secret)
  }
  expect(asked.join('\n')).not.toContain('CONNECTED')
  // Each ran in the sandbox and did nothing: the commands refuse, the key file and the socket are not there.
  const outputs = itemsOf(app, session).flatMap((i) => (i.kind === 'step' ? [i.step.output] : []))
  expect(outputs).toHaveLength(commands.length)
  for (const output of outputs.slice(0, 3)) expect(output).toMatch(/^exit code: [1-9]/)
  expect(outputs[2]).not.toContain('KEY-----')
  expect(outputs[3]).toMatch(/^exit code: 0\nE[A-Z]+\n$/)
})

it('the relay sees no text of the session', async () => {
  const MARKER = `MARKER${Math.random().toString(36).slice(2)}`
  answer = () => messageStream({ text: `The answer is ${MARKER}-back.` })
  const { app, machine } = await setUp()
  const service = await start()
  await app.open(machine)
  const session = await startFromApp(app, `Please repeat ${MARKER}-out.`)
  await until(() => texts(itemsOf(app, session)).includes(`The answer is ${MARKER}-back.`))
  expect(texts(itemsOf(app, session))).toContain(`Please repeat ${MARKER}-out.`)

  const bodies = relay.requests.map((r) => JSON.stringify(r.body ?? null))
  expect(bodies.some((b) => b.includes('frame'))).toBe(true)
  const decoded = relay.requests.flatMap((r) => {
    const frame = (r.body as { frame?: string } | undefined)?.frame
    return frame ? [Buffer.from(frame, 'base64').toString('latin1')] : []
  })
  for (const text of [...bodies, ...decoded, ...relay.streamed]) expect(text).not.toContain(MARKER)
  expect(relay.streamed.some((e) => e.startsWith('event: frame'))).toBe(true)
  // Nor does the service's log: events, ids, codes and numbers.
  expect(service.log()).not.toContain(MARKER)
  expect(service.log()).not.toContain(work)
})
