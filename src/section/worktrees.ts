// The git worktrees a race runs in: one beside the project for each line, holding what the project's folder holds now,
// uncommitted work too. The project's own files, index and branch are never touched while the lines run: a line's work
// comes in only by `bring`, whole or not at all, and only worktrees made here are ever removed. Every git is the
// system's, on the repository the session's guard trusts, with no hook, filter or driver (safety/hands.ts).
// The session keeps a record of them (race.json, out of a command's reach), so one that a killed program left is known
// to be a race's by more than its name.

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { gitOn, nearestGit, type Trusted, trustedGit } from '../safety/hands.js'
import { openPermissions } from '../session/permissions.js'
import { lockHolder, projectDir, writeAtomic } from '../session/session.js'

export interface Worktree {
  /** Its top folder. */
  dir: string
  /** The project's folder in it: the same place below the top. */
  cwd: string
  /** What git calls its own folder for it, read before any command ran in the worktree. */
  gitDir: string
  /** The tree it began with. */
  base: string
  /** Folders of installed packages it shares with the project, read-only to its commands: never its work. */
  links: string[]
}

const GIT_LONG_MS = 120_000
const OUT_MAX = 64 * 1024 * 1024
/** Folders of installed packages, which a fresh worktree lacks and a check needs. */
const INSTALLED = ['node_modules', '.venv', 'venv']

type Where = { cwd: string; shellDir: string; home: string }

const recordOf = (o: Where) => join(dirname(o.shellDir), 'race.json')
function recorded(o: Where): Worktree[] {
  try {
    return JSON.parse(readFileSync(recordOf(o), 'utf8'))
  } catch {
    return []
  }
}
/** Keeps `tree` in the record, in place of what it said of the same folder. */
const record = (o: Where, tree: Worktree) =>
  writeAtomic(recordOf(o), JSON.stringify([...recorded(o).filter((t) => t.dir !== tree.dir), tree]))
/** Takes it out of the record: it is gone, or the person said it stays. */
export async function forgetWorktree(o: Where, tree: Worktree): Promise<void> {
  const rest = recorded(o).filter((t) => t.dir !== tree.dir)
  if (rest.length > 0) await writeAtomic(recordOf(o), JSON.stringify(rest))
  else rmSync(recordOf(o), { force: true })
}

/** A race's worktree still on disk, with the session that made it. */
export interface Left {
  where: Where
  tree: Worktree
}

/** The worktrees that races of this project left, by their sessions' records; not those of a session in use elsewhere. */
export async function leftWorktrees(o: {
  home: string
  cwd: string
  session: string
}): Promise<Left[]> {
  const project = projectDir(o.home, o.cwd)
  const found: Left[] = []
  for (const id of existsSync(project) ? readdirSync(project) : []) {
    const where = { cwd: o.cwd, home: o.home, shellDir: join(project, id, 'shell') }
    const trees = recorded(where)
    if (trees.length === 0 || (id !== o.session && (await lockHolder({ ...o, id })))) continue
    for (const tree of trees) {
      if (existsSync(tree.dir)) found.push({ where, tree })
      else await forgetWorktree(where, tree)
    }
  }
  return found
}

interface Repo {
  repo: Trusted
  dirArgs: string[]
}

async function git(r: Repo, cwd: string, args: string[], at?: Worktree): Promise<Buffer> {
  // The first two flags name the repository: a worktree's own folder and top stand in their place.
  const dirArgs = at
    ? [`--git-dir=${at.gitDir}`, `--work-tree=${at.dir}`, ...r.dirArgs.slice(2)]
    : r.dirArgs
  const run = await gitOn(r.repo, cwd, args, { timeout: GIT_LONG_MS, cap: OUT_MAX, dirArgs })
  if (run.cut || run.code === null) throw new Error(`git ${args[0]} was stopped: it took too long`)
  if (run.code !== 0) throw new Error(`git ${args[0]} ended with ${run.code}`)
  return run.out
}
const names = (out: Buffer) => out.toString('utf8').split('\0').filter(Boolean)

/**
 * Copies one file or link as it is; what is gone in `from` goes in `to`. Nothing is written or removed through a link:
 * what one leads to is not the worktree's, and may be the person's own files.
 */
function same(from: string, to: string): void {
  // Under what is a link now: the link itself is copied, in the folder's place.
  const parent = dirname(from)
  if (existsSync(parent) && realpathSync(parent) !== parent) return
  const info = lstatSync(from, { throwIfNoEntry: false })
  if (info?.isDirectory()) {
    // It was a file or a link: its files come next, and need a folder here.
    if (!lstatSync(to, { throwIfNoEntry: false })?.isDirectory()) rmSync(to, { force: true })
    return
  }
  rmSync(to, { force: true, recursive: true })
  if (!info) return
  mkdirSync(dirname(to), { recursive: true })
  if (info.isSymbolicLink()) symlinkSync(readlinkSync(from), to)
  else if (info.isFile()) copyFileSync(from, to)
}

/**
 * Opens worktrees for the project at `cwd`; `shellDir` and `home` are the session's, where the trusted repository is
 * remembered. Throws, with nothing left behind, where git cannot be used or a folder cannot be made.
 */
export async function openWorktrees(o: Where & { count: number }): Promise<Worktree[]> {
  const found = await trustedGit(o.cwd, o.shellDir, o.home)
  if ('off' in found) throw new Error(`A race needs a git repository here: ${found.off}`)
  const r: Repo = found
  const { top } = found.repo
  const below = relative(top, realpathSync(o.cwd))
  try {
    await git(r, top, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  } catch {
    throw new Error('A race needs one commit to start from: this repository has none')
  }
  const changed = [
    ...names(await git(r, top, ['diff', '--name-only', '--no-renames', '-z', 'HEAD'])),
    ...names(await git(r, top, ['ls-files', '-o', '--exclude-standard', '-z'])),
  ]
  const tracked = names(await git(r, top, ['ls-files', '-z', '--', ':(glob)**/package.json']))
  const homes = [
    ...new Set(['', below, ...tracked.map((f) => dirname(f)).filter((d) => d !== '.')]),
  ]
  const made: Worktree[] = []
  try {
    let n = 0
    while (made.length < o.count) {
      n++
      const dir = join(dirname(top), `${basename(top)}.race-${n}`)
      if (existsSync(dir)) {
        if (n > 99) throw new Error(`${dir} and the ones before it are there already`)
        continue
      }
      const tree: Worktree = { dir, cwd: join(dir, below), gitDir: '', base: '', links: [] }
      // Before it is there: a kill while git makes it leaves it named too.
      await record(o, tree)
      // Forced past a folder removed by hand, which git still lists; the one there now was looked for above.
      await git(r, top, ['worktree', 'add', '--force', '--quiet', '--detach', dir, 'HEAD'])
      const pointer = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, '.git'), 'utf8'))?.[1]?.trim()
      if (!pointer) throw new Error(`${dir} is not a worktree git made`)
      tree.gitDir = isAbsolute(pointer) ? pointer : resolve(dir, pointer)
      made.push(tree)
      // Made here, before any command runs in it: trusted in place of what an earlier race's folder of that name had.
      const permissions = await openPermissions(o.home, tree.cwd)
      await permissions.setRepo((await nearestGit(tree.cwd)) ?? null)
      for (const path of changed) same(join(top, path), join(dir, path))
      for (const at of homes)
        for (const name of INSTALLED) {
          const from = join(top, at, name)
          const to = join(dir, at, name)
          if (!existsSync(from) || existsSync(to) || !existsSync(dirname(to))) continue
          symlinkSync(realpathSync(from), to)
          tree.links.push(join(at, name))
        }
      await stage(r, tree)
      tree.base = (await git(r, dir, ['write-tree'], tree)).toString().trim()
      await record(o, tree)
    }
    return made
  } catch (error) {
    for (const tree of made) await removeWorktree(o, tree).catch(() => {})
    // One git did not make: a folder that takes its name later is not a race's.
    for (const tree of recorded(o))
      if (!existsSync(tree.dir)) await forgetWorktree(o, tree).catch(() => {})
    throw error
  }
}

/** Everything in the worktree but the shared folders, in its own index. */
const stage = (r: Repo, tree: Worktree) =>
  git(
    r,
    tree.dir,
    ['add', '-A', '--', '.', ...tree.links.map((link) => `:(exclude,literal)${link}`)],
    tree,
  )

async function trusted(o: Where): Promise<Repo> {
  const found = await trustedGit(o.cwd, o.shellDir, o.home)
  if ('off' in found) throw new Error(found.off)
  return found
}

/** The files a line changed since it began, from the repository's top. */
export async function changesIn(o: Where, tree: Worktree): Promise<string[]> {
  const r = await trusted(o)
  await stage(r, tree)
  return names(
    await git(
      r,
      tree.dir,
      ['diff', '--cached', '--name-only', '--no-renames', '-z', tree.base],
      tree,
    ),
  )
}

/** What a line changed since it began, as a patch; with `against`, how it stands apart from that line. */
export async function patchOf(o: Where, tree: Worktree, against?: Worktree): Promise<Buffer> {
  const r = await trusted(o)
  await stage(r, tree)
  let from = tree.base
  if (against) {
    await stage(r, against)
    from = (await git(r, against.dir, ['write-tree'], against)).toString().trim()
  }
  const flags = ['--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames']
  return git(r, tree.dir, ['diff', ...flags, from], tree)
}

/**
 * Brings a line's work into the project's files, all of it or none: a file the person changed meanwhile in the same
 * place stops it, and nothing is written. `before` is told the files just before they are written. The index and the
 * branch stay as they are. What it brought in comes back as git counts it, by the project's own paths.
 */
export async function bring(
  o: Where,
  tree: Worktree,
  patchFile: string,
  before: (paths: string[]) => Promise<void>,
): Promise<{ path: string; added: number; removed: number }[]> {
  const files = await changesIn(o, tree)
  if (files.length === 0) return []
  const r = await trusted(o)
  const { top } = r.repo
  const flags = ['--cached', '--numstat', '--no-ext-diff', '--no-textconv', '--no-renames', '-z']
  const counts = names(await git(r, tree.dir, ['diff', ...flags, tree.base], tree))
  const apply = ['apply', '--whitespace=nowarn']
  writeFileSync(patchFile, await patchOf(o, tree), { mode: 0o600 })
  try {
    try {
      await git(r, top, [...apply, '--check', patchFile])
    } catch {
      throw new Error(
        `A file was changed here since the race began, where ${basename(tree.dir)} changed it too. Nothing was brought in; its work is in ${tree.dir}.`,
      )
    }
    await before(files.map((file) => join(top, file)))
    await git(r, top, [...apply, patchFile])
  } finally {
    rmSync(patchFile, { force: true })
  }
  // `added`, `removed` and the path, by tabs; a binary file has `-` for both.
  return counts.map((row) => {
    const [added, removed, ...path] = row.split('\t')
    return {
      path: relative(tree.cwd, join(tree.dir, path.join('\t'))),
      added: Number(added) || 0,
      removed: Number(removed) || 0,
    }
  })
}

/** Removes a worktree made here, with all in it: the caller has asked where it holds work. */
export async function removeWorktree(o: Where, tree: Worktree): Promise<void> {
  // The links first, so nothing walks through one into the project's own packages.
  for (const link of tree.links) {
    const path = join(tree.dir, link)
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(path)
  }
  const r = await trusted(o)
  // git holds a lock on one it was still making, which only a second --force passes.
  const force = tree.gitDir ? ['--force'] : ['--force', '--force']
  await git(r, r.repo.top, ['worktree', 'remove', ...force, tree.dir])
  await forgetWorktree(o, tree)
}
