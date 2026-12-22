import { homedir } from 'node:os'
import { stellaratorHome } from '../prompt.js'
import { storedFolders } from '../session/permissions.js'
import { childEnv } from '../tools/env.js'
import {
  checkedFolders,
  everBound,
  outsideEnv,
  realOr,
  SYSTEM_DIRS,
  systemProgram,
  under,
  type Writable,
  wideOf,
} from './sandbox.js'

/**
 * The real paths a sandboxed command can write besides the temporary folders, for a session started in `start`: the
 * one place this set is made. `home` is Stellarator's folder. The start folder unless it is wide (then only where
 * /tmp is bound over it), the added folders that pass the check now, and every folder bound for `start` in this
 * process: one forgotten, or failing the check later, stays, as a program planted there while it was writable does.
 * `added` is the added folders already checked for `start` now (the guard's `folders()`), which saves walking their
 * git places again; without it the stored ones are checked.
 */
export function writableOf(
  start: string,
  home: string = stellaratorHome(),
  added?: readonly string[],
): Writable {
  const real = realOr(start)
  const kept =
    wideOf(real, homedir(), home) === undefined ||
    ['/tmp', realOr('/tmp')].some((tmp) => under(real, tmp))
  const folders =
    added ??
    checkedFolders(storedFolders(home, real), {
      start: real,
      home: homedir(),
      stellaratorHome: home,
    }).folders
  return [...new Set([...(kept ? [real] : []), ...folders, ...everBound(real)])]
}

/**
 * A program Stellarator itself runs outside the sandbox (git, a clipboard tool, the shell behind $EDITOR or a
 * person's !command), taken only from the system's folders (`SYSTEM_DIRS`): never through the person's PATH, where a
 * folder may be the project's (`.venv/bin`, `node_modules/.bin`) and hold one a sandboxed command planted. Its
 * environment holds no secret (`childEnv`) and nothing `outsideEnv` strips for the writable folders (`o.writable`, else `writableOf(project)`); its PATH is the system's
 * folders, or with `personPath` the person's PATH without a folder a sandboxed command can write (what the person
 * runs by name is looked up there). Undefined when the system has no such program.
 */
export function outsideRun(
  name: string,
  project: string,
  o: { env?: NodeJS.ProcessEnv; personPath?: boolean; writable?: Writable } = {},
): { file: string; env: NodeJS.ProcessEnv } | undefined {
  const file = systemProgram(name, SYSTEM_DIRS)
  if (!file) return undefined
  const env = outsideEnv(childEnv(o.env ?? process.env), o.writable ?? writableOf(project))
  // git never fetches a partial clone's missing object, which would run the remote's program (`gitDirArgs` also
  // refuses every transport, for a git too old to know this).
  if (name === 'git') env.GIT_NO_LAZY_FETCH = '1'
  return { file, env: o.personPath ? env : { ...env, PATH: SYSTEM_DIRS.join(':') } }
}

/**
 * The flags of every git Stellarator runs, which only reads: no lock taken (nothing written in the repo), no
 * file-watcher program, no hook, no submodule walked, and the person's `safe.directory` list emptied. That list
 * matters only when git searches for a repo; every git here names the trusted repo with `--git-dir`, so the trust
 * record, not git's ownership check, decides which repo it reads.
 */
export const SAFE_GIT = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'submodule.recurse=false',
  '-c',
  'diff.ignoreSubmodules=all',
  '-c',
  'safe.directory=',
]
