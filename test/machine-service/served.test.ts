import { createServer, type Server, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { machineDir } from '../../src/machine-service/config.js'
import { attachRemote } from '../../src/machine-service/remote-view.js'
import {
  IDLE_EXIT_MS,
  idleRule,
  readStart,
  servedStartSchema,
} from '../../src/machine-service/served.js'
import { socketPath } from '../../src/machine-service/socket.js'
import type { Containment } from '../../src/safety/containment.js'
import { openSession } from '../../src/session/session.js'
import { runInterface } from '../../src/tui/index.js'
import type { State, Store } from '../../src/tui/store.js'
import {
  gate,
  home,
  makeStore,
  reply,
  scripted,
  waitFor,
  withTempFolders,
  work,
} from '../tui/helpers.js'

withTempFolders()

// Kept before any test fakes the clock: a wait here always runs on real time.
const realTimeout = setTimeout
const sleep = (ms: number) => new Promise((done) => realTimeout(done, ms))
const until = async (check: () => unknown, ms = 8000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${check.toString()}`)
    await sleep(5)
  }
}

const rules: { stop(): void }[] = []
const closing: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const rule of rules.splice(0)) rule.stop()
  for (const close of closing.splice(0)) await close()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const MINUTE = 60_000
const signal = () => new AbortController().signal

/** The rule on `store`, its quits counted. */
function watchQuits(store: Store) {
  const quit = vi.spyOn(store, 'quit').mockImplementation(async () => {})
  rules.push(idleRule(store))
  return quit
}

it('waits ten minutes by default', () => {
  expect(IDLE_EXIT_MS).toBe(600_000)
})

it('leaves ten minutes after the turn ended, and not at 9 min 59 s', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const held = gate()
  const { store } = await makeStore(
    scripted([{ output: [reply('Done.')], hold: held.promise }]).send,
  )
  const quit = watchQuits(store)
  expect(store.submitRemote('iPhone', 'go')).toBe(true)
  await waitFor(store, (s) => s.busy)
  // A turn of twenty minutes holds it the whole time.
  await vi.advanceTimersByTimeAsync(20 * MINUTE)
  expect(quit).not.toHaveBeenCalled()
  held.open()
  await waitFor(store, (s) => !s.busy)
  await vi.advanceTimersByTimeAsync(IDLE_EXIT_MS - 1000)
  expect(quit).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000)
  expect(quit).toHaveBeenCalledTimes(1)
  // Once is enough: what changes after it calls nothing again.
  store.notice('info', 'later')
  await vi.advanceTimersByTimeAsync(2 * IDLE_EXIT_MS)
  expect(quit).toHaveBeenCalledTimes(1)
})

it('a running job, a showing card or a queued message holds it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { store } = await makeStore(scripted([]).send)
  // What the store says on top of its own state: a job left running, a message queued.
  let extra: Partial<State> = {}
  const seen: Store = {
    ...store,
    get: () => ({ ...store.get(), ...extra }),
  }
  const quit = vi.spyOn(seen, 'quit').mockImplementation(async () => {})
  rules.push(idleRule(seen))

  const holds = async (what: Partial<State>) => {
    extra = what
    store.notice('info', 'changed')
    await vi.advanceTimersByTimeAsync(3 * IDLE_EXIT_MS)
    expect(quit).not.toHaveBeenCalled()
    extra = {}
    store.notice('info', 'ended')
    await vi.advanceTimersByTimeAsync(IDLE_EXIT_MS - 1)
    expect(quit).not.toHaveBeenCalled()
  }
  await holds({ status: { ...store.get().status, jobs: 1 } })
  await holds({ queue: [{ text: 'next', steer: false, origin: 'remote', from: 'iPhone' }] })

  // A real card: the store's own asker shows it.
  const answer = store.asker.ask(
    {
      id: 'w',
      kind: 'write_outside',
      title: 'Write a file outside the project.',
      target: '/elsewhere/a.txt',
      sources: [],
      options: ['once', 'no'],
    },
    signal(),
  )
  await waitFor(store, (s) => s.card)
  await vi.advanceTimersByTimeAsync(3 * IDLE_EXIT_MS)
  expect(quit).not.toHaveBeenCalled()
  expect(store.answer('no')).toBe(true)
  await answer
  await vi.advanceTimersByTimeAsync(IDLE_EXIT_MS - 1)
  expect(quit).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(quit).toHaveBeenCalledTimes(1)
})

it('a message at minute nine starts the ten minutes again; being read or watched does not', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  machineDir(home)
  const sockets: Socket[] = []
  const lines: string[] = []
  const server: Server = createServer((socket) => {
    sockets.push(socket)
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => lines.push(...chunk.split('\n').filter(Boolean)))
    socket.on('error', () => {})
  })
  await new Promise<void>((done) => server.listen(socketPath(home), done))
  closing.push(
    () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => done())
      }),
  )
  const { store } = await makeStore(
    scripted([[reply('One.')], [reply('Two.')], [reply('Three.')]]).send,
  )
  const view = attachRemote(store, { home, cwd: work, version: '0.1.0', served: true })
  closing.push(() => view.close())
  await until(() => sockets.length === 1 && lines.length > 0)
  const say = (m: unknown) => sockets[0]?.write(`${JSON.stringify(m)}\n`)
  say({ type: 'attached', online: true })

  const quit = watchQuits(store)
  store.submitRemote('iPhone', 'first')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'text'))
  await vi.advanceTimersByTimeAsync(9 * MINUTE)
  store.submitRemote('iPhone', 'second')
  await waitFor(store, (s) => !s.busy && s.items.filter((i) => i.kind === 'text').length === 2)
  await vi.advanceTimersByTimeAsync(9 * MINUTE)
  expect(quit).not.toHaveBeenCalled()

  // Watched and read at minute nine: the clock is not moved.
  const before = lines.length
  say({ type: 'watch', on: true })
  say({ type: 'read', id: 'r1', from: 0 })
  for (let i = 0; i < 100 && !lines.slice(before).some((l) => l.includes('"re":"r1"')); i++)
    await vi.advanceTimersByTimeAsync(5)
  expect(lines.slice(before).some((l) => l.includes('"re":"r1"'))).toBe(true)
  // Ten minutes from the second turn's end, which the reading took less than a second of.
  await vi.advanceTimersByTimeAsync(MINUTE - 2000)
  expect(quit).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2000)
  expect(quit).toHaveBeenCalledTimes(1)
})

it('a continued session that never runs a turn leaves ten minutes after it attached', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { store } = await makeStore(scripted([]).send)
  const quit = watchQuits(store)
  store.notice('info', 'nothing that counts')
  await vi.advanceTimersByTimeAsync(IDLE_EXIT_MS - 1)
  expect(quit).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(quit).toHaveBeenCalledTimes(1)
})

it('the start refuses a key it does not know', () => {
  for (const k of ['noSandbox', 'allow', 'sandbox', 'mode', 'baseUrl'])
    expect(servedStartSchema.safeParse({ ticket: 't', cwd: '/x', [k]: true }).success).toBe(false)
  expect(
    servedStartSchema.safeParse({
      ticket: 't',
      cwd: '/x',
      resume: 'last',
      plan: true,
      model: 'anthropic/claude-haiku-5-5',
      effort: 'high',
      text: 'hi',
      images: [{ mediaType: 'image/png', base64: 'AAAA' }],
      from: 'iPhone',
    }).success,
  ).toBe(true)
  expect(servedStartSchema.safeParse({ ticket: 't', cwd: '/x', effort: 'huge' }).success).toBe(
    false,
  )
})

it('reads one line of start, and throws on a bad one, one too long or one too slow', async () => {
  const one = new PassThrough()
  const reading = readStart(one)
  one.write('{"ticket":"t","cwd":"/x",')
  one.write('"text":"hi"}\n{"ignored":true}\n')
  await expect(reading).resolves.toEqual({ ticket: 't', cwd: '/x', text: 'hi' })

  const bad = new PassThrough()
  const badReading = readStart(bad)
  bad.end('{"ticket":"t","cwd":"/x","noSandbox":true}\n')
  await expect(badReading).rejects.toThrow()

  const notJson = new PassThrough()
  const notJsonReading = readStart(notJson)
  notJson.end('hello\n')
  await expect(notJsonReading).rejects.toThrow()

  const empty = new PassThrough()
  const emptyReading = readStart(empty)
  empty.end()
  await expect(emptyReading).rejects.toThrow()

  const long = new PassThrough()
  const longReading = readStart(long)
  const mib = 'x'.repeat(1024 * 1024)
  for (let i = 0; i < 9; i++) long.write(mib)
  await expect(longReading).rejects.toThrow()

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const slow = new PassThrough()
  const slowReading = readStart(slow)
  const settled = vi.fn()
  slowReading.then(settled, settled)
  await vi.advanceTimersByTimeAsync(4999)
  expect(settled).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await expect(slowReading).rejects.toThrow()
})

it('a session from afar where the sandbox cannot run exits 1 with the sandbox line: no hello, no turn', async () => {
  machineDir(home)
  const said: string[] = []
  const server = createServer((socket) => {
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => said.push(chunk))
    socket.on('error', () => {})
  })
  await new Promise<void>((done) => server.listen(socketPath(home), done))
  closing.push(() => new Promise<void>((done) => server.close(() => done())))
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const sendFor = vi.fn(() => {
    throw new Error('no model in this test')
  })
  const contain = async (): Promise<Containment> => ({
    sandbox: { unavailable: 'no sandbox here' },
    folder: {},
    folders: () => [],
    addFolder: async () => {
      throw new Error('no folders in this test')
    },
    turn: () => {
      throw new Error('no turn in this test')
    },
    remembered: () => ({ hosts: [], commands: [], writes: [], reads: [], folders: [] }),
    forget: async () => {},
    close: async () => {},
  })
  const session = await openSession({ home, cwd: work, served: true })
  const code = await runInterface({
    version: '0.1.0',
    home,
    cwd: work,
    session,
    model: 'anthropic/claude-haiku-5-5',
    plain: true,
    sendFor,
    secrets: () => [],
    contain,
    served: { ticket: 't-1', text: 'make it', from: 'iPhone' },
  })
  expect(code).toBe(1)
  const written = stderr.mock.calls.map((c) => String(c[0])).join('')
  expect(written).toBe(`The sandbox cannot run in ${work}, so no session starts there from afar.\n`)
  expect(stdout).not.toHaveBeenCalled()
  await sleep(100)
  expect(said).toEqual([])
  expect(sendFor).not.toHaveBeenCalled()
})
