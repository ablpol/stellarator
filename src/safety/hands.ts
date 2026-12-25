import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { appendFile, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { openPermissions, type RepoTrust } from '../session/permissions.js'
import { jobsNear } from '../session/session.js'
import { outsideRun, SAFE_GIT, writableOf } from './programs.js'
import { SYSTEM_DIRS, systemProgram, type Writable, wideOf, writableTmp } from './sandbox.js'

/**
 * Which files hold the person's own uncommitted work: what `git status` lists as changed or untracked, minus
 * the files that provably hold only what the agent left. The sandbox binds each of them read-only for a
 * command, so the decision never reads the command's text.
 */

/** A file write of the agent's: the digest it began from (null: no file) and the one it left. */
export interface Wrote {
  from?: string | null
  hash: string | null
}

export interface Held {
  /** The files that hold the person's uncommitted work: absolute real paths. */
  files: string[]
  /** Files of the person's that are not held: past the cap, or with a name that is not UTF-8. */
  unheld: number
  /** Held files with a second name (a hard link): a write through that name is not stopped. */
  linked: string[]
  /** Why nothing is held, when nothing can be. */
  off?: string
  /**
   * A git repository that is not the one trusted here, by its .git's real path: the person may trust it (`trust`).
   * `files` are then those the repo of a folder above holds, if one above is trusted.
   */
  untrusted?: string
  /**
   * Such a repository the person is not asked about yet: a job that could write it still runs (`jobsNear`), one
   * that may have started before the .git was there, so with no read-only bind on it. Trusted then, git would
   * read a config the job can still change.
   */
  unasked?: string
  /** When this was worked out, a little early: the start of the command's window. */
  at: number
  /** The inode of each of `files`: a file a command moved with its folder is known by it. */
  inos: number[]
}

export interface Hands {
  /** The person-owned set, worked out now: call it just before each command. */
  person(): Promise<Held>
  /** A sandboxed command that began with `held` ended within its call: what it changed is the agent's. */
  ended(held: Held): Promise<void>
  /** The person's uncommitted lines in each file (an untracked file: all of them); null for a binary file. */
  lines(paths: string[]): Promise<Map<string, number | null>>
  /**
   * The agent's file tool wrote `abs` (a real path): the bytes it found (null: no file) and the bytes it left,
   * recorded at the moment of the write, so the person's next change is never taken for the agent's.
   */
  wrote(abs: string, from: Buffer | null, to: Buffer): Promise<void>
  /**
   * The person's answer about the `untrusted` repo `person()` named: once trusts it for this session, always for the
   * project too, and no keeps it untrusted and unasked for this session.
   */
  trust(answer: 'once' | 'always' | 'no'): Promise<void>
}

/**
 * How many files are held at most. Each is one read-only bind, and bubblewrap's start grows faster than their
 * number: 100 add about 20 ms to a command, 500 add 0.4 s, 2,000 add 5.9 s (measured in the real sandbox).
 */
export const CAP = 500
/** File times come from a clock that can lag the wall clock by a tick. */
const SLACK_MS = 10

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
/** Whether `dir` is or holds `path`. (sandbox.ts' `under` takes the two the other way round.) */
const holds = (dir: string, path: string) => path === dir || path.startsWith(dir + sep)

/** How long a git Stellarator runs outside the sandbox may take: past it, it is stopped. */
export const GIT_MS = 5_000

/**
 * The system's git, read-only (`SAFE_GIT`), with no secret in its environment: never one on the person's PATH, where
 * a command could have planted it, since it runs outside the sandbox. The one place such a git is started: callers
 * give it their repo's flags (`gitOn`), and `configOff` the flags it works them out with. Stopped after `timeout`
 * ms, or once more than `cap` bytes are read (`cut`). Resolves with its exit code (null: stopped) and what it
 * printed; rejects when it could not be started.
 */
function runGit(
  cwd: string,
  args: string[],
  o: { timeout: number; cap: number; writable?: Writable },
): Promise<{ code: number | null; out: Buffer; cut: boolean }> {
  const git = outsideRun('git', cwd, o.writable && { writable: o.writable })
  if (!git) return Promise.reject(new Error(`git is not in ${SYSTEM_DIRS.join(', ')}`))
  return new Promise((resolve, reject) => {
    const child = spawn(git.file, [...SAFE_GIT, ...args], {
      cwd,
      env: git.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: o.timeout,
    })
    const chunks: Buffer[] = []
    let size = 0
    let cut = false
    child.stdout.on('data', (chunk: Buffer) => {
      if (cut) return
      chunks.push(chunk)
      size += chunk.length
      if (size > o.cap) {
        cut = true
        child.kill()
      }
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out: Buffer.concat(chunks), cut }))
  })
}

/**
 * git on the trusted repo, and only there: given its flags (`gitDirArgs`, worked out now unless `dirArgs` holds
 * them from this look), then `args`. Rejects when git may not run on it, or could not be started (`runGit`).
 */
export async function gitOn(
  repo: Trusted,
  cwd: string,
  args: string[],
  o: { timeout: number; cap: number; dirArgs?: string[] },
): Promise<{ code: number | null; out: Buffer; cut: boolean }> {
  const dirArgs = o.dirArgs ?? (await gitDirArgs(repo))
  return runGit(cwd, [...dirArgs, ...args], { ...o, writable: repo.writable })
}

/**
 * The guard's git (`gitOn`), where a path is a name, never a pattern. Resolves with the exit code; rejects when git
 * could not be started, was stopped after `GIT_MS` or printed more than 256 MB.
 */
async function safeGit(
  repo: Trusted,
  cwd: string,
  args: string[],
  dirArgs?: string[],
): Promise<{ code: number; out: Buffer }> {
  const run = await gitOn(repo, cwd, ['--literal-pathspecs', ...args], {
    timeout: GIT_MS,
    cap: 1 << 28,
    ...(dirArgs && { dirArgs }),
  })
  if (run.code === null || run.cut) {
    throw new Error(`git ${args[0]} was stopped: no answer within ${GIT_MS / 1000} s, or too long`)
  }
  return { code: run.code, out: run.out }
}

async function realOr(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}

/** The lines of a JSONL file; a line a crash cut short is passed over. */
async function jsonl<T>(file: string): Promise<T[]> {
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const rows: T[] = []
  for (const line of text.split('\n')) {
    try {
      if (line) rows.push(JSON.parse(line) as T)
    } catch {
      // Cut short.
    }
  }
  return rows
}

/** How many lines `bytes` holds, or null when it is not text. */
function countLines(bytes: Buffer): number | null {
  if (bytes.subarray(0, 8000).includes(0)) return null
  let count = 0
  for (const byte of bytes) if (byte === 10) count += 1
  return bytes.length > 0 && bytes[bytes.length - 1] !== 10 ? count + 1 : count
}

/** How many lines of `before` are missing from `after` (null: the file is gone). */
export function gone(before: Buffer, after: Buffer | null): number {
  const lines = (b: Buffer) => {
    const all = b.toString('latin1').split('\n')
    if (all.at(-1) === '') all.pop()
    return all
  }
  const left = new Map<string, number>()
  for (const line of after ? lines(after) : []) left.set(line, (left.get(line) ?? 0) + 1)
  let missing = 0
  for (const line of lines(before)) {
    const count = left.get(line) ?? 0
    if (count > 0) left.set(line, count - 1)
    else missing += 1
  }
  return missing
}

export interface Repo {
  /** The repo's top folder (a real path), or null when nothing is held. */
  top: string | null
  /** The trusted repo's `.git` and its identity: every git Stellarator runs is given it (`gitDirArgs`). */
  git?: RepoTrust
  off?: string
  /** A .git found that is not the one trusted here (the person may trust it: `Hands.trust`); its real path. */
  untrusted?: string
  /** The person said no to trusting `untrusted` in this session: not asked again. */
  declined?: true
  /** Where commands can write (`writableOf`), and Stellarator's folder: judged by `configOff`. Never written to repo.json, nor read back from it. */
  writable?: Writable
  home?: string
}

/** A repo git may be run on. */
export type Trusted = Repo & { top: string; git: RepoTrust }

/**
 * The identity of the entry at `path` (a real path but for its last name), or undefined when there is none. A
 * `.git` that is a file (a worktree's or a separate git dir's pointer) is known by its content too: rewritten in
 * place, it names another repo. For one that is a link, the identity is that of the entry it leads to, with the
 * path the link lies at (`at`): the link itself lies in a folder commands write, where no sandbox can hold it in
 * place, so it is never what is trusted or what git is given. A link to nothing is no entry, as for git.
 */
async function identity(path: string): Promise<RepoTrust | undefined> {
  try {
    const st = await lstat(path)
    if (st.isSymbolicLink()) {
      const to = await identity(await realpath(path))
      return to && { ...to, at: path }
    }
    const found: RepoTrust = { path, dev: st.dev, ino: st.ino, birth: st.birthtimeMs }
    return st.isFile() ? { ...found, hash: sha(await readFile(path)) } : found
  } catch {
    return undefined
  }
}
export const same = (a: RepoTrust | null | undefined, b: RepoTrust | undefined) =>
  !!a &&
  !!b &&
  a.path === b.path &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.birth === b.birth &&
  a.hash === b.hash &&
  a.at === b.at
/** Where a `.git` lies: for a link, the link's own path. It says who could have made it, and which folder is the work tree. */
const lies = (git: RepoTrust) => git.at ?? git.path
/** Whether the entry trusted as `git` is still there as it was. A link that led to it is not looked at again. */
const still = async (git: RepoTrust) => {
  const now = await identity(git.path)
  return same(git, now && { ...now, ...(git.at !== undefined && { at: git.at }) })
}

/**
 * The nearest `.git` at or above `project` (a real path), as git would find it; undefined when there is none.
 */
export async function nearestGit(project: string): Promise<RepoTrust | undefined> {
  for (let dir = project; ; dir = dirname(dir)) {
    const found = await identity(join(dir, '.git'))
    if (found) return found
    if (dirname(dir) === dir) return undefined
  }
}

/**
 * Whether a session of a folder above `project` could have made `git`: the nearest such folder that holds it and
 * has had a first look of its own (so sessions, whose commands write everywhere below it but its own .git) did
 * not trust this entry. A subfolder is a project of its own, with no record yet. A record that cannot be read
 * proves nothing, so it counts as one that did not.
 */
async function madeAbove(project: string, home: string, git: RepoTrust): Promise<boolean> {
  for (let dir = dirname(project); dirname(dir) !== dir; dir = dirname(dir)) {
    if (!holds(dir, lies(git))) continue
    let recorded: RepoTrust | null | undefined
    try {
      recorded = (await openPermissions(home, dir)).repo
    } catch {
      return true
    }
    if (recorded !== undefined) return !same(recorded, git)
  }
  return false
}

/**
 * The repo the nearest folder above `project` trusts, if it is still the entry recorded there: out of reach of
 * this project's commands, and read-only to that folder's.
 */
async function trustedAbove(project: string, home: string): Promise<RepoTrust | undefined> {
  for (let dir = dirname(project); dirname(dir) !== dir; dir = dirname(dir)) {
    let recorded: RepoTrust | null | undefined
    try {
      recorded = (await openPermissions(home, dir)).repo
    } catch {
      // A record that cannot be read trusts no repo.
    }
    if (recorded && (await still(recorded))) return recorded
  }
  return undefined
}

const notTrusted = (path: string) =>
  `the git repository at ${path} is not trusted: it is not the one Stellarator found here first, or Stellarator has run in a folder above it, so a sandboxed command could have made it`

/**
 * The config values that name a program git could run while it only reads, emptied or made safe: no transport at
 * all (a lazy fetch of a partial clone's missing object runs the remote's upload-pack or ssh), no credential
 * helper or askpass, no editor (`:` is git's own no-op), no external diff. Hooks and file-watchers are off in
 * `SAFE_GIT`; filter and diff drivers are turned off by name (`configOff`).
 */
const PROGRAMS_OFF = [
  'protocol.allow=never',
  'core.sshCommand=',
  'core.askPass=',
  'credential.helper=',
  'uploadpack.packObjectsHook=',
  'core.editor=:',
  'sequence.editor=:',
  'diff.external=',
].flatMap((value) => ['-c', value])

/**
 * The flags that tell git which repo to read, so it never looks for one: the `.git` Stellarator trusted, if it is
 * still the same entry, with its top as the work tree; every config value that names a program made safe
 * (`PROGRAMS_OFF`), and every filter and diff driver the config names turned off. A `.gitattributes` anywhere in
 * the work tree picks a file's filter and diff driver, and a sandboxed command can write one, so a driver the person
 * set up for some files (git-lfs) would otherwise run on any file, outside the sandbox. Throws when the repo was
 * replaced, when its config cannot be read, or when a config file git reads lies where commands can write.
 */
export async function gitDirArgs(repo: Trusted): Promise<string[]> {
  return (await gitSettings(repo)).args
}

/** What one read of the trusted repo's config gives: the flags for git (`gitDirArgs`), and its hooks folder if set. */
export interface GitSettings {
  args: string[]
  /** The last `core.hooksPath` a config file sets (a real path as git reads it), not the one on a command line. */
  hooksPath?: string
}

/** `gitDirArgs`, and the hooks folder the config names (`hooksHeld`), from the one git call. */
export async function gitSettings(repo: Trusted): Promise<GitSettings> {
  if (!(await still(repo.git))) {
    throw new Error(`${repo.git.path} is no longer the repository Stellarator trusted`)
  }
  const dirArgs = [`--git-dir=${repo.git.path}`, `--work-tree=${repo.top}`, ...PROGRAMS_OFF]
  const read = await configOff(repo, dirArgs)
  return {
    args: [...dirArgs, ...read.off],
    ...(read.hooksPath !== undefined && { hooksPath: read.hooksPath }),
  }
}

/**
 * The folder git runs hooks from: the config's `core.hooksPath` (`~` expanded, a relative one from the work tree's
 * top), else `hooks` in the common git folder (a worktree's pointer file names its own, which names the common one).
 */
async function hooksFolder(repo: Trusted, hooksPath: string | undefined): Promise<string> {
  if (hooksPath !== undefined) return hooksPath
  let gitDir = repo.git.path
  try {
    const pointer = /^gitdir: (.+)$/m.exec(await readFile(gitDir, 'utf8'))
    if (pointer?.[1]) gitDir = resolve(dirname(gitDir), pointer[1].trim())
    const common = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim()
    gitDir = resolve(gitDir, common)
  } catch {
    // A plain git folder: no pointer, no commondir.
  }
  return join(gitDir, 'hooks')
}

/**
 * True when git's hooks folder is where commands cannot write (`writableByCommands`); else the path as the person
 * reads it (`.husky`), for the card. `read` is the config as `gitSettings` read it, to not read it twice.
 */
export async function hooksHeld(repo: Trusted, read: GitSettings): Promise<true | string> {
  const folder = await hooksFolder(repo, read.hooksPath)
  const reach = await writableByCommands(
    repo.writable ?? writableOf(repo.top, repo.home),
    repo.home,
  )
  if (!(await reach(folder))) return true
  return (holds(repo.top, folder) ? relative(repo.top, folder) : folder) || '.'
}

/**
 * Whether a sandboxed command can write `path`, or make it when it is not there yet, as the sandbox binds: /tmp,
 * the temporary directory where a sandbox makes it writable, and Stellarator's folder (`home`), which every
 * project's commands share, so a project's own .git there too; elsewhere, in the project everything but its own
 * .git.
 * A path not there yet is judged by its nearest folder that is, with that folder's links followed. Each path is
 * looked at once per checker.
 */
export async function writableByCommands(
  writable: Writable,
  home: string | undefined,
): Promise<(path: string) => Promise<boolean>> {
  // The temporary folder only where a command or this project's write tool writes it without asking: this
  // project's write tool and macOS sandbox do unless it is the project or above it (`writableTmp`), and on macOS
  // so does the sandbox of every project that lies elsewhere. The Linux sandbox binds /tmp alone, wherever
  // TMPDIR points. Another project's write tool does write there without asking, on every system: it refuses any
  // .git folder, so a repo's own files are safe from it, but not the other files of a project kept there.
  const tmps = (writable.length > 0 ? writable : [homedir()]).map((w) => writableTmp(w))
  const tmp = tmps.every((t) => t !== undefined)
    ? tmps[0]
    : process.platform === 'darwin'
      ? writableTmp('/')
      : undefined
  const shared = await Promise.all(
    ['/tmp', ...(tmp ? [tmp] : []), ...(home === undefined ? [] : [home])].map(realOr),
  )
  const seen = new Map<string, Promise<boolean>>()
  const judge = async (path: string) => {
    let real = resolve(path)
    for (let rest = ''; ; ) {
      try {
        real = join(await realpath(real), rest)
        break
      } catch {
        if (dirname(real) === real) break
        rest = join(basename(real), rest)
        real = dirname(real)
      }
    }
    // The shared places first: there another project's command can write this project's own .git too.
    return (
      shared.some((w) => holds(w, real)) ||
      writable.some((w) => holds(w, real) && !holds(join(w, '.git'), real))
    )
  }
  return (path) => {
    let known = seen.get(path)
    if (!known) {
      known = judge(path)
      seen.set(path, known)
    }
    return known
  }
}

/**
 * `-c` flags that empty each filter and diff driver git's config names, from every level git reads for this repo
 * (an empty command is no driver; a `.gitattributes` that names a driver the config lacks names no program). Throws
 * when a config file git reads, or one an include names (there or not yet), lies where commands can write: what it
 * holds could change after this look. Those places: the project but its own `.git`, /tmp, the temporary directory
 * and Stellarator's folder.
 */
async function configOff(
  repo: Trusted,
  dirArgs: string[],
): Promise<{ off: string[]; hooksPath?: string }> {
  const listed = await runGit(repo.top, [...dirArgs, 'config', '-z', '--list', '--show-origin'], {
    timeout: GIT_MS,
    cap: 1 << 22,
    ...(repo.writable && { writable: repo.writable }),
  })
  if (listed.code !== 0 || listed.cut) {
    throw new Error(
      `git config failed: ${listed.code === null ? `no answer within ${GIT_MS / 1000} s` : listed.cut ? 'too long' : `exit code ${listed.code}`}`,
    )
  }
  const reachable = await writableByCommands(
    repo.writable ?? writableOf(repo.top, repo.home),
    repo.home,
  )
  const filters = new Set<string>()
  const diffs = new Set<string>()
  let hooksPath: string | undefined
  // Each entry is its origin, then its key and value.
  const parts = listed.out.toString().split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = parts[i] ?? ''
    const [key = '', ...rest] = (parts[i + 1] ?? '').split('\n')
    const file = origin.startsWith('file:') ? resolve(repo.top, origin.slice(5)) : undefined
    if (file && (await reachable(file))) {
      throw new Error(`git's config ${file} lies where commands can write`)
    }
    const lower = key.toLowerCase()
    if (lower === 'include.path' || (lower.startsWith('includeif.') && lower.endsWith('.path'))) {
      const value = rest.join('\n')
      const named = value.startsWith('~/')
        ? join(homedir(), value.slice(2))
        : resolve(file ? dirname(file) : repo.top, value)
      if (await reachable(named)) {
        throw new Error(`git's config includes ${named}, which lies where commands can write`)
      }
    }
    if (lower === 'core.hookspath' && file) {
      const value = rest.join('\n')
      hooksPath =
        value === '~' || value.startsWith('~/')
          ? join(homedir(), value.slice(1))
          : resolve(repo.top, value)
    }
    const last = key.lastIndexOf('.')
    if (lower.startsWith('filter.') && last > 'filter'.length) filters.add(key.slice(7, last))
    if (lower.startsWith('diff.') && last > 'diff'.length) diffs.add(key.slice(5, last))
  }
  const off = (section: string, names: Set<string>, keys: string[]) =>
    [...names].flatMap((name) => {
      // A name git would read as part of the value: the driver could not be turned off, so no git runs.
      if (/[=\n]/.test(name)) {
        throw new Error(
          `a git ${section} driver named ${JSON.stringify(name)} cannot be turned off`,
        )
      }
      return keys.flatMap((k) => ['-c', `${section}.${name}.${k}`])
    })
  return {
    off: [
      ...off('filter', filters, ['clean=', 'smudge=', 'process=', 'required=false']),
      ...off('diff', diffs, ['textconv=', 'command=']),
    ],
    ...(hooksPath !== undefined && { hooksPath }),
  }
}

/**
 * The repo of `project` (a real path) that git may be run on, looked for once a session and remembered in
 * `<stateDir>/repo.json`, where the session's guard and its interface both read it. Which .git is trusted is decided
 * once per project, at the first look, in `<home>/permissions` (out of commands' reach): a later session trusts only
 * that entry, by its identity, and never searches for another, since a .git a command made (in the project, or in
 * place of the first) has a config that could name a program, and git runs out here, not in the sandbox. The first
 * look trusts no .git a session of a folder above could have made (`madeAbove`). A .git
 * that is not the trusted one is named (`untrusted`), for the person to trust (`accept`: once, or `always`, which
 * records it). One whose .git a command can write is not read. Without a system git nothing is remembered, and in
 * a git project it throws: none of the person's files can be held, which is said.
 */
export async function repoOf(
  project: string,
  stateDir: string,
  home: string,
  accept?: { git: RepoTrust; always: boolean },
  start: string = project,
): Promise<Repo> {
  // Where commands can write is worked out here each time, never read from repo.json (a command could have edited it).
  const writable = writableOf(start, home)
  // A wide folder (`wideOf`) has no first look: nothing is read or recorded for it,
  // so a project below it is judged as if no session had been there (`madeAbove`).
  if (wideOf(project, homedir(), home) !== undefined) {
    return { top: null, off: 'not a git project', writable }
  }
  const repoFile = join(stateDir, 'repo.json')
  if (!accept) {
    try {
      const { writable: _planted, ...saved } = JSON.parse(await readFile(repoFile, 'utf8')) as Repo
      // The entry trusted is checked each time: one deleted and made again is not it.
      if (saved.top !== null && saved.git && !(await still(saved.git))) {
        // Nothing can be listed now. A .git that is there instead is named, for the person to trust.
        const near = await nearestGit(project)
        return {
          top: null,
          off: `the git repository at ${lies(saved.git)} has changed since it was trusted`,
          ...(near && { untrusted: lies(near) }),
          writable,
        }
      }
      return { ...saved, writable }
    } catch {
      // Not looked for yet.
    }
  }
  if (!systemProgram('git')) {
    if (await nearestGit(project)) throw new Error(`git is not in ${SYSTEM_DIRS.join(', ')}`)
    return { top: null, off: 'not a git project', writable }
  }
  const permissions = await openPermissions(home, project)
  let recorded = permissions.repo
  const near = await nearestGit(project)
  let git: RepoTrust | undefined
  if (accept) {
    git = (await still(accept.git)) ? accept.git : undefined
    if (git && accept.always) await permissions.setRepo(git)
  } else if (recorded === undefined) {
    // The first look in the project: the .git there now is the person's, unless a session of a folder above
    // could have made it. Then none is recorded, and it asks like one that appeared later.
    const planted = near !== undefined && (await madeAbove(project, home, near))
    recorded = await permissions.setRepo(planted ? null : (near ?? null), { first: true })
    git = same(recorded, near) ? near : undefined
  } else if (recorded !== null && holds(dirname(lies(recorded)), project)) {
    // The trusted one, wherever a nearer .git may have appeared since: git is never let look for one.
    git = (await still(recorded)) ? recorded : undefined
  }
  // A nearest .git that is not trusted is named, for the person to trust. Until they do, the person's files are
  // held by the repo a folder above trusts, if one does: a .git planted in a subfolder of the person's repo
  // takes no file of theirs out of the hold.
  let untrusted: { untrusted: string } | undefined
  if (!git && near) {
    git = await trustedAbove(project, home)
    if (!same(git, near)) untrusted = { untrusted: lies(near) }
  }
  let found: Repo
  if (!git) {
    found = near
      ? { top: null, off: notTrusted(lies(near)), ...untrusted }
      : { top: null, off: 'not a git project' }
    found.writable = writable
  } else {
    const top = dirname(lies(git))
    // The common dir comes back relative to the top (--path-format needs git 2.31).
    const parsed = await safeGit({ top, git, writable, home }, top, [
      'rev-parse',
      '--absolute-git-dir',
      '--git-common-dir',
    ]).catch((error: Error) => error)
    const paths =
      !(parsed instanceof Error) && parsed.code === 0
        ? parsed.out.toString().split('\n').slice(0, -1)
        : []
    // Why git could not run on it (its config where commands can write) is said, not taken for no repo.
    found = {
      top: null,
      off: parsed instanceof Error ? parsed.message : 'not a git project',
      ...untrusted,
      writable,
    }
    if (paths.length === 2) {
      const gitDirs = await Promise.all(paths.map((p) => realOr(resolve(top, p))))
      const reach = await writableByCommands(writable, home)
      const reached = await Promise.all([git.path, ...gitDirs].map(reach))
      found = !reached.includes(true)
        ? { top, git, writable, home, ...untrusted }
        : {
            top: null,
            off: 'the repo’s .git lies where commands can write',
            ...untrusted,
            writable,
          }
    }
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  // `writable` is worked out at each look, never stored (JSON leaves an undefined field out).
  await writeFile(repoFile, JSON.stringify({ ...found, writable: undefined }), { mode: 0o600 })
  return found
}

/**
 * The repo the session's guard trusts for `cwd` (`repoOf`, remembered in `shellDir`, the session's shell folder;
 * `home` is Stellarator's) with its flags for git (`gitDirArgs`), or why git may not run there: on a repo a command
 * made, its config could name a program.
 */
export async function trustedGit(
  cwd: string,
  shellDir: string,
  home: string,
): Promise<{ repo: Trusted; dirArgs: string[] } | { off: string }> {
  const repo = await repoOf(await realpath(cwd), shellDir, home)
  if (repo.top === null || !repo.git) return { off: repo.off ?? 'no repo the guard trusts' }
  // The repo of a folder above only holds the person's files meanwhile: it is not the one this folder is in.
  if (repo.untrusted) return { off: notTrusted(repo.untrusted) }
  return { repo: repo as Trusted, dirArgs: await gitDirArgs(repo as Trusted) }
}

/** Where the records of the folder `dir`, added to a session, are kept: its own state folder in the session's shell folder. */
export const folderState = (sessionDir: string, dir: string) =>
  join(sessionDir, 'shell', 'folders', sha(Buffer.from(dir)).slice(0, 16))

/**
 * The repository recorded for the folder `dir` lies in: the start folder's (the session's shell folder), or an added
 * folder's, from its own state folder (`folderState`): the entry trusted at its first look, still the same. Its
 * `writable` is the start folder's set. `{ top: null }` when `dir` lies in none of them.
 */
export async function repoFor(
  dir: string,
  o: { start: string; folders: readonly string[]; sessionDir: string; home: string },
): Promise<Repo> {
  const real = await realOr(dir)
  const start = await realOr(o.start)
  // A wide start folder holds nothing: a path below it is inside only through a folder added.
  const holder =
    holds(start, real) && wideOf(start, homedir(), o.home) === undefined
      ? start
      : (await Promise.all(o.folders.map(realOr))).find((f) => holds(f, real))
  if (holder === undefined) {
    return { top: null, off: 'not a git project', writable: writableOf(start, o.home) }
  }
  const state = holder === start ? join(o.sessionDir, 'shell') : folderState(o.sessionDir, holder)
  return repoOf(holder, state, o.home, undefined, start)
}

interface Window {
  start: number
  end: number
  files: string[]
  inos: number[]
}

/** The files held at the last look (`held.json` in `stateDir`). */
export const heldBefore = (stateDir: string): Promise<string[]> =>
  readFile(join(stateDir, 'held.json'), 'utf8').then(
    (text) => JSON.parse(text) as string[],
    () => [],
  )

/**
 * `wrote(abs)` gives the agent's file writes at that real path, oldest first. `stateDir` is the session's
 * own folder, out of commands' reach; `home` is Stellarator's, whose files are never the person's work.
 */
export function hands(o: {
  project: string
  stateDir: string
  home: string
  wrote?(abs: string): Wrote[]
}): Hands {
  const windowFile = join(o.stateDir, 'window.json')
  const leftFile = join(o.stateDir, 'left.jsonl')
  const wroteFile = join(o.stateDir, 'wrote.jsonl')
  const heldFile = join(o.stateDir, 'held.json')
  /** The files held last time (`held.json`). */
  let lastFiles: string[] | undefined
  const lastHeld = async () => {
    lastFiles ??= await heldBefore(o.stateDir)
    return lastFiles
  }
  /** Path → the file tools' writes, oldest first (`wrote`). */
  let ledger: Map<string, Wrote[]> | undefined
  const ownRows = async () => {
    if (!ledger) {
      ledger = new Map()
      for (const row of await jsonl<Wrote & { path: string }>(wroteFile))
        ledger.set(row.path, [...(ledger.get(row.path) ?? []), row])
    }
    return ledger
  }
  let project = ''
  let repo: Repo | undefined
  /** The trusted repo's flags for git, worked out once per look, when its first git needs them (`gitDirArgs`). */
  let dirArgs: Promise<string[]> | undefined
  /** The guard's git on the repo of this look. */
  const git = async (top: string, args: string[]) => {
    dirArgs ??= gitDirArgs(repo as Trusted)
    return safeGit(repo as Trusted, top, args, await dirArgs)
  }
  /** The untrusted .git as `person()` named it, just before its card is shown: an answer trusts only that entry. */
  let named: RepoTrust | undefined
  /** Path → the digest of bytes known to be the agent's: what a finished command or the agent's writes left. */
  let left: Map<string, string> | undefined
  /** Digests by file identity, so an unchanged file is hashed once. */
  const hashed = new Map<string, { key: string; hash: string }>()

  /** The repo, read again each time: the .git trusted is checked to be the same entry before git runs. */
  const start = async (): Promise<Repo> => {
    if (!left) {
      project = await realOr(o.project)
      left = new Map(
        (await jsonl<{ path: string; hash: string }>(leftFile)).map((r) => [r.path, r.hash]),
      )
    }
    repo = await repoOf(project, o.stateDir, o.home)
    dirArgs = undefined
    return repo
  }

  /** The file's digest, or undefined when it cannot be read: nothing is then proven about it. */
  const digest = async (abs: string, st: Stats): Promise<string | undefined> => {
    const key = `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`
    const known = hashed.get(abs)
    if (known?.key === key) return known.hash
    try {
      const hash = sha(await readFile(abs))
      hashed.set(abs, { key, hash })
      return hash
    } catch {
      return undefined
    }
  }

  /** Lines for left.jsonl, written once at the end of `person()`. */
  let found: string[] = []
  const remember = (abs: string, hash: string | undefined) => {
    if (hash === undefined || left?.get(abs) === hash) return
    left?.set(abs, hash)
    found.push(`${JSON.stringify({ path: abs, hash })}\n`)
  }

  /**
   * Whether the file's bytes are the agent's: what a finished command left, or the end of an unbroken chain of
   * the agent's writes that began from the committed bytes, from no file or from what a command left.
   */
  const agents = async (top: string, abs: string, st: Stats): Promise<boolean> => {
    const rows = o.wrote?.(abs) ?? (await ownRows()).get(abs) ?? []
    const known = left?.get(abs)
    if (known === undefined && rows.length === 0) return false
    const now = await digest(abs, st)
    if (now === undefined) return false
    if (known === now) return true
    let committed: string | null | undefined
    for (let last = rows.length - 1; last >= 0; last--) {
      if (rows[last]?.hash !== now) continue
      for (let i = last; i >= 0; i--) {
        const from = rows[i]?.from
        if (from === undefined) break
        if (from !== null && from !== known && committed === undefined) {
          const blob = await git(top, ['cat-file', 'blob', `HEAD:${relative(top, abs)}`])
          committed = blob.code === 0 ? sha(blob.out) : null
        }
        if (from === null || from === known || from === committed) {
          remember(abs, now)
          return true
        }
        if (rows[i - 1]?.hash !== from) break
      }
    }
    return false
  }

  return {
    async person() {
      const at = Date.now() - SLACK_MS
      const looked = await start()
      const { top, off } = looked
      const held: Held = { files: [], unheld: 0, linked: [], at, inos: [] }
      const untrusted = looked.declined ? undefined : looked.untrusted
      // No card while a job that could write the .git still runs: `named` stays unset, so no answer trusts it.
      const waits = untrusted !== undefined && jobsNear(o.home, project)
      named = looked.untrusted && !waits ? await identity(looked.untrusted) : undefined
      if (untrusted) Object.assign(held, waits ? { unasked: untrusted } : { untrusted })
      if (top === null) {
        // git cannot say now which files are the person's, so those held at the last look stay held: a repo
        // that goes away or is replaced during a session takes no file out of the hold.
        for (const abs of await lastHeld()) {
          const st = await lstat(abs).catch(() => null)
          if (!st?.isFile()) continue
          held.files.push(abs)
          held.inos.push(st.ino)
          if (st.nlink > 1) held.linked.push(abs)
        }
        return {
          ...held,
          off: waits ? `${off}, and it is not asked about while a job still runs` : off,
        }
      }
      const status = await git(project, [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=all',
        '--',
        '.',
      ])
      if (status.code !== 0) throw new Error(`git status failed with exit code ${status.code}`)
      // `XY path`, and after a rename or copy row its other path. Changed tracked files first.
      const tracked: Buffer[] = []
      const untracked: Buffer[] = []
      const parts = status.out.toString('latin1').split('\0')
      for (let i = 0; i < parts.length; i++) {
        const entry = parts[i] as string
        if (entry.length <= 3) continue
        const list = entry.startsWith('??') ? untracked : tracked
        list.push(Buffer.from(entry.slice(3), 'latin1'))
        if (/[RC]/.test(entry.slice(0, 2))) list.push(Buffer.from(parts[++i] ?? '', 'latin1'))
      }
      let window: Window | undefined
      try {
        window = JSON.parse(await readFile(windowFile, 'utf8')) as Window
      } catch {
        // No command ended within its call since the last time.
      }
      const hadPath = new Set(window?.files)
      const hadInode = new Set(window?.inos)
      const seen = new Set<string>()
      // A file held before that git no longer lists, though it is still there and git does not track it: a
      // command or an edit made git ignore it (a line in .gitignore, a `git init` in its folder). It stays held,
      // ahead of the rest. One git tracks and no longer lists was committed or put back by the person.
      const last = await lastHeld()
      const listed = new Set([...tracked, ...untracked].map((b) => join(top, b.toString())))
      const dropped = last.filter((abs) => !listed.has(abs) && holds(top, abs))
      let kept: Buffer[] = []
      if (dropped.length > 0) {
        const known = await git(top, [
          'ls-files',
          '-z',
          '--',
          ...dropped.map((p) => relative(top, p)),
        ])
        const trackedNow = new Set(known.code === 0 ? known.out.toString().split('\0') : [])
        kept = dropped
          .map((abs) => relative(top, abs))
          .filter((rel) => !trackedNow.has(rel))
          .map((rel) => Buffer.from(rel))
      }
      for (const bytes of [...kept, ...tracked, ...untracked]) {
        const rel = bytes.toString()
        // A name that is not UTF-8 cannot be passed on as text: said, not held.
        if (!Buffer.from(rel).equals(bytes)) {
          held.unheld += 1
          continue
        }
        let abs = join(top, rel)
        let st: Stats
        try {
          st = await lstat(abs)
          // A regular file, not a link or a folder (a nested repo), by its real path: the one the sandbox
          // binds and the session's ledger names.
          if (!st.isFile()) continue
          abs = await realpath(abs)
        } catch {
          continue
        }
        if (!holds(project, abs) || holds(o.home, abs)) continue
        // The old side of a rename can be listed again as an untracked file.
        if (seen.has(abs)) continue
        seen.add(abs)
        if (
          window &&
          !hadPath.has(abs) &&
          !hadInode.has(st.ino) &&
          st.ctimeMs >= window.start &&
          st.ctimeMs <= window.end
        ) {
          remember(abs, await digest(abs, st))
        }
        if (!kept.includes(bytes) && (await agents(top, abs, st))) continue
        if (held.files.length >= CAP) {
          held.unheld += 1
          continue
        }
        held.files.push(abs)
        held.inos.push(st.ino)
        if (st.nlink > 1) held.linked.push(abs)
      }
      if (found.length > 0) await appendFile(leftFile, found.join(''), { mode: 0o600 })
      found = []
      if (window) await rm(windowFile, { force: true })
      if (held.files.join('\0') !== last.join('\0')) {
        lastFiles = held.files
        await mkdir(o.stateDir, { recursive: true, mode: 0o700 })
        await writeFile(heldFile, JSON.stringify(lastFiles), { mode: 0o600 })
      }
      return held
    },

    async ended(held) {
      if (held.off !== undefined) return
      const window: Window = {
        start: held.at,
        end: Date.now() + 1,
        files: held.files,
        inos: held.inos,
      }
      await writeFile(windowFile, JSON.stringify(window), { mode: 0o600 })
    },

    async lines(paths) {
      const looked = await start()
      const { top } = looked
      const counts = new Map<string, number | null>()
      if (top !== null && paths.length > 0) {
        const diff = await git(top, [
          'diff',
          '--numstat',
          '-z',
          '--no-renames',
          '--no-ext-diff',
          '--no-textconv',
          'HEAD',
          '--',
          ...paths.map((p) => relative(top, p)),
        ])
        // `added<TAB>deleted<TAB>path`, with `-` for a binary file. No HEAD yet: every file counts whole.
        for (const row of diff.code === 0 ? diff.out.toString().split('\0') : []) {
          const [added, , ...path] = row.split('\t')
          if (added === undefined || path.length === 0) continue
          counts.set(join(top, path.join('\t')), added === '-' ? null : Number(added))
        }
      }
      for (const path of paths) {
        if (counts.has(path)) continue
        counts.set(path, countLines(await readFile(path)))
      }
      return counts
    },

    async trust(answer) {
      const looked = await start()
      if (!looked.untrusted) return
      if (answer === 'no') {
        await writeFile(
          join(o.stateDir, 'repo.json'),
          JSON.stringify({ ...looked, writable: undefined, declined: true }),
          {
            mode: 0o600,
          },
        )
        return
      }
      // The entry the card was about, unchanged since: one swapped while the person read the card is not trusted.
      const git = await identity(looked.untrusted)
      if (!git || !same(named, git)) return
      repo = await repoOf(project, o.stateDir, o.home, { git, always: answer === 'always' })
    },

    async wrote(abs, from, to) {
      const row = { path: abs, from: from && sha(from), hash: sha(to) }
      const rows = await ownRows()
      rows.set(abs, [...(rows.get(abs) ?? []), row])
      await mkdir(o.stateDir, { recursive: true, mode: 0o700 })
      await appendFile(wroteFile, `${JSON.stringify(row)}\n`, { mode: 0o600 })
    },
  }
}
