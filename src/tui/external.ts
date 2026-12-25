// ctrl+g: the draft in the person's own editor. The file is the only place a draft ever touches the
// disk, so it lives in a folder of its own under the stellarator home, which only this user can
// open, removed as soon as the editor is done, whatever happened (a swap file the editor left goes
// with it). A crash or SIGKILL can leave one; the interface removes those when it next starts.

import { spawnSync } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { stellaratorHome } from '../prompt.js'
import { outsideRun } from '../safety/programs.js'
import { SYSTEM_DIRS } from '../safety/sandbox.js'

/** A draft folder older than this was left by an interface that is gone. */
const LEFT_AFTER_MS = 24 * 60 * 60 * 1000

/** `$VISUAL`, else `$EDITOR`, else vi: the same order git and the shell follow. */
export function editorOf(env: NodeJS.ProcessEnv): string {
  return env.VISUAL?.trim() || env.EDITOR?.trim() || 'vi'
}

/**
 * Runs the editor on `text` and waits for it, holding the terminal: the caller has handed it over.
 * The text it saved, or why there is none. A final line break the editor added is no change.
 * `project`: the folder the session works in, whose folders on PATH are not where the editor is looked for.
 */
export function editDraft(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = stellaratorHome(),
  project: string = process.cwd(),
): { text: string } | { error: string } {
  const editor = editorOf(env)
  // The tmp folder and mkdtemp's are 0700; the file is created new, 0600, so nothing else can read it.
  const tmp = join(home, 'tmp')
  mkdirSync(tmp, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(tmp, 'draft-'))
  try {
    const file = join(dir, 'draft.md')
    writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
    // As git runs it: the editor's value is a command line (`code --wait`), the file its argument. The system's
    // sh, and the editor found on the person's PATH without a folder a sandboxed command could have planted it in.
    const sh = outsideRun('sh', project, { env, personPath: true })
    if (!sh)
      return {
        error: `The editor (${editor}) could not start: sh is not in ${SYSTEM_DIRS.join(', ')}`,
      }
    const run = spawnSync(sh.file, ['-c', `${editor} "$1"`, 'sh', file], {
      stdio: 'inherit',
      env: sh.env,
    })
    if (run.error) return { error: `The editor (${editor}) could not start: ${run.error.message}` }
    if (run.status !== 0) {
      const how = run.signal ? `was stopped by ${run.signal}` : `ended with exit ${run.status}`
      return { error: `The editor (${editor}) ${how}; the draft is kept as it was.` }
    }
    const saved = readFileSync(file, 'utf8')
    return { text: !text.endsWith('\n') && saved.endsWith('\n') ? saved.slice(0, -1) : saved }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Removes the draft folders in the home's tmp folder older than a day: what a crash left. */
export function sweepDrafts(home: string = stellaratorHome(), now = Date.now()): void {
  const tmp = join(home, 'tmp')
  let names: string[]
  try {
    names = readdirSync(tmp)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith('draft-')) continue
    try {
      if (now - lstatSync(join(tmp, name)).mtimeMs > LEFT_AFTER_MS)
        rmSync(join(tmp, name), { recursive: true, force: true })
    } catch {
      // Gone already, or not ours to remove: the next start tries again.
    }
  }
}

/**
 * ctrl+z: stops this process as the terminal's own ctrl+z would (SIGTSTP, which the shell sees,
 * not SIGSTOP), with the terminal already handed back by the caller; true once `fg` brings it back.
 * Only this process stops: commands run in groups of their own and go on. A shell without job
 * control leaves the interface's group orphaned, and the kernel then drops SIGTSTP: false.
 */
export function stopHere(): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined
    const back = () => {
      clearTimeout(timer)
      resolve(true)
    }
    process.once('SIGCONT', back)
    // kill returns only once the process runs again, and the SIGCONT is then already on its way:
    // a wait started after it that ends first means nothing stopped it.
    process.kill(process.pid, 'SIGTSTP')
    timer = setTimeout(() => {
      process.off('SIGCONT', back)
      resolve(false)
    }, 200)
  })
}

/**
 * Opens a file of the project in the person's editor at a line, holding the terminal as `editDraft` does. What went
 * wrong, or nothing.
 */
export function openAt(
  path: string,
  line: number,
  env: NodeJS.ProcessEnv = process.env,
  project: string = process.cwd(),
): string | undefined {
  const editor = editorOf(env)
  const program = editor.split(/\s+/)[0]?.split('/').at(-1) ?? ''
  // How each editor takes a line: most know vi's +N.
  const at = /^(code|codium|cursor|windsurf)/.test(program)
    ? '-g "$1:$2"'
    : /^(subl|zed|hx)$/.test(program)
      ? '"$1:$2"'
      : '"+$2" "$1"'
  const sh = outsideRun('sh', project, { env, personPath: true })
  if (!sh) return `The editor (${editor}) could not start: sh is not in ${SYSTEM_DIRS.join(', ')}`
  const run = spawnSync(sh.file, ['-c', `${editor} ${at}`, 'sh', path, String(line)], {
    stdio: 'inherit',
    env: sh.env,
  })
  if (run.error) return `The editor (${editor}) could not start: ${run.error.message}`
  return run.status === 0 ? undefined : `The editor (${editor}) ended with exit ${run.status}.`
}
