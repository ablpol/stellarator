import { childEnv } from '../tools/env.js'
import { outsideEnv, SYSTEM_DIRS, systemProgram } from './sandbox.js'

/**
 * A program Stellarator itself runs outside the sandbox (git, a clipboard tool, the shell behind $EDITOR or a
 * person's !command), taken only from the system's folders (`SYSTEM_DIRS`): never through the person's PATH, where a
 * folder may be the project's (`.venv/bin`, `node_modules/.bin`) and hold one a sandboxed command planted. Its
 * environment holds no secret (`childEnv`) and nothing `outsideEnv` strips for `project`; its PATH is the system's
 * folders, or with `personPath` the person's PATH without a folder a sandboxed command can write (what the person
 * runs by name is looked up there). Undefined when the system has no such program.
 */
export function outsideRun(
  name: string,
  project: string,
  o: { env?: NodeJS.ProcessEnv; personPath?: boolean } = {},
): { file: string; env: NodeJS.ProcessEnv } | undefined {
  const file = systemProgram(name, SYSTEM_DIRS)
  if (!file) return undefined
  const env = outsideEnv(childEnv(o.env ?? process.env), project)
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
