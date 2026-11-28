import type { FileHandle } from 'node:fs/promises'
import type { Guard } from '../safety/containment.js'
import type { Hands } from '../safety/hands.js'
import { GIT_CONFIG, secretVariable } from '../safety/redact.js'

/**
 * The person's files a command changed with their say-so: each path relative to the folder the session works in,
 * how many of the person's lines are gone (null when no copy was kept to count them against), and whether the
 * file is gone too.
 */
export interface PersonChanged {
  how: 'sandbox' | 'outside'
  job: number
  files: { path: string; gone: number | null; removed: boolean }[]
}

/** What the local tools work in: the person's folder, a folder for their own files, the clock. */
export interface ToolEnv {
  /** Where commands start and relative paths resolve until a command changes directory. */
  cwd: string
  /** Where the tools keep their own files (jobs' logs, the carried directory). */
  stateDir: string
  /** When the run ends, on `now`'s clock; results then show the time left. */
  deadlineMs?: number
  now?(): number
  /**
   * Awaited before `edit` or `write` changes a file (a snapshot); a throw stops the change. With a guard, `from`
   * is the checked open file (read it from its start), or null for a file that does not exist yet. `command`: it
   * is awaited before a command the person let change the file, not before the agent's own write.
   */
  beforeWrite?(absPath: string, from?: FileHandle | null, command?: boolean): Promise<void>
  /**
   * Awaited with what a command the person let change their uncommitted files (`person_files`, or outside the
   * sandbox) did to them, once it has ended within its call: the session keeps it among its events.
   */
  personChanged?(event: PersonChanged): Promise<void>
  /** The containment's guard for this turn; without one, commands and files run unguarded, as before. */
  guard?: Guard
  /**
   * With a guard, in a git project: which files hold the person's uncommitted work. Sandboxed commands cannot
   * change those, and `edit` and `write` tell it each write they make.
   */
  hands?: Hands
  /**
   * Without a guard: awaited with the real path of a file `read` shows from outside `cwd`, so the session's sources
   * list it should it be resumed with the sandbox (with a guard, the guard records it).
   */
  sourced?(path: string): Promise<void>
}

/**
 * `env` without the variables that hold a secret by their name or by their value's shape (redact.ts
 * `secretVariable`): a command never gets a key it could print or send.
 */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // git's GIT_CONFIG_COUNT, KEY_n and VALUE_n work only together: all of them go when any value is a secret.
  const git = Object.entries(env).filter(([name]) => GIT_CONFIG.test(name))
  const gitSecret = git.some(([name, value]) => secretVariable(name, value))
  return Object.fromEntries(
    Object.entries(env).filter(([name, value]) =>
      GIT_CONFIG.test(name) ? !gitSecret : !secretVariable(name, value),
    ),
  )
}
