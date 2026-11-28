import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  linkSync,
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hands, repoOf, trustedGit } from '../../src/safety/hands.js'
import { openSession } from '../../src/session/session.js'

// The repo the guard's git may run on is decided once per project, in <home>/permissions (out of commands'
// reach), not once per session: a .git a sandboxed command made, or put back in place of the one first seen, is
// never searched for or read by a later session (a new one, /clear, a resume) or by the same one. A sandboxed
// command is stood in for by running what it would run directly: the guard's own git runs out here either way.
let root: string
let home: string
let project: string
let marker: string
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const commit = (cwd: string) =>
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'c')

/** What a sandboxed command does to make git outside the sandbox run its program: a clean filter on every file. */
const plant = (dir: string) => {
  if (!existsSync(join(dir, '.git'))) git(dir, 'init', '-q')
  writeFileSync(join(dir, '.gitattributes'), '* filter=x\n')
  writeFileSync(join(dir, 'planted.txt'), 'clean\n')
  git(dir, 'add', '-A')
  commit(dir)
  // Last, so only a git run after this runs it: a status that sees planted.txt changed.
  git(dir, 'config', 'filter.x.clean', `sh -c 'touch ${marker}; cat'`)
  writeFileSync(join(dir, 'planted.txt'), 'dirty\n')
}

// Outside the temporary directory, which commands may write: a repo there is never read.
const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(base, 'stellarator-repo-trust-')))
  home = join(root, 'home')
  project = join(root, 'project')
  marker = join(root, 'marker')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'one\n')
})
/** A folder in the temporary folder, which every project's commands may write; gone after the test. */
const tmps: string[] = []
const inTmp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-repo-trust-tmp-')))
  tmps.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of [root, ...tmps.splice(0)]) rmSync(dir, { recursive: true, force: true })
})

const shellOf = async (o: { resume?: string } = {}) => {
  const session = await openSession({ home, cwd: project, ...o })
  return { session, shell: join(session.dir, 'shell') }
}
const guardOf = (shell: string) => hands({ project, stateDir: shell, home })

/** A job left running in the session whose shell folder is `shell`: a process group, and its pid file. */
const jobs: ChildProcess[] = []
const jobIn = (shell: string) => {
  const job = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
  jobs.push(job)
  mkdirSync(shell, { recursive: true })
  writeFileSync(join(shell, 'job-1.pid'), String(job.pid))
  return job
}
const end = async (job: ChildProcess) => {
  if (job.exitCode !== null || job.signalCode !== null) return
  job.kill('SIGKILL')
  await once(job, 'exit')
}
afterEach(async () => {
  for (const job of jobs.splice(0)) await end(job)
})

// A job that started before a .git was there has no read-only bind on it: while one runs, in any session of the
// project, the card that would let git run on that .git is not shown (safety-new-paths-1).
describe('a repo a command made, while a job that could still write it runs', () => {
  it('is not asked about, and an answer does not trust it, until the job has ended', async () => {
    const first = await shellOf()
    expect((await guardOf(first.shell).person()).off).toBe('not a git project')
    // The job makes the repo and runs on; /clear opens a new session of the project beside it.
    const job = jobIn(first.shell)
    git(project, 'init', '-q')
    const next = guardOf((await shellOf()).shell)
    const held = await next.person()
    expect(held).toMatchObject({ files: [], unasked: join(project, '.git') })
    expect(held.untrusted).toBeUndefined()
    expect(held.off).toMatch(/while a job still runs/)
    // An answer given all the same trusts nothing.
    await next.trust('always')
    expect((await next.person()).files).toEqual([])
    await end(job)
    const asked = await next.person()
    expect(asked.untrusted).toBe(join(project, '.git'))
    expect(asked.unasked).toBeUndefined()
    await next.trust('once')
    expect((await next.person()).files).toEqual([join(project, 'a.txt')])
  })

  it('a job that has ended does not count: its pid file names no live group', async () => {
    const first = await shellOf()
    await guardOf(first.shell).person()
    await end(jobIn(first.shell))
    git(project, 'init', '-q')
    expect((await guardOf((await shellOf()).shell).person()).untrusted).toBe(join(project, '.git'))
  })
})

describe('a repo a command made after the first look in the project', () => {
  for (const [how, next] of [
    ['a new session', async () => (await shellOf()).shell],
    // /clear opens a new session of the project, as `stellarator` does.
    ['/clear', async () => (await shellOf()).shell],
  ] as const) {
    it(`is not read by ${how}`, async () => {
      const first = await shellOf()
      expect((await guardOf(first.shell).person()).off).toBe('not a git project')
      plant(project)
      await first.session.close()
      const held = await guardOf(await next()).person()
      expect(existsSync(marker)).toBe(false)
      expect(held).toMatchObject({ files: [], untrusted: join(project, '.git') })
      expect(held.off).toMatch(/not trusted/)
    })
  }

  it('is not read by a resumed session that had not looked yet', async () => {
    const first = await shellOf()
    const quiet = await shellOf()
    await quiet.session.close()
    expect((await guardOf(first.shell).person()).off).toBe('not a git project')
    plant(project)
    const resumed = await shellOf({ resume: quiet.session.id })
    const held = await guardOf(resumed.shell).person()
    expect(existsSync(marker)).toBe(false)
    expect(held.untrusted).toBe(join(project, '.git'))
  })

  it('is read once the person trusts it, and always with "always"', async () => {
    const first = await shellOf()
    await guardOf(first.shell).person()
    plant(project)
    rmSync(join(project, '.gitattributes'))
    git(project, 'config', '--unset', 'filter.x.clean')
    const once = guardOf((await shellOf()).shell)
    expect((await once.person()).untrusted).toBeDefined()
    await once.trust('once')
    expect((await once.person()).files).toContain(join(project, 'planted.txt'))
    // Once is this session's: the next asks again.
    const next = guardOf((await shellOf()).shell)
    expect((await next.person()).untrusted).toBeDefined()
    await next.trust('always')
    const later = await guardOf((await shellOf()).shell).person()
    expect(later.untrusted).toBeUndefined()
    expect(later.files).toContain(join(project, 'planted.txt'))
  })

  it('an answer trusts only the .git its card was about: one swapped while the card showed is not trusted', async () => {
    const first = await shellOf()
    await guardOf(first.shell).person()
    git(project, 'init', '-q')
    const { shell } = await shellOf()
    const h = guardOf(shell)
    expect((await h.person()).untrusted).toBe(join(project, '.git'))
    // While the card shows, a command still running puts another .git in its place, with a clean filter.
    rmSync(join(project, '.git'), { recursive: true, force: true })
    plant(project)
    await h.trust('always')
    const held = await h.person()
    expect(existsSync(marker)).toBe(false)
    expect(held.untrusted).toBe(join(project, '.git'))
    expect((await guardOf((await shellOf()).shell).person()).untrusted).toBe(join(project, '.git'))
    expect(existsSync(marker)).toBe(false)
  })

  it('a no is kept for the session: it is not asked again', async () => {
    const first = await shellOf()
    await guardOf(first.shell).person()
    plant(project)
    const { shell } = await shellOf()
    const h = guardOf(shell)
    expect((await h.person()).untrusted).toBeDefined()
    await h.trust('no')
    const again = await guardOf(shell).person()
    expect(again.untrusted).toBeUndefined()
    expect(again.files).toEqual([])
    expect(existsSync(marker)).toBe(false)
  })
})

describe('the repo first seen', () => {
  beforeEach(() => {
    git(project, 'init', '-q')
    git(project, 'add', '-A')
    commit(project)
  })

  it('is read by a later session', async () => {
    await guardOf((await shellOf()).shell).person()
    writeFileSync(join(project, 'notes.txt'), 'mine\n')
    const held = await guardOf((await shellOf()).shell).person()
    expect(held.files).toEqual([join(project, 'notes.txt')])
  })

  it('deleted and planted again is not read, by the same session or a later one', async () => {
    const { shell } = await shellOf()
    await guardOf(shell).person()
    rmSync(join(project, '.git'), { recursive: true, force: true })
    plant(project)
    const same = await guardOf(shell).person()
    expect(existsSync(marker)).toBe(false)
    expect(same.files).toEqual([])
    expect(same.off).toMatch(/changed/)
    const later = await guardOf((await shellOf()).shell).person()
    expect(existsSync(marker)).toBe(false)
    expect(later.untrusted).toBe(join(project, '.git'))
  })

  it('a .git a command made in the project, below the trusted repo, is never searched for', async () => {
    const top = project
    const app = join(top, 'app')
    mkdirSync(app)
    writeFileSync(join(app, 'mine.txt'), 'committed\n')
    git(top, 'add', '-A')
    commit(top)
    writeFileSync(join(app, 'mine.txt'), 'the person’s work\n')
    const shell = join(root, 'app-session', 'shell')
    const h = () => hands({ project: app, stateDir: shell, home })
    expect((await h().person()).files).toEqual([join(app, 'mine.txt')])
    // The command makes app/.git, a repo of its own with a clean filter, in which mine.txt is clean.
    plant(app)
    const held = await h().person()
    expect(existsSync(marker)).toBe(false)
    // Still the trusted repo's view: the person's file stays held.
    expect(held.files).toContain(join(app, 'mine.txt'))
    // So does a new session's.
    const fresh = await hands({
      project: app,
      stateDir: join(root, 'app-2', 'shell'),
      home,
    }).person()
    expect(existsSync(marker)).toBe(false)
    expect(fresh.files).toContain(join(app, 'mine.txt'))
  })

  it('swapped for a link to another repo is no longer the repo trusted, in the same session or a later one', async () => {
    const { shell } = await shellOf()
    writeFileSync(join(project, 'notes.txt'), 'mine\n')
    expect((await guardOf(shell).person()).files).toEqual([join(project, 'notes.txt')])
    // Between two looks the folder is moved away and a link put in its place.
    const other = join(root, 'other')
    mkdirSync(other)
    plant(other)
    renameSync(join(project, '.git'), join(root, 'moved.git'))
    symlinkSync(join(other, '.git'), join(project, '.git'))
    const swapped = await guardOf(shell).person()
    expect(existsSync(marker)).toBe(false)
    // What was held a moment ago stays held, and the entry there now is asked about.
    expect(swapped.files).toEqual([join(project, 'notes.txt')])
    expect(swapped.off).toMatch(/changed/)
    expect(swapped.untrusted).toBe(join(project, '.git'))
    const later = await guardOf((await shellOf()).shell).person()
    expect(existsSync(marker)).toBe(false)
    expect(later.untrusted).toBe(join(project, '.git'))
    // The link's target replaced, the link itself untouched: not the entry an answer trusted either.
    const asked = guardOf((await shellOf()).shell)
    expect((await asked.person()).untrusted).toBe(join(project, '.git'))
    rmSync(other, { recursive: true, force: true })
    mkdirSync(other)
    plant(other)
    await asked.trust('once')
    expect((await asked.person()).untrusted).toBe(join(project, '.git'))
    expect(existsSync(marker)).toBe(false)
  })

  it('the person’s own .git that is a link, out of commands’ reach, is read: the folder the link lies in is the work tree', async () => {
    renameSync(join(project, '.git'), join(root, 'kept.git'))
    symlinkSync(join(root, 'kept.git'), join(project, '.git'))
    const { shell } = await shellOf()
    await guardOf(shell).person()
    writeFileSync(join(project, 'a.txt'), 'mine\n')
    const mine = [join(project, 'a.txt')]
    expect((await guardOf(shell).person()).files).toEqual(mine)
    // What is trusted, and what git is given, is the entry the link led to at the first look: commands can
    // replace the link itself, which no sandbox can hold in place.
    const kept = join(root, 'kept.git')
    const link = join(project, '.git')
    expect(await repoOf(project, shell, home)).toMatchObject({
      top: project,
      git: { path: kept, at: link },
    })
    expect((await trustedGit(project, shell, home)) as { dirArgs: string[] }).toMatchObject({
      dirArgs: expect.arrayContaining([`--git-dir=${kept}`, `--work-tree=${project}`]),
    })
    // The link moved away: the hold stays, in this session and the next.
    renameSync(link, join(project, '.k'))
    expect((await guardOf(shell).person()).files).toEqual(mine)
    expect((await guardOf((await shellOf()).shell).person()).files).toEqual(mine)
    renameSync(join(project, '.k'), link)
    // Kept by a hard link of it, swapped for a link to a repo a command made, then put back: the repo read is
    // the trusted one throughout, and the command's own never. (macOS's link(2) follows a link, and a folder
    // takes no hard link: there the link is made again.)
    const again = (from: string, to: string) =>
      process.platform === 'darwin' ? symlinkSync(readlinkSync(from), to) : linkSync(from, to)
    again(link, join(project, '.k'))
    const evil = join(project, 'evil')
    mkdirSync(evil)
    plant(evil)
    symlinkSync(join(evil, '.git'), join(project, '.n'))
    renameSync(join(project, '.n'), link)
    const during = await guardOf(shell).person()
    expect(during.files).toEqual(expect.arrayContaining(mine))
    expect(during.untrusted).toBeUndefined()
    again(join(project, '.k'), join(project, '.o'))
    renameSync(join(project, '.o'), link)
    expect((await guardOf(shell).person()).files).toEqual(expect.arrayContaining(mine))
    expect(existsSync(marker)).toBe(false)
    // One that leads into the temporary folder is not: any project's command can write there.
    const shared = inTmp()
    plant(shared)
    const other = join(root, 'other-project')
    mkdirSync(other)
    writeFileSync(join(other, 'a.txt'), 'mine\n')
    symlinkSync(join(shared, '.git'), join(other, '.git'))
    const held = await hands({
      project: other,
      stateDir: join(root, 'other-session', 'shell'),
      home,
    }).person()
    expect(existsSync(marker)).toBe(false)
    expect(held.files).toEqual([])
    expect(held.off).toMatch(/lies where commands can write/)
  })

  it('gone or replaced between two looks, takes no file out of the hold: what was held stays held until the person answers', async () => {
    const { shell } = await shellOf()
    writeFileSync(join(project, 'notes.txt'), 'mine\n')
    const mine = [join(project, 'notes.txt')]
    expect((await guardOf(shell).person()).files).toEqual(mine)
    // Moved away (by the person, or a command they let run outside the sandbox).
    renameSync(join(project, '.git'), join(root, 'moved.git'))
    const gone = await guardOf(shell).person()
    expect(gone).toMatchObject({ files: mine, off: expect.stringMatching(/changed/) })
    expect(gone.untrusted).toBeUndefined()
    // Another put in its place: asked about, and a no keeps the files held.
    plant(project)
    const replaced = guardOf(shell)
    expect(await replaced.person()).toMatchObject({ files: mine, untrusted: join(project, '.git') })
    await replaced.trust('no')
    const refused = await replaced.person()
    expect(refused.files).toEqual(mine)
    expect(refused.untrusted).toBeUndefined()
    expect(existsSync(marker)).toBe(false)
  })

  it('a project reached through a linked folder is judged where it really lies', async () => {
    // The folder the person starts in is a link into the temporary folder, where a planted repo waits.
    const real = inTmp()
    plant(real)
    symlinkSync(real, join(root, 'via'))
    const held = await hands({
      project: join(root, 'via'),
      stateDir: join(root, 'via-session', 'shell'),
      home,
    }).person()
    expect(existsSync(marker)).toBe(false)
    expect(held.files).toEqual([])
    expect(held.off).toMatch(/lies where commands can write/)
  })

  it('a .git file whose pointer is rewritten in place is no longer the repo trusted', async () => {
    rmSync(join(project, '.git'), { recursive: true, force: true })
    const real = join(root, 'real.git')
    git(project, 'init', '-q', `--separate-git-dir=${real}`)
    git(project, 'add', '-A')
    commit(project)
    const { shell } = await shellOf()
    await guardOf(shell).person()
    writeFileSync(join(project, 'a.txt'), 'mine\n')
    expect((await guardOf(shell).person()).files).toEqual([join(project, 'a.txt')])
    // Another repo, with a clean filter; the .git file is rewritten in place to point at it (same inode).
    const other = join(root, 'other')
    mkdirSync(other)
    plant(other)
    writeFileSync(join(project, '.git'), `gitdir: ${join(other, '.git')}\n`)
    const held = await guardOf(shell).person()
    expect(existsSync(marker)).toBe(false)
    // No git runs on it; the file held at the last look stays held, and the entry is asked about.
    expect(held.files).toEqual([join(project, 'a.txt')])
    expect(held.off).toMatch(/changed/)
    expect(held.untrusted).toBe(join(project, '.git'))
  })

  it('repoOf gives the trusted repo’s git dir, which every git Stellarator runs is given', async () => {
    const { shell } = await shellOf()
    const repo = await repoOf(project, shell, home)
    expect(repo).toMatchObject({ top: project, git: { path: join(project, '.git') } })
    expect(JSON.parse(readFileSync(join(shell, 'repo.json'), 'utf8')).git.path).toBe(
      join(project, '.git'),
    )
  })
})

// A subfolder is a project of its own, with no record yet: its first look must not trust a .git that a session
// of a folder above could have made (safety-attacks-1).
describe('a .git below a folder Stellarator has run in', () => {
  const sub = () => join(project, 'sub')
  /** A session started in `dir`, by its guard. */
  const guardIn = (dir: string, name: string) =>
    hands({ project: dir, stateDir: join(root, name, 'shell'), home })

  it('made in a subfolder by a command of the repo’s session, is not trusted by the first session started there', async () => {
    mkdirSync(sub())
    writeFileSync(join(sub(), 'notes.txt'), 'committed\n')
    git(project, 'init', '-q')
    git(project, 'add', '-A')
    commit(project)
    writeFileSync(join(sub(), 'notes.txt'), 'the person’s work\n')
    // The session at the repo's top holds the file, and its command plants sub/.git, where notes.txt is clean.
    expect((await guardOf((await shellOf()).shell).person()).files).toEqual([
      join(sub(), 'notes.txt'),
    ])
    plant(sub())
    const first = guardIn(sub(), 'sub-1')
    const held = await first.person()
    expect(existsSync(marker)).toBe(false)
    // Asked about, and meanwhile the person's file is held by the repo the folder above trusts.
    expect(held.untrusted).toBe(join(sub(), '.git'))
    expect(held.files).toContain(join(sub(), 'notes.txt'))
    // A no (what a run with -p answers) keeps it held, and is not asked again.
    await first.trust('no')
    const refused = await first.person()
    expect(refused.files).toContain(join(sub(), 'notes.txt'))
    expect(refused.untrusted).toBeUndefined()
    // Nor is it trusted by the next session there: only the person's "always" records it.
    const next = await guardIn(sub(), 'sub-2').person()
    expect(next.untrusted).toBe(join(sub(), '.git'))
    expect(next.files).toContain(join(sub(), 'notes.txt'))
    expect(existsSync(marker)).toBe(false)
    // The interface's git (/review, the @ finder) runs on neither repo while it is not trusted.
    await expect(trustedGit(sub(), join(root, 'sub-2', 'shell'), home)).resolves.toEqual({
      off: expect.stringContaining('is not trusted'),
    })
  })

  it('made at the top of a project that was not a repo, is not trusted by the first session in a subfolder', async () => {
    mkdirSync(sub())
    expect((await guardOf((await shellOf()).shell).person()).off).toBe('not a git project')
    plant(project)
    const held = await guardIn(sub(), 'sub-1').person()
    expect(existsSync(marker)).toBe(false)
    expect(held).toMatchObject({ files: [], untrusted: join(project, '.git') })
  })

  it('the repo the folder above trusts is trusted in a subfolder at its first look', async () => {
    mkdirSync(sub())
    writeFileSync(join(sub(), 'notes.txt'), 'committed\n')
    git(project, 'init', '-q')
    git(project, 'add', '-A')
    commit(project)
    await guardOf((await shellOf()).shell).person()
    writeFileSync(join(sub(), 'notes.txt'), 'the person’s work\n')
    const held = await guardIn(sub(), 'sub-1').person()
    expect(held.untrusted).toBeUndefined()
    expect(held.files).toEqual([join(sub(), 'notes.txt')])
  })

  it('a nested repo the person trusted "always" is trusted in its own subfolders, whatever the folders above recorded', async () => {
    // The top was not a repo at its first look; the person's nested repo asks once, there.
    mkdirSync(join(sub(), 'deep'), { recursive: true })
    await guardOf((await shellOf()).shell).person()
    writeFileSync(join(sub(), 'deep', 'notes.txt'), 'committed\n')
    git(sub(), 'init', '-q')
    git(sub(), 'add', '-A')
    commit(sub())
    const nested = guardIn(sub(), 'sub-1')
    expect((await nested.person()).untrusted).toBe(join(sub(), '.git'))
    await nested.trust('always')
    writeFileSync(join(sub(), 'deep', 'notes.txt'), 'the person’s work\n')
    const held = await guardIn(join(sub(), 'deep'), 'deep-1').person()
    expect(held.untrusted).toBeUndefined()
    expect(held.files).toEqual([join(sub(), 'deep', 'notes.txt')])
  })

  // A .git is judged where the entry lies, not where it leads: a link or a pointer file planted in the subfolder
  // names a repo elsewhere, which no folder above holds.
  for (const [what, plantIn] of [
    ['a link to a folder in the temporary folder', (dir: string) => symlinkSync(inTmp(), dir)],
    [
      'a link to another repo outside the project',
      (dir: string) => {
        const other = join(root, 'other')
        mkdirSync(other)
        plant(other)
        symlinkSync(join(other, '.git'), dir)
      },
    ],
    [
      'a link to a repo inside the project',
      (dir: string) => {
        const inner = join(project, 'inner')
        mkdirSync(inner)
        plant(inner)
        symlinkSync(join(inner, '.git'), dir)
      },
    ],
    [
      'a file that points at another repo (gitdir:)',
      (dir: string) => {
        const other = join(root, 'other')
        mkdirSync(other)
        plant(other)
        writeFileSync(dir, `gitdir: ${join(other, '.git')}\n`)
      },
    ],
  ] as const) {
    it(`made in a subfolder as ${what}, is asked about, and the person’s file there stays held`, async () => {
      mkdirSync(sub())
      writeFileSync(join(sub(), 'notes.txt'), 'committed\n')
      git(project, 'init', '-q')
      git(project, 'add', '-A')
      commit(project)
      writeFileSync(join(sub(), 'notes.txt'), 'the person’s work\n')
      expect((await guardOf((await shellOf()).shell).person()).files).toEqual([
        join(sub(), 'notes.txt'),
      ])
      plantIn(join(sub(), '.git'))
      const held = await guardIn(sub(), 'sub-1').person()
      expect(existsSync(marker)).toBe(false)
      expect(held.untrusted).toBe(join(sub(), '.git'))
      expect(held.files).toContain(join(sub(), 'notes.txt'))
    })
  }

  it('is not asked about while a job of the folder above still runs', async () => {
    mkdirSync(sub())
    const above = await shellOf()
    await guardOf(above.shell).person()
    const job = jobIn(above.shell)
    git(sub(), 'init', '-q')
    const held = await guardIn(sub(), 'sub-1').person()
    expect(held).toMatchObject({ files: [], unasked: join(sub(), '.git') })
    expect(held.untrusted).toBeUndefined()
    await end(job)
    expect((await guardIn(sub(), 'sub-1').person()).untrusted).toBe(join(sub(), '.git'))
  })

  it('a folder above whose record cannot be read counts as one that did not trust it', async () => {
    mkdirSync(sub())
    await guardOf((await shellOf()).shell).person()
    const records = join(home, 'permissions')
    for (const name of readdirSync(records)) writeFileSync(join(records, name), 'not json')
    git(sub(), 'init', '-q')
    expect((await guardIn(sub(), 'sub-1').person()).untrusted).toBe(join(sub(), '.git'))
  })
})
