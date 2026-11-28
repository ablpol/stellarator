// The git branch for the status line, read from the repository's files rather than by running git:
// it is asked every few seconds, and a stat of HEAD is all a check costs while nothing changed.

import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// A HEAD or a .git file is a line; anything bigger is not one, and is not read.
const MAX = 4096

/**
 * The start of a small regular file, or null. It is opened without blocking and checked on the
 * open descriptor, so a FIFO cannot hang the render, and a device such as /dev/zero or a huge file
 * is never read whole.
 */
function readSmall(path: string): string | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > MAX) return null
    const buf = Buffer.alloc(MAX)
    return buf.toString('utf8', 0, readSync(fd, buf, 0, MAX, 0))
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

// The last .git file read, kept while its time and size are unchanged, as HEAD is below.
let dotGitCache: { path: string; mtimeMs: number; size: number; text: string | null } | null = null

/** The HEAD file of the repository holding `cwd`, going up the folders; null outside one. */
function headOf(cwd: string): string | null {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git')
    try {
      const st = statSync(dotGit)
      if (st.isDirectory()) return join(dotGit, 'HEAD')
      // A worktree or a submodule: a file naming the folder that holds its HEAD.
      let c = dotGitCache
      if (c?.path !== dotGit || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
        c = { path: dotGit, mtimeMs: st.mtimeMs, size: st.size, text: readSmall(dotGit) }
        dotGitCache = c
      }
      const gitdir = /^gitdir: (.+)$/m.exec(c.text ?? '')?.[1]?.trim()
      return gitdir ? join(resolve(dir, gitdir), 'HEAD') : null
    } catch {
      // No .git here: the folder above.
    }
    if (dirname(dir) === dir) return null
  }
}

let cache: { head: string; mtimeMs: number; branch: string | null } | null = null

/**
 * The branch checked out in `cwd`'s repository, `@` and 7 characters of the commit for a detached
 * HEAD, or null when there is no repository or its HEAD reads as neither. Read again only when
 * HEAD's time changes, as a checkout in another terminal changes it.
 */
export function branchOf(cwd: string): string | null {
  const head = headOf(cwd)
  if (!head) return null
  let mtimeMs: number
  try {
    mtimeMs = statSync(head).mtimeMs
  } catch {
    return null
  }
  if (cache?.head === head && cache.mtimeMs === mtimeMs) return cache.branch
  const text = readSmall(head)?.trim()
  if (text === undefined) return null
  const ref = /^ref: refs\/heads\/(.+)$/.exec(text)?.[1]
  const branch = ref ?? (/^[0-9a-f]{40,64}$/.test(text) ? `@${text.slice(0, 7)}` : null)
  cache = { head, mtimeMs, branch }
  return branch
}
