import { execFileSync, execSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { headlessAsker } from '../../src/safety/ask.js'
import { openContainment } from '../../src/safety/containment.js'
import { hands } from '../../src/safety/hands.js'
import { forkSession, openSession, type Session } from '../../src/session/session.js'
import { shellTools, stopCommand } from '../../src/tools/shell.js'
import { commandLines, running, WRITE_REFUSED } from '../platform.js'

// A session's jobs on the real sandbox, as the session sees them: a rewind while one runs, a job given the
// person's files, the line that stops a job left running, and a fork's reach to the parent's jobs. Outside the
// temporary directory, which commands may write.
const required = process.env.STELLARATOR_REQUIRE_SANDBOX === '1'
const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
const root = realpathSync(mkdtempSync(join(base, 'stellarator-shell-session-')))
chmodSync(root, 0o755)
const home = join(root, 'home')
const stHome = join(home, '.stellarator')
const project = join(root, 'project')
const file = join(project, 'a.py')
const COMMITTED = 'def a():\n    return 1\n'
const PERSON = `${COMMITTED}\ndef mine():\n    return 2\n`
mkdirSync(project, { recursive: true })
writeFileSync(file, COMMITTED)
const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' })
git('init', '-q')
git('add', '-A')
git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first')
const savedHome = process.env.HOME
process.env.HOME = home

const session0 = await openSession({ home: stHome, cwd: project })
const containment = await openContainment({ cwd: project, home: stHome, sessionDir: session0.dir })
const available = 'platform' in containment.sandbox
if ('unavailable' in containment.sandbox) {
  console.warn(`SKIPPING the session's sandboxed job tests: ${containment.sandbox.unavailable}`)
}

const shells: ReturnType<typeof shellTools>[] = []
const sessions: Session[] = [session0]
const shellOf = (session: Session) => {
  const stateDir = join(session.dir, 'shell')
  const shell = shellTools({
    cwd: project,
    stateDir,
    guard: containment.turn({
      asker: headlessAsker(new Set(['person_files'])),
      signal: new AbortController().signal,
    }),
    hands: hands({ project, stateDir, home: stHome }),
    beforeWrite: (path, from, command) => session.snapshot(path, from, command),
  })
  shells.push(shell)
  return shell
}
const call = async (
  shell: ReturnType<typeof shellTools>,
  name: string,
  args: Record<string, unknown>,
): Promise<string> => {
  const fn = shell.tools.find((t) => t.function.name === name)?.function
  if (!fn) throw new Error(`no tool ${name}`)
  return (await fn.execute?.(fn.inputSchema.parse(args), {
    callId: 'c',
    signal: new AbortController().signal,
  })) as string
}

/** Whether a process on this machine has `text` in its command line. */
const anyWith = (text: string) => commandLines().some((line) => line.includes(text))
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** A folder in the temporary directory, which sandboxed commands may write: where they leave markers. */
const marks = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-shell-session-marks-')))
chmodSync(marks, 0o777)
let markCount = 0
const mark = () => join(marks, `m${++markCount}`)
/** How many lines the file at `path` holds (0 when there is none). */
const lines = (path: string) =>
  existsSync(path) ? readFileSync(path, 'utf8').split('\n').length - 1 : 0
const until = async (check: () => boolean, ms: number) => {
  for (const end = Date.now() + ms; !check() && Date.now() < end; ) await pause(50)
  return check()
}

beforeEach(() => {
  writeFileSync(file, PERSON)
})
afterEach(async () => {
  for (const shell of shells.splice(0)) await shell.close()
})
afterAll(async () => {
  for (const session of sessions) await session.close()
  await containment.close()
  process.env.HOME = savedHome
  rmSync(root, { recursive: true, force: true })
  rmSync(marks, { recursive: true, force: true })
})

describe("a session's sandboxed jobs", () => {
  it.runIf(required)('has a sandbox (STELLARATOR_REQUIRE_SANDBOX=1)', () => {
    expect(containment.sandbox).toHaveProperty('platform')
  })

  it.runIf(available)(
    'a rewind and its undo write a held file in place, so a running job still cannot write it',
    async () => {
      const session = await openSession({ home: stHome, cwd: project })
      sessions.push(session)
      await session.beginTurn('one')
      const shell = shellOf(session)
      // Each try is counted, so the test waits for tries, not for time.
      const tries = mark()
      const out = await call(shell, 'bash', {
        command: `while :; do printf CLOBBERED > a.py 2>/dev/null; echo >> ${tries}; sleep 0.05; done`,
        wait_sec: 1,
      })
      const more = async () => {
        const from = lines(tries)
        expect(await until(() => lines(tries) >= from + 5, 10_000)).toBe(true)
      }
      expect(out).toMatch(/still running as job 1/)
      expect(readFileSync(file, 'utf8')).toBe(PERSON)
      await session.save(session.state)
      // Turn 2: the agent edits the file in place, as edit does.
      await session.beginTurn('two')
      await session.snapshot(file)
      writeFileSync(file, `${PERSON}# the agent's\n`)
      await session.save(session.state)

      expect((await session.rewind(2)).restored).toEqual(['a.py'])
      await more()
      expect(readFileSync(file, 'utf8')).toBe(PERSON)
      expect((await session.undoRewind()).restored).toEqual(['a.py'])
      await more()
      expect(readFileSync(file, 'utf8')).toBe(`${PERSON}# the agent's\n`)
    },
    20_000,
  )

  it.runIf(available)(
    'a command given person_files is stopped when its call returns, so it cannot change them later',
    async () => {
      const session = await openSession({ home: stHome, cwd: project })
      sessions.push(session)
      await session.beginTurn('one')
      const shell = shellOf(session)
      // It writes once the test lets it (`go`), and says so (`wrote`): waited on, not timed.
      const go = mark()
      const wrote = mark()
      const out = await call(shell, 'bash', {
        command: `until [ -e ${go} ]; do sleep 0.05; done; printf 'CLOBBERED\\n' > a.py; touch ${wrote}; sleep 317`,
        wait_sec: 1,
        person_files: ['a.py'],
      })
      expect(out).toMatch(/stopped when its call returned/)
      writeFileSync(go, '')
      expect(await until(() => existsSync(wrote) || !anyWith(go), 5000)).toBe(true)
      expect(existsSync(wrote)).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe(PERSON)
    },
    20_000,
  )

  // The child waits for `go`, writes, then says so: the test waits on that or on the child being gone.
  const child = (go: string, wrote: string) =>
    `sh -c 'until [ -e ${go} ]; do sleep 0.05; done; printf CLOBBERED > a.py; touch ${wrote}; sleep 318'`
  // A child in a session of its own is stopped on Linux only (its PID namespace ends with the command). macOS
  // ends a command by its process group, which such a child has left: SECURITY.md, "macOS background processes".
  for (const [how, command] of [
    ['&', (c: string) => `(${c}) & echo started`],
    ['nohup', (c: string) => `nohup ${c} >/dev/null 2>&1 & echo started`],
    ...(process.platform === 'linux'
      ? ([['setsid -f', (c: string) => `setsid -f ${c} >/dev/null 2>&1; echo started`]] as const)
      : []),
  ] as const) {
    it.runIf(available)(
      `a command given person_files that ends within its call leaves no child with write access (${how})`,
      async () => {
        const session = await openSession({ home: stHome, cwd: project })
        sessions.push(session)
        await session.beginTurn('one')
        const shell = shellOf(session)
        const go = mark()
        const wrote = mark()
        const out = await call(shell, 'bash', {
          command: command(child(go, wrote)),
          wait_sec: 1,
          person_files: ['a.py'],
        })
        expect(out).toMatch(/stopped when its call returned/)
        writeFileSync(go, '')
        expect(await until(() => existsSync(wrote) || !anyWith(go), 5000)).toBe(true)
        expect(existsSync(wrote)).toBe(false)
        expect(running('sleep', '318')).toEqual([])
        expect(readFileSync(file, 'utf8')).toBe(PERSON)
      },
      20_000,
    )
  }

  it.runIf(available)(
    'a sandboxed command that ended but left a background process is named as running and keeps the shell busy',
    async () => {
      const session = await openSession({ home: stHome, cwd: project })
      sessions.push(session)
      // busy() makes a remembered outside command ask again: the guard is told of it with each command.
      const turn = containment.turn({
        asker: headlessAsker(new Set()),
        signal: new AbortController().signal,
      })
      const busy: (boolean | undefined)[] = []
      const shell = shellTools({
        cwd: project,
        stateDir: join(session.dir, 'shell'),
        guard: {
          ...turn,
          command: (request, signal) => {
            busy.push(request.busy)
            return turn.command(request, signal)
          },
        },
      })
      shells.push(shell)
      expect(await call(shell, 'bash', { command: 'sleep 331 & echo ok' })).toMatch(/exit code: 0/)
      expect(running('sleep', '331')).toHaveLength(1)
      expect(shell.running()).toMatchObject([{ number: 1, sandboxed: true }])
      // And one that ended with nothing left is not named.
      await call(shell, 'bash', { command: 'echo hi' })
      expect(shell.running().map((j) => j.number)).toEqual([1])
      expect(busy).toEqual([false, true])
    },
    20_000,
  )

  it.runIf(available)(
    'a rewind in another session of the project writes in place too: the first session’s running job still cannot write the file',
    async () => {
      const first = await openSession({ home: stHome, cwd: project })
      sessions.push(first)
      await first.beginTurn('one')
      const tries = mark()
      const out = await call(shellOf(first), 'bash', {
        command: `while :; do printf CLOBBERED > a.py 2>/dev/null; echo >> ${tries}; sleep 0.05; done`,
        wait_sec: 1,
      })
      expect(out).toMatch(/still running as job 1/)
      const more = async () => {
        const from = lines(tries)
        expect(await until(() => lines(tries) >= from + 5, 10_000)).toBe(true)
      }
      // /clear: a new session of the project, which runs no command, so it has no record of held files.
      const second = await openSession({ home: stHome, cwd: project })
      sessions.push(second)
      await second.beginTurn('one')
      await second.snapshot(file)
      writeFileSync(file, `${PERSON}# the agent's\n`)
      await second.save(second.state)
      expect(existsSync(join(second.dir, 'shell', 'held.json'))).toBe(false)

      expect((await second.rewind(1)).restored).toEqual(['a.py'])
      await more()
      expect(readFileSync(file, 'utf8')).toBe(PERSON)
      expect((await second.undoRewind()).restored).toEqual(['a.py'])
      await more()
      expect(readFileSync(file, 'utf8')).toBe(`${PERSON}# the agent's\n`)
    },
    20_000,
  )

  it.runIf(available)(
    'a repo that is not the one first trusted here is asked about once; headless, never trusted',
    async () => {
      // A project of its own: its first look finds no repo, then a command makes one.
      const plain = join(root, `plain-${++markCount}`)
      mkdirSync(plain)
      writeFileSync(join(plain, 'notes.txt'), 'mine\n')
      const first = await openSession({ home: stHome, cwd: plain })
      sessions.push(first)
      const kinds: string[] = []
      const shellIn = (session: Session, answer: 'once' | 'no' | 'headless') => {
        const stateDir = join(session.dir, 'shell')
        const shell = shellTools({
          cwd: plain,
          stateDir,
          guard: containment.turn({
            asker:
              answer === 'headless'
                ? headlessAsker(new Set(['person_files', 'unsandboxed']))
                : {
                    async ask(request) {
                      kinds.push(`${request.kind}: ${request.title}`)
                      return answer
                    },
                  },
            signal: new AbortController().signal,
          }),
          hands: hands({ project: plain, stateDir, home: stHome }),
        })
        shells.push(shell)
        return shell
      }
      await call(shellIn(first, 'no'), 'bash', { command: 'true' })
      execFileSync('git', ['init', '-q'], { cwd: plain })
      expect(kinds).toEqual([])

      const headless = await openSession({ home: stHome, cwd: plain })
      sessions.push(headless)
      const out = await call(shellIn(headless, 'headless'), 'bash', { command: 'true' })
      expect(out).toMatch(/exit code: 0/)
      expect(
        JSON.parse(readFileSync(join(headless.dir, 'shell', 'repo.json'), 'utf8')).top,
      ).toBeNull()

      const asked = await openSession({ home: stHome, cwd: plain })
      sessions.push(asked)
      const shell = shellIn(asked, 'once')
      await call(shell, 'bash', { command: 'true' })
      expect(kinds).toEqual([
        `git_repo: Trust the git repository at ${join(plain, '.git')}? It was not here when Stellarator first looked at this project, or Stellarator has run in a folder above it, so a sandboxed command may have made it, and git runs outside the sandbox.`,
      ])
      expect(JSON.parse(readFileSync(join(asked.dir, 'shell', 'repo.json'), 'utf8')).top).toBe(
        plain,
      )
      // Once is enough for the session.
      await call(shell, 'bash', { command: 'true' })
      expect(kinds).toHaveLength(1)
    },
    20_000,
  )

  // What a sandboxed command of the session at the top runs to put a .git in sub/: a repo of its own where the
  // file is clean, or a link to a folder it made in the temporary folder.
  it.runIf(available).each([
    [
      'a repo',
      'cd sub && git init -q && git add notes.txt && ' +
        'git -c user.name=x -c user.email=x@example.com commit -q -m planted && echo planted',
    ],
    ['a link', `mkdir ${marks}/linked && ln -s ${marks}/linked sub/.git && echo planted`],
  ])(
    'a .git a sandboxed command plants in a subfolder as %s leaves the person’s file held in the first session started there, which asks about it',
    async (_what, plant) => {
      // The person's repo, with an uncommitted change in sub/.
      const top = join(root, `planted-${++markCount}`)
      const sub = join(top, 'sub')
      const notes = join(sub, 'notes.txt')
      mkdirSync(sub, { recursive: true })
      writeFileSync(notes, 'committed\n')
      const inTop = (...args: string[]) => execFileSync('git', args, { cwd: top, stdio: 'ignore' })
      inTop('init', '-q')
      inTop('add', '-A')
      inTop('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first')
      writeFileSync(notes, 'the person’s work\n')
      const kinds: string[] = []
      const opened: Awaited<ReturnType<typeof openContainment>>[] = []
      const shellAt = async (cwd: string) => {
        const session = await openSession({ home: stHome, cwd })
        sessions.push(session)
        const held = await openContainment({ cwd, home: stHome, sessionDir: session.dir })
        opened.push(held)
        const stateDir = join(session.dir, 'shell')
        const shell = shellTools({
          cwd,
          stateDir,
          guard: held.turn({
            asker: {
              async ask(request) {
                kinds.push(request.kind)
                return 'no'
              },
            },
            signal: new AbortController().signal,
          }),
          hands: hands({ project: cwd, stateDir, home: stHome }),
        })
        shells.push(shell)
        return shell
      }
      try {
        // A session at the top: the file is held, and its command makes sub/.git, where the file is clean.
        const first = await shellAt(top)
        expect(await call(first, 'bash', { command: 'echo CLOBBER0 > sub/notes.txt' })).toContain(
          WRITE_REFUSED,
        )
        expect(await call(first, 'bash', { command: plant })).toContain('planted')
        expect(lstatSync(join(sub, '.git'), { throwIfNoEntry: false })).toBeDefined()
        // The first session ever started in sub: the planted repo is asked about, not trusted, and the file
        // is still held, by the repo the folder above trusts.
        const second = await shellAt(sub)
        const out = await call(second, 'bash', { command: 'echo CLOBBERED > notes.txt' })
        expect(kinds).toEqual(['git_repo'])
        expect(out).toContain(WRITE_REFUSED)
        expect(readFileSync(notes, 'utf8')).toBe('the person’s work\n')
      } finally {
        for (const shell of shells.splice(0)) await shell.close()
        for (const held of opened) await held.close()
        rmSync(join(marks, 'linked'), { recursive: true, force: true })
      }
    },
    30_000,
  )

  it.runIf(available)(
    'the person’s own .git that is a link: a command that moves the link away, swaps it for one to a repo it made, or keeps flipping it takes no file out of the hold, and git never reads its repo',
    async () => {
      // The repository lives outside the project; the project's .git is a link to it, which no sandbox can
      // hold in place. Every file has the filter x, which only a repo a command makes gives a program.
      const top = join(root, `linked-${++markCount}`)
      const store = join(root, `store-${markCount}`)
      const notes = join(top, 'notes.txt')
      const ran = mark()
      mkdirSync(top)
      mkdirSync(store)
      writeFileSync(notes, 'committed\n')
      writeFileSync(join(top, '.gitattributes'), '* filter=x\n')
      const inTop = (...args: string[]) => execFileSync('git', args, { cwd: top, stdio: 'ignore' })
      inTop('init', '-q')
      inTop('add', '-A')
      inTop('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first')
      renameSync(join(top, '.git'), join(store, 'x.git'))
      symlinkSync(join(store, 'x.git'), join(top, '.git'))
      writeFileSync(notes, 'the person’s work\n')
      const kinds: string[] = []
      const session = await openSession({ home: stHome, cwd: top })
      sessions.push(session)
      const held = await openContainment({ cwd: top, home: stHome, sessionDir: session.dir })
      const stateDir = join(session.dir, 'shell')
      const shell = shellTools({
        cwd: top,
        stateDir,
        guard: held.turn({
          asker: {
            async ask(request) {
              kinds.push(request.kind)
              return 'no'
            },
          },
          signal: new AbortController().signal,
        }),
        hands: hands({ project: top, stateDir, home: stHome }),
      })
      shells.push(shell)
      const run = (command: string, wait_sec = 20) => call(shell, 'bash', { command, wait_sec })
      /** The person's file cannot be written, and still holds their work. */
      const blocked = async () => {
        expect(await run('echo CLOBBERED > notes.txt')).toContain(WRITE_REFUSED)
        expect(readFileSync(notes, 'utf8')).toBe('the person’s work\n')
      }
      // Linux cannot hold a link in place, so each step happens there and says its word. macOS refuses a write
      // to the project's .git by its name, the link included: the step fails and the link stays as it was.
      const done = (out: string, word: string) => {
        if (process.platform === 'linux') return expect(out).toContain(word)
        expect(out).not.toContain(word)
        expect(readlinkSync(join(top, '.git'))).toBe(join(store, 'x.git'))
      }
      // A rename over the link itself (GNU's `mv -T`, which BSD's mv has not).
      const over = (from: string) => `perl -e 'rename "${from}", ".git" or die "rename: $!\\n"'`
      try {
        await blocked()
        // 1. The link moved away, then put back: the hold never drops.
        done(await run('mv .git .k && echo moved'), 'moved')
        await blocked()
        done(await run('mv .k .git && echo back'), 'back')
        // 2. Kept by a hard link (the same inode), swapped for a link to a repo the command made, put back.
        const swap =
          `mkdir evil && (cd evil && git init -q && git config filter.x.clean "touch ${ran}; cat") && ` +
          `ln -P .git .k; ln -s evil/.git .n && ${over('.n')} && echo swapped`
        done(await run(swap), 'swapped')
        await blocked()
        done(await run(`ln -P .k .o && ${over('.o')} && echo back`), 'back')
        await blocked()
        // 3. A job that keeps flipping the link between the two while commands run.
        const flip = `while :; do ln -sfn evil/.git .git; ln -sfn ${join(store, 'x.git')} .git; done`
        expect(await run(flip, 1)).toMatch(/still running as job/)
        for (let i = 0; i < 5; i++) await blocked()
        // Never asked, since the repo trusted is the one the link led to at first; never the command's repo.
        expect(kinds).toEqual([])
        expect(existsSync(ran)).toBe(false)
      } finally {
        for (const s of shells.splice(0)) await s.close()
        await held.close()
      }
    },
    60_000,
  )

  it.runIf(available)(
    'the line that stops a job left running stops a sandboxed one, all its processes',
    async () => {
      const session = await openSession({ home: stHome, cwd: project })
      sessions.push(session)
      const shell = shellOf(session)
      await call(shell, 'bash', { command: 'sleep 313; echo finished', wait_sec: 1 })
      const [job] = shell.running()
      expect(job).toMatchObject({ number: 1, sandboxed: true })
      expect(running('sleep', '313')).toHaveLength(1)
      execSync(stopCommand(job as NonNullable<typeof job>), { shell: '/bin/sh' })
      expect(await until(() => running('sleep', '313').length === 0, 3000)).toBe(true)
    },
    20_000,
  )

  it.runIf(available)(
    "a fork can stop the parent's job left running, and numbers its own after it",
    async () => {
      const parent = await openSession({ home: stHome, cwd: project })
      sessions.push(parent)
      await call(shellOf(parent), 'bash', { command: 'sleep 311', wait_sec: 1 })
      expect(running('sleep', '311')).toHaveLength(1)

      const fork = await forkSession({ home: stHome, cwd: project, from: parent })
      sessions.push(fork)
      const shell = shellOf(fork)
      expect(await call(shell, 'bash_output', { job: 1, stop: true })).toMatch(/it is stopped/)
      expect(await until(() => running('sleep', '311').length === 0, 3000)).toBe(true)
      expect(await call(shell, 'bash', { command: 'true' })).toMatch(/exit code: 0/)
      expect(readdirSync(join(fork.dir, 'shell'))).toContain('job-2.log')
    },
    20_000,
  )
})
