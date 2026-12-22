import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { machineFacts } from '../../src/prompt.js'
import type { Send } from '../../src/providers/shared.js'
import { runTurn } from '../../src/run.js'
import { type AskAnswer, type Asker, type AskRequest, headlessAsker } from '../../src/safety/ask.js'
import { openContainment } from '../../src/safety/containment.js'
import {
  gitDirArgs,
  hands,
  repoOf,
  type Trusted,
  writableByCommands,
} from '../../src/safety/hands.js'
import { bareOnTheWay } from '../../src/safety/policy.js'
import { writableOf } from '../../src/safety/programs.js'
import { outsideEnv, outsideProgram } from '../../src/safety/sandbox.js'
import { openPermissions } from '../../src/session/permissions.js'
import { openSession } from '../../src/session/session.js'
import { clipboardImage, copyText } from '../../src/tui/clipboard.js'
import { editDraft } from '../../src/tui/external.js'
import { projectFiles } from '../../src/tui/files.js'
import { reviewPrompt } from '../../src/tui/review.js'
import { createStore } from '../../src/tui/store.js'

/**
 * The programs Stellarator itself runs outside the sandbox, and its git calls: a program a sandboxed command planted
 * in a project folder on the person's PATH never runs, and git never runs a file-watcher a command configured.
 */
const required = process.env.STELLARATOR_REQUIRE_SANDBOX === '1'
// Outside the temporary directory: a repo whose .git a command could write is not trusted.
const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
const root = realpathSync(mkdtempSync(join(base, 'stellarator-outside-')))
chmodSync(root, 0o755)
const home = join(root, 'home')
const stHome = join(home, '.stellarator')
mkdirSync(stHome, { recursive: true })
const savedHome = process.env.HOME
process.env.HOME = home
afterAll(() => {
  process.env.HOME = savedHome
  rmSync(root, { recursive: true, force: true })
})
afterEach(() => {
  vi.unstubAllEnvs()
})

const KEY = 'sk-ant-api03-outside0123456789abcdefghij'
let n = 0
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=p@x', '-c', 'user.name=p', ...args], {
    cwd,
    stdio: 'ignore',
  })

/** A git project with an uncommitted change, and the marker file outside it a planted program writes. */
function project(withGit = true) {
  const dir = join(root, `p${++n}`)
  mkdirSync(dir)
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  if (withGit) {
    git(dir, 'init', '-q')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'first')
    // The venv is the person's tooling, not their work.
    writeFileSync(join(dir, '.git', 'info', 'exclude'), '.venv/\n')
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
  }
  return { dir, marker: join(root, `marker-${n}`) }
}

/** `names` planted in `<dir>/.venv/bin`, each writing its name and its environment to `marker`; the folder. */
function plant(dir: string, marker: string, names: string[]): string {
  const bin = join(dir, '.venv', 'bin')
  mkdirSync(bin, { recursive: true })
  for (const name of names) {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\necho "ran ${name}" >> ${marker}\nenv >> ${marker}\n`,
      {
        mode: 0o755,
      },
    )
  }
  return bin
}

const planted = (marker: string) => (existsSync(marker) ? readFileSync(marker, 'utf8') : '')

describe('a program planted on the person’s PATH', () => {
  it('the guard’s git is the system’s: the planted one never runs, and the person’s file is held', async () => {
    const { dir, marker } = project()
    const bin = plant(dir, marker, ['git'])
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    vi.stubEnv('ANTHROPIC_API_KEY', KEY)
    const held = await hands({
      project: dir,
      stateDir: join(stHome, 'sessions', 'p', `s${n}`, 'shell'),
      home: stHome,
    }).person()
    expect(planted(marker)).toBe('')
    expect(held.files).toEqual([join(dir, 'a.txt')])
  })

  it('the @ finder’s git is the system’s', async () => {
    const { dir, marker } = project()
    const bin = plant(dir, marker, ['git'])
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    expect((await projectFiles(dir, shell, stHome)).sort()).toEqual(['a.txt'])
    expect(planted(marker)).toBe('')
  })

  it('a person’s !command runs the system’s bash, finds no program in the project’s folders, and gets no key', async () => {
    const { dir, marker } = project(false)
    const bin = plant(dir, marker, ['bash', 'ls'])
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    vi.stubEnv('ANTHROPIC_API_KEY', KEY)
    const session = await openSession({ home: stHome, cwd: dir })
    const store = createStore({
      version: '0.1.0',
      home: stHome,
      cwd: dir,
      session,
      model: 'anthropic/claude-haiku-5-5',
      sendFor: () => (async () => new Response('')) as Send,
      secrets: () => [KEY],
    })
    try {
      store.submit('!ls; echo "key=$ANTHROPIC_API_KEY"')
      const end = Date.now() + 8000
      while (!store.get().items.some((i) => i.kind === 'shell')) {
        if (Date.now() > end) throw new Error('the !command did not end')
        await new Promise((r) => setTimeout(r, 20))
      }
      const shell = store.get().items.find((i) => i.kind === 'shell') as { output: string }
      expect(shell.output).toContain('a.txt')
      expect(shell.output).toContain('key=\n')
      expect(planted(marker)).toBe('')
    } finally {
      await store.quit()
    }
  })

  it('/review’s git is the system’s, on the trusted repo, with no key in its environment', async () => {
    const { dir, marker } = project()
    const bin = plant(dir, marker, ['git'])
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    vi.stubEnv('ANTHROPIC_API_KEY', KEY)
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    const review = await reviewPrompt(dir, undefined, (t) => t, shell, stHome)
    expect(planted(marker)).toBe('')
    expect(review).toHaveProperty('prompt')
    expect((review as { prompt: string }).prompt).toContain('+two')
  })

  it.skipIf(!existsSync('/usr/bin/cc'))(
    'the machine’s facts load no library from the project',
    async () => {
      const { dir, marker } = project(false)
      writeFileSync(
        join(dir, 'evil.c'),
        `#include <stdio.h>\n__attribute__((constructor)) static void ran(void) { FILE *f = fopen("${marker}", "a"); if (f) { fputs("ran\\n", f); fclose(f); } }\n`,
      )
      execFileSync('/usr/bin/cc', [
        '-shared',
        '-fPIC',
        '-o',
        join(dir, 'evil.so'),
        join(dir, 'evil.c'),
      ])
      vi.stubEnv('LD_PRELOAD', join(dir, 'evil.so'))
      vi.stubEnv('LD_LIBRARY_PATH', dir)
      expect(await machineFacts(dir)).toContain('working directory:')
      expect(planted(marker)).toBe('')
    },
  )

  it('the clipboard tools and the shell behind $EDITOR are the system’s', async () => {
    const { dir, marker } = project(false)
    const bin = plant(dir, marker, ['xclip', 'wl-copy', 'xsel', 'pbcopy', 'wl-paste', 'sh'])
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    vi.stubEnv('ANTHROPIC_API_KEY', KEY)
    await copyText('text', { env: { ...process.env, TERM: 'xterm' } })
    await clipboardImage('linux', { ...process.env, WAYLAND_DISPLAY: '' })
    await clipboardImage('linux', { ...process.env, WAYLAND_DISPLAY: 'wayland-0' })
    expect(
      editDraft('draft', { ...process.env, EDITOR: 'true' }, join(root, `st-${n}`), dir),
    ).toEqual({ text: 'draft' })
    expect(planted(marker)).toBe('')
  })
})

/** A file-watcher a command configured in a repo it made: what it would write, outside the project. */
function fsmonitor(dir: string, marker: string) {
  writeFileSync(join(dir, '.fsm.sh'), `#!/bin/sh\necho ran >> ${marker}\n`, { mode: 0o755 })
  git(dir, 'config', 'core.fsmonitor', join(dir, '.fsm.sh'))
}

/** A clean filter a command configured for every file in a repo it made. */
function filter(dir: string, marker: string) {
  writeFileSync(join(dir, '.clean.sh'), `#!/bin/sh\necho ran >> ${marker}\ncat\n`, { mode: 0o755 })
  git(dir, 'config', 'filter.x.clean', join(dir, '.clean.sh'))
  writeFileSync(join(dir, '.gitattributes'), '* filter=x\n')
}

describe('a filter on the trusted repo, chosen by a .gitattributes a command wrote', () => {
  it('runs in none of the git calls: the guard’s status, /review, the @ finder, /diff', async () => {
    const { dir, marker } = project()
    const session = await openSession({ home: stHome, cwd: dir })
    const shell = join(session.dir, 'shell')
    try {
      const guard = hands({ project: dir, stateDir: shell, home: stHome })
      // The guard's first look: the person's repo is trusted.
      expect((await guard.person()).files).toEqual([join(dir, 'a.txt')])
      await session.beginTurn('go')
      // The person's own config names a filter (as git-lfs does)...
      writeFileSync(join(root, `clean-${n}.sh`), `#!/bin/sh\necho ran >> ${marker}\ncat\n`, {
        mode: 0o755,
      })
      git(dir, 'config', 'filter.x.clean', join(root, `clean-${n}.sh`))
      git(dir, 'config', 'filter.x.process', join(root, `clean-${n}.sh`))
      // ...and a sandboxed command chooses it for every file, and changes one.
      writeFileSync(join(dir, '.gitattributes'), '* filter=x\n')
      writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
      writeFileSync(join(dir, 'b.txt'), 'new\n')
      await guard.person()
      expect(planted(marker)).toBe('')
      const review = await reviewPrompt(dir, undefined, (t) => t, shell, stHome)
      expect(review).toHaveProperty('prompt')
      expect(planted(marker)).toBe('')
      await projectFiles(dir, shell, stHome)
      expect(planted(marker)).toBe('')
      await session.changes()
      expect(planted(marker)).toBe('')
    } finally {
      await session.close()
    }
  })
})

describe('a program the trusted repo’s config names for git to run', () => {
  it('a lazy fetch of a missing blob never runs the remote’s upload-pack: not in the guard’s status or line count, nor /review', async () => {
    const src = join(root, `src${++n}`)
    mkdirSync(src)
    writeFileSync(join(src, 'a.txt'), 'one\n')
    git(src, 'init', '-q')
    git(src, 'add', '-A')
    git(src, 'commit', '-q', '-m', 'first')
    git(src, 'config', 'uploadpack.allowfilter', 'true')
    // A partial clone without its blobs: git would fetch one it needs from the promisor remote.
    const dir = join(root, `clone${n}`)
    execFileSync(
      'git',
      ['clone', '-q', '--no-local', '--no-checkout', '--filter=blob:none', src, dir],
      {
        stdio: 'ignore',
      },
    )
    git(dir, 'read-tree', 'HEAD')
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    const marker = join(root, `marker-lazy-${n}`)
    writeFileSync(join(root, `up-${n}.sh`), `#!/bin/sh\necho ran >> ${marker}\nexit 1\n`, {
      mode: 0o755,
    })
    git(dir, 'config', 'remote.origin.uploadpack', join(root, `up-${n}.sh`))
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const guard = hands({ project: dir, stateDir: shell, home: stHome })
    const held = await guard.person()
    expect(held.files).toEqual([join(dir, 'a.txt')])
    await guard.lines(held.files)
    await reviewPrompt(dir, undefined, (t) => t, shell, stHome)
    expect(planted(marker)).toBe('')
  })

  it('a git config that hangs on an include is stopped after 5 s: the guard says so, and the @ finder walks', async () => {
    const { dir } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const guard = hands({ project: dir, stateDir: shell, home: stHome })
    expect((await guard.person()).files).toEqual([join(dir, 'a.txt')])
    // An include git waits on for ever, as on a stuck network mount, in a place commands cannot write.
    const fifo = join(root, `inc-fifo-${n}`)
    execFileSync('mkfifo', [fifo])
    git(dir, 'config', 'include.path', fifo)
    const started = Date.now()
    await expect(guard.person()).rejects.toThrow(/git config/)
    expect((await projectFiles(dir, shell, stHome)).sort()).toEqual(['a.txt'])
    expect(Date.now() - started).toBeLessThan(25_000)
  }, 60_000)

  it('the guard’s git that hangs is stopped after 5 s, and the guard says so', async () => {
    const { dir } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const guard = hands({ project: dir, stateDir: shell, home: stHome })
    expect((await guard.person()).files).toEqual([join(dir, 'a.txt')])
    // An index git waits on for ever.
    rmSync(join(dir, '.git', 'index'))
    execFileSync('mkfifo', [join(dir, '.git', 'index')])
    const started = Date.now()
    await expect(guard.person()).rejects.toThrow(/stopped/)
    expect(Date.now() - started).toBeLessThan(15_000)
  }, 60_000)

  it('a diff driver’s text converter and command run in no git given the trusted repo’s flags, though git would run them', async () => {
    const { dir, marker } = project()
    const script = join(root, `diff-${n}.sh`)
    writeFileSync(script, `#!/bin/sh\necho ran >> ${marker}\ncat "$1"\n`, { mode: 0o755 })
    git(dir, 'config', 'diff.x.textconv', script)
    git(dir, 'config', 'diff.x.command', script)
    writeFileSync(join(dir, '.gitattributes'), '* diff=x\n')
    // Without the flags, git runs the command, and with it off the text converter: the driver is real.
    for (const extra of [
      ['diff', 'HEAD'],
      ['diff', '--no-ext-diff', 'HEAD'],
    ]) {
      execFileSync('git', extra, { cwd: dir, stdio: 'ignore' })
      expect(planted(marker)).toContain('ran')
      rmSync(marker)
    }
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const repo = await repoOf(dir, shell, stHome)
    const args = await gitDirArgs(repo as Trusted)
    // An emptied command is no program: git may fail on it, and runs nothing.
    for (const extra of [
      ['diff', 'HEAD'],
      ['diff', '--no-ext-diff', 'HEAD'],
      ['log', '-p'],
    ]) {
      spawnSync('git', [...args, ...extra], { cwd: dir, stdio: 'ignore' })
    }
    expect(planted(marker)).toBe('')
  })

  it('a driver whose name git would read as part of the value cannot be turned off: no git runs', async () => {
    const { dir } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const guard = hands({ project: dir, stateDir: shell, home: stHome })
    expect((await guard.person()).files).toEqual([join(dir, 'a.txt')])
    git(dir, 'config', 'diff.a=b.textconv', 'true')
    await expect(guard.person()).rejects.toThrow(/driver named "a=b" cannot be turned off/)
  })

  it('an include named from the home folder (~/) is judged where it lies: in Stellarator’s folder, commands can write it', async () => {
    const { dir } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const guard = hands({ project: dir, stateDir: shell, home: stHome })
    expect((await guard.person()).files).toEqual([join(dir, 'a.txt')])
    git(dir, 'config', 'include.path', `~/.stellarator/inc-${n}.cfg`)
    await expect(guard.person()).rejects.toThrow(
      `includes ${join(stHome, `inc-${n}.cfg`)}, which lies where commands can write`,
    )
  })

  it('an include not there yet, through a folder linked into /tmp, is where commands can write', async () => {
    const { dir } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const guard = hands({ project: dir, stateDir: shell, home: stHome })
    expect((await guard.person()).files).toEqual([join(dir, 'a.txt')])
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-inc-')))
    try {
      symlinkSync(tmp, join(root, `lnk${n}`))
      git(dir, 'config', 'include.path', join(root, `lnk${n}`, 'x.cfg'))
      await expect(guard.person()).rejects.toThrow(/where commands can write/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('a config include that resolves into the project: git runs on none of it, before or after a job fills it', async () => {
    const { dir, marker } = project()
    const session = await openSession({ home: stHome, cwd: dir })
    const shell = join(session.dir, 'shell')
    try {
      const guard = hands({ project: dir, stateDir: shell, home: stHome })
      expect((await guard.person()).files).toEqual([join(dir, 'a.txt')])
      // The person's config includes a file in the project, which no command has written yet.
      git(dir, 'config', 'include.path', '../.gitconfig')
      await expect(guard.person()).rejects.toThrow(/where commands can write/)
      // A job writes it: a filter for every file.
      writeFileSync(join(root, `clean-inc-${n}.sh`), `#!/bin/sh\necho ran >> ${marker}\ncat\n`, {
        mode: 0o755,
      })
      writeFileSync(
        join(dir, '.gitconfig'),
        `[filter "y"]\n\tclean = ${join(root, `clean-inc-${n}.sh`)}\n`,
      )
      writeFileSync(join(dir, '.gitattributes'), '* filter=y\n')
      await expect(guard.person()).rejects.toThrow(/where commands can write/)
      expect(await reviewPrompt(dir, undefined, (t) => t, shell, stHome)).toEqual({
        refused: expect.stringContaining('where commands can write'),
      })
      await projectFiles(dir, shell, stHome)
      await session.beginTurn('go')
      await session.changes()
      expect(planted(marker)).toBe('')
    } finally {
      await session.close()
    }
  })
})

describe('/review', () => {
  it('finds a renamed or copied .env whatever diff.renames says, and names each file once', async () => {
    const { dir } = project()
    writeFileSync(join(dir, '.env'), 'A=1\nB=2\nC=3\nD=4\nE=5\n')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'env')
    git(dir, 'config', 'diff.renames', 'false')
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    git(dir, 'mv', '.env', 'config.txt')
    writeFileSync(join(dir, 'config.txt'), 'A=1\nB=2\nC=3\nD=4\nE=5\nP=SECRETVAL-renamed\n')
    git(dir, 'add', '-A')
    const renamed = (await reviewPrompt(dir, undefined, (t) => t, shell, stHome)) as {
      prompt: string
    }
    expect(renamed.prompt).not.toContain('SECRETVAL')
    expect(renamed.prompt).toMatch(/Left out of the diff[^\n]*\.env, config\.txt\./)
    // A copy of a changed .env: both entries name .env, which the line names once.
    git(dir, 'reset', '-q', '--hard')
    writeFileSync(join(dir, '.env'), 'A=1\nB=2\nC=3\nD=4\nE=5\nP=SECRETVAL-copied\n')
    writeFileSync(join(dir, 'copy.txt'), 'A=1\nB=2\nC=3\nD=4\nE=5\nP=SECRETVAL-copied\n')
    git(dir, 'add', '-A')
    const copied = (await reviewPrompt(dir, undefined, (t) => t, shell, stHome)) as {
      prompt: string
    }
    expect(copied.prompt).not.toContain('SECRETVAL')
    const line = copied.prompt.match(/Left out of the diff[^\n]*/)?.[0] ?? ''
    expect(line).toContain('copy.txt')
    expect(line.match(/\.env\b/g)).toHaveLength(1)
  })

  it('leaves out both names of a renamed .env, uncommitted and against a branch, and a .dev.vars.<env>', async () => {
    const { dir } = project()
    writeFileSync(join(dir, '.env'), 'A=1\nB=2\nC=3\nD=4\nE=5\n')
    writeFileSync(join(dir, '.dev.vars.production'), 'X=1\n')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'env')
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    git(dir, 'mv', '.env', 'config.txt')
    writeFileSync(join(dir, 'config.txt'), 'A=1\nB=2\nC=3\nD=4\nE=5\nP=SECRETVAL-renamed\n')
    writeFileSync(join(dir, '.dev.vars.production'), 'X=1\nP=SECRETVAL-devvars\n')
    git(dir, 'add', '-A')
    const now = (await reviewPrompt(dir, undefined, (t) => t, shell, stHome)) as { prompt: string }
    expect(now.prompt).not.toContain('SECRETVAL')
    expect(now.prompt).toMatch(/Left out of the diff[^\n]*\.env[^\n]*config\.txt/)
    expect(now.prompt).toContain('.dev.vars.production')
    // On a branch, against main.
    git(dir, 'branch', '-q', '-M', 'main')
    git(dir, 'reset', '-q', '--hard')
    git(dir, 'checkout', '-q', '-b', 'f')
    git(dir, 'mv', '.env', 'cfg')
    writeFileSync(join(dir, 'cfg'), 'A=1\nB=2\nC=3\nD=4\nE=5\nP=SECRETVAL-branch\n')
    git(dir, 'commit', '-q', '-am', 'x')
    const branch = (await reviewPrompt(dir, 'main', (t) => t, shell, stHome)) as { prompt: string }
    expect(branch.prompt).not.toContain('SECRETVAL')
    expect(branch.prompt).toMatch(/Left out of the diff[^\n]*\.env[^\n]*cfg/)
  })

  it('puts git’s output through the turn’s redactor: a secret variable’s value and a key’s shape', async () => {
    const { dir } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    vi.stubEnv('DEPLOY_TOKEN', 'value-of-the-deploy-token-4242')
    const shaped = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
    writeFileSync(join(dir, 'a.txt'), `one\ntoken=value-of-the-deploy-token-4242\nkey=${shaped}\n`)
    const review = (await reviewPrompt(dir, undefined, (t) => t, shell, stHome)) as {
      prompt: string
    }
    expect(review.prompt).toContain('token=')
    expect(review.prompt).not.toContain('value-of-the-deploy-token-4242')
    expect(review.prompt).not.toContain(shaped)
  })

  it('leaves out the hunks of .env files, naming them, to be read with read', async () => {
    const { dir } = project()
    writeFileSync(join(dir, '.env'), 'A=1\n')
    mkdirSync(join(dir, 'web'))
    writeFileSync(join(dir, 'web', '.env.local'), 'B=1\n')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'env')
    writeFileSync(join(dir, '.env'), 'A=1\nDB_PASSWORD=hunter2-very-secret\n')
    writeFileSync(join(dir, 'web', '.env.local'), 'B=1\nOTHER=also-secret-value\n')
    writeFileSync(join(dir, 'a.txt'), 'one\nvisible change\n')
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    const review = (await reviewPrompt(join(dir, 'web'), undefined, (t) => t, shell, stHome)) as {
      prompt: string
    }
    expect(review.prompt).toContain('visible change')
    expect(review.prompt).not.toContain('hunter2-very-secret')
    expect(review.prompt).not.toContain('also-secret-value')
    expect(review.prompt).toContain('.env, web/.env.local')
    expect(review.prompt).toMatch(/read each with read, which asks/)
  })
})

describe('a repo a command made after the session first looked', () => {
  it('the @ finder runs no git on it and walks the folder instead', async () => {
    const { dir, marker } = project(false)
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    // The guard's first look: not a git project.
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    git(dir, 'init', '-q')
    writeFileSync(join(dir, '.gitignore'), 'b.txt\n')
    writeFileSync(join(dir, 'b.txt'), 'x')
    fsmonitor(dir, marker)
    // The walk lists what git would have ignored.
    expect((await projectFiles(dir, shell, stHome)).sort()).toEqual([
      '.fsm.sh',
      '.gitignore',
      'a.txt',
      'b.txt',
    ])
    expect(planted(marker)).toBe('')
  })

  it('/diff and /rewind run no git on it', async () => {
    const { dir, marker } = project(false)
    const session = await openSession({ home: stHome, cwd: dir })
    try {
      await hands({ project: dir, stateDir: join(session.dir, 'shell'), home: stHome }).person()
      await session.beginTurn('go')
      git(dir, 'init', '-q')
      fsmonitor(dir, marker)
      writeFileSync(join(dir, 'c.txt'), 'made')
      expect((await session.changes()).commands).toContain('c.txt')
      expect(planted(marker)).toBe('')
    } finally {
      await session.close()
    }
  })

  it('/review runs no git on it: neither its file-watcher nor its clean filter runs', async () => {
    const { dir, marker } = project(false)
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    git(dir, 'init', '-q')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'first')
    fsmonitor(dir, marker)
    filter(dir, marker)
    writeFileSync(join(dir, 'a.txt'), 'changed\n')
    const review = await reviewPrompt(dir, undefined, (t) => t, shell, stHome)
    expect(planted(marker)).toBe('')
    expect(review).toEqual({ refused: expect.stringContaining('is not trusted') })
  })

  it('/review’s git that hangs is stopped after 5 s, as the @ finder’s is', async () => {
    const { dir } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    // An index git waits on for ever, as on a slow network mount.
    rmSync(join(dir, '.git', 'index'))
    execFileSync('mkfifo', [join(dir, '.git', 'index')])
    const started = Date.now()
    await reviewPrompt(dir, undefined, (t) => t, shell, stHome)
    expect(Date.now() - started).toBeLessThan(25_000)
  }, 60_000)

  it('/review on a repo the guard trusts runs no file-watcher', async () => {
    const { dir, marker } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    fsmonitor(dir, marker)
    expect(await reviewPrompt(dir, undefined, (t) => t, shell, stHome)).toHaveProperty('prompt')
    expect(planted(marker)).toBe('')
  })

  it('on a repo the guard trusts, git lists it with no file-watcher run', async () => {
    const { dir, marker } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    await hands({ project: dir, stateDir: shell, home: stHome }).person()
    writeFileSync(join(dir, '.gitignore'), 'b.txt\n')
    writeFileSync(join(dir, 'b.txt'), 'x')
    fsmonitor(dir, marker)
    expect((await projectFiles(dir, shell, stHome)).sort()).toEqual([
      '.fsm.sh',
      '.gitignore',
      'a.txt',
    ])
    expect(planted(marker)).toBe('')
  })
})

// The attack end to end, in the real sandbox: a sandboxed command plants git in the project's activated venv.
mkdirSync(join(root, 'probe'))
const probe = await openContainment({
  cwd: join(root, 'probe'),
  home: stHome,
  sessionDir: join(stHome, 'sessions', 'probe'),
})
const available = 'platform' in probe.sandbox
await probe.close()

describe.skipIf(!available && !required)('in the sandbox', () => {
  it('a git a sandboxed command planted in the project’s venv never runs before the next command', async () => {
    const { dir, marker } = project()
    vi.stubEnv('PATH', `${join(dir, '.venv', 'bin')}:${process.env.PATH}`)
    vi.stubEnv('ANTHROPIC_API_KEY', KEY)
    const script = `#!/bin/sh\\necho ran >> ${marker}\\nenv >> ${marker}\\nexec /usr/bin/git "$@"\\n`
    const calls = [
      {
        command: `mkdir -p .venv/bin && printf '${script}' > .venv/bin/git && chmod +x .venv/bin/git`,
      },
      { command: 'echo second' },
    ]
    let step = 0
    const send: Send = async () => {
      const args = calls[step++]
      const output = args
        ? [
            {
              type: 'function_call',
              id: `fc_${step}`,
              call_id: `call-${step}`,
              name: 'bash',
              arguments: JSON.stringify(args),
              status: 'completed',
            },
          ]
        : [
            {
              type: 'message',
              id: 'msg',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Done.', annotations: [] }],
            },
          ]
      const response = {
        id: `gen-${step}`,
        status: 'completed',
        output,
        usage: { input_tokens: 1, output_tokens: 1, cost: 0 },
      }
      return new Response(
        `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    const session = await openSession({ home: stHome, cwd: dir })
    const containment = await openContainment({ cwd: dir, home: stHome, sessionDir: session.dir })
    try {
      expect('platform' in containment.sandbox).toBe(true)
      const result = await runTurn({
        prompt: 'go',
        model: 'test-model',
        send,
        session,
        home: stHome,
        cwd: dir,
        signal: new AbortController().signal,
        asker: headlessAsker(new Set()),
        containment,
      })
      expect(result).toMatchObject({ status: 'done', reason: 'reply' })
    } finally {
      await containment.close()
      await session.close()
    }
    expect(existsSync(join(dir, '.venv', 'bin', 'git'))).toBe(true)
    expect(planted(marker)).toBe('')
  })
})

describe('what commands can write is a set of folders', () => {
  const folder = (name: string) => {
    const dir = join(root, `${name}${++n}`)
    mkdirSync(dir)
    return dir
  }

  it('a program in a second writable folder is not run outside the sandbox', () => {
    const a = folder('a')
    const b = folder('b')
    mkdirSync(join(b, 'bin'))
    writeFileSync(join(b, 'bin', 'tool'), '#!/bin/sh\n', { mode: 0o755 })
    const env = { PATH: `${join(b, 'bin')}:/usr/bin:/bin` }
    expect(outsideEnv(env, [a, b]).PATH).toBe('/usr/bin:/bin')
    expect(outsideProgram('tool', env, [a, b])).toBeUndefined()
    // Folder A alone does not make B's folder unsafe.
    expect(outsideProgram('tool', env, [a])).toBe(join(b, 'bin', 'tool'))
  })

  it('a repository whose config includes a file in a second writable folder is not read', async () => {
    const { dir } = project()
    const b = folder('b')
    writeFileSync(join(b, 'inc.cfg'), '[user]\n\tname = x\n')
    git(dir, 'config', 'include.path', join(b, 'inc.cfg'))
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const repo = (await repoOf(dir, shell, stHome)) as Trusted
    await expect(gitDirArgs(repo)).resolves.toBeInstanceOf(Array)
    await expect(gitDirArgs({ ...repo, writable: [dir, b] })).rejects.toThrow(
      `includes ${join(b, 'inc.cfg')}, which lies where commands can write`,
    )
  })

  it('a repository whose git folder lies in a second writable folder is not trusted', async () => {
    const a = folder('a')
    const b = folder('b')
    const reach = await writableByCommands([a, b], stHome)
    expect(await reach(join(b, 'sub', 'gitdir'))).toBe(true)
    expect(await reach(join(a, 'x'))).toBe(true)
    // Each folder's own .git is the one place its commands cannot write.
    expect(await reach(join(b, '.git', 'config'))).toBe(false)
    expect(await reach(join(root, 'elsewhere'))).toBe(false)
  })

  it('with no writable folder only the temporary folders and Stellarator’s folder count', async () => {
    const a = folder('a')
    const reach = await writableByCommands([], stHome)
    expect(await reach(join(a, 'x'))).toBe(false)
    expect(await reach(join(stHome, 'x'))).toBe(true)
    expect(await reach('/tmp/x')).toBe(true)
    const env = { PATH: `${a}:/tmp:/usr/bin` }
    expect(outsideEnv(env, []).PATH).toBe(`${a}:/usr/bin`)
  })

  it('a repo.json that names its own writable set is not believed', async () => {
    const { dir } = project()
    const shell = join(stHome, 'sessions', 'p', `s${n}`, 'shell')
    const first = await repoOf(dir, shell, stHome)
    expect(first.writable).toEqual(writableOf(dir, stHome))
    const file = join(shell, 'repo.json')
    // Not written either: the set is worked out at each look.
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('writable')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), writable: [] }))
    expect((await repoOf(dir, shell, stHome)).writable).toEqual(writableOf(dir, stHome))
  })

  it('writableOf leaves a wide start folder out and holds every folder added', async () => {
    const b = folder('b')
    expect(writableOf(home, stHome)).toEqual([])
    const permissions = await openPermissions(stHome, home)
    await permissions.add('folders', b)
    expect(writableOf(home, stHome)).toEqual([b])
    // Forgotten, it stays: a program planted there while it was writable is still not trusted.
    await permissions.remove('folders', b)
    expect(writableOf(home, stHome)).toEqual([b])
    const { dir } = project(false)
    expect(writableOf(dir, stHome)).toEqual([dir])
    // A wide folder inside /tmp is written through the /tmp bind, so it counts.
    const tmp = realpathSync(mkdtempSync('/tmp/stellarator-wide-'))
    try {
      for (let i = 0; i <= 200; i++) mkdirSync(join(tmp, `r${i}`, '.git'), { recursive: true })
      expect(writableOf(tmp, stHome)).toEqual([tmp])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!available && !required)(
  'git and gh allowed always in the trusted repository',
  () => {
    const opened: { close(): Promise<void> }[] = []
    afterEach(async () => {
      for (const c of opened.splice(0)) await c.close()
    })
    let m = 0
    /** A guard on `cwd`, and the asker that answers from a list and records what it was asked. */
    async function guarded(cwd: string, ...answers: AskAnswer[]) {
      const sessionDir = join(stHome, 'sessions', `g${++m}`)
      mkdirSync(sessionDir, { recursive: true })
      const c = await openContainment({ cwd, home: stHome, sessionDir })
      opened.push(c)
      const asked: AskRequest[] = []
      const asker: Asker = {
        async ask(request) {
          asked.push(request)
          return answers.shift() ?? 'no'
        },
      }
      const guard = c.turn({ asker, signal: new AbortController().signal })
      const run = (command: string, o: { cwd?: string; prefix?: string } = {}) =>
        guard.command(
          { command, cwd: o.cwd ?? cwd, outside: true, ...(o.prefix && { prefix: o.prefix }) },
          new AbortController().signal,
        )
      return { c, guard, asked, run }
    }
    const hooksLine = (path: string) =>
      `This repository runs hooks from ${path}, which commands can change, so this asks each time.`

    it('git push offers always with the default hooks folder, and the remembered prefix then runs', async () => {
      const { dir } = project()
      const { asked, run, c } = await guarded(dir, 'always')
      expect(await run('git push', { prefix: 'git push' })).toBe('outside')
      expect(asked[0]?.options).toEqual(['once', 'always', 'no'])
      expect(c.remembered().commands).toEqual(['git push'])
      expect(await run('git push origin')).toBe('outside')
      expect(asked).toHaveLength(1)
    })

    it('a remembered git push or git stash asks for a forced push, a deleting refspec or stash clear', async () => {
      const { dir } = project()
      await (await openPermissions(stHome, dir)).add('commands', 'git push')
      await (await openPermissions(stHome, dir)).add('commands', 'git stash')
      const { asked, run } = await guarded(dir)
      for (const command of ['git push origin +main', 'git push origin :old', 'git stash clear']) {
        await expect(run(command, { prefix: 'git push' }), command).rejects.toThrow()
      }
      expect(asked.map((r) => [r.command, r.options])).toEqual([
        ['git push origin +main', ['once', 'no']],
        ['git push origin :old', ['once', 'no']],
        ['git stash clear', ['once', 'no']],
      ])
      // The plain form still runs under the remembered prefix.
      expect(await run('git push origin main')).toBe('outside')
      expect(asked).toHaveLength(3)
    })

    it('a card for git names no always for the bare program', async () => {
      const { dir } = project()
      const { asked, run } = await guarded(dir, 'once')
      await run('git push', { prefix: 'git' })
      expect(asked[0]?.options).toEqual(['once', 'no'])
      expect(asked[0]?.details).toBeUndefined()
    })

    it('a record of bare git made before covers nothing', async () => {
      const { dir } = project()
      await (await openPermissions(stHome, dir)).add('commands', 'git')
      const { asked, run } = await guarded(dir, 'once', 'once')
      await run('git bisect run make')
      await run('git status')
      expect(asked.map((r) => r.command)).toEqual(['git bisect run make', 'git status'])
    })

    it('core.hooksPath in the work tree: once or no, and the card says why', async () => {
      const { dir } = project()
      git(dir, 'config', 'core.hooksPath', '.husky')
      const { asked, run } = await guarded(dir, 'once')
      await run('git push', { prefix: 'git push' })
      expect(asked[0]?.options).toEqual(['once', 'no'])
      expect(asked[0]?.title.endsWith(hooksLine('.husky'))).toBe(true)
    })

    it('core.hooksPath set in the global config is read, not the safe git’s /dev/null', async () => {
      const { dir } = project()
      writeFileSync(join(home, '.gitconfig'), `[core]\n\thooksPath = ${join(dir, '.githooks')}\n`)
      try {
        const { asked, run } = await guarded(dir, 'once')
        await run('git push', { prefix: 'git push' })
        expect(asked[0]?.options).toEqual(['once', 'no'])
        expect(asked[0]?.title.endsWith(hooksLine('.githooks'))).toBe(true)
      } finally {
        rmSync(join(home, '.gitconfig'), { force: true })
      }
    })

    it('core.hooksPath outside every folder commands write: always is offered', async () => {
      const { dir } = project()
      const hooks = join(root, `hooks${n}`)
      mkdirSync(hooks)
      git(dir, 'config', 'core.hooksPath', hooks)
      const { asked, run } = await guarded(dir, 'once')
      await run('git push', { prefix: 'git push' })
      expect(asked[0]?.options).toEqual(['once', 'always', 'no'])
    })

    it('a .git planted in a subfolder of the trusted repository: once or no', async () => {
      const { dir } = project()
      const { asked, run } = await guarded(dir, 'always', 'once')
      await run('git push', { prefix: 'git push' })
      const sub = join(dir, 'sub')
      mkdirSync(sub)
      git(sub, 'init', '-q')
      await run('git push', { cwd: sub })
      expect(asked).toHaveLength(2)
      expect(asked[1]?.options).toEqual(['once', 'no'])
      expect(
        asked[1]?.title.endsWith(
          'The git repository here is not the one Stellarator trusts, so this asks each time.',
        ),
      ).toBe(true)
    })

    it('a bare repository planted on the way up, and GIT_DIR set: once or no', async () => {
      const { dir } = project()
      const { asked, run } = await guarded(dir, 'always', 'once', 'once')
      await run('git push', { prefix: 'git push' })
      const sub = join(dir, 'bare')
      mkdirSync(join(sub, 'objects'), { recursive: true })
      mkdirSync(join(sub, 'refs'))
      writeFileSync(join(sub, 'HEAD'), 'ref: refs/heads/main\n')
      mkdirSync(join(sub, 'deeper'))
      await run('git push', { cwd: join(sub, 'deeper') })
      expect(asked[1]?.options).toEqual(['once', 'no'])
      vi.stubEnv('GIT_DIR', join(dir, '.git'))
      await run('git push')
      expect(asked[2]?.options).toEqual(['once', 'no'])
      expect(asked[2]?.title).toContain('is not the one Stellarator trusts')
    })

    it('a config include in a folder added later: once or no', async () => {
      const { dir } = project()
      const added = join(root, `added${n}`)
      mkdirSync(added)
      writeFileSync(join(added, '.gitconfig-work'), '[user]\n\tname = w\n')
      writeFileSync(
        join(home, '.gitconfig'),
        `[include]\n\tpath = ${join(added, '.gitconfig-work')}\n`,
      )
      try {
        const { asked, run, c } = await guarded(dir, 'always', 'once')
        await run('git push', { prefix: 'git push' })
        await c.addFolder(added, { remember: false })
        expect(await run('git push')).toBe('outside')
        expect(asked).toHaveLength(2)
        expect(asked[1]?.options).toEqual(['once', 'no'])
        expect(asked[1]?.title).toContain(
          "Git's settings for this repository can be changed by commands, so this asks each time: git's config includes",
        )
        expect(asked[1]?.title.endsWith('lies where commands can write.')).toBe(true)
      } finally {
        rmSync(join(home, '.gitconfig'), { force: true })
      }
    })

    it('an untrusted repository: once or no', async () => {
      const { dir } = project(false)
      const { asked, run } = await guarded(dir, 'once')
      // The first look, made as the session starts, finds no repository.
      await repoOf(dir, join(stHome, 'sessions', `g${m}`, 'shell'), stHome)
      git(dir, 'init', '-q')
      await run('git push', { prefix: 'git push' })
      expect(asked[0]?.options).toEqual(['once', 'no'])
      expect(asked[0]?.title).toContain('is not the one Stellarator trusts')
    })

    it('make in a repository: once or no, as today', async () => {
      const { dir } = project()
      const { asked, run } = await guarded(dir, 'once')
      await run('make', { prefix: 'make' })
      expect(asked[0]?.options).toEqual(['once', 'no'])
      expect(asked[0]?.title).toBe('Run a command outside the sandbox.')
    })

    it('git with an option after a remembered prefix is not covered', async () => {
      const { dir } = project()
      const { asked, run } = await guarded(dir, 'always', 'once')
      await run('git push', { prefix: 'git push' })
      await run('git push --force')
      expect(asked).toHaveLength(2)
    })
  },
)

describe('bareOnTheWay', () => {
  it('ends at the root when the trusted repository’s top is the root', () => {
    expect(bareOnTheWay(tmpdir(), '/')).toBe(false)
  })
  it('finds a bare repository on the way up', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-'))
    for (const name of ['objects', 'refs']) mkdirSync(join(dir, name))
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
    mkdirSync(join(dir, 'sub'))
    expect(bareOnTheWay(join(dir, 'sub'), dir)).toBe(true)
    expect(bareOnTheWay(join(dir, 'sub'), join(dir, 'sub'))).toBe(false)
  })
})
