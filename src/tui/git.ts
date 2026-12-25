// The git branch for the status line, read from the repository's files rather than by running git:
// it is asked every few seconds, and a stat of HEAD is all a check costs while nothing changed.

import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { GIT_MS, gitOn, trustedGit } from '../safety/hands.js'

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

/** Whether a branch's commits are on its upstream, as of the last push or fetch from here. */
export interface Pushed {
  branch: string
  /** `refs/remotes/<remote>/<name>`. */
  upstream: string
  /** `pushed`, or `2 to push`. */
  words: string
}

/**
 * What changes when a commit, a push, a fetch or a change of upstream could have changed `pushOf`'s answer: the
 * times of git's own files, so git runs only then. Null with no branch checked out.
 */
export function pushKey(cwd: string, branch: string | null, upstream?: string): string | null {
  const head = headOf(cwd)
  if (!head || !branch || branch.startsWith('@')) return null
  const own = dirname(head)
  // A worktree keeps its HEAD apart; the branches are in the folder all of them share.
  const shared = resolve(own, readSmall(join(own, 'commondir'))?.trim() || '.')
  const files = ['packed-refs', 'config', 'reftable/tables.list', `refs/heads/${branch}`]
  if (upstream) files.push(upstream)
  const times = files.map((file) => {
    try {
      return statSync(join(shared, file)).mtimeMs
    } catch {
      return 0
    }
  })
  return [branch, upstream, ...times].join('\n')
}

/**
 * `branch` against its upstream, from this machine's git alone: nothing is asked over the network. Null without an
 * upstream on a remote, with one that is gone, and on a repo the guard does not trust.
 */
export async function pushOf(
  cwd: string,
  shellDir: string,
  home: string,
  branch: string,
): Promise<Pushed | null> {
  const git = await trustedGit(cwd, shellDir, home)
  if ('off' in git) return null
  const format = '--format=%(upstream)%00%(upstream:track,nobracket)'
  const run = await gitOn(git.repo, cwd, ['for-each-ref', format, `refs/heads/${branch}`], {
    timeout: GIT_MS,
    cap: 1 << 16,
    dirArgs: git.dirArgs,
  })
  const [upstream = '', track = ''] = run.out.toString().trimEnd().split('\0')
  // One that follows a branch of this repository was sent nowhere.
  if (run.code !== 0 || !upstream.startsWith('refs/remotes/') || track === 'gone') return null
  const ahead = /^ahead (\d+)/.exec(track)?.[1]
  return { branch, upstream, words: ahead ? `${ahead} to push` : 'pushed' }
}
