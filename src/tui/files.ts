import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { GIT_MS, gitOn, trustedGit } from '../safety/hands.js'

const CAP = 20_000
/** What git may print for the list: far more than `CAP` names of any real repo, so the cap is what stops it. */
const CAP_BYTES = CAP * 512
const KEEP_MS = 5_000

/**
 * The last list of each folder: the finder asks on every key, and git would run each time. A list
 * still being made is kept until it is done, so asking again never starts a second scan; the time
 * it is kept counts from then.
 */
const cache = new Map<string, { done: number | null; files: Promise<string[]> }>()

/**
 * The project's files under `cwd`, relative to it, for the `@` finder: git's view when the session's guard trusts
 * the repo (`trustedGit`: remembered in `shellDir`, the session's shell folder, under `home`, Stellarator's), a walk
 * otherwise. git runs outside the sandbox: on a repo a command made, its config could name a program.
 */
export function projectFiles(cwd: string, shellDir: string, home: string): Promise<string[]> {
  const hit = cache.get(cwd)
  if (hit && (hit.done === null || Date.now() - hit.done <= KEEP_MS)) return hit.files
  const entry = {
    done: null as number | null,
    files: fromGit(cwd, shellDir, home).catch(() => walk(cwd)),
  }
  const settle = () => {
    entry.done = Date.now()
  }
  entry.files.then(settle, settle)
  cache.set(cwd, entry)
  return entry.files
}

/**
 * Tracked and untracked files git does not ignore, read up to the cap, so a huge repository neither fills memory
 * nor falls back to a walk that would list ignored files. A git that takes too long is stopped too, and what it
 * listed by then is the answer. `-z` keeps unusual names unquoted. Fails only where git cannot list (no repo the
 * guard trusts, no git).
 */
async function fromGit(cwd: string, shellDir: string, home: string): Promise<string[]> {
  const git = await trustedGit(cwd, shellDir, home)
  if ('off' in git) throw new Error(git.off)
  const run = await gitOn(git.repo, cwd, ['ls-files', '-co', '--exclude-standard', '-z'], {
    timeout: GIT_MS,
    cap: CAP_BYTES,
    dirArgs: git.dirArgs,
  })
  if (run.code !== 0 && !run.cut && run.code !== null) {
    throw new Error(`git ls-files exited with ${run.code}`)
  }
  // The last piece is a name cut short, or nothing after the last name's end.
  return run.out.toString('utf8').split('\0').slice(0, -1).filter(Boolean).slice(0, CAP)
}

/** Outside git: every file, dot-folders and node_modules not walked, as far as the cap. */
async function walk(cwd: string): Promise<string[]> {
  const found: string[] = []
  const visit = async (dir: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= CAP) return
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules') await visit(path)
      } else found.push(relative(cwd, path))
    }
  }
  await visit(cwd)
  return found
}
