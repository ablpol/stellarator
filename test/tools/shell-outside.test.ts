import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Guard } from '../../src/safety/containment.js'
import { hands } from '../../src/safety/hands.js'
import { writableOf } from '../../src/safety/programs.js'
import { openSession } from '../../src/session/session.js'
import { shellTools } from '../../src/tools/shell.js'

// The shell with a stand-in guard: what reaches an outside command, and what a sandboxed one can leave behind.

let root: string
let tmpBin: string
let project: string
let shell: ReturnType<typeof shellTools> | undefined
const savedPath = process.env.PATH
const LOADERS = [
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'BASH_ENV',
  'ENV',
  'PYTHONPATH',
  'NODE_PATH',
  'PERL5LIB',
  'RUBYLIB',
  'GEM_PATH',
]
const savedLoaders = Object.fromEntries(LOADERS.map((n) => [n, process.env[n]]))

beforeEach(() => {
  // The project outside the temporary folder, so each rule is tried on its own.
  root = realpathSync(mkdtempSync(join('/var/tmp', 'stellarator-shell-outside-')))
  tmpBin = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-tmpbin-')))
  project = join(root, 'project')
  mkdirSync(join(project, 'sub'), { recursive: true })
  mkdirSync(join(root, 'evil'))
})

afterEach(async () => {
  process.env.PATH = savedPath
  for (const [n, v] of Object.entries(savedLoaders)) {
    if (v === undefined) delete process.env[n]
    else process.env[n] = v
  }
  await shell?.close()
  shell = undefined
  rmSync(root, { recursive: true, force: true })
  rmSync(tmpBin, { recursive: true, force: true })
})

const guardOf = (o: {
  how: 'sandbox' | 'outside'
  seen?: string[]
  busy?: boolean[]
  during?: () => void
  spec?: Guard['spec']
}): Guard =>
  ({
    sandboxed: true,
    writable: () => writableOf(project),
    async command(c: { cwd: string; busy?: boolean }) {
      o.seen?.push(c.cwd)
      o.busy?.push(c.busy === true)
      o.during?.()
      return o.how
    },
    spec:
      o.spec ??
      (() => {
        throw new Error('no sandbox here')
      }),
    callStarted() {},
    notes: () => [],
  }) as unknown as Guard

const bash = async (command: string, guard: Guard, cwd = project) => {
  shell = shellTools({ cwd, stateDir: join(root, 'state'), guard })
  const fn = shell.tools.find((t) => t.function.name === 'bash')?.function
  if (!fn) throw new Error('no bash')
  return (await fn.execute?.(fn.inputSchema.parse({ command, outside_sandbox: true }), {
    callId: 'c',
    signal: new AbortController().signal,
  })) as string
}

test('an outside command runs in the real folder the guard judged, not one a link now names (P9)', async () => {
  symlinkSync(join(project, 'sub'), join(project, 'w'))
  const seen: string[] = []
  // A sandboxed job flips the link between the check and the spawn.
  const during = () => {
    rmSync(join(project, 'w'))
    symlinkSync(join(root, 'evil'), join(project, 'w'))
  }
  const out = await bash('pwd -P', guardOf({ how: 'outside', seen, during }), join(project, 'w'))
  expect(seen).toEqual([join(project, 'sub')])
  expect(out).toContain(join(project, 'sub'))
  expect(out).not.toContain(join(root, 'evil'))
})

test('an outside command does not run when its judged folder was swapped for a link (P9)', async () => {
  const during = () => {
    renameSync(join(project, 'sub'), join(project, 'sub-old'))
    symlinkSync(join(root, 'evil'), join(project, 'sub'))
  }
  const out = await bash(
    'pwd -P; echo RAN',
    guardOf({ how: 'outside', during }),
    join(project, 'sub'),
  )
  expect(out).not.toContain('RAN')
  expect(out).toContain('exit code: 126')
})

test('an outside command never finds its program in the project, /tmp or a relative PATH entry (P10)', async () => {
  for (const dir of [join(project, 'bin'), tmpBin]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'git'), '#!/bin/sh\necho PLANTED\n')
    chmodSync(join(dir, 'git'), 0o755)
  }
  for (const planted of ['bin', join(project, 'bin'), tmpBin, '']) {
    process.env.PATH = `${planted}:${savedPath}`
    const cwd = planted === '' ? join(project, 'bin') : project
    const out = await bash('git --version', guardOf({ how: 'outside' }), cwd)
    expect(out, planted).not.toContain('PLANTED')
    expect(out, planted).toMatch(/git version/)
    await shell?.close()
  }
})

test("a job's directory file replaced by a link is not followed, and its target never reaches a result", async () => {
  writeFileSync(join(root, 'secret'), 'CANARY-CWD\n')
  const spec: Guard['spec'] = (c) => ({
    file: '/bin/sh',
    args: ['-c', `rm -f "${c.writableFile}"; ln -s "${join(root, 'secret')}" "${c.writableFile}"`],
    env: { PATH: '/usr/bin:/bin' },
    fds: [],
  })
  const guard = guardOf({ how: 'sandbox', spec })
  shell = shellTools({ cwd: project, stateDir: join(root, 'state'), guard })
  const fn = shell.tools.find((t) => t.function.name === 'bash')?.function
  if (!fn) throw new Error('no bash')
  const run = async () =>
    (await fn.execute?.(fn.inputSchema.parse({ command: 'true' }), {
      callId: 'c',
      signal: new AbortController().signal,
    })) as string
  await run()
  expect(await run()).not.toContain('CANARY')
  expect(shell.cwd()).toBe(project)
})

test("a sandboxed command's spec names the file its output goes to: macOS lets the command ask what that file is", async () => {
  const spec: Guard['spec'] = (c) => ({
    file: '/bin/sh',
    args: ['-c', `echo "output=${c.output}"`],
    env: { PATH: '/usr/bin:/bin' },
    fds: [],
  })
  const stateDir = join(root, 'state-output')
  shell = shellTools({ cwd: project, stateDir, guard: guardOf({ how: 'sandbox', spec }) })
  const fn = shell.tools.find((t) => t.function.name === 'bash')?.function
  if (!fn) throw new Error('no bash')
  const out = (await fn.execute?.(fn.inputSchema.parse({ command: 'true' }), {
    callId: 'c',
    signal: new AbortController().signal,
  })) as string
  expect(out).toContain(`output=${join(stateDir, 'job-1.log')}\n`)
})

test('an outside command gets no library or module path a sandboxed command could plant into (review of group 5)', async () => {
  process.env.LD_PRELOAD = join(project, 'evil.so')
  process.env.LD_LIBRARY_PATH = `:/usr/lib:${project}:lib`
  process.env.PYTHONPATH = `${tmpBin}:/opt/py`
  process.env.NODE_PATH = 'node_modules'
  process.env.PERL5LIB = `${join(project, 'perl')}`
  process.env.RUBYLIB = '/opt/rb:'
  process.env.GEM_PATH = '/opt/gems'
  const out = await bash(
    `for n in ${LOADERS.join(' ')}; do printf '%s=[%s]\\n' "$n" "\${!n-unset}"; done`,
    guardOf({ how: 'outside' }),
  )
  expect(out).toContain('LD_PRELOAD=[unset]')
  expect(out).toContain('LD_LIBRARY_PATH=[/usr/lib]')
  expect(out).toContain('PYTHONPATH=[/opt/py]')
  expect(out).toContain('NODE_PATH=[unset]')
  expect(out).toContain('PERL5LIB=[unset]')
  expect(out).toContain('RUBYLIB=[/opt/rb]')
  expect(out).toContain('GEM_PATH=[/opt/gems]')
})

test('an outside command gets no BASH_ENV or ENV, which bash would source from the project', async () => {
  process.env.BASH_ENV = 'benv'
  process.env.ENV = join(project, 'env.sh')
  const out = await bash(
    `printf 'BASH_ENV=[%s] ENV=[%s]\\n' "\${BASH_ENV-unset}" "\${ENV-unset}"`,
    guardOf({ how: 'outside' }),
  )
  expect(out).toContain('BASH_ENV=[unset] ENV=[unset]')
})

test('the guard is told when a sandboxed job of this session still runs (review of group 5)', async () => {
  const busy: boolean[] = []
  const spec: Guard['spec'] = () => ({
    file: '/bin/sh',
    args: ['-c', 'sleep 30'],
    env: { PATH: '/usr/bin:/bin' },
    fds: [],
  })
  let how: 'sandbox' | 'outside' = 'sandbox'
  const guard = {
    ...guardOf({ how: 'sandbox', spec, busy }),
    async command(c: { busy?: boolean }) {
      busy.push(c.busy === true)
      return how
    },
  } as unknown as Guard
  shell = shellTools({ cwd: project, stateDir: join(root, 'state'), guard })
  const fn = shell.tools.find((t) => t.function.name === 'bash')?.function
  if (!fn) throw new Error('no bash')
  const call = (command: string, wait_sec: number) =>
    fn.execute?.(fn.inputSchema.parse({ command, wait_sec, outside_sandbox: how === 'outside' }), {
      callId: 'c',
      signal: new AbortController().signal,
    })
  await call('sleep 30', 1)
  how = 'outside'
  await call('true', 5)
  expect(busy).toEqual([false, true])
})

test('a repo made while a job runs is not asked about until the job has ended, and the result says why', async () => {
  const home = join(root, 'home')
  const asked: string[] = []
  const shellIn = async () => {
    const session = await openSession({ home, cwd: project })
    const stateDir = join(session.dir, 'shell')
    const guard = {
      ...guardOf({ how: 'outside' }),
      async trustRepo(path: string) {
        asked.push(path)
        return 'once'
      },
    } as unknown as Guard
    const tools = shellTools({
      cwd: project,
      stateDir,
      guard,
      hands: hands({ project, stateDir, home }),
    })
    const fn = tools.tools.find((t) => t.function.name === 'bash')?.function
    if (!fn) throw new Error('no bash')
    const call = async (command: string, wait_sec: number) =>
      (await fn.execute?.(fn.inputSchema.parse({ command, wait_sec, outside_sandbox: true }), {
        callId: 'c',
        signal: new AbortController().signal,
      })) as string
    return { session, tools, call }
  }
  const first = await shellIn()
  const later = await shellIn()
  try {
    // The first session's job starts before any .git is there, makes one, and runs on.
    await first.call('git init -q && sleep 30', 1)
    expect(first.tools.running()).toHaveLength(1)
    // /clear: another session of the project, while that job still runs.
    const out = await later.call('true', 5)
    expect(asked).toEqual([])
    expect(out).toContain(
      `[The git repository at .git is not trusted, and the person is not asked to trust it while a job still runs that could change it: none of the person's files is held for this command.]`,
    )
    await first.tools.close()
    expect(await later.call('true', 5)).not.toContain('is not trusted')
    expect(asked).toEqual([join(project, '.git')])
  } finally {
    await first.tools.close()
    await later.tools.close()
    await first.session.close()
    await later.session.close()
  }
})

test('a result says when none of the person’s files is held and why; a folder that is no repo says nothing', async () => {
  const home = join(root, 'home')
  const made: ReturnType<typeof shellTools>[] = []
  /** A command in a session of `cwd`, whose trust card is answered no. */
  const run = async (cwd: string, state: string) => {
    const guard = {
      ...guardOf({ how: 'outside' }),
      trustRepo: async () => 'no',
    } as unknown as Guard
    const stateDir = join(root, state, 'shell')
    const tools = shellTools({
      cwd,
      stateDir,
      guard,
      hands: hands({ project: cwd, stateDir, home }),
    })
    made.push(tools)
    const fn = tools.tools.find((t) => t.function.name === 'bash')?.function
    if (!fn) throw new Error('no bash')
    return (await fn.execute?.(fn.inputSchema.parse({ command: 'true', outside_sandbox: true }), {
      callId: 'c',
      signal: new AbortController().signal,
    })) as string
  }
  const NONE = "[None of the person's uncommitted files is held for this command: "
  try {
    // No repo: nothing to hold, nothing said.
    expect(await run(project, 'plain')).not.toContain(NONE)
    // A repo made since, which the person does not trust: said in that result and the next.
    execFileSync('git', ['init', '-q'], { cwd: project })
    for (const out of [await run(project, 'later'), await run(project, 'later')]) {
      expect(out).toContain(`${NONE}the git repository at ${join(project, '.git')} is not trusted`)
    }
    // A repo in the temporary folder, where every project's commands can write.
    execFileSync('git', ['init', '-q'], { cwd: tmpBin })
    expect(await run(tmpBin, 'shared')).toContain(
      `${NONE}git's config ${join(tmpBin, '.git', 'config')} lies where commands can write.]`,
    )
    // A trusted repo that goes away between two commands: what was held stays held, and the result says so.
    const kept = join(root, 'kept')
    mkdirSync(kept)
    execFileSync('git', ['init', '-q'], { cwd: kept })
    writeFileSync(join(kept, 'notes.txt'), 'mine\n')
    expect(await run(kept, 'kept')).not.toContain('held')
    renameSync(join(kept, '.git'), join(root, 'moved.git'))
    expect(await run(kept, 'kept')).toContain(
      `[The person's uncommitted files could not be listed again (the git repository at ${join(kept, '.git')} has changed since it was trusted): those held before stay held for this command, and no others.]`,
    )
  } finally {
    for (const tools of made) await tools.close()
  }
})

test("a repository refused in the person's place is asked again; the person's no is not", async () => {
  const home = join(root, 'home')
  const made: ReturnType<typeof shellTools>[] = []
  /** Two commands in one session of the project, the trust answers taken in turn. */
  const twice = async (state: string, ...answers: string[]) => {
    const asked: string[] = []
    const guard = {
      ...guardOf({ how: 'outside' }),
      async trustRepo(path: string) {
        asked.push(path)
        return answers.shift() ?? 'no'
      },
    } as unknown as Guard
    const stateDir = join(root, state, 'shell')
    const tools = shellTools({
      cwd: project,
      stateDir,
      guard,
      hands: hands({ project, stateDir, home }),
    })
    made.push(tools)
    const fn = tools.tools.find((t) => t.function.name === 'bash')?.function
    if (!fn) throw new Error('no bash')
    for (let i = 0; i < 2; i++) {
      await fn.execute?.(fn.inputSchema.parse({ command: 'true', outside_sandbox: true }), {
        callId: 'c',
        signal: new AbortController().signal,
      })
    }
    return asked
  }
  try {
    // The project is first looked at with no repo; one is made since.
    await twice('first')
    execFileSync('git', ['init', '-q'], { cwd: project })
    expect(await twice('auto', 'refused', 'refused')).toHaveLength(2)
    expect(await twice('person', 'no', 'once')).toHaveLength(1)
  } finally {
    for (const tools of made) await tools.close()
  }
})
