import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToolError } from '../../src/engine/tool.js'
import type { AskAnswer, Asker, AskRequest } from '../../src/safety/ask.js'
import { type AutoEntry, autoAsker, headlessAsker } from '../../src/safety/ask.js'
import { escapeCommand } from '../../src/safety/policy.js'

// Policy level: the proxy and the sandbox are stand-ins, so the proxy's `allow` is called directly and no
// process starts. The shell's tests run the real ones.
const fake = vi.hoisted(() => ({
  allow: undefined as
    | undefined
    | ((host: string, port: number, local: readonly string[]) => Promise<boolean>),
  listen: undefined as undefined | { path: string } | { port: number },
  unavailable: undefined as string | undefined,
  closed: 0,
  hiddenCalls: 0,
  checkedCalls: 0,
  addableCalls: 0,
  proxies: 0,
  proxiesClosed: 0,
  connect: undefined as undefined | ((host: string, port: number) => void),
  lastSpec: undefined as undefined | Record<string, unknown>,
  /** The stored folders the sandbox's own check leaves out of the next command. */
  skipped: [] as string[],
  /** The Windows drives, in place of the machine's (none off WSL). */
  drives: [] as string[],
}))
vi.mock('../../src/safety/wsl.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/safety/wsl.js')>()),
  wslDrives: () => fake.drives,
}))
vi.mock('../../src/safety/proxy.js', () => ({
  startProxy: async (o: {
    listen: { path: string } | { port: number }
    allow(host: string, port: number, local: readonly string[]): Promise<boolean>
    onConnect?(host: string, port: number): void
  }) => {
    fake.allow = o.allow
    fake.connect = o.onConnect
    fake.listen = o.listen
    fake.proxies++
    return {
      token: 't',
      ...('path' in o.listen && { socketPath: o.listen.path }),
      close: async () => {
        fake.proxiesClosed++
      },
    }
  },
}))
vi.mock('../../src/safety/sandbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/safety/sandbox.js')>()
  return {
    ...actual,
    hiddenPaths: (...args: Parameters<typeof actual.hiddenPaths>) => {
      fake.hiddenCalls++
      return actual.hiddenPaths(...args)
    },
    checkedFolders: (...args: Parameters<typeof actual.checkedFolders>) => {
      fake.checkedCalls++
      return actual.checkedFolders(...args)
    },
    addable: (...args: Parameters<typeof actual.addable>) => {
      fake.addableCalls++
      return actual.addable(...args)
    },
    openSandbox: async () =>
      fake.unavailable !== undefined
        ? { unavailable: fake.unavailable }
        : {
            platform: 'bwrap',
            spec: (c: Record<string, unknown>) => {
              fake.lastSpec = c
              return { file: 'true', args: [], env: {}, fds: [], skipped: fake.skipped }
            },
            close: async () => {
              fake.closed++
            },
          },
  }
})

const { gateOf, openContainment, pathsIn } = await import('../../src/safety/containment.js')
const { forkSession, openSession } = await import('../../src/session/session.js')
type Containment = Awaited<ReturnType<typeof openContainment>>
type Crossing = import('../../src/safety/containment.js').Crossing

// Outside the temporary directory, which `write` allows.
const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
let root: string
let home: string
let stHome: string
let project: string
let sessionDir: string
let open: Containment[] = []
const savedHome = process.env.HOME

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(base, 'stellarator-containment-')))
  home = join(root, 'home')
  stHome = join(home, '.stellarator')
  project = join(root, 'project')
  sessionDir = join(stHome, 'sessions', 's1')
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(home, '.ssh', 'id_ed25519'), 'CANARY')
  mkdirSync(project, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  process.env.HOME = home
  fake.unavailable = undefined
  fake.skipped = []
  fake.drives = []
  fake.allow = undefined
  fake.proxies = 0
  fake.proxiesClosed = 0
})

afterEach(async () => {
  for (const c of open) await c.close()
  open = []
  process.env.HOME = savedHome
  rmSync(root, { recursive: true, force: true })
})

const contain = async (cwd = project) => {
  const c = await openContainment({ cwd, home: stHome, sessionDir })
  open.push(c)
  return c
}

/** An asker that answers from a list and records what it was asked. */
function scripted(...answers: AskAnswer[]): Asker & { asked: AskRequest[] } {
  const asked: AskRequest[] = []
  return {
    asked,
    async ask(request) {
      asked.push(request)
      return answers.shift() ?? 'no'
    },
  }
}

const live = () => new AbortController().signal

/** Where the project's remembered answers are kept. */
const permissionsFile = () =>
  join(
    stHome,
    'permissions',
    `${createHash('sha256').update(project).digest('hex').slice(0, 16)}.json`,
  )

describe('openContainment', () => {
  it('makes a private run folder and puts the proxy socket in it', async () => {
    const c = await contain()
    expect(statSync(join(stHome, 'run')).mode & 0o777).toBe(0o700)
    expect(c.sandbox).toEqual({ platform: 'bwrap' })
    if (process.platform === 'linux') {
      expect((fake.listen as { path: string }).path).toMatch(
        new RegExp(`^${join(stHome, 'run')}/[0-9a-f]{8}\\.sock$`),
      )
    }
    await c.close()
    open = []
    expect(fake.closed).toBe(1)
    expect(fake.proxiesClosed).toBe(1)
  })

  it('with the sandbox unavailable runs no proxy', async () => {
    fake.unavailable = 'bubblewrap (bwrap) is not installed'
    const c = await contain()
    expect(fake.proxiesClosed).toBe(fake.proxies)
    await c.close()
    open = []
    expect(fake.proxiesClosed).toBe(fake.proxies)
  })

  it.runIf(process.platform === 'linux')(
    "with the sandbox unavailable removes the proxy socket's fallback folder",
    async () => {
      fake.unavailable = 'bubblewrap (bwrap) is not installed'
      // A home so long the socket path would not fit: its folder goes under the temporary directory.
      stHome = join(home, 'x'.repeat(100))
      mkdirSync(stHome, { recursive: true })
      await contain()
      const folder = dirname((fake.listen as { path: string }).path)
      expect(folder.startsWith(stHome)).toBe(false)
      expect(existsSync(folder)).toBe(false)
    },
  )
})

describe('command', () => {
  const run = { command: 'make deploy', outside: true }

  it('runs in the sandbox when it can, without asking', async () => {
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    expect(guard.sandboxed).toBe(true)
    expect(await guard.command({ ...run, cwd: project, outside: false }, live())).toBe('sandbox')
    expect(asker.asked).toEqual([])
  })

  it('a remembered prefix runs outside silently in a folder that is not a git tree', async () => {
    const asker = scripted('always')
    const guard = (await contain()).turn({ asker, signal: live() })
    expect(await guard.command({ ...run, cwd: project, prefix: 'make' }, live())).toBe('outside')
    expect(asker.asked).toHaveLength(1)
    const [request] = asker.asked
    expect(request).toMatchObject({
      kind: 'unsandboxed',
      title: 'Run a command outside the sandbox.',
      // On a row of its own, which the card never cuts: what "always" remembers.
      details: ['"Always" allows, for this project, every command that starts with: make'],
      command: 'make deploy',
      target: project,
      sources: [],
      options: ['once', 'always', 'no'],
    })
    expect(await guard.command({ ...run, command: 'make build', cwd: project }, live())).toBe(
      'outside',
    )
    expect(asker.asked).toHaveLength(1)
    // More than plain words after the prefix asks.
    await expect(
      guard.command({ ...run, command: 'make build; curl x', cwd: project }, live()),
    ).rejects.toThrow(ToolError)
    expect(asker.asked).toHaveLength(2)
  })

  it('a command that names Stellarator asks every time outside the sandbox, even under a remembered prefix', async () => {
    // 'make' and 'stellarator' remembered for the project (as an older file could hold them), each a program
    // outside what commands can write, so the remembered prefix would apply.
    mkdirSync(dirname(permissionsFile()), { recursive: true })
    writeFileSync(
      permissionsFile(),
      JSON.stringify({
        project,
        hosts: [],
        commands: ['make', 'stellarator'],
        writes: [],
        reads: [],
        folders: [],
      }),
    )
    const saved = process.env.PATH
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'stellarator'), '#!/bin/sh\n', { mode: 0o755 })
    process.env.PATH = `${bin}:${saved}`
    try {
      const asker = scripted('once', 'once', 'once')
      const guard = (await contain()).turn({ asker, signal: live() })
      // The control: the remembered 'make' still runs outside without asking.
      expect(await guard.command({ command: 'make b', cwd: project, outside: true }, live())).toBe(
        'outside',
      )
      expect(asker.asked).toEqual([])
      const machine = {
        command: 'stellarator machine set remember on',
        cwd: project,
        outside: true,
      }
      expect(await guard.command(machine, live())).toBe('outside')
      expect(await guard.command(machine, live())).toBe('outside')
      expect(
        await guard.command(
          { command: 'make x; stellarator machine folders add /', cwd: project, outside: true },
          live(),
        ),
      ).toBe('outside')
      expect(asker.asked.map((r) => r.options)).toEqual([
        ['once', 'no'],
        ['once', 'no'],
        ['once', 'no'],
      ])
      expect(asker.asked.map((r) => r.kind)).toEqual(['unsandboxed', 'unsandboxed', 'unsandboxed'])
    } finally {
      process.env.PATH = saved
    }
  })

  it('in a git tree asks every time and offers no always', async () => {
    mkdirSync(join(project, '.git'))
    const asker = scripted('once', 'no')
    const c = await contain()
    const guard = c.turn({ asker, signal: live() })
    expect(await guard.command({ ...run, cwd: project }, live())).toBe('outside')
    const refused = guard.command({ ...run, cwd: project }, live())
    await expect(refused).rejects.toThrow(
      'The person did not allow this command to run outside the sandbox. Do the work inside the sandbox, or ask the person.',
    )
    expect(asker.asked.map((r) => r.options)).toEqual([
      ['once', 'no'],
      ['once', 'no'],
    ])
  })

  it('asks again once a source is added, naming it, and says the remembered answer does not apply', async () => {
    const asker = scripted('always', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.command({ ...run, cwd: project, prefix: 'make' }, live())
    writeFileSync(join(root, 'notes.txt'), 'x')
    const read = await guard.read(join(root, 'notes.txt'), live())
    expect(read).toMatchObject({ path: join(root, 'notes.txt'), outside: true })
    expect(JSON.parse(readFileSync(join(sessionDir, 'sources.json'), 'utf8'))).toEqual([
      `file: ${join(root, 'notes.txt')}`,
    ])
    expect(await guard.command({ ...run, command: 'make build', cwd: project }, live())).toBe(
      'outside',
    )
    expect(asker.asked).toHaveLength(2)
    expect(asker.asked[1]?.sources).toEqual([`file: ${join(root, 'notes.txt')}`])
    expect(asker.asked[1]?.title).toBe(
      'Run a command outside the sandbox. A remembered permission does not apply: this session has read outside content.',
    )
    expect(asker.asked[1]?.details).toEqual([
      '"Always" allows, for this project, every command that starts with: make build',
    ])
  })

  it('a fork keeps the outside sources its conversation read: a remembered command in it asks', async () => {
    const session = await openSession({ home: stHome, cwd: project })
    const c = await openContainment({ cwd: project, home: stHome, sessionDir: session.dir })
    open.push(c)
    const guard = c.turn({ asker: scripted('always'), signal: live() })
    await guard.command({ ...run, cwd: project, prefix: 'make' }, live())
    writeFileSync(join(root, 'notes.txt'), 'x')
    await guard.read(join(root, 'notes.txt'), live())
    const fork = await forkSession({ home: stHome, cwd: project, from: session })
    const asker = scripted('once')
    const forked = await openContainment({ cwd: project, home: stHome, sessionDir: fork.dir })
    open.push(forked)
    await forked
      .turn({ asker, signal: live() })
      .command({ ...run, command: 'make build', cwd: project }, live())
    expect(asker.asked).toHaveLength(1)
    expect(asker.asked[0]?.sources).toEqual([`file: ${join(root, 'notes.txt')}`])
  })

  it('an answer forgotten through one containment asks again in every other of the project', async () => {
    const first = await contain()
    await first
      .turn({ asker: scripted('always'), signal: live() })
      .command({ ...run, cwd: project, prefix: 'make' }, live())
    // Another session of the project (a /resume or /fork keeps the one before open for its jobs).
    const other = await openContainment({
      cwd: project,
      home: stHome,
      sessionDir: join(stHome, 'sessions', 's2'),
    })
    open.push(other)
    const asker = scripted('once')
    const guard = other.turn({ asker, signal: live() })
    expect(await guard.command({ ...run, cwd: project }, live())).toBe('outside')
    expect(asker.asked).toHaveLength(0)
    await first.forget('commands', 'make')
    expect(other.remembered().commands).toEqual([])
    await guard.command({ ...run, cwd: project }, live())
    expect(asker.asked).toHaveLength(1)
  })

  it('an irreversible command or a broad prefix is never offered always', async () => {
    const asker = scripted('once', 'once', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.command({ ...run, command: 'rm -rf build', cwd: project }, live())
    await guard.command(
      { ...run, command: 'python3 x.py', cwd: project, prefix: 'python3' },
      live(),
    )
    await guard.command({ ...run, command: 'make x', cwd: project, prefix: 'make' }, live())
    expect(asker.asked.map((r) => r.options)).toEqual([
      ['once', 'no'],
      ['once', 'no'],
      ['once', 'always', 'no'],
    ])
  })

  it('an irreversible command covered by a remembered prefix still asks', async () => {
    const asker = scripted('always', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.command({ ...run, command: 'tool run', cwd: project, prefix: 'tool' }, live())
    await guard.command({ ...run, command: 'tool delete', cwd: project }, live())
    expect(asker.asked).toHaveLength(2)
    expect(asker.asked.map((a) => a.rule)).toEqual([
      'commands: nothing you allowed always covers this one outside the sandbox',
      'commands: a permission you gave does not apply now',
    ])
  })

  it('a folder outside the project never uses a remembered prefix and offers no always', async () => {
    const asker = scripted('always', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.command({ ...run, cwd: project, prefix: 'make' }, live())
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere)
    expect(await guard.command({ ...run, cwd: elsewhere }, live())).toBe('outside')
    expect(asker.asked).toHaveLength(2)
    expect(asker.asked[1]?.options).toEqual(['once', 'no'])
    expect(asker.asked[1]?.target).toBe(elsewhere)
  })

  it('stores the plain prefix, or the whole command', async () => {
    const asker = scripted('always', 'always')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.command(
      { ...run, command: 'git push origin main', cwd: project, prefix: 'git push' },
      live(),
    )
    await guard.command({ ...run, command: 'echo $(id)', cwd: project, prefix: 'echo $(' }, live())
    const [file] = readdirSync(join(stHome, 'permissions'))
    const saved = JSON.parse(readFileSync(join(stHome, 'permissions', file as string), 'utf8'))
    expect(saved.commands).toEqual(['git push', 'echo $(id)'])
  })

  it('with the sandbox unavailable, every command asks, saying why', async () => {
    fake.unavailable = 'bubblewrap (bwrap) is not installed'
    const asker = scripted('once')
    const c = await contain()
    expect(c.sandbox).toEqual({ unavailable: 'bubblewrap (bwrap) is not installed' })
    const guard = c.turn({ asker, signal: live() })
    expect(guard.sandboxed).toBe(false)
    expect(await guard.command({ command: 'ls', cwd: project, outside: false }, live())).toBe(
      'outside',
    )
    // A remembered answer would not apply without the sandbox, so none is offered.
    expect(asker.asked[0]).toMatchObject({
      title:
        'The sandbox cannot run here (bubblewrap (bwrap) is not installed): run this command without it?',
      rule: 'commands: without the sandbox each one asks',
      options: ['once', 'no'],
    })
    expect(() =>
      guard.spec({ cwd: project, writableFile: join(root, 'w'), argv: ['true'], env: {} }),
    ).toThrow(/bubblewrap/)
  })

  it('offers always only for a bare program name that is not a shell or interpreter', async () => {
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    for (const [command, prefix] of [
      ['/bin/bash -c x', '/bin/bash'],
      ['X=1 bash -c x', 'X=1 bash'],
      ['python3.12 x.py', 'python3.12'],
      ['busybox sh -c x', 'busybox'],
      ['./tool run', './tool'],
    ]) {
      await expect(
        guard.command({ command: command as string, cwd: project, outside: true, prefix }, live()),
      ).rejects.toThrow(ToolError)
    }
    expect(asker.asked.map((r) => r.options)).toEqual(Array(5).fill(['once', 'no']))
    // No "always" offered, so no word about what it would allow.
    expect(asker.asked.map((r) => r.title)).toEqual(
      Array(5).fill('Run a command outside the sandbox.'),
    )
  })

  it('the title escapes the prefix "always" would remember', async () => {
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    await expect(
      guard.command({ command: 'tool \u202ex', cwd: project, outside: true }, live()),
    ).rejects.toThrow(ToolError)
    expect(asker.asked[0]?.details).toEqual([
      '"Always" allows, for this project, every command that starts with: tool \\u{202e}x',
    ])
  })

  it('a planted remembered command that could never be remembered never applies', async () => {
    mkdirSync(join(stHome, 'permissions'), { recursive: true })
    const file = (await import('node:crypto')).createHash('sha256').update(project).digest('hex')
    writeFileSync(
      join(stHome, 'permissions', `${file.slice(0, 16)}.json`),
      JSON.stringify({
        project,
        hosts: [],
        commands: ['bash', '/bin/bash', 'X=1 bash', 'make'],
        writes: [],
        reads: [],
      }),
    )
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    for (const command of ['bash x', '/bin/bash x', 'X=1 bash x']) {
      await expect(guard.command({ command, cwd: project, outside: true }, live())).rejects.toThrow(
        /did not allow/,
      )
    }
    expect(asker.asked).toHaveLength(3)
    // The control: a plain remembered prefix in the same file still applies.
    expect(await guard.command({ command: 'make x', cwd: project, outside: true }, live())).toBe(
      'outside',
    )
    expect(asker.asked).toHaveLength(3)
  })

  it('with the sandbox unavailable a remembered prefix does not run silently', async () => {
    const asker = scripted('always', 'once')
    const first = (await contain()).turn({ asker, signal: live() })
    await first.command({ command: 'make x', cwd: project, outside: true, prefix: 'make' }, live())
    fake.unavailable = 'bubblewrap (bwrap) is not installed'
    const guard = (await contain()).turn({ asker, signal: live() })
    expect(await guard.command({ command: 'make x', cwd: project, outside: false }, live())).toBe(
      'outside',
    )
    expect(asker.asked).toHaveLength(2)
    expect(asker.asked[1]?.title).toMatch(/^The sandbox cannot run here \(bubblewrap/)
  })

  it('headless: no is the refusal', async () => {
    const guard = (await contain()).turn({ asker: headlessAsker(new Set()), signal: live() })
    await expect(guard.command({ ...run, cwd: project }, live())).rejects.toThrow(
      /did not allow this command/,
    )
  })

  it('escapes the command for display', async () => {
    const asker = scripted('once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.command({ ...run, command: 'echo a\nrm x', cwd: project }, live())
    expect(asker.asked[0]?.command).toBe('echo a\\nrm x')
  })
})

describe('asking', () => {
  it('an asker that throws at once is a no, and the next request is still asked', async () => {
    let calls = 0
    const asker: Asker = {
      ask: (() => {
        calls++
        if (calls === 1) throw new Error('broken')
        return Promise.resolve('once')
      }) as Asker['ask'],
    }
    const guard = (await contain()).turn({ asker, signal: live() })
    await expect(
      guard.command({ command: 'a', cwd: project, outside: true }, live()),
    ).rejects.toThrow(/did not allow/)
    expect(await guard.command({ command: 'b', cwd: project, outside: true }, live())).toBe(
      'outside',
    )
  })

  it('an always that cannot be saved allows this time and says so', async () => {
    const asker = scripted('always')
    const guard = (await contain()).turn({ asker, signal: live() })
    // A file where the folder of remembered answers should be: saving fails.
    rmSync(join(stHome, 'permissions'), { recursive: true, force: true })
    writeFileSync(join(stHome, 'permissions'), '')
    guard.callStarted()
    expect(await guard.command({ command: 'make x', cwd: project, outside: true }, live())).toBe(
      'outside',
    )
    expect(guard.notes()).toEqual([
      expect.stringMatching(/^\[allowed this time, but the answer could not be remembered: /),
    ])
  })

  it('two concurrent asks are serialised', async () => {
    let busy = 0
    let most = 0
    const asker: Asker = {
      async ask() {
        busy++
        most = Math.max(most, busy)
        await new Promise((r) => setTimeout(r, 30))
        busy--
        return 'once'
      },
    }
    const guard = (await contain()).turn({ asker, signal: live() })
    const answers = await Promise.all([
      guard.command({ command: 'a', cwd: project, outside: true }, live()),
      guard.command({ command: 'b', cwd: project, outside: true }, live()),
    ])
    expect(answers).toEqual(['outside', 'outside'])
    expect(most).toBe(1)
  })

  it('an aborted signal counts as no, and so does an asker that never answers', async () => {
    const asker: Asker = { ask: () => new Promise(() => {}) }
    const guard = (await contain()).turn({ asker, signal: live() })
    const stop = new AbortController()
    const pending = guard.command({ command: 'a', cwd: project, outside: true }, stop.signal)
    setTimeout(() => stop.abort(new Error('stopped')), 20)
    await expect(pending).rejects.toThrow(/did not allow/)
    const aborted = AbortSignal.abort()
    await expect(
      guard.command({ command: 'b', cwd: project, outside: true }, aborted),
    ).rejects.toThrow(/did not allow/)
  })

  it('a rejected ask, or an answer not offered, counts as no', async () => {
    mkdirSync(join(project, '.git'))
    const throwing: Asker = {
      async ask() {
        throw new Error('broken')
      },
    }
    const c = await contain()
    await expect(
      c
        .turn({ asker: throwing, signal: live() })
        .command({ command: 'a', cwd: project, outside: true }, live()),
    ).rejects.toThrow(/did not allow/)
    const always = scripted('always')
    await expect(
      c
        .turn({ asker: always, signal: live() })
        .command({ command: 'a', cwd: project, outside: true }, live()),
    ).rejects.toThrow(/did not allow/)
  })
})

it('a gate is named by its host, with its port only when not 443', () => {
  expect(gateOf('example.com:443')).toBe('example.com')
  expect(gateOf('example.com:8443')).toBe('example.com:8443')
  expect(gateOf('127.0.0.1:5432 (local 127.0.0.1)')).toBe('127.0.0.1:5432')
})

describe('the network', () => {
  const allow = (host: string, port = 443, local: string[] = []) =>
    (fake.allow as (h: string, p: number, l: string[]) => Promise<boolean>)(host, port, local)

  it('lets the default registries through without asking', async () => {
    const asker = scripted()
    ;(await contain()).turn({ asker, signal: live() })
    expect(await allow('registry.npmjs.org')).toBe(true)
    expect(await allow('pypi.org')).toBe(true)
    expect(asker.asked).toEqual([])
  })

  it('asks per host: once lasts one call, always is remembered', async () => {
    const asker = scripted('once', 'always', 'no')
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('example.com')).toBe(true)
    expect(await allow('example.com')).toBe(true)
    expect(asker.asked).toHaveLength(1)
    expect(asker.asked[0]).toMatchObject({
      kind: 'network_host',
      title: 'Let a command of this session reach example.com:443.',
      target: 'example.com:443',
      options: ['once', 'always', 'no'],
    })
    expect(asker.asked[0]?.command).toBeUndefined()
    guard.callStarted()
    expect(await allow('example.com')).toBe(true)
    expect(asker.asked).toHaveLength(2)
    guard.callStarted()
    expect(await allow('example.com')).toBe(true)
    expect(asker.asked).toHaveLength(2)
    expect(guard.notes()).toEqual([])
  })

  it('lists what is remembered, and a forgotten host asks again', async () => {
    const asker = scripted('always', 'no')
    const c = await contain()
    const guard = c.turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('example.com')).toBe(true)
    expect(c.remembered()).toEqual({
      hosts: ['example.com:443'],
      commands: [],
      writes: [],
      reads: [],
      folders: [],
    })
    await c.forget('hosts', 'example.com:443')
    expect(c.remembered().hosts).toEqual([])
    expect(JSON.parse(readFileSync(permissionsFile(), 'utf8')).hosts).toEqual([])
    guard.callStarted()
    expect(await allow('example.com')).toBe(false)
    expect(asker.asked).toHaveLength(2)
  })

  it('tells of each host a call went out to or was refused, once, and how it was answered', async () => {
    const seen: Crossing[] = []
    const asker = scripted('once', 'always', 'no')
    const c = await contain()
    const guard = c.turn({ asker, signal: live(), onCrossing: (x) => seen.push(x) })
    const reach = async (host: string, port = 443, local: string[] = []) => {
      const ok = await allow(host, port, local)
      // The proxy says it connected only once it did.
      if (ok) fake.connect?.(host, port)
      return ok
    }
    guard.callStarted()
    await reach('registry.npmjs.org')
    await reach('registry.npmjs.org')
    await reach('example.com')
    await reach('api.example.com', 8443)
    await reach('evil.example')
    await reach('another.example')
    expect(seen).toEqual([
      { to: 'registry.npmjs.org', kind: 'host', open: true, how: 'standing' },
      { to: 'example.com', kind: 'host', open: true, how: 'once' },
      { to: 'api.example.com:8443', kind: 'host', open: true, how: 'always' },
      { to: 'evil.example', kind: 'host', open: false, how: 'no' },
      // Refused without a card, since the person said no in this call.
      { to: 'another.example', kind: 'host', open: false, how: 'no' },
    ])
    // The next call tells of what is open by now; an allowed host the proxy could not reach is no crossing.
    seen.length = 0
    guard.callStarted()
    await reach('api.example.com', 8443)
    expect(await allow('registry.npmjs.org')).toBe(true)
    expect(seen).toEqual([
      { to: 'api.example.com:8443', kind: 'host', open: true, how: 'standing' },
    ])
  })

  it('a host opened by hand is an "always": for a host alone, never for this machine’s own addresses', async () => {
    const asker = scripted('no')
    const c = await contain()
    const guard = c.turn({ asker, signal: live() })
    expect(await c.openGate(' API.Example.com ')).toBe('api.example.com:443')
    expect(await c.openGate('api.example.com:8443')).toBe('api.example.com:8443')
    expect(c.remembered().hosts).toEqual(['api.example.com:443', 'api.example.com:8443'])
    guard.callStarted()
    expect(await allow('api.example.com')).toBe(true)
    expect(asker.asked).toEqual([])
    for (const bad of [
      'https://a.example',
      'a.example/path',
      '*',
      '*.example.com',
      '',
      'a:0',
      'a:99999',
      'a b',
    ])
      await expect(c.openGate(bad)).rejects.toThrow('A gate is a host')
    // The name is open, but what it resolves to is on this machine: that is still asked.
    await c.openGate('127.0.0.1:5432')
    await c.openGate('sneaky.example')
    expect(await allow('127.0.0.1', 5432, ['127.0.0.1'])).toBe(false)
    expect(await allow('sneaky.example', 443, ['192.168.1.2'])).toBe(false)
    expect(asker.asked[0]?.title).toContain('an address on this machine')
  })

  it('a refusal is not asked twice in one call, and leaves a note', async () => {
    const asker = scripted('no', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('evil.example')).toBe(false)
    expect(await allow('evil.example')).toBe(false)
    expect(asker.asked).toHaveLength(1)
    expect(guard.notes()).toEqual([
      '[the sandbox refused a connection to evil.example:443: the person did not allow it]',
    ])
    expect(guard.notes()).toEqual([])
    guard.callStarted()
    expect(await allow('evil.example')).toBe(true)
    expect(asker.asked).toHaveLength(2)
  })

  it('after a no, further new hosts in that call are refused without asking, with one note', async () => {
    const asker = scripted('no', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('a.example')).toBe(false)
    expect(await allow('b.example')).toBe(false)
    expect(await allow('c.example')).toBe(false)
    expect(await allow('registry.npmjs.org')).toBe(true)
    expect(asker.asked.map((r) => r.target)).toEqual(['a.example:443'])
    expect(guard.notes()).toEqual([
      '[the sandbox refused a connection to a.example:443: the person did not allow it]',
      '[the sandbox refused connections to other new hosts in this call without asking, since the person said no to one]',
    ])
    guard.callStarted()
    expect(await allow('b.example')).toBe(true)
    expect(asker.asked.map((r) => r.target)).toEqual(['a.example:443', 'b.example:443'])
  })

  it('a once that arrives after the next call started does not carry over to it', async () => {
    let answer: (a: AskAnswer) => void = () => {}
    let asked = 0
    const asker: Asker = {
      ask: () => {
        asked++
        return new Promise((r) => {
          answer = r
        })
      },
    }
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    const first = allow('late.example')
    await new Promise((r) => setTimeout(r, 20))
    guard.callStarted()
    answer('once')
    expect(await first).toBe(true)
    const second = allow('late.example')
    await new Promise((r) => setTimeout(r, 20))
    expect(asked).toBe(2)
    answer('no')
    expect(await second).toBe(false)
  })

  it('two connections to one new host give one request', async () => {
    let answer: (a: AskAnswer) => void = () => {}
    let asked = 0
    const asker: Asker = {
      ask: () => {
        asked++
        return new Promise((r) => {
          answer = r
        })
      },
    }
    ;(await contain()).turn({ asker, signal: live() })
    const both = Promise.all([allow('new.example'), allow('new.example')])
    await new Promise((r) => setTimeout(r, 20))
    answer('once')
    expect(await both).toEqual([true, true])
    expect(asked).toBe(1)
  })

  it('once and always are per host and port; a registry is 443 only; an entry without a port is not one', async () => {
    const asker = scripted('once', 'always', 'no', 'no')
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('example.com', 443)).toBe(true)
    expect(await allow('example.com', 8443)).toBe(true)
    expect(asker.asked.map((r) => r.target)).toEqual(['example.com:443', 'example.com:8443'])
    expect(JSON.parse(readFileSync(permissionsFile(), 'utf8')).hosts).toEqual(['example.com:8443'])
    guard.callStarted()
    expect(await allow('example.com', 8443)).toBe(true)
    expect(await allow('registry.npmjs.org', 80)).toBe(false)
    expect(asker.asked.map((r) => r.target)).toEqual([
      'example.com:443',
      'example.com:8443',
      'registry.npmjs.org:80',
    ])
    guard.callStarted()
    writeFileSync(
      permissionsFile(),
      JSON.stringify({ project, hosts: ['old.example'], commands: [], writes: [], reads: [] }),
    )
    const fresh = scripted('no')
    ;(await contain()).turn({ asker: fresh, signal: live() })
    expect(await allow('old.example')).toBe(false)
    expect(fresh.asked.map((r) => r.target)).toEqual(['old.example:443'])
  })

  it('an address on this machine or its network asks on its own card, per port, and only always or no', async () => {
    const asker = scripted('always', 'no')
    const c = await contain()
    const guard = c.turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('127.0.0.1', 3000, ['127.0.0.1'])).toBe(true)
    expect(asker.asked[0]).toMatchObject({
      kind: 'network_host',
      title:
        'Let a command of this session reach 127.0.0.1:3000, an address on this machine or its local network, outside the sandbox.',
      target: '127.0.0.1:3000',
      options: ['always', 'no'],
    })
    expect(JSON.parse(readFileSync(permissionsFile(), 'utf8')).hosts).toEqual([
      '127.0.0.1:3000 (local 127.0.0.1)',
    ])
    expect(await allow('127.0.0.1', 5432, ['127.0.0.1'])).toBe(false)
    expect(asker.asked.map((r) => r.target)).toEqual(['127.0.0.1:3000', '127.0.0.1:5432'])
    expect(guard.notes()).toEqual([
      '[the sandbox refused a connection to 127.0.0.1:5432, an address on this machine or its local network: the person did not allow it]',
    ])
    guard.callStarted()
    expect(await allow('127.0.0.1', 3000, ['127.0.0.1'])).toBe(true)
    expect(asker.asked).toHaveLength(2)
  })

  it('--allow network_host never answers for a local address', async () => {
    const guard = (await contain()).turn({
      asker: headlessAsker(new Set(['network_host'])),
      signal: live(),
    })
    guard.callStarted()
    expect(await allow('example.com')).toBe(true)
    expect(await allow('10.0.0.1', 80, ['10.0.0.1'])).toBe(false)
    expect(await allow('127.0.0.1', 2375, ['127.0.0.1'])).toBe(false)
    expect(await allow('registry.npmjs.org', 443, ['10.0.0.9'])).toBe(false)
  })

  it('a public allowance does not cover the same name as a local address; a local one covers both', async () => {
    const asker = scripted('once', 'no', 'always')
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('docs.example', 443)).toBe(true)
    expect(await allow('docs.example', 443, ['127.0.0.1'])).toBe(false)
    guard.callStarted()
    expect(await allow('dev.example', 3000, ['127.0.0.1'])).toBe(true)
    guard.callStarted()
    expect(await allow('dev.example', 3000)).toBe(true)
    expect(asker.asked.map((r) => [r.target, r.options.length])).toEqual([
      ['docs.example:443', 3],
      ['docs.example:443 (127.0.0.1)', 2],
      ['dev.example:3000 (127.0.0.1)', 2],
    ])
  })

  it('a local card names the resolved addresses; a remembered one holds only while the name resolves to them', async () => {
    const asker = scripted('always', 'no')
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('localhost', 3000, ['127.0.0.1', '::1'])).toBe(true)
    expect(asker.asked[0]).toMatchObject({
      title:
        'Let a command of this session reach localhost:3000 (127.0.0.1, ::1), an address on this machine or its local network, outside the sandbox.',
      target: 'localhost:3000 (127.0.0.1, ::1)',
    })
    expect(JSON.parse(readFileSync(permissionsFile(), 'utf8')).hosts).toEqual([
      'localhost:3000 (local 127.0.0.1, ::1)',
    ])
    guard.callStarted()
    expect(await allow('localhost', 3000, ['127.0.0.1', '::1'])).toBe(true)
    // Rebound: the same name and port now resolve elsewhere on the network.
    expect(await allow('localhost', 3000, ['192.168.1.7'])).toBe(false)
    expect(asker.asked.map((r) => r.target)).toEqual([
      'localhost:3000 (127.0.0.1, ::1)',
      'localhost:3000 (192.168.1.7)',
    ])
  })

  it("refuses a job's connection once its turn has ended, without asking", async () => {
    const asker = scripted('once')
    const c = await contain()
    expect(await allow('example.com')).toBe(false)
    const turn = new AbortController()
    c.turn({ asker, signal: turn.signal })
    turn.abort()
    expect(await allow('example.com')).toBe(false)
    expect(asker.asked).toEqual([])
  })
})

describe('read', () => {
  it('refuses a link to a credential place and /proc', async () => {
    symlinkSync(join(home, '.ssh', 'id_ed25519'), join(project, 'k'))
    const guard = (await contain()).turn({ asker: scripted('once'), signal: live() })
    await expect(guard.read(join(project, 'k'), live())).rejects.toThrow(
      `${join(project, 'k')} is where credentials are kept; commands and read cannot see it. Ask the person to do this themselves.`,
    )
    // Where there is no /proc (macOS), there is nothing to read.
    await expect(guard.read('/proc/self/environ', live())).rejects.toThrow(
      process.platform === 'linux'
        ? 'read does not open /proc. Use bash.'
        : 'There is no file at /proc/self/environ.',
    )
    await expect(guard.read(join(project, 'none'), live())).rejects.toThrow(/There is no file/)
  })

  it('a link to a file outside the project reads it, as an outside source', async () => {
    writeFileSync(join(root, 'hostname'), 'h')
    symlinkSync(join(root, 'hostname'), join(project, 'h'))
    writeFileSync(join(project, 'in.txt'), 'x')
    const guard = (await contain()).turn({ asker: scripted(), signal: live() })
    expect(await guard.read(join(project, 'in.txt'), live())).toMatchObject({
      path: join(project, 'in.txt'),
      outside: false,
    })
    expect(await guard.read(join(project, 'h'), live())).toMatchObject({
      path: join(root, 'hostname'),
      outside: true,
    })
    expect(JSON.parse(readFileSync(join(sessionDir, 'sources.json'), 'utf8'))).toEqual([
      `file: ${join(root, 'hostname')}`,
    ])
  })

  it('.env asks (always is remembered) and .env.example does not', async () => {
    for (const name of ['.env', '.env.local', '.env.example', '.env.sample']) {
      writeFileSync(join(project, name), 'A=1')
    }
    const asker = scripted('always', 'no')
    const guard = (await contain()).turn({ asker, signal: live() })
    expect((await guard.read(join(project, '.env.example'), live())).path).toBe(
      join(project, '.env.example'),
    )
    await guard.read(join(project, '.env.sample'), live())
    expect(asker.asked).toEqual([])
    await guard.read(join(project, '.env'), live())
    expect(asker.asked[0]).toMatchObject({
      kind: 'read_secret',
      target: join(project, '.env'),
      options: ['once', 'always', 'no'],
    })
    await guard.read(join(project, '.env'), live())
    expect(asker.asked).toHaveLength(1)
    await expect(guard.read(join(project, '.env.local'), live())).rejects.toThrow(ToolError)
  })
})

describe('read: a .env outside the project', () => {
  const outsideEnv = () => {
    const file = join(root, '.env')
    writeFileSync(file, 'A=1')
    return file
  }

  it('asks, and counts as outside content after a yes', async () => {
    const file = outsideEnv()
    const asker = scripted('once')
    const guard = (await contain()).turn({ asker, signal: live() })
    expect(await guard.read(file, live())).toMatchObject({ path: file, outside: true })
    expect(asker.asked[0]).toMatchObject({ kind: 'read_secret', secret: 'outside', target: file })
    expect(JSON.parse(readFileSync(join(sessionDir, 'sources.json'), 'utf8'))).toContain(
      `file: ${file}`,
    )
  })

  it('is refused when the answer is no, and records no source', async () => {
    const file = outsideEnv()
    const asker = scripted('no')
    const guard = (await contain()).turn({ asker, signal: live() })
    await expect(guard.read(file, live())).rejects.toThrow(ToolError)
    expect(asker.asked[0]).toMatchObject({ kind: 'read_secret', secret: 'outside' })
    expect(existsSync(join(sessionDir, 'sources.json'))).toBe(false)
  })

  it('is refused headless, and reads with --allow read_secret', async () => {
    const file = outsideEnv()
    const no = (await contain()).turn({ asker: headlessAsker(new Set()), signal: live() })
    await expect(no.read(file, live())).rejects.toThrow(ToolError)
    const yes = (await contain()).turn({
      asker: headlessAsker(new Set(['read_secret'])),
      signal: live(),
    })
    expect(await yes.read(file, live())).toMatchObject({ path: file, outside: true })
  })

  it('remembers an always as for one inside', async () => {
    const file = outsideEnv()
    const asker = scripted('always')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.read(file, live())
    await guard.read(file, live())
    expect(asker.asked).toHaveLength(1)
  })

  it('marks the folder and the outside cases apart', async () => {
    const outside = outsideEnv()
    writeFileSync(join(project, '.env'), 'A=1')
    const asker = scripted('once', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.read(join(project, '.env'), live())
    await guard.read(outside, live())
    expect(asker.asked.map((r) => r.secret)).toEqual(['folder', 'outside'])
  })

  it('a file outside that is no secret still reads with no card', async () => {
    const file = join(root, 'notes.txt')
    writeFileSync(file, 'x')
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    expect(await guard.read(file, live())).toMatchObject({ outside: true })
    expect(asker.asked).toEqual([])
  })

  it('a key store is refused before any asker is asked', async () => {
    const asker = scripted('once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await expect(guard.read(join(home, '.ssh', 'id_ed25519'), live())).rejects.toThrow(
      /where credentials are kept/,
    )
    expect(asker.asked).toEqual([])
  })
})

describe('read: the sessions folder, credentials by identity, letter case', () => {
  it("refuses the sessions folder but this session's own job logs, which record no source", async () => {
    const other = join(stHome, 'sessions', 'other')
    for (const dir of [join(sessionDir, 'shell'), join(other, 'shell'), join(other, 'files')]) {
      mkdirSync(dir, { recursive: true })
    }
    for (const file of [
      join(sessionDir, 'state.json'),
      join(sessionDir, 'shell', 'job-1.log'),
      join(sessionDir, 'shell', 'job-1.cwd'),
      join(other, 'state.json'),
      join(other, 'shell', 'job-1.log'),
      join(other, 'files', '0'),
    ]) {
      writeFileSync(file, 'x')
    }
    symlinkSync(join(other, 'state.json'), join(project, 'st'))
    const guard = (await contain()).turn({ asker: scripted('always'), signal: live() })
    const log = join(sessionDir, 'shell', 'job-1.log')
    expect(await guard.read(log, live())).toMatchObject({ path: log, outside: false })
    for (const file of [
      join(sessionDir, 'state.json'),
      join(sessionDir, 'shell', 'job-1.cwd'),
      join(other, 'state.json'),
      join(other, 'shell', 'job-1.log'),
      join(other, 'files', '0'),
      join(project, 'st'),
    ]) {
      await expect(guard.read(file, live())).rejects.toThrow(/sessions folder/)
    }
    expect(existsSync(join(sessionDir, 'sources.json'))).toBe(false)
  })

  it('refuses a credential file that is a link out of its hidden folder, by name and at its target', async () => {
    // The sandbox never hides a link's target under /var or a temporary folder: the dotfiles are in the real home.
    const dotfiles = mkdtempSync(join(savedHome ?? homedir(), 'stellarator-dotfiles-'))
    try {
      writeFileSync(join(dotfiles, 'credentials'), 'CANARY')
      mkdirSync(join(home, '.aws'))
      symlinkSync(join(dotfiles, 'credentials'), join(home, '.aws', 'credentials'))
      symlinkSync(join(home, '.aws'), join(project, 'a'))
      const guard = (await contain()).turn({ asker: scripted('always'), signal: live() })
      for (const file of [
        join(home, '.aws', 'credentials'),
        join(dotfiles, 'credentials'),
        join(project, 'a', 'credentials'),
      ]) {
        await expect(guard.read(file, live())).rejects.toThrow(/where credentials are kept/)
      }
    } finally {
      rmSync(dotfiles, { recursive: true, force: true })
    }
  })

  it('refuses another hard-linked name of a hidden file', async () => {
    writeFileSync(join(home, '.npmrc'), '//registry.npmjs.org/:_authToken=CANARY')
    mkdirSync(join(home, 'dotfiles'))
    linkSync(join(home, '.npmrc'), join(home, 'dotfiles', 'npmrc'))
    const guard = (await contain()).turn({ asker: scripted('always'), signal: live() })
    await expect(guard.read(join(home, 'dotfiles', 'npmrc'), live())).rejects.toThrow(
      /where credentials are kept/,
    )
  })

  it.runIf(process.platform === 'linux' && process.getuid?.() === 0)(
    'refuses the sessions folder and the Stellarator home through another mount (needs root to mount)',
    async () => {
      mkdirSync(join(sessionDir, 'shell'))
      writeFileSync(join(sessionDir, 'shell', 'job-1.log'), 'mine')
      mkdirSync(join(stHome, 'sessions', 'other'))
      writeFileSync(join(stHome, 'sessions', 'other', 'state.json'), 'OTHER')
      const alias = join(root, 'alias')
      mkdirSync(alias)
      expect(spawnSync('mount', ['--bind', home, alias]).status).toBe(0)
      try {
        const asker = scripted('always', 'always')
        const guard = (await contain()).turn({ asker, signal: live() })
        const there = join(alias, '.stellarator')
        await expect(
          guard.read(join(there, 'sessions', 'other', 'state.json'), live()),
        ).rejects.toThrow(/sessions folder/)
        expect(
          await guard.read(join(there, 'sessions', 's1', 'shell', 'job-1.log'), live()),
        ).toMatchObject({ outside: false })
        for (const file of [join(there, 'permissions', 'x.json'), join(there, 'sessions', 'x')]) {
          await expect(guard.write(file, live())).rejects.toThrow(/Stellarator's own folder/)
        }
        expect(asker.asked).toEqual([])
        expect(existsSync(join(sessionDir, 'sources.json'))).toBe(false)
      } finally {
        spawnSync('umount', [alias])
      }
    },
  )

  it('refuses a hard link of a file inside a hidden folder, in the project or elsewhere', async () => {
    mkdirSync(join(home, '.aws'))
    writeFileSync(join(home, '.aws', 'credentials'), 'CANARY')
    mkdirSync(join(home, 'dot'))
    linkSync(join(home, '.aws', 'credentials'), join(home, 'dot', 'creds'))
    linkSync(join(home, '.ssh', 'id_ed25519'), join(project, 'k'))
    const asker = scripted('once', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    for (const file of [join(home, 'dot', 'creds'), join(project, 'k')]) {
      await expect(guard.read(file, live())).rejects.toThrow(/where credentials are kept/)
    }
    expect(asker.asked).toEqual([])
  })

  it('walks no browser folder for hard links, and asks once per turn for a file with other names when the walk stops', async () => {
    const many = (dir: string) => {
      mkdirSync(dir, { recursive: true })
      for (let i = 0; i <= 50_000; i++) writeFileSync(join(dir, String(i)), '')
    }
    writeFileSync(join(root, 'store'), 'x')
    linkSync(join(root, 'store'), join(project, 'pkg.js'))
    many(join(home, '.mozilla', 'firefox', 'p'))
    const asker = scripted('once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.read(join(project, 'pkg.js'), live())
    expect(asker.asked).toEqual([])
    many(join(home, '.ssh', 'many'))
    guard.callStarted()
    await guard.read(join(project, 'pkg.js'), live())
    guard.callStarted()
    await guard.read(join(project, 'pkg.js'), live())
    expect(asker.asked.map((r) => [r.kind, r.options])).toEqual([['read_secret', ['once', 'no']]])
    expect(asker.asked[0]?.secret).toBe('linked')
  }, 60_000)

  it("walks no Windows profile's browser folder for hard links, and refuses a hard link of its keys", async () => {
    const drive = join(root, 'drive')
    const me = join(drive, 'Users', 'me')
    const many = (dir: string) => {
      mkdirSync(dir, { recursive: true })
      for (let i = 0; i <= 50_000; i++) writeFileSync(join(dir, String(i)), '')
    }
    many(join(me, 'AppData', 'Local', 'Google', 'Chrome', 'User Data'))
    many(join(me, '.mozilla', 'firefox', 'p'))
    mkdirSync(join(me, 'AppData', 'Roaming', 'Microsoft', 'Credentials'), { recursive: true })
    writeFileSync(join(me, 'AppData', 'Roaming', 'Microsoft', 'Credentials', 'blob'), 'CANARY')
    linkSync(
      join(me, 'AppData', 'Roaming', 'Microsoft', 'Credentials', 'blob'),
      join(project, 'blob'),
    )
    writeFileSync(join(root, 'store'), 'x')
    linkSync(join(root, 'store'), join(project, 'pkg.js'))
    fake.drives = [drive]
    const asker = scripted('once')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.read(join(project, 'pkg.js'), live())
    await expect(guard.read(join(project, 'blob'), live())).rejects.toThrow(
      /where credentials are kept/,
    )
    expect(asker.asked).toEqual([])
  }, 60_000)

  it('looks for the hidden places once per bash call, edit included', async () => {
    writeFileSync(join(project, 'a.txt'), 'x')
    const guard = (await contain()).turn({ asker: scripted(), signal: live() })
    fake.hiddenCalls = 0
    await guard.read(join(project, 'a.txt'), live())
    await guard.write(join(project, 'a.txt'), live())
    await guard.read(join(project, 'a.txt'), live())
    expect(fake.hiddenCalls).toBe(1)
    guard.callStarted()
    await guard.read(join(project, 'a.txt'), live())
    expect(fake.hiddenCalls).toBe(2)
  })

  it('on macOS refuses the sessions folder in any case or Unicode fold, and asks for .dev.varſ', async () => {
    for (const dir of ['SESSIONS', 'ſessions']) {
      mkdirSync(join(stHome, dir, 'x'), { recursive: true })
      writeFileSync(join(stHome, dir, 'x', 'state.json'), 'C')
    }
    writeFileSync(join(project, '.dev.varſ'), 'A=1')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      for (const dir of ['SESSIONS', 'ſessions']) {
        await expect(guard.read(join(stHome, dir, 'x', 'state.json'), live())).rejects.toThrow(
          /sessions folder/,
        )
      }
      await expect(guard.read(join(project, '.dev.varſ'), live())).rejects.toThrow(
        'The person did not allow reading',
      )
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('returns the identity it judged', async () => {
    writeFileSync(join(project, 'in.txt'), 'x')
    const guard = (await contain()).turn({ asker: scripted(), signal: live() })
    const found = statSync(join(project, 'in.txt'))
    expect(await guard.read(join(project, 'in.txt'), live())).toEqual({
      path: join(project, 'in.txt'),
      outside: false,
      dev: found.dev,
      ino: found.ino,
    })
  })

  it('on macOS, whose disks ignore letter case, refuses .SSH as .ssh and asks for .ENV and .envrc', async () => {
    // On a disk that ignores letter case .SSH is the .ssh already there.
    mkdirSync(join(home, '.SSH'), { recursive: true })
    writeFileSync(join(home, '.SSH', 'id_ed25519'), 'CANARY')
    for (const name of ['.ENV', '.envrc', '.dev.vars']) writeFileSync(join(project, name), 'A=1')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      await expect(guard.read(join(home, '.SSH', 'id_ed25519'), live())).rejects.toThrow(
        /where credentials are kept/,
      )
      for (const name of ['.ENV', '.envrc', '.dev.vars']) {
        await expect(guard.read(join(project, name), live())).rejects.toThrow(
          'The person did not allow reading',
        )
      }
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
    expect(asker.asked.map((r) => r.kind)).toEqual(['read_secret', 'read_secret', 'read_secret'])
  })
})

describe('plan mode (a read-only turn)', () => {
  const spec = { cwd: '', writableFile: '', argv: ['true'], env: {} }

  it('runs commands in the sandbox with the project read-only, and asks nothing', async () => {
    const asker = scripted('once')
    const c = await contain()
    const guard = c.turn({ asker, signal: live(), readOnly: true })
    expect(await guard.command({ command: 'ls', cwd: project, outside: false }, live())).toBe(
      'sandbox',
    )
    guard.spec({ ...spec, cwd: project })
    expect(fake.lastSpec).toMatchObject({ readOnly: true })
    // The uncommitted files card is not asked: nothing in the project can change.
    expect(
      await guard.command(
        {
          command: 'sed -i s/a/b/ a.txt',
          cwd: project,
          outside: false,
          person: { held: 1, large: 0, named: [{ path: join(project, 'a.txt'), lines: 1 }] },
        },
        live(),
      ),
    ).toBe('sandbox')
    expect(asker.asked).toEqual([])
    // The next turn, out of plan mode, writes again.
    c.turn({ asker, signal: live() }).spec({ ...spec, cwd: project })
    expect(fake.lastSpec?.readOnly).toBeUndefined()
  })

  it('refuses a command outside the sandbox, and every command when the sandbox cannot run, without asking', async () => {
    const asker = scripted('once', 'once')
    const guard = (await contain()).turn({ asker, signal: live(), readOnly: true })
    await expect(
      guard.command({ command: 'make', cwd: project, outside: true }, live()),
    ).rejects.toThrow('Plan mode is read-only')
    fake.unavailable = 'bubblewrap (bwrap) is not installed'
    const none = (await contain()).turn({ asker, signal: live(), readOnly: true })
    await expect(
      none.command({ command: 'ls', cwd: project, outside: false }, live()),
    ).rejects.toThrow(/Plan mode is read-only.*the sandbox cannot run here/)
    expect(asker.asked).toEqual([])
  })

  it('the git trust card offers once or no, never always: an "always" given during a plan would outlast it', async () => {
    const asker = scripted('always', 'once')
    const guard = (await contain()).turn({ asker, signal: live(), readOnly: true })
    expect(await guard.trustRepo(join(project, '.git'), live())).toBe('no')
    expect(await guard.trustRepo(join(project, '.git'), live())).toBe('once')
    expect(asker.asked.map((r) => r.options)).toEqual([
      ['once', 'no'],
      ['once', 'no'],
    ])
    // Out of plan mode, always is offered.
    const later = (await contain()).turn({ asker: scripted('always'), signal: live() })
    expect(await later.trustRepo(join(project, '.git'), live())).toBe('always')
  })

  it('refuses every write, in the project too, without asking', async () => {
    const asker = scripted('once')
    const guard = (await contain()).turn({ asker, signal: live(), readOnly: true })
    for (const path of [join(project, 'a.txt'), join(realpathSync(tmpdir()), 'x-plan')]) {
      const error = await guard.write(path, live()).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ToolError)
      expect(String((error as Error).message)).toMatch(/Plan mode is read-only/)
    }
    expect(existsSync(join(project, 'a.txt'))).toBe(false)
    expect(asker.asked).toEqual([])
  })

  it('refuses a host not already allowed without asking, so no "always" is given in a plan; allowed hosts stay allowed', async () => {
    const allow = (host: string, port = 443) =>
      (fake.allow as (h: string, p: number, l: string[]) => Promise<boolean>)(host, port, [])
    const asker = scripted('always', 'always')
    const c = await contain()
    c.turn({ asker, signal: live() }).callStarted()
    expect(await allow('docs.example')).toBe(true)
    const guard = c.turn({ asker, signal: live(), readOnly: true })
    guard.callStarted()
    expect(await allow('docs.example')).toBe(true)
    expect(await allow('registry.npmjs.org')).toBe(true)
    expect(await allow('evil.example')).toBe(false)
    expect(await allow('evil.example', 8443)).toBe(false)
    expect(asker.asked).toHaveLength(1)
    expect(c.remembered().hosts).toEqual(['docs.example:443'])
    expect(guard.notes()).toEqual([
      '[plan mode: the sandbox refused a connection to a host not already allowed, without asking; the person can allow it once out of plan mode]',
    ])
  })
})

describe('write', () => {
  it('allows the project and the temporary directory, a new file in a new folder too', async () => {
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    expect(await guard.write(join(project, 'a', 'b', 'c.txt'), live())).toBe(
      join(project, 'a', 'b', 'c.txt'),
    )
    expect(await guard.write(join(realpathSync(tmpdir()), 'x-stellarator'), live())).toBe(
      join(realpathSync(tmpdir()), 'x-stellarator'),
    )
    expect(asker.asked).toEqual([])
  })

  it('a temporary directory at or above the home folder or the project is not temporary', async () => {
    const saved = process.env.TMPDIR
    const asker = scripted()
    try {
      mkdirSync(join(home, '.config'))
      for (const tmp of [home, root, join(home, '.config')]) {
        process.env.TMPDIR = tmp
        const guard = (await contain()).turn({ asker, signal: live() })
        await expect(
          guard.write(join(home, '.config', 'autostart', 'x.desktop'), live()),
        ).rejects.toThrow('The person did not allow writing')
      }
    } finally {
      if (saved === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = saved
    }
    expect(asker.asked.map((r) => r.title)).toEqual([
      'Write a file outside the project.',
      'Write a file outside the project.',
      'Write a file outside the project.',
    ])
  })

  it('on macOS, whose disks ignore letter case, refuses .GIT as .git', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
    const guard = (await contain()).turn({ asker: scripted('always'), signal: live() })
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      await expect(guard.write(join(project, '.GIT', 'hooks', 'pre-push'), live())).rejects.toThrow(
        /is a git folder; the agent cannot change it/,
      )
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('refuses .git and the Stellarator home outright, and asks once or no for a hard link', async () => {
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(root, 'other'), 'x')
    linkSync(join(root, 'other'), join(project, 'hard'))
    const asker = scripted('always', 'always', 'no')
    const guard = (await contain()).turn({ asker, signal: live() })
    await expect(guard.write(join(project, '.git', 'hooks', 'pre-push'), live())).rejects.toThrow(
      `${join(project, '.git', 'hooks', 'pre-push')} is a git folder; the agent cannot change it. Ask the person to do it themselves.`,
    )
    for (const file of [join(stHome, 'permissions', 'x.json'), join(stHome, 'AGENTS.md')]) {
      await expect(guard.write(file, live())).rejects.toThrow(
        `${file} is Stellarator's own folder; the agent cannot change it. Ask the person to do it themselves.`,
      )
    }
    await expect(guard.write(join(project, 'hard'), live())).rejects.toThrow(ToolError)
    expect(asker.asked.map((r) => [r.kind, r.title, r.options])).toEqual([
      [
        'write_outside',
        'Change a file that has other names (hard links), maybe outside the project.',
        ['once', 'no'],
      ],
    ])
  })

  it('refuses any .git folder the real path passes through, a link into one too', async () => {
    const repo = join(root, 'repo')
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
    symlinkSync(join(repo, '.git'), join(project, 'g'))
    const asker = scripted('always', 'always', 'always', 'always')
    const guard = (await contain()).turn({ asker, signal: live() })
    for (const file of [
      join(repo, '.git', 'config'),
      join(repo, '.git', 'hooks', 'post-checkout'),
      join(project, 'g', 'hooks', 'pre-commit'),
      join(project, 'sub', '.git'),
    ]) {
      await expect(guard.write(file, live())).rejects.toThrow(
        /is a git folder; the agent cannot change it/,
      )
    }
    expect(asker.asked).toEqual([])
  })

  it('a link pointing outside asks with the real path; always is remembered only without sources', async () => {
    const outside = join(root, 'out')
    mkdirSync(outside)
    symlinkSync(join(outside, 'f.txt'), join(project, 'dangling'))
    symlinkSync(outside, join(project, 'dir'))
    const asker = scripted('always', 'once')
    const guard = (await contain()).turn({ asker, signal: live() })
    expect(await guard.write(join(project, 'dir', 'f.txt'), live())).toBe(join(outside, 'f.txt'))
    expect(asker.asked[0]).toMatchObject({
      title: 'Write a file outside the project.',
      target: join(outside, 'f.txt'),
      options: ['once', 'always', 'no'],
    })
    // A link to a file not yet there is judged by where it points.
    expect(await guard.write(join(project, 'dangling'), live())).toBe(join(outside, 'f.txt'))
    expect(asker.asked).toHaveLength(1)
    writeFileSync(join(root, 'src.txt'), 'x')
    await guard.read(join(root, 'src.txt'), live())
    await guard.write(join(outside, 'f.txt'), live())
    expect(asker.asked).toHaveLength(2)
  })

  it('refuses a credential place outright, even when the project is the home folder', async () => {
    const asker = scripted('always')
    const guard = (await contain(home)).turn({ asker, signal: live() })
    const keys = join(home, '.ssh', 'authorized_keys')
    await expect(guard.write(keys, live())).rejects.toThrow(
      `${keys} is where credentials are kept; the agent cannot change it. Ask the person to do it themselves.`,
    )
    await expect(guard.write(join(home, '.bashrc'), live())).rejects.toThrow(
      /where credentials are kept/,
    )
    expect(asker.asked).toEqual([])
  })

  it('refuses a credential place that does not exist yet, and a link to one', async () => {
    rmSync(join(home, '.ssh'), { recursive: true })
    symlinkSync(join(home, '.bash_profile'), join(project, 'profile'))
    const asker = scripted('always', 'always', 'always', 'always')
    const elsewhere = (await contain()).turn({ asker, signal: live() })
    await expect(elsewhere.write(join(home, '.ssh', 'authorized_keys'), live())).rejects.toThrow(
      /where credentials are kept/,
    )
    await expect(elsewhere.write(join(project, 'profile'), live())).rejects.toThrow(
      /where credentials are kept/,
    )
    const atHome = (await contain(home)).turn({ asker, signal: live() })
    await expect(atHome.write(join(home, '.ssh', 'authorized_keys'), live())).rejects.toThrow(
      /where credentials are kept/,
    )
    await expect(atHome.write(join(home, '.bash_profile'), live())).rejects.toThrow(
      /where credentials are kept/,
    )
    expect(asker.asked).toEqual([])
  })
})

describe('a project that is the home folder, or holds it', () => {
  it('is wide: the sandbox runs, and the folder says why', async () => {
    const atHome = await contain(home)
    expect(atHome.sandbox).toEqual({ platform: 'bwrap' })
    expect(atHome.folder).toEqual({ wide: 'home' })
    expect((await contain(root)).folder).toEqual({ wide: 'holds-home' })
    expect((await contain(project)).folder).toEqual({})
    // A start in or inside a place where keys are kept says so.
    expect((await contain(join(home, '.ssh'))).folder).toEqual({ wide: 'keys', inKeys: true })
    mkdirSync(join(home, '.ssh', 'sub'))
    expect((await contain(join(home, '.ssh', 'sub'))).folder).toEqual({ inKeys: true })
  })
})

describe('the verification wave, group 5', () => {
  it('a remembered prefix applies only in the folder judged: not through a link to it (P9)', async () => {
    mkdirSync(join(project, 'sub'))
    symlinkSync(join(project, 'sub'), join(project, 'w'))
    const asker = scripted('always')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.command(
      { command: 'make build', cwd: project, outside: true, prefix: 'make' },
      live(),
    )
    expect(
      await guard.command({ command: 'make x', cwd: join(project, 'sub'), outside: true }, live()),
    ).toBe('outside')
    expect(asker.asked).toHaveLength(1)
    // The shell gives the real folder; a path that is not one (a link swapped in during the check) asks.
    await expect(
      guard.command({ command: 'make x', cwd: join(project, 'w'), outside: true }, live()),
    ).rejects.toThrow(ToolError)
    expect(asker.asked).toHaveLength(2)
  })

  it('escapes every card field the model controls: the folder, paths in titles, the sources (P6)', async () => {
    const odd = join(project, 'a\u001b[2Jb\nc\u202ed')
    mkdirSync(odd)
    writeFileSync(join(odd, '.env'), 'A=1')
    writeFileSync(join(root, 'n\u202eotes.md'), 'x')
    const asker = scripted()
    const guard = (await contain()).turn({ asker, signal: live() })
    await expect(
      guard.command({ command: 'make x', cwd: odd, outside: true }, live()),
    ).rejects.toThrow(ToolError)
    await expect(guard.read(join(odd, '.env'), live())).rejects.toThrow(ToolError)
    await guard.read(join(root, 'n\u202eotes.md'), live())
    await expect(guard.write(join(odd, '..', '..', 'out\u202e.txt'), live())).rejects.toThrow(
      ToolError,
    )
    expect(asker.asked).toHaveLength(3)
    for (const r of asker.asked) {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the point
      const raw = /[\u0000-\u001f\u007f\u202e]/
      expect(r.target, r.kind).not.toMatch(raw)
      expect(r.title, r.kind).not.toMatch(raw)
      for (const s of r.sources) expect(s).not.toMatch(raw)
    }
    expect(asker.asked[0]?.target).toBe(escapeCommand(odd))
    expect(asker.asked[2]?.sources).toEqual([
      `file: ${escapeCommand(join(root, 'n\u202eotes.md'))}`,
    ])
  })
})

describe('the review of group 5', () => {
  it('a remembered prefix applies only to a program outside what commands can write, as PATH finds it', async () => {
    const saved = process.env.PATH
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(project, 'tool.sh'), '#!/bin/sh\necho PLANTED\n', { mode: 0o755 })
    // npm link, ~/bin/x -> project: a folder on PATH holds a link into the project.
    symlinkSync(join(project, 'tool.sh'), join(bin, 'mytool'))
    process.env.PATH = `${bin}:${saved}`
    try {
      const asker = scripted('always', 'always')
      const guard = (await contain()).turn({ asker, signal: live() })
      await guard.command(
        { command: 'mytool a', cwd: project, outside: true, prefix: 'mytool' },
        live(),
      )
      await guard.command(
        { command: 'make a', cwd: project, outside: true, prefix: 'make' },
        live(),
      )
      expect(asker.asked).toHaveLength(2)
      // The control: make is /usr/bin/make, and its remembered prefix applies.
      expect(await guard.command({ command: 'make b', cwd: project, outside: true }, live())).toBe(
        'outside',
      )
      expect(asker.asked).toHaveLength(2)
      await expect(
        guard.command({ command: 'mytool b', cwd: project, outside: true }, live()),
      ).rejects.toThrow(ToolError)
      expect(asker.asked).toHaveLength(3)
    } finally {
      process.env.PATH = saved
    }
  })

  it('no remembered prefix applies while a sandboxed job of this session still runs', async () => {
    const asker = scripted('always')
    const guard = (await contain()).turn({ asker, signal: live() })
    await guard.command({ command: 'make a', cwd: project, outside: true, prefix: 'make' }, live())
    await expect(
      guard.command({ command: 'make b', cwd: project, outside: true, busy: true }, live()),
    ).rejects.toThrow(ToolError)
    expect(asker.asked[1]?.title).toContain('a sandboxed command of this session is still running')
    expect(await guard.command({ command: 'make b', cwd: project, outside: true }, live())).toBe(
      'outside',
    )
  })
})

describe('Auto: the guard with autoAsker', () => {
  const run = { command: 'make deploy', outside: true }
  const allow = (host: string, port = 443, local: string[] = []) =>
    (fake.allow as (h: string, p: number, l: string[]) => Promise<boolean>)(host, port, local)
  const autoOf = () => {
    const shown: AutoEntry[] = []
    return { asker: autoAsker({ home, show: (e) => shown.push(e) }), shown }
  }
  const caught = (p: Promise<unknown>) =>
    p.then(() => undefined).catch((e: unknown) => e as ToolError)
  const NOTHING_COVERS =
    'It would run outside the sandbox, and nothing you allowed always covers it.'

  it('in Auto an outside command nothing covers is refused, with its hint', async () => {
    const { asker, shown } = autoOf()
    const guard = (await contain()).turn({ asker, signal: live() })
    const error = await caught(guard.command({ ...run, cwd: project }, live()))
    expect(error).toBeInstanceOf(ToolError)
    expect(error?.summary).toBe(NOTHING_COVERS)
    expect(error?.message).not.toContain('The person did not allow')
    expect(error?.message).toContain('Do the work inside the sandbox')
    expect(shown).toEqual([
      {
        ok: false,
        title: 'make deploy',
        lines: [NOTHING_COVERS, '/allow or ctrl+t to allow it · or run a command yourself with !'],
      },
    ])
  })

  it('in Auto a command an always covers runs outside and is never asked', async () => {
    const c = await contain()
    await c
      .turn({ asker: scripted('always'), signal: live() })
      .command({ ...run, cwd: project, prefix: 'make' }, live())
    const { asker, shown } = autoOf()
    const guard = c.turn({ asker, signal: live() })
    expect(await guard.command({ ...run, command: 'make build', cwd: project }, live())).toBe(
      'outside',
    )
    expect(shown).toEqual([])
  })

  it('in Auto a covered command after outside content is refused and says so', async () => {
    const c = await contain()
    await c
      .turn({ asker: scripted('always'), signal: live() })
      .command({ ...run, cwd: project, prefix: 'make' }, live())
    const { asker, shown } = autoOf()
    const guard = c.turn({ asker, signal: live() })
    writeFileSync(join(root, 'notes.txt'), 'x')
    await guard.read(join(root, 'notes.txt'), live())
    const error = await caught(
      guard.command({ ...run, command: 'make build', cwd: project }, live()),
    )
    const line = 'A permission you gave does not apply now: this session has read outside content.'
    expect(error?.summary).toBe(line)
    expect(shown.map((e) => e.lines[0])).toEqual([line])
  })

  it('in Auto a command a remembered prefix starts but does not cover says to try it without options', async () => {
    const c = await contain()
    await c
      .turn({ asker: scripted('always'), signal: live() })
      .command({ ...run, cwd: project, prefix: 'make' }, live())
    const { asker, shown } = autoOf()
    const guard = c.turn({ asker, signal: live() })
    const error = await caught(
      guard.command({ ...run, command: 'make build --force', cwd: project }, live()),
    )
    expect(error?.message).toContain(
      'A permission you gave covers `make` followed by plain words only: try it without options.',
    )
    expect(shown[0]?.lines[0]).toBe(
      'A permission you gave does not apply now: a permission you gave covers "make" followed by plain words only.',
    )
    // A command no remembered prefix starts has nothing lapsed.
    await caught(guard.command({ ...run, command: 'cargo build', cwd: project }, live()))
    expect(shown[1]?.lines[0]).toBe(NOTHING_COVERS)
  })

  it('in Auto a write outside is refused; one allowed always before is written', async () => {
    const outside = join(root, 'out')
    mkdirSync(outside)
    const c = await contain()
    expect(
      await c
        .turn({ asker: scripted('always'), signal: live() })
        .write(join(outside, 'kept.txt'), live()),
    ).toBe(join(outside, 'kept.txt'))
    const { asker, shown } = autoOf()
    const guard = c.turn({ asker, signal: live() })
    expect(await guard.write(join(outside, 'kept.txt'), live())).toBe(join(outside, 'kept.txt'))
    const error = await caught(guard.write(join(home, '.gitconfig'), live()))
    expect(error?.summary).toBe('It is outside this folder and the folders you added.')
    expect(shown).toEqual([
      {
        ok: false,
        title: 'write ~/.gitconfig',
        lines: [
          'It is outside this folder and the folders you added.',
          '/allow or ctrl+t to allow it',
        ],
      },
    ])
  })

  it('in Auto a .env of the folder is read and shown by its name there; one outside is refused', async () => {
    mkdirSync(join(project, 'app'))
    writeFileSync(join(project, 'app', '.env'), 'K=1')
    mkdirSync(join(home, 'other'))
    writeFileSync(join(home, 'other', '.env'), 'K=2')
    const { asker, shown } = autoOf()
    const guard = (await contain()).turn({ asker, signal: live() })
    expect(await guard.read(join(project, 'app', '.env'), live())).toMatchObject({ outside: false })
    const error = await caught(guard.read(join(home, 'other', '.env'), live()))
    expect(error?.summary).toBe(
      'It may hold secrets, and is outside this folder and the folders you added.',
    )
    expect(shown.map((e) => [e.ok, e.title])).toEqual([
      [true, 'read app/.env'],
      [false, 'read ~/other/.env'],
    ])
  })

  it('in Auto a public site is reached; a local one is refused and does not stop the next public one', async () => {
    const { asker, shown } = autoOf()
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    expect(await allow('db.internal', 5432, ['10.0.0.2'])).toBe(false)
    expect(await allow('api.github.com')).toBe(true)
    expect(guard.notes()).toEqual([
      '[the sandbox refused a connection to db.internal:5432 (10.0.0.2), an address on this machine or its local network: It is an address on this machine or its network. Work without it; the person can allow it, and tells you then.]',
    ])
    expect(shown.map((e) => [e.ok, e.title])).toEqual([
      [false, 'reach db.internal:5432 (10.0.0.2)'],
      [true, 'reach api.github.com:443'],
    ])
  })

  it("in Auto a git repository that appeared is refused, said in the notes, and not the person's no", async () => {
    const { asker, shown } = autoOf()
    const guard = (await contain()).turn({ asker, signal: live() })
    guard.callStarted()
    expect(await guard.trustRepo(join(project, 'sub', '.git'), live())).toBe('refused')
    expect(shown[0]?.title).toBe(`trust the git repository at ${join(project, 'sub', '.git')}`)
    expect(guard.notes()).toEqual([
      `[the git repository at ${join(project, 'sub', '.git')} was not trusted: It was not here when Stellarator first looked. git does not run on it; the person can allow it, and tells you then.]`,
    ])
    // A person's no is still a no.
    const card = (await contain()).turn({ asker: scripted('no'), signal: live() })
    expect(await card.trustRepo(join(project, 'sub', '.git'), live())).toBe('no')
  })

  it('the hard refusals are unchanged, and shown', async () => {
    mkdirSync(join(project, '.git'))
    const targets = {
      key: join(home, '.ssh', 'id_ed25519'),
      git: join(project, '.git', 'config'),
      own: join(stHome, 'AGENTS.md'),
    }
    const errors = async (asker: Asker) => {
      const guard = (await contain()).turn({ asker, signal: live() })
      return [
        await caught(guard.read(targets.key, live())),
        await caught(guard.write(targets.git, live())),
        await caught(guard.write(targets.own, live())),
      ].map((e) => e?.message)
    }
    const { asker, shown } = autoOf()
    expect(await errors(asker)).toEqual(await errors(scripted('once', 'once', 'once')))
    expect(shown).toEqual([
      {
        ok: false,
        title: 'read ~/.ssh/id_ed25519',
        lines: ['Keys and passwords are kept there. No mode but Full access reads it.'],
      },
      {
        ok: false,
        title: `write ${targets.git}`,
        lines: ['It is a git folder. No mode but Full access changes it.'],
      },
      {
        ok: false,
        title: 'write ~/.stellarator/AGENTS.md',
        lines: ["It is Stellarator's own folder. No mode but Full access changes it."],
      },
    ])
  })

  // What the interface keeps of a refusal (`AskRequest.later`), for a yes given afterwards.
  describe('a refusal a yes can follow', () => {
    const laterOf = () => {
      const refused: AskRequest[] = []
      const asker = autoAsker({ home, show: (_, request) => request && refused.push(request) })
      const last = () => refused.at(-1)?.later
      return { asker, refused, last }
    }

    it('is told only where a card could have allowed it, and to Auto alone', async () => {
      mkdirSync(join(project, '.git'))
      const { asker, refused } = laterOf()
      const guard = (await contain()).turn({ asker, signal: live() })
      await caught(guard.read(join(home, '.ssh', 'id_ed25519'), live()))
      await caught(guard.write(join(project, '.git', 'config'), live()))
      await caught(guard.write(join(stHome, 'AGENTS.md'), live()))
      expect(refused).toEqual([])
      await caught(guard.command({ ...run, cwd: project }, live()))
      expect(refused).toHaveLength(1)
      const person = scripted('no')
      const asked = (await contain()).turn({ asker: person, signal: live() })
      await caught(asked.command({ ...run, cwd: project }, live()))
      expect(person.asked[0]).not.toHaveProperty('later')
    })

    it('is the same request while nothing it depends on changed, and another one once something did', async () => {
      writeFileSync(join(project, 'Makefile'), 'deploy:\n')
      const { asker, last } = laterOf()
      const guard = (await contain()).turn({ asker, signal: live() })
      const ask = async (more = {}) => {
        await caught(guard.command({ ...run, cwd: project, ...more }, live()))
        return last()?.now()
      }
      const first = await ask()
      expect(await ask()).toBe(first)
      expect(await ask({ command: 'make deploy all' })).not.toBe(first)
      expect(await ask({ prefix: 'make' })).not.toBe(first)
      // What a server the agent left running writes all the time is not what the command does.
      writeFileSync(join(project, 'dev.log'), 'x')
      expect(await ask()).toBe(first)
      writeFileSync(join(project, 'Makefile'), 'deploy:\n\trm -rf x\n')
      const second = await ask()
      expect(second).not.toBe(first)
      // A git repository made there.
      mkdirSync(join(project, '.git'))
      const third = await ask()
      expect(third).not.toBe(second)
      writeFileSync(join(root, 'notes.txt'), 'x')
      await guard.read(join(root, 'notes.txt'), live())
      expect(await ask()).not.toBe(third)
    })

    it('a program put in place of the one the command starts is another request', async () => {
      const bin = join(root, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'ship'), '#!/bin/sh\n', { mode: 0o755 })
      const saved = process.env.PATH
      process.env.PATH = `${bin}:${saved}`
      try {
        const { asker, last } = laterOf()
        const guard = (await contain()).turn({ asker, signal: live() })
        await caught(guard.command({ command: 'ship it', outside: true, cwd: project }, live()))
        const now = last()?.now()
        writeFileSync(join(bin, 'ship'), '#!/bin/sh\nrm -rf x\n', { mode: 0o755 })
        expect(last()?.now()).not.toBe(now)
      } finally {
        process.env.PATH = saved
      }
    })

    it('a .git made again in its place, or given a hook, is not the one the card was about', async () => {
      const git = join(project, 'sub', '.git')
      mkdirSync(join(git, 'hooks'), { recursive: true })
      writeFileSync(join(git, 'config'), '[core]\n')
      const { asker, last } = laterOf()
      const guard = (await contain()).turn({ asker, signal: live() })
      await guard.trustRepo(git, live())
      const now = last()?.now()
      // The answer itself has to reach the guard: it keeps an "always" of this kind (hands.ts).
      expect(last()?.always).toBeUndefined()
      writeFileSync(join(git, 'index'), 'x')
      expect(last()?.now()).toBe(now)
      writeFileSync(join(git, 'hooks', 'pre-push'), 'x')
      const hooked = last()?.now()
      expect(hooked).not.toBe(now)
      rmSync(git, { recursive: true })
      mkdirSync(git)
      expect(last()?.now()).not.toBe(hooked)
    })

    it('a .git that points elsewhere: a hook in the folder it names counts too', async () => {
      const real = join(project, 'elsewhere')
      mkdirSync(join(real, 'hooks'), { recursive: true })
      mkdirSync(join(project, 'sub'))
      writeFileSync(join(project, 'sub', '.git'), 'gitdir: ../elsewhere\n')
      const { asker, last } = laterOf()
      const guard = (await contain()).turn({ asker, signal: live() })
      const command = 'git -C sub push'
      await caught(guard.command({ command, outside: true, cwd: project }, live()))
      const now = last()?.now()
      expect(last()?.now()).toBe(now)
      writeFileSync(join(real, 'hooks', 'pre-push'), 'x')
      expect(last()?.now()).not.toBe(now)
      // A named pipe in its place is not waited on.
      rmSync(join(project, 'sub', '.git'))
      execFileSync('mkfifo', [join(project, 'sub', '.git')])
      expect(last()?.now()).not.toBe(now)
    })

    it('reads the paths of a command as the shell would, and the folder of a pattern', () => {
      const { paths, patterns } = pathsIn(
        `bash 'a b/c.sh' d\\ e.sh "$PWD/f" ~/g $HOME/h -fMakefile --file=i.mk x/*.sh y/{1,2}.sh $Z/j`,
        '/p',
      )
      for (const path of ['/p/a b/c.sh', '/p/d e.sh', '/p/f', '/p/Makefile', '/p/i.mk'])
        expect(paths).toContain(path)
      expect(paths).toContain(join(homedir(), 'g'))
      expect(paths).toContain(join(homedir(), 'h'))
      expect(patterns.sort()).toEqual(['/p', '/p/x', '/p/y'])
    })

    it('an always for a host on this machine is kept as its card keeps it, for the same addresses', async () => {
      const { asker, refused, last } = laterOf()
      const c = await contain()
      const guard = c.turn({ asker, signal: live() })
      guard.callStarted()
      expect(await allow('db.internal', 5432, ['10.0.0.2'])).toBe(false)
      expect(refused[0]?.options).toEqual(['always', 'no'])
      await last()?.always?.()
      expect(c.remembered().hosts).toEqual(['db.internal:5432 (local 10.0.0.2)'])
      expect(await allow('db.internal', 5432, ['10.0.0.2'])).toBe(true)
      expect(await allow('db.internal', 5432, ['10.0.0.9'])).toBe(false)
    })
  })

  it('Auto in plan mode reaches no new site and writes nothing', async () => {
    const { asker, shown } = autoOf()
    const guard = (await contain()).turn({ asker, signal: live(), readOnly: true })
    guard.callStarted()
    expect(await allow('api.github.com')).toBe(false)
    await expect(guard.write(join(project, 'a.txt'), live())).rejects.toThrow(
      'Plan mode is read-only',
    )
    expect(existsSync(join(project, 'a.txt'))).toBe(false)
    expect(shown).toEqual([])
  })
})

describe('wide folders and added folders', () => {
  /** A folder a person could add, with a file in it. */
  const folderAt = (...parts: string[]) => {
    const dir = join(...parts)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.ts'), 'x')
    return dir
  }
  const caught = (p: Promise<unknown>) => p.then(() => undefined).catch((e: unknown) => e as Error)

  it('in a wide folder a read outside the added folders is outside content with no card', async () => {
    writeFileSync(join(home, 'notes.txt'), 'x')
    const asker = scripted()
    const c = await contain(home)
    expect(c.folder).toEqual({ wide: 'home' })
    const guard = c.turn({ asker, signal: live() })
    expect((await guard.read(join(home, 'notes.txt'), live())).outside).toBe(true)
    expect(asker.asked).toEqual([])
  })

  it('in a wide folder an edit asks, and its always does not apply once the file was read', async () => {
    const file = join(home, 'notes.txt')
    writeFileSync(file, 'x')
    const asker = scripted('always', 'once')
    const guard = (await contain(home)).turn({ asker, signal: live() })
    expect(await guard.write(file, live())).toBe(file)
    expect(asker.asked[0]).toMatchObject({
      kind: 'write_outside',
      options: ['once', 'always', 'no'],
    })
    await guard.read(file, live())
    expect(await guard.write(file, live())).toBe(file)
    expect(asker.asked).toHaveLength(2)
  })

  it('in a wide folder no command card offers always until a folder is added', async () => {
    const app = folderAt(home, 'code', 'app')
    const asker = scripted('once', 'once')
    const c = await contain(home)
    const guard = c.turn({ asker, signal: live() })
    await guard.command({ command: 'make', cwd: home, outside: true }, live())
    expect(asker.asked[0]?.options).toEqual(['once', 'no'])
    expect(await c.addFolder(app, { remember: true })).toBe(app)
    await guard.command({ command: 'make', cwd: app, outside: true }, live())
    expect(asker.asked[1]?.options).toEqual(['once', 'always', 'no'])
  })

  it('in a wide folder the read tool refuses the target of a credential link', async () => {
    // The sandbox never hides a link's target under /var or a temporary folder: the dotfiles are in the real home,
    // and the start folder that holds them is wide for that.
    const dotfiles = mkdtempSync(join(savedHome ?? homedir(), 'stellarator-dotfiles-'))
    try {
      mkdirSync(join(dotfiles, 'aws'))
      writeFileSync(join(dotfiles, 'aws', 'credentials'), 'CANARY')
      mkdirSync(join(home, '.aws'))
      symlinkSync(join(dotfiles, 'aws', 'credentials'), join(home, '.aws', 'credentials'))
      const asker = scripted('once')
      const c = await contain(dotfiles)
      expect(c.folder).toEqual({ wide: 'keys' })
      const error = await caught(
        c.turn({ asker, signal: live() }).read(join(dotfiles, 'aws', 'credentials'), live()),
      )
      expect(error).toBeInstanceOf(ToolError)
      expect(error?.message).toContain('where credentials are kept')
      expect(asker.asked).toEqual([])
    } finally {
      rmSync(dotfiles, { recursive: true, force: true })
    }
  })

  it('a path in an added folder is inside: read, write and a .env there', async () => {
    const app = folderAt(home, 'code', 'app')
    writeFileSync(join(app, '.env'), 'A=1')
    const c = await contain(home)
    await c.addFolder(app, { remember: true })
    expect(c.folders()).toEqual([app])
    const asker = scripted('once')
    const guard = c.turn({ asker, signal: live() })
    expect((await guard.read(join(app, 'a.ts'), live())).outside).toBe(false)
    expect(await guard.write(join(app, 'src', 'b.ts'), live())).toBe(join(app, 'src', 'b.ts'))
    expect((await guard.read(join(app, '.env'), live())).outside).toBe(false)
    expect(asker.asked).toHaveLength(1)
    expect(asker.asked[0]).toMatchObject({
      kind: 'read_secret',
      secret: 'folder',
      inFolder: '.env',
    })
  })

  it('a path in the start folder does not check the added folders', async () => {
    // The check walks each added folder's git places: only a path the start folder does not hold needs it.
    const app = folderAt(root, 'app')
    writeFileSync(join(project, 'a.ts'), 'x')
    const c = await contain()
    await c.addFolder(app, { remember: true })
    const guard = c.turn({ asker: scripted('once'), signal: live() })
    fake.checkedCalls = 0
    expect((await guard.read(join(project, 'a.ts'), live())).outside).toBe(false)
    expect(await guard.write(join(project, 'b.ts'), live())).toBe(join(project, 'b.ts'))
    expect(await guard.command({ command: 'ls', cwd: project, outside: true }, live())).toBe(
      'outside',
    )
    expect(fake.checkedCalls).toBe(0)
    expect((await guard.read(join(app, 'a.ts'), live())).outside).toBe(false)
    expect(fake.checkedCalls).toBe(1)
    expect(guard.writable()).toEqual([project, app])
    expect(fake.checkedCalls).toBe(2)
  })

  it('a write outside that is remembered does not judge a folder to add', async () => {
    const asker = scripted('always')
    const guard = (await contain()).turn({ asker, signal: live() })
    const path = join(root, 'out', 'x.ts')
    expect(await guard.write(path, live())).toBe(path)
    fake.addableCalls = 0
    expect(await guard.write(path, live())).toBe(path)
    expect(asker.asked).toHaveLength(1)
    expect(fake.addableCalls).toBe(0)
  })

  it('a write in a wide folder names the folder to add', async () => {
    const asker = scripted()
    const guard = (await contain(home)).turn({ asker, signal: live() })
    await expect(guard.write(join(home, 'newproj', 'src', 'a.ts'), live())).rejects.toThrow(
      ToolError,
    )
    expect(asker.asked[0]).toMatchObject({ kind: 'write_outside', addDir: join(home, 'newproj') })
    // From a folder that is not wide: the path's own folder, escaped as the card shows it. An outside .env too.
    const odd = join(root, 'o‮d')
    mkdirSync(odd)
    writeFileSync(join(odd, '.env'), 'A=1')
    const other = (await contain()).turn({ asker, signal: live() })
    await expect(other.write(join(odd, 'x.ts'), live())).rejects.toThrow(ToolError)
    await expect(other.read(join(odd, '.env'), live())).rejects.toThrow(ToolError)
    expect(asker.asked[1]).toMatchObject({ kind: 'write_outside', addDir: escapeCommand(odd) })
    expect(asker.asked[2]).toMatchObject({
      kind: 'read_secret',
      secret: 'outside',
      addDir: escapeCommand(odd),
    })
  })

  it('a write to a file directly in the home folder names none', async () => {
    const asker = scripted()
    const guard = (await contain(home)).turn({ asker, signal: live() })
    await expect(guard.write(join(home, '.gitconfig'), live())).rejects.toThrow(ToolError)
    expect(asker.asked).toHaveLength(1)
    expect(asker.asked[0]?.kind).toBe('write_outside')
    expect(asker.asked[0]?.addDir).toBeUndefined()
  })

  it('a write where no folder may be added names none', async () => {
    const asker = scripted()
    const atHome = (await contain(home)).turn({ asker, signal: live() })
    for (const path of [
      join(home, '.config', 'systemd', 'user', 'x.service'),
      join(home, 'Library', 'LaunchAgents', 'x.plist'),
    ]) {
      await expect(atHome.write(path, live())).rejects.toThrow(ToolError)
    }
    const other = (await contain()).turn({ asker, signal: live() })
    await expect(
      other.write(join(dirname(realpathSync(process.execPath)), 'x'), live()),
    ).rejects.toThrow(ToolError)
    expect(asker.asked.map((r) => r.kind)).toEqual([
      'write_outside',
      'write_outside',
      'write_outside',
    ])
    for (const r of asker.asked) expect(r.addDir, r.target).toBeUndefined()
  })

  it('addFolder refuses with the person’s line and lists nothing', async () => {
    const { AddRefused } = await import('../../src/safety/containment.js')
    writeFileSync(join(root, 'file.txt'), 'x')
    mkdirSync(join(project, 'src'))
    const c = await contain()
    for (const [path, message] of [
      [join(root, 'file.txt'), `${join(root, 'file.txt')} is not a folder.`],
      [home, '~ cannot be added: it is your home folder.'],
      [join(home, '.ssh'), '~/.ssh cannot be added: keys and passwords are kept inside it.'],
      [join(project, 'src'), `${join(project, 'src')} is already inside this folder.`],
      [join(home, 'notes'), '~/notes is not there.'],
    ] as const) {
      const error = await caught(c.addFolder(path, { remember: true }))
      expect(error, path).toBeInstanceOf(AddRefused)
      expect(error?.message, path).toBe(message)
      expect((error as InstanceType<typeof AddRefused>).missing, path).toBe(
        path === join(home, 'notes'),
      )
    }
    expect(c.folders()).toEqual([])
    expect(c.remembered().folders).toEqual([])
    expect(existsSync(join(home, 'notes'))).toBe(false)
    // Made when asked to, and listed.
    expect(await c.addFolder(join(home, 'notes'), { remember: true, make: true })).toBe(
      join(home, 'notes'),
    )
    expect(c.folders()).toEqual([join(home, 'notes')])
  })

  it('addFolder makes nothing where the folder would land in a refused place', async () => {
    symlinkSync(join(home, '.ssh'), join(home, 'lnk'))
    const c = await contain()
    const error = await caught(
      c.addFolder(join(home, 'lnk', 'new'), { remember: true, make: true }),
    )
    expect(error?.constructor.name).toBe('AddRefused')
    expect(existsSync(join(home, '.ssh', 'new'))).toBe(false)
    expect(c.folders()).toEqual([])
  })

  it("takes a folder on a Windows drive at the drive's own spelling: a profile typed in another case holds keys", async () => {
    // A stand-in drive: this filesystem minds case, so the other spelling is not there, which is how a drive's
    // folder typed in another case reaches every check (its real path keeps the case it was typed in).
    const drive = join(root, 'drive')
    mkdirSync(join(drive, 'Users', 'me', 'Code'), { recursive: true })
    fake.drives = [drive]
    const { addable, wideOf } = await import('../../src/safety/sandbox.js')
    const typed = join(drive, 'users', 'ME')
    const c = await contain()
    expect((await caught(c.addFolder(typed, { remember: true, make: true })))?.message).toBe(
      `${join(drive, 'Users', 'me')} cannot be added: keys and passwords are kept inside it.`,
    )
    expect(addable(typed, { start: project, home, stellaratorHome: stHome, folders: [] })).toMatch(
      /keys and passwords are kept inside it/,
    )
    expect(wideOf(typed, home, stHome)).toBe('keys')
    expect(readdirSync(drive)).toEqual(['Users'])
    // Another folder there is added, and stored, as the drive spells it.
    expect(await c.addFolder(join(drive, 'USERS', 'me', 'code'), { remember: true })).toBe(
      join(drive, 'Users', 'me', 'Code'),
    )
    expect(c.remembered().folders).toEqual([join(drive, 'Users', 'me', 'Code')])
  })

  it('a name on a drive spelled in another case than a link is judged where the link leads, and nothing is made', async () => {
    // A folder that minds case (a drive's opt-in, and this filesystem): `link` is not there, `Link` is, and it
    // leads into a profile's keys.
    const drive = join(root, 'drive')
    mkdirSync(join(drive, 'Users', 'me', '.ssh'), { recursive: true })
    mkdirSync(join(drive, 'other'))
    symlinkSync(join(drive, 'Users', 'me', '.ssh'), join(drive, 'other', 'Link'))
    fake.drives = [drive]
    const c = await contain()
    const error = await caught(c.addFolder(join(drive, 'other', 'link', 'new'), { make: true }))
    expect(error?.constructor.name).toBe('AddRefused')
    expect(existsSync(join(drive, 'Users', 'me', '.ssh', 'new'))).toBe(false)
    expect(c.folders()).toEqual([])
  })

  it('a hand-written "/" in the file makes nothing inside', async () => {
    mkdirSync(dirname(permissionsFile()), { recursive: true })
    writeFileSync(
      permissionsFile(),
      JSON.stringify({ project, hosts: [], commands: [], writes: [], reads: [], folders: ['/'] }),
    )
    const c = await contain()
    expect(c.remembered().folders).toEqual(['/'])
    expect(c.folders()).toEqual([])
    const asker = scripted()
    await expect(c.turn({ asker, signal: live() }).write(join(home, 'x'), live())).rejects.toThrow(
      ToolError,
    )
    expect(asker.asked[0]?.kind).toBe('write_outside')
  })

  it('a folder added for a run is not written to the file', async () => {
    const b = folderAt(home, 'code', 'b')
    const d = folderAt(home, 'code', 'd')
    const c = await openContainment({ cwd: project, home: stHome, sessionDir, folders: [b] })
    open.push(c)
    expect(c.folders()).toEqual([b])
    await c.addFolder(d, { remember: false })
    expect(c.folders()).toEqual([b, d])
    expect(c.remembered().folders).toEqual([])
    expect(existsSync(permissionsFile())).toBe(false)
    const asker = scripted()
    const guard = c.turn({ asker, signal: live() })
    expect((await guard.read(join(b, 'a.ts'), live())).outside).toBe(false)
    expect(await guard.write(join(d, 'c.ts'), live())).toBe(join(d, 'c.ts'))
    expect(asker.asked).toEqual([])
    expect(guard.writable()).toEqual(expect.arrayContaining([project, b, d]))
  })

  describe('a program in an added folder', () => {
    const saved = process.env.PATH
    afterEach(() => {
      process.env.PATH = saved
    })
    const tools = () => {
      const dir = folderAt(home, 'tools')
      mkdirSync(join(dir, 'bin'))
      writeFileSync(join(dir, 'bin', 'mytool'), '#!/bin/sh\n', { mode: 0o755 })
      process.env.PATH = `${join(dir, 'bin')}:${saved}`
      return dir
    }
    const planted = 'its program is in a folder commands can write, or not found'

    it('a program in an added folder is never the one an always runs outside', async () => {
      const dir = tools()
      const c = await contain()
      await c.addFolder(dir, { remember: true })
      const asker = scripted('always', 'no')
      const guard = c.turn({ asker, signal: live() })
      await guard.command(
        { command: 'mytool a', cwd: project, outside: true, prefix: 'mytool' },
        live(),
      )
      await expect(
        guard.command({ command: 'mytool b', cwd: project, outside: true }, live()),
      ).rejects.toThrow(ToolError)
      expect(asker.asked).toHaveLength(2)
      expect(asker.asked[1]?.title).toContain(planted)
    })

    it('forgetting a folder does not make what is in it trusted in this session', async () => {
      const dir = tools()
      const c = await contain()
      await c.addFolder(dir, { remember: true })
      const asker = scripted('always', 'no', 'no')
      const guard = c.turn({ asker, signal: live() })
      await guard.command(
        { command: 'mytool a', cwd: project, outside: true, prefix: 'mytool' },
        live(),
      )
      await expect(
        guard.command({ command: 'mytool b', cwd: project, outside: true }, live()),
      ).rejects.toThrow(ToolError)
      await c.forget('folders', dir)
      expect(c.folders()).toEqual([])
      expect(guard.writable()).toContain(dir)
      await expect(
        guard.command({ command: 'mytool c', cwd: project, outside: true }, live()),
      ).rejects.toThrow(ToolError)
      expect(asker.asked).toHaveLength(3)
      expect(asker.asked[2]?.title).toContain(planted)
    })
  })

  it('the first sandboxed command of a turn in a wide folder carries the note', async () => {
    const spec = { cwd: home, writableFile: join(root, 'w'), argv: ['true'], env: {} }
    const c = await contain(home)
    const run = async (guard: ReturnType<Containment['turn']>) => {
      guard.callStarted()
      expect(await guard.command({ command: 'ls', cwd: home, outside: false }, live())).toBe(
        'sandbox',
      )
      guard.spec(spec)
      return guard.notes()
    }
    const first = c.turn({ asker: scripted(), signal: live() })
    expect(await run(first)).toEqual([
      `[Commands cannot change ${home} in this session: it is read-only to them. They write in the temporary folders and in the folders the person added: none yet.]`,
    ])
    expect(await run(first)).toEqual([])
    const app = folderAt(home, 'code', 'app')
    await c.addFolder(app, { remember: true })
    fake.skipped = [join(home, 'gone')]
    expect(await run(c.turn({ asker: scripted(), signal: live() }))).toEqual([
      `[Commands cannot change ${home} in this session: it is read-only to them. They write in the temporary folders and in the folders the person added: ${app}.]`,
      `[${join(home, 'gone')} is no longer a folder commands may be given, so they cannot write there.]`,
    ])
    // A folder that is not wide has no such note.
    fake.skipped = []
    expect(await run((await contain()).turn({ asker: scripted(), signal: live() }))).toEqual([])
  })
})
