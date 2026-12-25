// `stellarator machine …`: what a person does at the machine. Every command refuses under an agent's command
// (STELLARATOR_SESSION), and those that change what can be reached from afar (folders, pairing, unpair) run only at
// a terminal someone types in. None is ever reached from another device.

import { realpathSync, statSync, truncateSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { wire } from '../machines/index.js'
import { deviceName } from '../polytrope/account.js'
import { PolytropeError, polytropeServer, printable } from '../polytrope/api.js'
import { type CommandIo, GUARD_LINE, IN_SESSION, login, storeFor } from '../polytrope/commands.js'
import { type Runner, SecretUnreadable } from '../polytrope/credentials.js'
import { stellaratorHome } from '../prompt.js'
import { wideOf } from '../safety/sandbox.js'
import { shellEnv, starter } from './children.js'
import { addFolder, holdsSelf, liveFolders, readConfig, removeFolder } from './config.js'
import { keyStore, type MachineKeys } from './keys.js'
import { approveDevice, PairingStopped, pairMachine } from './pairing.js'
import { machineServer } from './server.js'
import { logLine, runService, ServiceRunning } from './service.js'
import { control, type LinkState, statusSchema } from './socket.js'
import { syncTrust } from './trust.js'
import { installUnit, uninstallUnit, unitInstalled } from './units.js'

/** What `stellarator machine` reads and writes; the CLI passes the process's, tests their own. */
export interface MachineIo extends CommandIo {
  /** stdin and stderr are both terminals. */
  terminal: boolean
  /** Asks one question at the terminal; the end of input answers ''. */
  ask(question: string): Promise<string>
  version: string
  /** The service unit's system and runner: tests only. */
  platform?: 'darwin' | 'linux'
  run?: Runner
}

const USAGE = `Usage: stellarator machine <command>
  setup                  Sign in, approve a folder, pair this machine with your devices, start its service.
  start                  Run the service here until it is stopped.
  stop                   Stop the running service.
  status                 Whether the service runs, its link, model access, folders and unit.
  install, uninstall     Start the service with this machine, or no longer.
  folders list           The approved folders: their sessions can be reached from your devices.
  folders add <path>     Approve a folder.
  folders remove <path>  Take a folder's approval away.
  approve                Pair a device that waits, with the code it shows.
  unpair                 Remove this machine from your devices and wipe its keys.
setup, folders add and remove, approve and unpair run only at a terminal you type in.
`
const NEED_TERMINAL =
  'This changes what can be reached from your other devices, so it runs only at a terminal you type in.'
const HOLDS_SELF =
  'Stellarator itself is in this folder, so a session there could change the program that serves it. Approve the folders of your projects instead.'
const WIDE =
  'Every session in and below it becomes reachable. Commands there can read it and write nothing in it.'
const UNLOCK = 'Unlock the keychain on this machine.'
const NOT_PAIRED = 'This machine is not paired: stellarator machine setup'
const LINK: Record<LinkState, string> = {
  online: 'Online: your devices can reach it.',
  connecting: 'Connecting to Polytrope.',
  offline: 'Offline: Polytrope cannot be reached now. It tries again.',
  replaced: 'Another service of this machine is connected.',
  signed_out: 'Sign in: stellarator login',
  not_paired: 'Pair again: stellarator machine setup',
  removed: 'Pair again: stellarator machine setup',
  locked_out: 'Pair again: stellarator machine setup',
  off: 'Remote access is switched off at Polytrope.',
}
const ACCESS = {
  polytrope: 'Model access: the Polytrope sign-in.',
  key: 'Model access: a provider key.',
  none: 'Model access: none, so a new session from afar is refused.',
}
/** `service.log` is cut to nothing once it is over this. */
const LOG_MAX = 1024 * 1024
const ONLINE_WAIT_MS = 15_000
const NAME = wire.pairingBegin.shape.device.shape.name

/** The command's words, and whether it changes what can be reached (and so needs a terminal). */
const COMMANDS: { words: string[]; path?: true; terminal: boolean }[] = [
  { words: ['setup'], terminal: true },
  { words: ['start'], terminal: false },
  { words: ['stop'], terminal: false },
  { words: ['status'], terminal: false },
  { words: ['install'], terminal: false },
  { words: ['uninstall'], terminal: false },
  { words: ['folders', 'list'], terminal: false },
  { words: ['folders', 'add'], path: true, terminal: true },
  { words: ['folders', 'remove'], path: true, terminal: true },
  { words: ['approve'], terminal: true },
  { words: ['unpair'], terminal: true },
]

const yes = (answer: string) => /^y(es)?$/i.test(answer.trim())

/**
 * Runs `stellarator machine <argv>`, answering the exit code: 2 for a refusal (under an agent's command, or no
 * terminal for a command that needs one), 1 for a usage error or a failure.
 */
export async function machineCommand(argv: string[], io: MachineIo): Promise<number> {
  const env = io.env ?? process.env
  const out = io.out ?? ((s: string) => void process.stdout.write(s))
  const err = io.err ?? ((s: string) => void process.stderr.write(s))
  const say = (line: string) => err(`${line}\n`)
  // Before anything is read: none is for an agent's commands, help included.
  if (env[IN_SESSION]) {
    say(GUARD_LINE)
    return 2
  }
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    out(USAGE)
    return 0
  }
  const command = COMMANDS.find(
    (c) =>
      c.words.every((w, i) => argv[i] === w) && argv.length === c.words.length + (c.path ? 1 : 0),
  )
  if (!command) {
    err(USAGE)
    return 1
  }
  if (command.terminal && !io.terminal) {
    say(NEED_TERMINAL)
    return 2
  }

  const home = stellaratorHome(env)
  const server = polytropeServer(env)
  const keys = keyStore({ home, server, env })
  const platform = io.platform ?? (process.platform === 'darwin' ? 'darwin' : 'linux')
  const run = io.run
  const userHome = homedir()
  const uid = process.getuid?.() ?? 0
  const api = machineServer({
    server,
    token: async () => {
      const c = await storeFor(env).read(server)
      return c === 'unreadable' ? undefined : c?.token
    },
  })
  /** The keys, none, or 'unreadable' for a keychain that cannot be read now: never "not paired". */
  const loadKeys = async (): Promise<MachineKeys | undefined | 'unreadable'> => {
    try {
      return await keys.load()
    } catch (e) {
      if (e instanceof SecretUnreadable) return 'unreadable'
      throw e
    }
  }
  const status = async () => {
    const s = statusSchema.safeParse(await control(home, 'status'))
    return s.success ? s.data : undefined
  }
  const told = async () => {
    if (await control(home, 'reload')) say('The machine service was told.')
  }

  const folder = async (path: string): Promise<number> => {
    let real: string
    try {
      real = realpathSync(resolve(path))
      if (!statSync(real).isDirectory()) throw new Error()
    } catch {
      say(`${printable(path)} is not a folder.`)
      return 1
    }
    if (holdsSelf(real)) {
      say(HOLDS_SELF)
      return 1
    }
    if (
      wideOf(real, userHome, home) &&
      !yes(await io.ask(`${WIDE} Approve ${printable(real)}? (y/n) `))
    ) {
      say('Nothing was approved.')
      return 1
    }
    const added = await addFolder(home, real)
    say(`Approved ${printable(added.folder)}.`)
    await told()
    return 0
  }

  const folderLines = () => {
    const config = readConfig(home)
    const live = new Set(liveFolders(config).map((f) => f.path))
    return config.folders.map((f) => `${printable(f)}${live.has(f) ? '' : '  (missing)'}`)
  }

  const setup = async (): Promise<number> => {
    const held = await loadKeys()
    if (held === 'unreadable') {
      say(UNLOCK)
      return 1
    }
    const credential = await storeFor(env).read(server)
    if (credential === 'unreadable') {
      say(UNLOCK)
      return 1
    }
    if (!credential) {
      const code = await login({
        env,
        err,
        sleep: io.sleep,
        now: io.now,
        signal: io.signal,
        open: io.open,
      })
      if (code !== 0) return code
    }
    if (readConfig(home).folders.length === 0) {
      const typed = (await io.ask('Folder to work in (empty to add one later): ')).trim()
      if (typed) {
        const path =
          typed === '~' || typed.startsWith('~/') ? join(userHome, typed.slice(1)) : typed
        const code = await folder(path)
        if (code !== 0) return code
      }
    }
    let name = ''
    if (held) {
      const trust = await syncTrust({ api, keys, log: () => {} })
      if (trust.ok) {
        name = trust.name
        say(`This machine is paired as ${printable(name)}.`)
      } else if (trust.problem === 'off' || trust.problem === 'signed_out') {
        say(LINK[trust.problem])
        return 1
      }
    }
    if (!name) {
      name = await deviceName()
      while (!NAME.safeParse(name).success) {
        name = (
          await io.ask("Polytrope does not take this machine's name. Name for this machine: ")
        ).trim()
        if (name === '') {
          say('Nothing was paired.')
          return 1
        }
      }
      const pair = () =>
        pairMachine({
          api,
          keys,
          name,
          system: platform === 'darwin' ? 'macos' : 'linux',
          say,
          now: io.now,
          sleep: io.sleep,
          signal: io.signal,
        })
      let paired: { approver: string }
      try {
        paired = await pair()
      } catch (e) {
        if (!(e instanceof PairingStopped) || e.why !== 'already_trusted') throw e
        const answer = await io.ask(
          'This sign-in already has a row among your devices, and this machine has no keys that prove it. Remove that row and pair again? (y/n) ',
        )
        if (!yes(answer)) {
          say('Nothing was paired.')
          return 1
        }
        const self = (await api.directory()).self
        if (self !== null) await api.remove(self)
        paired = await pair()
      }
      say(`Paired with ${printable(paired.approver)}.`)
    }
    // A running service picks up the keys and folders; else the person chooses whether it starts with the machine.
    if (!(await control(home, 'reload'))) {
      if (!yes(await io.ask('Start with this machine? (y/n) '))) {
        say(
          'Start it with stellarator machine start, or with the machine: stellarator machine install.',
        )
        return 0
      }
      for (const line of await installUnit({ platform, home, userHome, uid, env, run })) say(line)
      if (!unitInstalled({ platform, userHome })) return 1
    }
    const now = io.now ?? Date.now
    const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    for (const end = now() + ONLINE_WAIT_MS; ; ) {
      if ((await status())?.link === 'online') {
        say(`${printable(name)} is online.`)
        return 0
      }
      if (now() >= end) break
      await sleep(500)
    }
    say(`${printable(name)} is not online yet: stellarator machine status says why.`)
    return 1
  }

  const start = async (): Promise<number> => {
    const held = await loadKeys()
    if (held === 'unreadable') {
      // Exit 1, so the unit tries again once the keychain may be open.
      say('The keychain is locked.')
      return 1
    }
    if (!held) {
      // Exit 0: no unit restarts it in a loop.
      say(NOT_PAIRED)
      return 0
    }
    const logFile = join(home, 'machine', 'service.log')
    const cut = () => {
      try {
        if (statSync(logFile).size > LOG_MAX) truncateSync(logFile, 0)
      } catch {}
    }
    cut()
    const log = (event: string, fields?: Record<string, string | number | boolean>) => {
      err(`${logLine(event, fields)}\n`)
      cut()
    }
    const shell = await shellEnv({ env })
    let service: Awaited<ReturnType<typeof runService>>
    try {
      service = await runService({
        home,
        env,
        version: io.version,
        log,
        starter: starter({ home, shell, own: env, log }),
      })
    } catch (e) {
      if (!(e instanceof ServiceRunning)) throw e
      say(e.message)
      return 0
    }
    const stop = () => void service.stop()
    process.once('SIGTERM', stop)
    if (!io.signal) process.once('SIGINT', stop)
    if (io.signal?.aborted) stop()
    io.signal?.addEventListener('abort', stop, { once: true })
    try {
      await service.done
    } finally {
      process.off('SIGTERM', stop)
      process.off('SIGINT', stop)
      io.signal?.removeEventListener('abort', stop)
    }
    return 0
  }

  const showStatus = async (): Promise<number> => {
    const s = await status()
    const held = await loadKeys()
    const lines = [
      s
        ? `The machine service is running (process ${s.pid}, version ${printable(s.version)}).`
        : 'The machine service is not running.',
    ]
    if (held === 'unreadable') lines.push(UNLOCK)
    else if (s) lines.push(LINK[s.link])
    else if (!held) lines.push(LINK.not_paired)
    else if (!(await storeFor(env).read(server))) lines.push(LINK.signed_out)
    else lines.push('Start it: stellarator machine start')
    const name = s?.name || (held && held !== 'unreadable' ? held.name : '')
    if (name) lines.push(`Name: ${printable(name)}`)
    if (s) {
      lines.push(ACCESS[s.modelAccess])
      lines.push(
        s.shell === 'read'
          ? "The login shell's environment was read."
          : "The login shell's environment could not be read: sessions get the service's own.",
      )
    }
    const folders = folderLines()
    lines.push(
      `Folders: ${folders.length > 0 ? folders.join(', ') : 'none (stellarator machine folders add <path>)'}`,
    )
    if (s) lines.push(`Sessions attached: ${s.sessions}. Devices connected: ${s.apps}.`)
    lines.push(
      unitInstalled({ platform, userHome })
        ? 'Starts with this machine: yes.'
        : 'Starts with this machine: no (stellarator machine install).',
    )
    lines.push(
      platform === 'darwin'
        ? `Log: ${printable(join(home, 'machine', 'service.log'))}`
        : 'Log: journalctl --user -u stellarator-machine.service',
    )
    out(`${lines.join('\n')}\n`)
    return 0
  }

  const unpair = async (): Promise<number> => {
    const held = await loadKeys()
    if (held === 'unreadable') {
      say(UNLOCK)
      return 1
    }
    if (!held) {
      say('This machine is not paired.')
      return 0
    }
    const answer = await io.ask(
      `Unpair ${printable(held.name)}? Your devices will no longer reach it, and its keys are wiped here. (y/n) `,
    )
    if (!yes(answer)) {
      say('Nothing was changed.')
      return 1
    }
    if (await control(home, 'stop')) say('Stopped the machine service.')
    for (const line of await uninstallUnit({ platform, userHome, uid, run })) say(line)
    try {
      await api.remove(held.id)
      say('Removed this machine from your devices.')
    } catch (e) {
      if (e instanceof PolytropeError && e.status === 404)
        say('Removed this machine from your devices.')
      else
        say(
          "Polytrope could not be reached, so this machine's row stays until you remove it in Polytrope › Settings › Security › Devices.",
        )
    }
    await keys.remove()
    say('Wiped its keys.')
    return 0
  }

  try {
    switch (command.words.join(' ')) {
      case 'setup':
        return await setup()
      case 'start':
        return await start()
      case 'stop':
        if (await control(home, 'stop')) say('Stopped the machine service.')
        else say('The machine service is not running.')
        return 0
      case 'status':
        return await showStatus()
      case 'install':
        for (const line of await installUnit({ platform, home, userHome, uid, env, run })) say(line)
        return unitInstalled({ platform, userHome }) ? 0 : 1
      case 'uninstall': {
        const lines = await uninstallUnit({ platform, userHome, uid, run })
        for (const line of lines) say(line)
        if (lines.length === 0) say('No unit is installed.')
        return 0
      }
      case 'folders list': {
        const lines = folderLines()
        if (lines.length === 0) say('No folder is approved: stellarator machine folders add <path>')
        else out(`${lines.join('\n')}\n`)
        return 0
      }
      case 'folders add':
        return await folder(argv[2] as string)
      case 'folders remove': {
        const path = argv[2] as string
        if (!(await removeFolder(home, path))) {
          say(`${printable(path)} is not an approved folder.`)
          return 1
        }
        say(`Removed ${printable(path)}.`)
        await told()
        return 0
      }
      case 'approve':
        if ((await loadKeys()) === 'unreadable') {
          say(UNLOCK)
          return 1
        }
        await approveDevice({
          api,
          keys,
          ask: io.ask,
          say,
          now: io.now,
          sleep: io.sleep,
          signal: io.signal,
        })
        return 0
      default:
        return await unpair()
    }
  } catch (e) {
    if (e instanceof SecretUnreadable) say(UNLOCK)
    else if (io.signal?.aborted) say('Cancelled.')
    else say(printable((e as Error).message))
    return 1
  }
}

/**
 * The CLI's `ask`: the question on stderr, one line from `input`. One reader for every question, so lines typed
 * ahead are not lost; the end of input answers '', and `signal` (^C) rejects a question that waits.
 */
export function terminalAsker(o: {
  input: NodeJS.ReadableStream
  err(text: string): void
  signal: AbortSignal
}): { ask(question: string): Promise<string>; close(): void } {
  let reader: ReturnType<typeof createInterface> | undefined
  const lines: string[] = []
  const waiting: ((line: string) => void)[] = []
  let ended = false
  const open = () => {
    if (reader) return
    reader = createInterface({ input: o.input, terminal: false })
    reader.on('line', (line) => {
      const next = waiting.shift()
      if (next) next(line)
      else lines.push(line)
    })
    reader.on('close', () => {
      ended = true
      for (const next of waiting.splice(0)) next('')
    })
  }
  return {
    ask(question) {
      o.err(question)
      open()
      const line = lines.shift()
      if (line !== undefined) return Promise.resolve(line)
      if (ended) return Promise.resolve('')
      return new Promise((resolve, reject) => {
        if (o.signal.aborted) return reject(o.signal.reason)
        const onAbort = () => reject(o.signal.reason)
        o.signal.addEventListener('abort', onAbort, { once: true })
        waiting.push((l) => {
          o.signal.removeEventListener('abort', onAbort)
          resolve(l)
        })
      })
    },
    close: () => reader?.close(),
  }
}
