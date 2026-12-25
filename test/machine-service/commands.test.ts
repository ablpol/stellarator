import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type MachineIo, machineCommand } from '../../src/machine-service/commands.js'
import { addFolder, machineDir, readConfig } from '../../src/machine-service/config.js'
import { keyStore } from '../../src/machine-service/keys.js'
import { socketPath } from '../../src/machine-service/socket.js'
import { polytropeServer } from '../../src/polytrope/api.js'
import { GUARD_LINE } from '../../src/polytrope/commands.js'
import { credentialStore, SecretUnreadable } from '../../src/polytrope/credentials.js'
import { type FakeApp, type FakeRelay, fakeRelay, newDevicePairing } from './fake-relay.js'

// `stellarator machine …` with its io injected: a temporary Stellarator home and user home, the fake relay as
// Polytrope, a fake runner for systemctl, and a Unix socket server standing in for the service where one runs.

const hooks = vi.hoisted(() => ({ locked: false, name: '' }))
vi.mock('../../src/machine-service/keys.js', async (original) => {
  const real = await original<typeof import('../../src/machine-service/keys.js')>()
  return {
    ...real,
    keyStore: (o: Parameters<typeof real.keyStore>[0]) => {
      const store = real.keyStore(o)
      const locked = () => Promise.reject(new SecretUnreadable('the keychain cannot be read now'))
      return {
        ...store,
        load: () => (hooks.locked ? locked() : store.load()),
        save: (k: Parameters<typeof store.save>[0]) => (hooks.locked ? locked() : store.save(k)),
        remove: () => (hooks.locked ? locked() : store.remove()),
        check: () => (hooks.locked ? locked() : store.check()),
      }
    },
  }
})
vi.mock('../../src/polytrope/account.js', async (original) => {
  const real = await original<typeof import('../../src/polytrope/account.js')>()
  return {
    ...real,
    deviceName: async () => hooks.name || real.deviceName(),
  }
})

const TERMINAL =
  'This changes what can be reached from your other devices, so it runs only at a terminal you type in.\n'
const HOLDS_SELF =
  'Stellarator itself is in this folder, so a session there could change the program that serves it. Approve the folders of your projects instead.\n'
const WIDE =
  'Every session in and below it becomes reachable. Commands there can read it and write nothing in it.'

let root: string
let home: string
let userHome: string
let work: string
let relay: FakeRelay | undefined
const servers: Server[] = []
const stops: AbortController[] = []
const runs: Promise<number>[] = []

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'st-mc-')))
  home = join(root, 'st')
  userHome = join(root, 'user')
  work = join(root, 'work')
  mkdirSync(userHome)
  mkdirSync(work)
  vi.stubEnv('HOME', userHome)
  hooks.locked = false
  hooks.name = ''
})
afterEach(async () => {
  for (const stop of stops.splice(0)) stop.abort()
  await Promise.all(runs.splice(0))
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r))
  await relay?.close()
  relay = undefined
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const realTimeout = setTimeout
const pause = (ms: number) => new Promise<void>((r) => realTimeout(r, ms))
const until = async (check: () => unknown, ms = 8000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${check.toString()}`)
    await pause(5)
  }
}

/** The machine's environment: this home, no keychain, the relay as Polytrope. */
const envOf = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  STELLARATOR_HOME: home,
  STELLARATOR_KEYCHAIN: 'off',
  STELLARATOR_POLYTROPE_URL: relay?.url ?? 'http://127.0.0.1:9',
  ...extra,
})

/** What systemctl and loginctl were asked, each answering 0. */
const ran: string[][] = []
const fakeRun = async (cmd: string, args: string[]) => {
  ran.push([cmd, ...args])
  return { code: 0, stdout: cmd === 'loginctl' ? 'Linger=yes\n' : '' }
}

interface Io {
  io: MachineIo
  out: string[]
  err: string[]
  asked: string[]
  text(): string
}
/** An io whose `ask` answers from `answers` in order, and fails the test when asked past them. */
function ioOf(
  o: {
    terminal?: boolean
    answers?: string[]
    env?: NodeJS.ProcessEnv
    platform?: 'darwin' | 'linux'
  } = {},
): Io {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const answers = [...(o.answers ?? [])]
  ran.length = 0
  return {
    out,
    err,
    asked,
    text: () => err.join('') + out.join(''),
    io: {
      env: envOf(o.env),
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      terminal: o.terminal ?? true,
      ask: async (q) => {
        asked.push(q)
        const a = answers.shift()
        if (a === undefined) throw new Error(`asked past the answers: ${q}`)
        return a
      },
      version: '0.2.0',
      sleep: () => pause(2),
      platform: o.platform ?? 'linux',
      run: fakeRun,
    },
  }
}

const keysOf = () => keyStore({ home, server: polytropeServer(envOf()), env: envOf() })
const keysFile = () => join(home, 'machine', 'keys.json')
const configFile = () => join(home, 'machine', 'config.json')
const bytes = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null)

/** Signs this home in at the relay with `token`. */
async function signIn(token: string) {
  await credentialStore({ env: envOf(), home }).save(polytropeServer(envOf()), {
    token,
    deviceId: 'device-1',
    deviceName: 'box',
  })
}

/** A relay, its first app, and this home signed in and paired as `box`. */
async function paired(): Promise<{ r: FakeRelay; app: FakeApp; id: string; token: string }> {
  relay = await fakeRelay()
  const r = relay
  const app = r.app('Phone')
  const { token } = r.terminal()
  await signIn(token)
  const p = await newDevicePairing(r.url, token, { kind: 'machine', name: 'box', system: 'linux' })
  expect(await app.approve(p.code)).toBe('done')
  const me = await p.done
  await keysOf().save({
    id: me.id,
    name: 'box',
    system: 'linux',
    keyPair: me.keyPair,
    accountKey: me.accountKey,
    generation: me.generation,
  })
  return { r, app, id: me.id, token }
}

/** A stand-in for a running service: answers each line with `answer(line)` and keeps what it was sent. */
async function fakeService(answer: (m: { type: string }) => unknown) {
  machineDir(home)
  const got: { type: string }[] = []
  const server = createServer((socket: Socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const m = JSON.parse(buffer.slice(0, at)) as { type: string }
        buffer = buffer.slice(at + 1)
        got.push(m)
        socket.write(`${JSON.stringify(answer(m))}\n`)
      }
    })
  })
  await new Promise<void>((r) => server.listen(socketPath(home), r))
  servers.push(server)
  return got
}
const ok = () => ({ type: 'ok' })
const statusOf = (o: Record<string, unknown> = {}) => ({
  type: 'status',
  pid: 4242,
  version: '0.2.0',
  since: Date.now(),
  link: 'online',
  name: 'box',
  modelAccess: 'polytrope',
  shell: 'read',
  sessions: 2,
  apps: 1,
  ...o,
})

/** The code `pairMachine` showed, once it has. */
const shownCode = async (x: Io) => {
  await until(() => x.err.some((l) => /Pairing code: \d{3} \d{3}/.test(l)))
  const line = x.err.find((l) => /Pairing code: \d{3} \d{3}/.test(l)) as string
  const m = /(\d{3}) (\d{3})/.exec(line) as RegExpExecArray
  return `${m[1]}${m[2]}`
}

const mutating = (other: string) => [
  ['setup'],
  ['folders', 'add', other],
  ['folders', 'remove', work],
  ['approve'],
  ['unpair'],
]

it('without a terminal, setup, folders add, folders remove, approve, set and unpair change nothing and ask nothing of the server', async () => {
  const { r } = await paired()
  await addFolder(home, work)
  const other = join(root, 'other')
  mkdirSync(other)
  const before = {
    config: bytes(configFile()),
    keys: bytes(keysFile()),
    requests: r.requests.length,
  }
  expect(before.config).not.toBeNull()
  expect(before.keys).not.toBeNull()
  for (const argv of mutating(other)) {
    const x = ioOf({ terminal: false })
    expect(await machineCommand(argv, x.io), argv.join(' ')).toBe(2)
    expect(x.text(), argv.join(' ')).toBe(TERMINAL)
    expect(x.asked).toEqual([])
    expect(ran).toEqual([])
  }
  // There is no `set`: "always" is never offered from afar, so it has no switch.
  for (const value of ['on', 'off']) {
    const x = ioOf({ terminal: false })
    expect(await machineCommand(['set', 'remember', value], x.io)).toBe(1)
    expect(x.text()).toMatch(/^Usage: stellarator machine/)
    expect(x.asked).toEqual([])
  }
  expect(bytes(configFile())).toBe(before.config)
  expect(bytes(keysFile())).toBe(before.keys)
  expect(r.requests.length).toBe(before.requests)
})

it('under a session every machine command refuses, on a terminal too', async () => {
  const got = await fakeService(() => statusOf())
  const commands = [
    ...mutating(work),
    ['start'],
    ['stop'],
    ['status'],
    ['install'],
    ['uninstall'],
    ['folders', 'list'],
    ['set', 'remember', 'on'],
    ['--help'],
  ]
  for (const terminal of [true, false]) {
    for (const argv of commands) {
      const x = ioOf({ terminal, env: { STELLARATOR_SESSION: '1' } })
      expect(await machineCommand(argv, x.io), argv.join(' ')).toBe(2)
      expect(x.text(), argv.join(' ')).toBe(`${GUARD_LINE}\n`)
      expect(x.asked).toEqual([])
      expect(ran).toEqual([])
    }
  }
  expect(got).toEqual([])
  expect(existsSync(configFile())).toBe(false)
})

it('folders add, list and remove; a wide folder asks; a running service is told', async () => {
  const got = await fakeService(ok)
  // Nothing approved yet.
  let x = ioOf()
  expect(await machineCommand(['folders', 'list'], x.io)).toBe(0)
  expect(x.out.join('')).toBe('')
  expect(x.err.join('')).toBe('No folder is approved: stellarator machine folders add <path>\n')

  x = ioOf()
  expect(await machineCommand(['folders', 'add', `${work}/`], x.io)).toBe(0)
  expect(x.text()).toBe(`Approved ${work}.\nThe machine service was told.\n`)
  expect(x.asked).toEqual([])
  expect(readConfig(home).folders).toEqual([work])
  expect(got).toEqual([{ type: 'reload' }])

  // A folder that holds the person's home asks once more; no keeps it out.
  x = ioOf({ answers: ['n'] })
  expect(await machineCommand(['folders', 'add', root], x.io)).toBe(1)
  expect(x.asked).toEqual([`${WIDE} Approve ${root}? (y/n) `])
  expect(x.err.join('')).toBe('Nothing was approved.\n')
  expect(readConfig(home).folders).toEqual([work])
  expect(got).toHaveLength(1)
  x = ioOf({ answers: ['y'] })
  expect(await machineCommand(['folders', 'add', root], x.io)).toBe(0)
  expect(readConfig(home).folders).toEqual([work, root])
  expect(got).toHaveLength(2)

  // A folder gone since is marked.
  const gone = join(root, 'gone')
  mkdirSync(gone)
  await addFolder(home, gone)
  rmSync(gone, { recursive: true })
  x = ioOf()
  expect(await machineCommand(['folders', 'list'], x.io)).toBe(0)
  expect(x.out.join('')).toBe(`${work}\n${root}\n${gone}  (missing)\n`)

  x = ioOf()
  expect(await machineCommand(['folders', 'remove', root], x.io)).toBe(0)
  expect(x.text()).toBe(`Removed ${root}.\nThe machine service was told.\n`)
  expect(readConfig(home).folders).toEqual([work, gone])
  expect(got.at(-1)).toEqual({ type: 'reload' })
  x = ioOf()
  expect(await machineCommand(['folders', 'remove', root], x.io)).toBe(1)
  expect(x.text()).toBe(`${root} is not an approved folder.\n`)

  // With no service running, nothing is told and nothing fails.
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r))
  x = ioOf()
  expect(await machineCommand(['folders', 'remove', work], x.io)).toBe(0)
  expect(x.text()).toBe(`Removed ${work}.\n`)

  // A path that is no folder, and a missing argument.
  x = ioOf()
  expect(await machineCommand(['folders', 'add', join(root, 'nope')], x.io)).toBe(1)
  expect(x.text()).toBe(`${join(root, 'nope')} is not a folder.\n`)
  x = ioOf()
  expect(await machineCommand(['folders', 'add'], x.io)).toBe(1)
  expect(x.text()).toMatch(/^Usage: stellarator machine/)
})

it('set remember on and off are not commands: "always" is never offered from afar', async () => {
  for (const argv of [['set', 'remember', 'on'], ['set', 'remember', 'off'], ['set']]) {
    const x = ioOf()
    expect(await machineCommand(argv, x.io)).toBe(1)
    expect(x.text()).toMatch(/^Usage: stellarator machine/)
    expect(x.text()).not.toContain('remember')
    expect(x.asked).toEqual([])
  }
  expect(existsSync(configFile())).toBe(false)
})

it('status says what to do for each state of the link, and which model access was found', async () => {
  await paired()
  await addFolder(home, work)
  const sentences: Record<string, string> = {
    online: 'Online: your devices can reach it.',
    connecting: 'Connecting to Polytrope.',
    offline: 'Offline: Polytrope cannot be reached now. It tries again.',
    signed_out: 'Sign in: stellarator login',
    removed: 'Pair again: stellarator machine setup',
    locked_out: 'Pair again: stellarator machine setup',
    not_paired: 'Pair again: stellarator machine setup',
    off: 'Remote access is switched off at Polytrope.',
    replaced: 'Another service of this machine is connected.',
  }
  let reply = statusOf()
  await fakeService(() => reply)
  for (const [link, sentence] of Object.entries(sentences)) {
    reply = statusOf({ link })
    const x = ioOf()
    expect(await machineCommand(['status'], x.io), link).toBe(0)
    expect(x.out.join(''), link).toContain(`\n${sentence}\n`)
  }
  const access = {
    polytrope: 'Model access: the Polytrope sign-in.',
    key: 'Model access: a provider key.',
    none: 'Model access: none, so a new session from afar is refused.',
  }
  for (const [modelAccess, line] of Object.entries(access)) {
    reply = statusOf({ modelAccess, shell: modelAccess === 'none' ? 'own' : 'read' })
    const x = ioOf()
    expect(await machineCommand(['status'], x.io)).toBe(0)
    expect(x.out.join('')).toContain(`${line}\n`)
  }
  reply = statusOf({ shell: 'own' })
  let x = ioOf()
  await machineCommand(['status'], x.io)
  expect(x.out.join('')).toBe(
    [
      'The machine service is running (process 4242, version 0.2.0).',
      'Online: your devices can reach it.',
      'Name: box',
      'Model access: the Polytrope sign-in.',
      "The login shell's environment could not be read: sessions get the service's own.",
      `Folders: ${work}`,
      'Sessions attached: 2. Devices connected: 1.',
      'Starts with this machine: no (stellarator machine install).',
      'Log: journalctl --user -u stellarator-machine.service',
      '',
    ].join('\n'),
  )
  reply = statusOf()
  x = ioOf()
  await machineCommand(['status'], x.io)
  expect(x.out.join('')).toContain("The login shell's environment was read.\n")

  // Not running: what the machine itself says, and the unit once installed.
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r))
  const unit = join(userHome, '.config', 'systemd', 'user', 'stellarator-machine.service')
  mkdirSync(dirname(unit), { recursive: true })
  writeFileSync(unit, '[Unit]\n')
  x = ioOf()
  expect(await machineCommand(['status'], x.io)).toBe(0)
  expect(x.out.join('')).toBe(
    [
      'The machine service is not running.',
      'Start it: stellarator machine start',
      'Name: box',
      `Folders: ${work}`,
      'Starts with this machine: yes.',
      'Log: journalctl --user -u stellarator-machine.service',
      '',
    ].join('\n'),
  )
  x = ioOf({ env: { STELLARATOR_HOME: home } })
  x.io.platform = 'darwin'
  await machineCommand(['status'], x.io)
  expect(x.out.join('')).toContain(`Log: ${join(home, 'machine', 'service.log')}\n`)
  // Signed out, then not paired.
  rmSync(join(home, 'auth'), { recursive: true, force: true })
  rmSync(join(home, 'credentials.json'), { force: true })
  x = ioOf()
  await machineCommand(['status'], x.io)
  expect(x.out.join('')).toContain('\nSign in: stellarator login\n')
  await keysOf().remove()
  x = ioOf()
  await machineCommand(['status'], x.io)
  expect(x.out.join('')).toContain('\nPair again: stellarator machine setup\n')
})

it('start with no keys exits 0 and says to set up; a second start exits 0 and says one is running', async () => {
  let x = ioOf()
  expect(await machineCommand(['start'], x.io)).toBe(0)
  expect(x.text()).toBe('This machine is not paired: stellarator machine setup\n')
  expect(existsSync(socketPath(home))).toBe(false)

  await paired()
  const first = ioOf()
  const stop = new AbortController()
  stops.push(stop)
  first.io.signal = stop.signal
  const running = machineCommand(['start'], first.io)
  runs.push(running)
  await until(() => first.err.some((l) => / link state=online\n$/.test(l)))
  x = ioOf()
  expect(await machineCommand(['start'], x.io)).toBe(0)
  expect(x.text()).toBe('The machine service is already running.\n')
  // The service's own lines: events, ids, codes and numbers, never a path or a name.
  for (const line of first.err) {
    expect(line).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z [a-z.]+( [a-z]+=[^ \n]+)*\n$/)
    expect(line).not.toContain(home)
    expect(line).not.toContain('box')
  }
  stop.abort()
  expect(await running).toBe(0)
  expect(existsSync(socketPath(home))).toBe(false)
})

it('unpair removes the row, the unit and the keys, also while the switch is off or the server is away', async () => {
  const unit = join(userHome, '.config', 'systemd', 'user', 'stellarator-machine.service')
  const rows = async (app: FakeApp) =>
    (
      await (
        app as unknown as { api: { directory(): Promise<{ devices: { id: string }[] }> } }
      ).api.directory()
    ).devices.map((d) => d.id)
  for (const how of ['on', 'off', 'away'] as const) {
    const { r, app, id } = await paired()
    mkdirSync(dirname(unit), { recursive: true })
    writeFileSync(unit, '[Unit]\n')
    const got = await fakeService(ok)
    expect(await rows(app)).toContain(id)

    // No keeps everything.
    let x = ioOf({ answers: ['n'] })
    expect(await machineCommand(['unpair'], x.io)).toBe(1)
    expect(x.asked).toEqual([
      'Unpair box? Your devices will no longer reach it, and its keys are wiped here. (y/n) ',
    ])
    expect(x.err.join('')).toBe('Nothing was changed.\n')
    expect(got).toEqual([])
    expect(existsSync(unit)).toBe(true)
    expect(await keysOf().load()).toBeDefined()

    if (how === 'off') r.switchOff(true)
    if (how === 'away')
      r.refuse('DELETE', `/v1/machines/devices/${id}`, { status: 503, code: 'unavailable' })
    x = ioOf({ answers: ['y'] })
    expect(await machineCommand(['unpair'], x.io)).toBe(0)
    expect(got).toEqual([{ type: 'stop' }])
    expect(existsSync(unit)).toBe(false)
    expect(ran).toContainEqual([
      'systemctl',
      '--user',
      'disable',
      '--now',
      'stellarator-machine.service',
    ])
    expect(await keysOf().load()).toBeUndefined()
    expect(existsSync(keysFile())).toBe(false)
    const said = x.err.join('')
    expect(said).toContain('Stopped the machine service.\n')
    expect(said).toContain('Wiped its keys.\n')
    if (how === 'away') {
      expect(said).toContain(
        "Polytrope could not be reached, so this machine's row stays until you remove it in Polytrope › Settings › Security › Devices.\n",
      )
      expect(await rows(app)).toContain(id)
    } else {
      expect(said).toContain('Removed this machine from your devices.\n')
      if (how === 'off') r.switchOff(false)
      expect(await rows(app)).not.toContain(id)
    }
    for (const s of servers.splice(0)) await new Promise((res) => s.close(res))
    await r.close()
    relay = undefined
  }
  // Not paired: nothing to ask.
  const x = ioOf()
  expect(await machineCommand(['unpair'], x.io)).toBe(0)
  expect(x.text()).toBe('This machine is not paired.\n')
  expect(x.asked).toEqual([])
})

it('on macOS, unpair boots the agent out, removes the row and wipes the keys', async () => {
  const unit = join(userHome, 'Library', 'LaunchAgents', 'ai.polytrope.stellarator.machine.plist')
  const { app, id } = await paired()
  mkdirSync(dirname(unit), { recursive: true })
  writeFileSync(unit, '<plist/>\n')
  const got = await fakeService(ok)
  const x = ioOf({ answers: ['y'], platform: 'darwin' })
  expect(await machineCommand(['unpair'], x.io)).toBe(0)
  expect(got).toEqual([{ type: 'stop' }])
  expect(ran).toContainEqual([
    'launchctl',
    'bootout',
    `gui/${process.getuid?.() ?? 0}/ai.polytrope.stellarator.machine`,
  ])
  expect(existsSync(unit)).toBe(false)
  expect(x.err.join('')).toContain('Removed this machine from your devices.\n')
  const rows = await (
    app as unknown as { api: { directory(): Promise<{ devices: { id: string }[] }> } }
  ).api.directory()
  expect(rows.devices.map((d) => d.id)).not.toContain(id)
  expect(await keysOf().load()).toBeUndefined()
  expect(x.err.join('')).toContain('Wiped its keys.\n')
})

it('setup on a paired machine pairs nothing; with its keys lost it asks before removing its old row', async () => {
  const { r, app, id } = await paired()
  await addFolder(home, work)
  const from = r.requests.length
  let x = ioOf({ answers: ['n'] })
  expect(await machineCommand(['setup'], x.io)).toBe(0)
  expect(x.err.join('')).toContain('This machine is paired as box.\n')
  expect(x.asked).toEqual(['Start with this machine? (y/n) '])
  expect(r.requests.slice(from).filter((q) => q.method !== 'GET')).toEqual([])

  // Yes installs the unit, and the service it starts says online; once it runs, setup only tells it.
  let got: { type: string }[] = []
  x = ioOf({ answers: ['y'] })
  x.io.run = async (cmd, args) => {
    if (args.includes('--now'))
      got = await fakeService((m) => (m.type === 'status' ? statusOf() : ok()))
    return fakeRun(cmd, args)
  }
  expect(await machineCommand(['setup'], x.io)).toBe(0)
  expect(ran).toContainEqual([
    'systemctl',
    '--user',
    'enable',
    '--now',
    'stellarator-machine.service',
  ])
  expect(
    existsSync(join(userHome, '.config', 'systemd', 'user', 'stellarator-machine.service')),
  ).toBe(true)
  expect(x.err.join('')).toMatch(/box is online\.\n$/)
  x = ioOf()
  expect(await machineCommand(['setup'], x.io)).toBe(0)
  expect(x.asked).toEqual([])
  expect(got.map((m) => m.type)).toEqual(['status', 'reload', 'status'])
  expect(x.err.join('')).toBe('This machine is paired as box.\nbox is online.\n')
  for (const s of servers.splice(0)) await new Promise((res) => s.close(res))

  // Its keys lost: the sign-in still has its row. No removes nothing.
  await keysOf().remove()
  const at = r.requests.length
  x = ioOf({ answers: ['n'] })
  expect(await machineCommand(['setup'], x.io)).toBe(1)
  expect(x.asked).toEqual([
    'This sign-in already has a row among your devices, and this machine has no keys that prove it. Remove that row and pair again? (y/n) ',
  ])
  expect(r.requests.slice(at).filter((q) => q.method === 'DELETE')).toEqual([])
  expect(await keysOf().load()).toBeUndefined()

  // Yes removes the row its sign-in names, then pairs.
  x = ioOf({ answers: ['y', 'n'] })
  const running = machineCommand(['setup'], x.io)
  const code = await shownCode(x)
  expect(r.requests.filter((q) => q.method === 'DELETE').map((q) => q.path)).toEqual([
    `/v1/machines/devices/${id}`,
  ])
  expect(await app.approve(code)).toBe('done')
  expect(await running).toBe(0)
  expect(x.err.join('')).toContain('Paired with Phone.\n')
  const keys = await keysOf().load()
  expect(keys?.id).toBeDefined()
  expect(keys?.id).not.toBe(id)
})

it('a device name the server would refuse is asked for again before any code is shown', async () => {
  relay = await fakeRelay()
  const r = relay
  const app = r.app('Phone')
  await signIn(r.terminal().token)
  await addFolder(home, work)
  hooks.name = ' box\u0007'
  const x = ioOf({ answers: [''] })
  // An empty answer gives up before any code.
  expect(await machineCommand(['setup'], x.io)).toBe(1)
  expect(x.err.join('')).toBe('Nothing was paired.\n')
  expect(r.requests.filter((q) => q.method === 'POST')).toEqual([])

  const y = ioOf({ answers: ['bad\u0007name', 'Desk Mac', 'n'] })
  const running = machineCommand(['setup'], y.io)
  const code = await shownCode(y)
  expect(y.asked.slice(0, 2)).toEqual([
    "Polytrope does not take this machine's name. Name for this machine: ",
    "Polytrope does not take this machine's name. Name for this machine: ",
  ])
  const begun = r.requests.filter((q) => q.method === 'POST' && q.path === '/v1/machines/pairings')
  expect(begun).toHaveLength(1)
  expect(begun[0]?.body).toMatchObject({ device: { name: 'Desk Mac' } })
  expect(await app.approve(code)).toBe('done')
  expect(await running).toBe(0)
  expect((await keysOf().load())?.name).toBe('Desk Mac')
})

it('setup with unreadable keys removes no row and pairs nothing; start exits 1 and says the keychain is locked; status says to unlock it', async () => {
  const { r } = await paired()
  await addFolder(home, work)
  hooks.locked = true
  const at = r.requests.length
  let x = ioOf()
  expect(await machineCommand(['setup'], x.io)).toBe(1)
  expect(x.text()).toBe('Unlock the keychain on this machine.\n')
  expect(x.asked).toEqual([])
  expect(r.requests.length).toBe(at)

  x = ioOf()
  expect(await machineCommand(['start'], x.io)).toBe(1)
  expect(x.text()).toBe('The keychain is locked.\n')
  expect(existsSync(socketPath(home))).toBe(false)

  x = ioOf()
  expect(await machineCommand(['status'], x.io)).toBe(0)
  expect(x.out.join('')).toContain('\nUnlock the keychain on this machine.\n')
  // Even while the service runs and says something else of its link.
  await fakeService(() => statusOf({ link: 'connecting' }))
  x = ioOf()
  await machineCommand(['status'], x.io)
  expect(x.out.join('')).toContain('\nUnlock the keychain on this machine.\n')
  expect(x.out.join('')).not.toContain('Connecting')

  x = ioOf({ answers: ['y'] })
  expect(await machineCommand(['unpair'], x.io)).toBe(1)
  expect(x.text()).toBe('Unlock the keychain on this machine.\n')
  expect(r.requests.length).toBe(at)
})

it('folders add of the folder that holds the program is refused with its sentence, and of the home folder asks with its two sentences', async () => {
  const program = dirname(realpathSync(process.execPath))
  let x = ioOf()
  expect(await machineCommand(['folders', 'add', program], x.io)).toBe(1)
  expect(x.text()).toBe(HOLDS_SELF)
  expect(x.asked).toEqual([])
  expect(existsSync(configFile())).toBe(false)

  x = ioOf({ answers: ['yes'] })
  expect(await machineCommand(['folders', 'add', userHome], x.io)).toBe(0)
  expect(x.asked).toEqual([`${WIDE} Approve ${userHome}? (y/n) `])
  expect(readConfig(home).folders).toEqual([userHome])
})

it('the log is cut when it passes 1 MiB while the service runs', async () => {
  await paired()
  const log = join(home, 'machine', 'service.log')
  const big = 'x'.repeat(1024 * 1024 + 1)
  writeFileSync(log, big)
  const x = ioOf()
  const stop = new AbortController()
  stops.push(stop)
  x.io.signal = stop.signal
  const running = machineCommand(['start'], x.io)
  runs.push(running)
  await until(() => x.err.some((l) => / link state=online\n$/.test(l)))
  // Cut at start.
  expect(statSync(log).size).toBe(0)
  // At 1 MiB exactly it stays; past it, the next line cuts it.
  writeFileSync(log, big.slice(1))
  const lines = x.err.length
  const hello = () =>
    new Promise<void>((done) => {
      const c = createConnection(socketPath(home), () => {
        c.write(`${JSON.stringify({ type: 'hello', v: 99 })}\n`)
      })
      c.on('data', () => c.end())
      c.on('close', () => done())
      c.on('error', () => done())
    })
  await hello()
  await until(() => x.err.length > lines)
  expect(statSync(log).size).toBe(1024 * 1024)
  writeFileSync(log, big)
  const more = x.err.length
  await hello()
  await until(() => x.err.length > more)
  expect(statSync(log).size).toBe(0)
  stop.abort()
  expect(await running).toBe(0)
})
