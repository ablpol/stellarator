import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { type FunctionTool, ToolError, tool } from '../engine/tool.js'
import { gone, type Held } from '../safety/hands.js'
import { escapeCommand } from '../safety/policy.js'
import { outsideEnv, type SandboxSpec, SYSTEM_DIRS, systemProgram } from '../safety/sandbox.js'
import { childEnv, type PersonChanged, type ToolEnv } from './env.js'

/**
 * The shell tools, a port of the terminal connector of our benchmark runs:
 *
 *   bash         runs a command as a job, detached from the call, and waits for it. A command that
 *                outlives its wait is not stopped: it goes on, and the result says how to look again.
 *   bash_output  waits for such a job and returns what it printed since the last look.
 *
 * A job is `bash -c` in its own process group, its stdout and stderr in one log file under the
 * state folder, so its output never sits in memory; its pid goes in a file beside the log, for a
 * later turn's shell. The state folder is private (0700, its files 0600). The working directory
 * carries over between bash calls: a job's EXIT trap writes where it ended, and a job that ends
 * within its own call carries that on (one that ends later, in the background, does not).
 * Variables do not carry over. Every result ends with the jobs still running and, with a
 * deadline, the time left.
 */

const WAIT_DEFAULT = 30
const WAIT_MAX = 600
const OUTPUT_MAX = 10_000
/** The most of a job's new output one call reads from its log: the newest, when there is more. */
const READ_MAX = 200_000
/** A wait ends this long before the run's deadline, so its result still reaches the model. */
const DEADLINE_MARGIN_MS = 5_000
/** How long `close` gives jobs to end on SIGTERM before it sends SIGKILL. */
const CLOSE_GRACE_MS = 2_000
/** How long `stop` waits for a killed job's end to be seen. */
const STOP_WAIT_MS = 3_000
/** How long a sandboxed job's group may take to go once its command has ended. */
const SETTLE_MS = 300

/**
 * One job's shell. The EXIT trap is written with the file it writes the directory to ($1, the
 * job's own) already in it, since the command may change $1. A job stopped by a signal ends with
 * the signal's exit code, as in a terminal. The command comes in a variable (COMMAND_VAR), taken
 * out of the environment before it runs, and never as an argument: with its text on the shell's own
 * command line, the command's `pkill -f <text>` ended the shell running it and `pgrep -f` counted it.
 */
const COMMAND_VAR = 'STELLARATOR_COMMAND'
const START =
  'trap "c=\\$?; (umask 077; pwd > $(printf %q "$1")) 2>/dev/null; exit \\$c" EXIT; ' +
  "trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP; " +
  `__command=$${COMMAND_VAR}; unset ${COMMAND_VAR}; set --; eval "$__command"`

/**
 * START for a command outside the sandbox with a guard: it runs only in the folder the guard judged ($2, a real
 * path). Node changes to the folder by name, so a link swapped in after the check would move it elsewhere.
 */
const START_CHECKED =
  '[ "$(pwd -P)" = "$2" ] || { echo "The folder $2 changed after it was checked; the command did not run." >&2; exit 126; }; ' +
  START

/** The real path, in the on-disk letter case on macOS (as `pwd -P` gives it), or the path when it has none. */
const realOr = (path: string) => {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}
/** The most a job's directory file may hold: a path, never a file's content. */
const CWD_MAX = 4096

/** What `bash`'s description adds when commands run in the sandbox. */
const SANDBOX =
  "Commands run in a sandbox. They can write only in the project and /tmp (the project's .git is " +
  'read-only), cannot see credential folders, and reach the network only through a proxy that allows ' +
  'package registries and hosts the person allowed. When a command needs more (git push, gh, a cloud ' +
  'CLI, writing elsewhere), call bash with outside_sandbox and the person is asked. A process a command ' +
  'leaves in the background ends with that command: run a server as its own command, which goes on as ' +
  "a job. Commands cannot read jobs' logs: use bash_output, or the tool read. Commands cannot see each other's " +
  'processes: stop a job with bash_output and stop.'

/** What it adds in a git project, where the person's uncommitted work is held. */
const HELD =
  " Files that hold the person's uncommitted work are read-only to sandboxed commands: change one with " +
  'edit, or name it in person_files and the person is asked.'
/** A file the person's work is in is not copied before a command outside the sandbox when it is larger. */
const COPY_MAX = 16 * 1024 * 1024
/** How many bytes of the person's files are held in memory to count the lines a command took. */
const COMPARE_MAX = 64 * 1024 * 1024
/** How many paths a note names before it counts the rest. */
const NAMED_MAX = 10

/** What it adds when the sandbox cannot run. */
const UNSANDBOXED =
  'The sandbox cannot run here: every command runs outside it after the person agrees.'

/**
 * A command that opens with `sleep N` and goes on after it (`;`, `&&`, a new line) or ends there. Not one in the
 * background, with a redirection, or with `||` after it.
 */
const LEADING_SLEEP = /^\s*sleep[ \t]+(\d+(?:\.\d+)?)s?[ \t]*(?:;|&&|\n|$)/
/** How often a held sleep looks at what it waits for. */
const NAP_POLL_MS = 500

const WAIT = z
  .number()
  .optional()
  .describe(`Seconds to wait; ${WAIT_DEFAULT} when left out, ${WAIT_MAX} at most.`)

/** How a job's command ended: its exit code, or the signal that ended it. */
export interface JobEnd {
  code: number | null
  signal: NodeJS.Signals | null
}

interface Job {
  number: number
  command: string
  started: number
  pid: number
  log: string
  /** How much of the log the model has seen. */
  offset: number
  end?: JobEnd
  ended: Promise<JobEnd>
  /** Whether a result has said it ended. */
  reported: boolean
  /** Its process group was seen gone: never signalled again, since the pid may be reused. */
  gone?: boolean
  /** It runs in the sandbox, whose init ignores SIGTERM: it is stopped with SIGKILL. */
  sandboxed?: boolean
  /** The last look left out a line it cut whose end it had not seen: its rest is left out too. */
  cut?: boolean
}

/**
 * The text, or its first and last 5,000 characters with a note of what was cut between; a
 * finished command's note names its log, where the whole output is. The cuts fall between lines: a
 * line the 5,000 characters would cut is left out whole, so a key on it is redacted whole or not shown.
 */
function clip(text: string, log?: string): string {
  if (text.length <= OUTPUT_MAX) return text
  const half = OUTPUT_MAX / 2
  const head = Math.max(text.lastIndexOf('\n', half - 1), 0)
  const next = text.indexOf('\n', text.length - half - 1)
  const tail = next === -1 ? text.length : next + 1
  const cut = (tail - head).toLocaleString('en-US')
  const where = log ? `; the whole output is in ${log}` : ''
  return `${text.slice(0, head)}\n[... ${cut} characters cut${where} ...]\n${text.slice(tail)}`
}

/** A text's first line, at most `max` characters: how a command is named in one line. */
export function firstLine(text: string, max: number): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length <= max ? line : `${line.slice(0, max - 3)}...`
}

const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * The folder the file tools resolve relative paths against: the one the last ended command left
 * in `stateDir` (after a `cd`), else `cwd`. The interface reads it to name files as they do.
 */
export function shellCwd(stateDir: string, cwd: string): string {
  try {
    const dir = readFileSync(join(stateDir, 'cwd'), 'utf8').replace(/\n$/, '')
    if (dir && isDir(dir)) return dir
  } catch {
    // No command has ended yet.
  }
  return cwd
}

/** Whether any process of the group still exists. */
export const groupExists = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * The command that stops a job left running, as the person is told it. A sandboxed job's group holds the PID
 * namespace's init, which ignores SIGTERM, and its command runs in a session of its own, which never sees it:
 * SIGKILL to the group ends the init, and the namespace with it (as `close` does).
 */
export const stopCommand = (job: { pid: number; sandboxed: boolean }) =>
  job.sandboxed ? `kill -s KILL -- -${job.pid}` : `kill -- -${job.pid}`

const signalGroup = (pgid: number, signal: NodeJS.Signals) => {
  try {
    process.kill(-pgid, signal)
  } catch {
    // The group is already gone.
  }
}

/**
 * Stops a job a turn left running, its whole group: SIGTERM (SIGKILL in the sandbox), then SIGKILL for what is left
 * after a grace; settles once the group is seen gone. `lives` is asked again before each signal: the group may have
 * ended meanwhile and its pid been taken.
 */
export async function stopLeft(
  job: { pid: number; sandboxed: boolean },
  lives: () => boolean,
): Promise<void> {
  const gone = async (ms: number, step: number) => {
    const until = Date.now() + ms
    while (lives() && Date.now() < until) await new Promise((r) => setTimeout(r, step))
  }
  if (lives()) signalGroup(job.pid, job.sandboxed ? 'SIGKILL' : 'SIGTERM')
  await gone(CLOSE_GRACE_MS, 50)
  if (lives()) signalGroup(job.pid, 'SIGKILL')
  await gone(1_000, 20)
}

/** Clock ticks per second in /proc (USER_HZ, 100 on every architecture Linux gives Node). */
const TICKS = 100

/**
 * Whether the process `pid` started after `ms` (a time in ms since the epoch): then it is not the one whose pid
 * was written at `ms`, but a later one that took the number. False where that cannot be read (not Linux, or no
 * such process: a group the pid names then still holds the job's own processes, since a pid in use as a group's
 * id is not given out again).
 */
export function startedAfter(pid: number, ms: number): boolean {
  if (process.platform !== 'linux') return false
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    const boot = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1])
    // A second of slack: the boot time is whole seconds.
    return (boot + ticks / TICKS) * 1000 > ms + 1000
  } catch {
    return false
  }
}

/**
 * Whether every process in group `pgid` is dead and waiting to be reaped: where PID 1 does not reap (a container's),
 * what an ended job leaves can stay in its group for good, bubblewrap's own init among them. False where /proc
 * cannot say (not Linux), so the group counts as alive.
 */
function onlyDead(pgid: number): boolean {
  if (process.platform !== 'linux') return false
  // Twice: a process can fork after the list was read and end before its stat is, so one scan can see only the
  // dead while its child runs on; that child is in the next list.
  return scanDead(pgid) && scanDead(pgid)
}

function scanDead(pgid: number): boolean {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    let stat: string
    try {
      stat = readFileSync(`/proc/${name}/stat`, 'utf8')
    } catch {
      // It ended while the list was read.
      continue
    }
    // After the name in brackets: the state, the parent, then the group.
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (Number(group) === pgid && state !== 'Z' && state !== 'X') return false
  }
  return true
}

/**
 * Whether process group `pgid` holds a live process: not gone, and not only the dead entries a PID 1 that does not
 * reap (a container's) leaves of a job's orphans.
 */
export const groupLives = (pgid: number) => groupExists(pgid) && !onlyDead(pgid)

/**
 * Whether a job's group still lives; once it is seen gone, the job is marked and never asked. A group left with
 * only dead entries after its job ended counts as not living, so close need not wait on it, but is asked again
 * each time: the scan can miss a process, and while the dead entries stay the pid is not given out again.
 */
const alive = (job: Job) => {
  if (!job.gone && !groupExists(job.pid)) job.gone = true
  return !job.gone && !(job.end && onlyDead(job.pid))
}

/**
 * The process group of job `number` in the shell folder `stateDir` while that job still runs: undefined when its pid
 * file is missing, its group is gone, or the pid now names a later process. Null when it never had a pid file.
 */
function jobGroup(stateDir: string, number: number): number | undefined | null {
  const file = join(stateDir, `job-${number}.pid`)
  let pid: number
  let written: number
  try {
    pid = Number(readFileSync(file, 'utf8'))
    written = statSync(file).mtimeMs
  } catch {
    return null
  }
  if (!(pid > 0) || !groupExists(pid)) return undefined
  // Only the pid's start time says whether it is still the job: the job's own cwd file proves
  // nothing, since a sandboxed job may write it.
  return startedAfter(pid, written) ? undefined : pid
}

/** The numbers of the jobs in the shell folder `stateDir` that still run, by their pid files. */
export function runningJobs(stateDir: string): number[] {
  let names: string[] = []
  try {
    names = readdirSync(stateDir)
  } catch {
    return []
  }
  return names
    .map((name) => Number(/^job-(\d+)\.pid$/.exec(name)?.[1] ?? 0))
    .filter((n) => n > 0 && typeof jobGroup(stateDir, n) === 'number')
    .sort((a, b) => a - b)
}

/** Whether a job in the shell folder `stateDir` still runs: its pid file names a group with a live process. */
export function jobsLive(stateDir: string): boolean {
  return runningJobs(stateDir).some((n) => {
    const pid = jobGroup(stateDir, n)
    return typeof pid === 'number' && groupLives(pid)
  })
}

/**
 * A command's environment: no secret-named variable, and STELLARATOR_SESSION=1, by which a Stellarator the agent
 * starts knows it is nested (it then refuses to use the person's Polytrope account; a guard, not the boundary).
 */
const commandEnv = (): NodeJS.ProcessEnv => ({ ...childEnv(process.env), STELLARATOR_SESSION: '1' })

export function shellTools(env: ToolEnv): {
  tools: FunctionTool[]
  cwd(): string
  running(): {
    number: number
    pid: number
    command: string
    log: string
    ended: Promise<JobEnd>
    started: number
    sandboxed: boolean
  }[]
  /** The job a bash or bash_output call is waiting on now, for a live view of its log. */
  current(): { log: string } | null
  /**
   * The logs nothing writes any more: of the jobs that ended and, outside the sandbox, whose process group is
   * gone too (in the sandbox a command's background processes end with it).
   */
  endedLogs(): string[]
  /** Kills every job's group at once, for a second interrupt that leaves without waiting. */
  kill(): void
  close(): Promise<void>
} {
  const now = env.now ?? Date.now
  const { guard, hands } = env
  /** A path as notes show it: from the project's folder. */
  const shown = (path: string) =>
    escapeCommand(relative(realOr(env.cwd), path)).replace(/[[\]]/g, '\\$&')
  const list = (paths: string[]) =>
    paths.slice(0, NAMED_MAX).map(shown).join(', ') +
    (paths.length > NAMED_MAX ? ` and ${paths.length - NAMED_MAX} more` : '')
  const sizeOf = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.size ?? 0
  /** A regular file's bytes, read without following a link; null when it is not there. */
  const readOr = (path: string): Buffer | null => {
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        return fstatSync(fd).isFile() ? readFileSync(fd) : null
      } finally {
        closeSync(fd)
      }
    } catch {
      return null
    }
  }
  /** Hard-linked files of the person's already named in a result. */
  const linkedNoted = new Set<string>()
  /**
   * The `person_files` of a call as real paths with the person's uncommitted lines: each must be a file that
   * holds the person's work, and the command must be a sandboxed one.
   */
  const namedFiles = async (held: Held, dir: string, paths: string[] = [], outside: boolean) => {
    if (paths.length === 0 || !hands) return []
    if (outside || !guard?.sandboxed) {
      throw new ToolError(
        'person_files is for sandboxed commands.',
        'Outside the sandbox the person is asked about the command itself: leave person_files out.',
      )
    }
    const real = [...new Set(paths.map((p) => realOr(resolve(dir, p))))]
    const not = real.filter((p) => !held.files.includes(p))
    if (not.length > 0) {
      throw new ToolError(
        `Not held as the person's uncommitted work: ${list(not)}.`,
        'Leave them out of person_files: a sandboxed command can change them already, if they are in the project.',
      )
    }
    const big = real.filter((p) => sizeOf(p) > COPY_MAX)
    if (big.length > 0) {
      throw new ToolError(
        `${list(big)}: over 16 MiB, so no copy can be kept before a command changes it.`,
        'Ask the person to make that change themselves.',
      )
    }
    const lines = await hands.lines(real)
    return real.map((path) => ({ path, lines: lines.get(path) ?? null }))
  }
  // With a guard, a command outside the sandbox runs the system's bash, never one found on PATH: a folder there
  // (a project's .venv/bin, node_modules/.bin, a relative entry) may hold a bash a sandboxed command planted.
  const outsideBash = guard ? systemProgram('bash') : 'bash'
  /** In the sandbox, how a result tells the model to stop job `number`: commands cannot see it. */
  const howToStop = (number: number) =>
    `stop it with the tool bash_output and {"job": ${number}, "stop": true}`
  const jobs = new Map<number, Job>()
  // A session's later shells share its folder: their jobs go on from the highest number there, so
  // no log of an earlier turn (a job still running among them) is reused.
  let count = 0
  try {
    for (const name of readdirSync(env.stateDir)) {
      const number = Number(/^job-(\d+)\.log$/.exec(name)?.[1] ?? 0)
      count = Math.max(count, number)
    }
  } catch {
    // No job has run in this folder yet.
  }
  /** Jobs numbered up to this were started by earlier turns of the session. */
  const earlierJobs = count
  const cwdFile = join(env.stateDir, 'cwd')
  const logOf = (number: number) => join(env.stateDir, `job-${number}.log`)
  let carried: string | undefined
  /** Per command, a digest of its last result: the same command giving the same result loops. */
  const lastResult = new Map<string, string>()

  /**
   * The directory a job that ended within its own call left, carried on to later calls. A sandboxed command may
   * write that file, so it is opened without following a link and must be a short regular file: a link to a
   * credential file would otherwise carry its content into a note.
   */
  const carry = (job: Job) => {
    try {
      const fd = openSync(
        `${job.log.slice(0, -'.log'.length)}.cwd`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      let text: string
      try {
        const st = fstatSync(fd)
        if (!st.isFile() || st.size > CWD_MAX) return
        const buffer = Buffer.alloc(CWD_MAX)
        text = buffer.subarray(0, readSync(fd, buffer, 0, CWD_MAX, 0)).toString('utf8')
      } finally {
        closeSync(fd)
      }
      const dir = text.replace(/\n$/, '')
      if (!dir || !isAbsolute(dir)) return
      carried = dir
      writeFileSync(cwdFile, dir, { mode: 0o600 })
    } catch {
      // The job left no directory (it was killed): nothing changes.
    }
  }

  const earlierGroup = (number: number) => jobGroup(env.stateDir, number)

  /** What a later turn's shell says of a job an earlier turn started, or undefined if none did. */
  const earlier = (number: number): string | undefined => {
    const log = logOf(number)
    const pid = earlierGroup(number)
    if (pid === null) {
      return statSync(log, { throwIfNoEntry: false })
        ? `job ${number} was started by an earlier turn of this session. Its output is in ${log}.`
        : undefined
    }
    if (pid === undefined) {
      return `job ${number} was started by an earlier turn of this session and has ended. Its output is in ${log}.`
    }
    if (guard) {
      // In the sandbox commands cannot see the log; the tool read can.
      const look = guard.sandboxed
        ? 'read it with the tool read (commands cannot see it)'
        : `read the end with \`tail -n 50 ${log}\``
      return (
        `job ${number} was started by an earlier turn of this session and still runs (pid ${pid}); ` +
        `this turn cannot wait on it. Its output goes to ${log}: ${look}. ` +
        `${howToStop(number)}.`
      )
    }
    return (
      `job ${number} was started by an earlier turn of this session and still runs (pid ${pid}); ` +
      `this turn cannot wait on it. Its output goes to ${log}: read the end with \`tail -n 50 ${log}\`. ` +
      `\`kill -0 -- -${pid}\` succeeds while it runs; stop it with \`kill -- -${pid}\`.`
    )
  }

  /**
   * Whether a sandboxed job of this session still runs: it could change folders or plant a program while an
   * outside command is judged, so no remembered prefix applies. An earlier turn's job counts whatever it was.
   */
  const busy = () =>
    [...jobs.values()].some((job) => job.sandboxed && alive(job)) ||
    Array.from({ length: earlierJobs }, (_, i) => earlierGroup(i + 1)).some(
      (pid) => typeof pid === 'number',
    )

  /** The directory the last ended command left, if any. */
  const carriedDir = () => {
    try {
      const dir = readFileSync(cwdFile, 'utf8').replace(/\n$/, '')
      if (dir) carried = dir
    } catch {
      // No command has ended yet.
    }
    return carried
  }
  const cwd = () => {
    const dir = carriedDir()
    return dir !== undefined && isDir(dir) ? dir : env.cwd
  }

  /** The wait a call gets: what it asked for, never past the deadline less the margin. */
  const waitOf = (asked: number | undefined) => {
    const wait =
      asked === undefined ? WAIT_DEFAULT : Math.min(Math.max(Math.floor(asked), 1), WAIT_MAX)
    if (env.deadlineMs === undefined) return wait
    return Math.max(
      1,
      Math.min(wait, Math.floor((env.deadlineMs - now() - DEADLINE_MARGIN_MS) / 1000)),
    )
  }

  /** Waits until the job ends, `ms` pass or the run is aborted. */
  const waitEnd = (job: Job, ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      if (signal.aborted) return done()
      timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
      void job.ended.then(done)
    })

  /**
   * The log's bytes since the last look, at most the newest READ_MAX of them, in whole lines (a carriage return
   * ends one too): redaction runs per result, so a key printed on one line is never shown in part. After a cut,
   * the line it cut is left out whole (it is only in the log, and the note of earlier bytes counts it), and so is
   * the rest of a line an earlier look left out. While the job `running`, its unfinished last line waits for its
   * end.
   */
  const readNew = (job: Job, running: boolean) => {
    const fd = openSync(job.log, 'r')
    try {
      const size = fstatSync(fd).size
      // A log the command truncated is read again from its start.
      let from = job.offset > size ? 0 : job.offset
      let skipped = 0
      if (size - from > READ_MAX) {
        skipped = size - from - READ_MAX
        from = size - READ_MAX
      }
      const buffer = Buffer.alloc(size - from)
      let filled = 0
      while (filled < buffer.length) {
        const read = readSync(fd, buffer, filled, buffer.length - filled, from + filled)
        if (read === 0) break
        filled += read
      }
      const isBreak = (byte: number | undefined) => byte === 0x0a || byte === 0x0d
      let start = 0
      if (skipped > 0 || job.cut) {
        const next = buffer.subarray(0, filled).findIndex(isBreak)
        start = next === -1 ? filled : next + 1
        job.cut = next === -1
      }
      let end = filled
      if (running) {
        while (end > start && !isBreak(buffer[end - 1])) end--
      }
      job.offset = from + end
      return { body: buffer.subarray(start, end).toString('utf8'), skipped: skipped + start }
    } finally {
      closeSync(fd)
    }
  }

  const footer = (current: number, notes: string[]) => {
    const ended: string[] = []
    const running: string[] = []
    for (const job of jobs.values()) {
      if (job.number === current || job.reported) continue
      if (job.end) {
        job.reported = true
        const how =
          job.end.code === null ? 'was killed' : `has ended with exit code ${job.end.code}`
        ended.push(`[job ${job.number} ${how}: its output is in ${job.log}]`)
        continue
      }
      const age = Math.floor((now() - job.started) / 1000)
      running.push(
        `[job ${job.number} still running after ${age} s: ${firstLine(job.command, 60)}]`,
      )
    }
    const lines = [...notes, ...ended, ...running]
    if (env.deadlineMs !== undefined) {
      const left = env.deadlineMs - now()
      lines.push(
        left <= 0
          ? '[time is up]'
          : left < 120_000
            ? `[time left: ${Math.floor(left / 1000)} s]`
            : `[time left: ${Math.floor(left / 60_000)} min]`,
      )
    }
    return lines.map((line) => `\n${line}`).join('')
  }

  /**
   * A command that opens with a sleep while something an earlier command started still runs is waiting for it: in
   * the fourth Terminal-Bench run a fifth of the agent's time (110 of 581 minutes) went to `sleep 240; tail log`
   * on work that had often ended. The sleep is held here in place of the shell: it ends when one of those jobs has
   * nothing running any more, and the rest of the command runs then. A sleep longer than the call waits is left to
   * the shell, where it goes on as a job; so is one when nothing of ours runs.
   */
  const nap = async (command: string, wait: number, signal: AbortSignal) => {
    const found = LEADING_SLEEP.exec(command)
    const seconds = Number(found?.[1])
    if (!found || !(seconds > 0) || seconds > wait) return undefined
    const watched = [...jobs.values()].filter(alive)
    if (watched.length === 0) return undefined
    const from = now()
    let over: Job | undefined
    while (!over && !signal.aborted && now() - from < seconds * 1000) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(NAP_POLL_MS, seconds * 1000 - (now() - from))),
      )
      over = watched.find((job) => !alive(job))
    }
    const took = Math.floor((now() - from) / 1000)
    return {
      rest: command.slice(found[0].length),
      took,
      note: over
        ? `[job ${over.number} has nothing running any more: the sleep ended after ${took} s of ${seconds}]`
        : undefined,
    }
  }

  /** The job a call waits on now. */
  let waitingOn: Job | null = null
  /** Waits for a job, then says how it stands, what it printed since the last look, and the rest. */
  const report = async (
    job: Job,
    wait: number,
    signal: AbortSignal,
    notes: string[] = [],
    /** More notes, worked out once the wait is over. */
    after?: () => Promise<string[]>,
  ) => {
    if (!job.end) {
      waitingOn = job
      try {
        await waitEnd(job, wait * 1000, signal)
      } finally {
        waitingOn = null
      }
    }
    if (after) notes = [...notes, ...(await after())]
    if (guard) notes = [...notes, ...guard.notes()]
    // The end is read before the log, so an ended job's output is all there.
    const end = job.end
    const { body, skipped } = readNew(job, !end)
    let first: string
    if (!end && signal.aborted) {
      // The run's stop ends its jobs (the command's `close`): this one does not go on.
      first =
        `interrupted: the run was stopped while job ${job.number} (pid ${job.pid}) ran, and the job ` +
        'is ended. ' +
        `Its output so far is in ${job.log}.`
    } else if (!end) {
      first =
        `still running as job ${job.number} (pid ${job.pid}) after ${wait} s. It goes on. ` +
        `To look again, call the tool bash_output with {"job": ${job.number}} (it is a tool, ` +
        `not a shell command); ${guard ? howToStop(job.number) : `to stop it, run \`kill -- -${job.pid}\``}. ` +
        `Its whole output is in ${job.log}.`
    } else {
      job.reported = true
      first =
        end.code !== null
          ? `exit code: ${end.code}`
          : `ended without an exit code: it was killed by ${end.signal}`
    }
    const text = skipped
      ? `[... ${skipped.toLocaleString('en-US')} earlier bytes are only in ${job.log} ...]\n${body}`
      : body
    return {
      result: `${first}\n${text ? clip(text, end && job.log) : '[no output]'}${footer(job.number, notes)}`,
      digest: createHash('sha256')
        .update(`${end ? (end.code ?? end.signal) : 'running'}\n${text}`)
        .digest('base64'),
    }
  }

  const bashBase = z.object({
    command: z.string().describe('The bash command to run.'),
    wait_sec: WAIT,
  })
  const bashGuarded = bashBase.extend({
    outside_sandbox: z
      .boolean()
      .optional()
      .describe('Run the command outside the sandbox; the person is asked first.'),
    prefix: z
      .string()
      .optional()
      .describe(
        'With outside_sandbox: the start of the command the person may allow from now on (such as "git push"); the whole command when left out.',
      ),
  })
  const bashHeld = bashGuarded.extend({
    person_files: z
      .array(z.string())
      .max(NAMED_MAX)
      .optional()
      .describe(
        "Files holding the person's uncommitted work that this sandboxed command must change; the person is asked, and a copy of each is kept first. The command is stopped if it still runs when the call returns.",
      ),
  })
  const bash = tool({
    name: 'bash',
    description:
      'Runs a bash command on the machine and returns its exit code and its output (stdout ' +
      'and stderr together). The working directory carries over from one call to the next; ' +
      'variables and other shell state do not. The call waits up to wait_sec seconds. A ' +
      'command still running then is not stopped: it goes on as a job, and the result gives ' +
      'its number, what it printed so far and how to look at it again or stop it. A sleep ' +
      'that opens a command ends early once something an earlier command left running has ' +
      'finished, so sleep as long as the work may take, with a wait_sec that covers the sleep. Commands ' +
      "get no keyboard: answer a program's questions with flags, a pipe, a here-document or " +
      `expect. Output longer than ${OUTPUT_MAX.toLocaleString('en-US')} characters keeps its ` +
      `first and last ${(OUTPUT_MAX / 2).toLocaleString('en-US')}; a job's whole output stays ` +
      'in its log file.' +
      (guard ? ` ${guard.sandboxed ? SANDBOX + (hands ? HELD : '') : UNSANDBOXED}` : ''),
    // The sandbox's fields only with a guard: without one the schema is as it always was.
    inputSchema: (guard
      ? guard.sandboxed && hands
        ? bashHeld
        : bashGuarded
      : bashBase) as typeof bashHeld,
    // Running the same command again is a loop only when it gave the same result last time: a
    // test run again after an edit is progress.
    loopKey: (input) => [input.command, lastResult.get(String(input.command)) ?? null],
    execute: async ({ command, wait_sec, outside_sandbox, prefix, person_files }, { signal }) => {
      if (!command.trim()) {
        throw new ToolError('The command is empty.', 'Give the bash command to run.')
      }
      let wait = waitOf(wait_sec)
      const notes: string[] = []
      // What the shell runs: the command, or what follows a sleep that was held here. Held before the person's
      // files are listed and the command is judged, so neither is stale when it starts.
      let run = command
      const napped = await nap(command, wait, signal)
      if (napped) {
        // An interrupt during the sleep stops the whole command: what follows the sleep is not started.
        if (signal.aborted) {
          return 'interrupted: the run was stopped during the sleep that opens this command; nothing after it ran.'
        }
        run = napped.rest.trim() ? napped.rest : ':'
        wait = Math.max(1, wait - napped.took)
        if (napped.note) notes.push(napped.note)
      }
      let dir = carriedDir() ?? env.cwd
      if (!isDir(dir)) {
        notes.push(`[${dir} is gone: this command ran in ${env.cwd}]`)
        dir = env.cwd
      }
      // The guard judges the real folder, and an outside command runs only there (START_CHECKED).
      if (guard) dir = realOr(dir)
      guard?.callStarted()
      // The person's uncommitted files, found before the command is judged: its card says how many there are.
      let held: Held | undefined
      try {
        if (guard && hands) {
          held = await hands.person()
          // A .git that is not the one first trusted here: the person says whether git may run on it.
          if (held.untrusted) {
            const answer = await guard.trustRepo(held.untrusted, signal)
            // Refused in the person's place (Auto) is not the person's no: kept untrusted, and asked in Ask.
            if (answer !== 'refused') await hands.trust(answer)
            held = await hands.person()
          }
          if (held.unasked) {
            // Held meanwhile by the repo a folder above trusts, where there is one.
            const none =
              held.off === undefined ? '' : ": none of the person's files is held for this command"
            notes.push(
              `[The git repository at ${shown(held.unasked)} is not trusted, and the person is not asked to trust it while a job still runs that could change it${none}.]`,
            )
          } else if (held.off !== undefined && held.off !== 'not a git project') {
            // A repo git may not run on (not trusted, changed, where commands can write): said, not hidden.
            const why = firstLine(held.off, 300)
            notes.push(
              held.files.length > 0
                ? `[The person's uncommitted files could not be listed again (${why}): those held before stay held for this command, and no others.]`
                : `[None of the person's uncommitted files is held for this command: ${why}.]`,
            )
          }
        }
      } catch (error) {
        // Said, not hidden: this command runs with none of the person's files held.
        notes.push(
          `[The person's uncommitted files could not be listed (${firstLine((error as Error).message, 200)}): none is held for this command.]`,
        )
      }
      const named = held ? await namedFiles(held, dir, person_files, outside_sandbox === true) : []
      const outsideRun = outside_sandbox === true || guard?.sandboxed === false
      let large = held && outsideRun ? held.files.filter((p) => sizeOf(p) > COPY_MAX) : []
      const how = guard
        ? await guard.command(
            {
              command,
              cwd: dir,
              outside: outside_sandbox === true,
              prefix,
              busy: busy(),
              ...(held && { person: { held: held.files.length, large: large.length, named } }),
            },
            signal,
          )
        : 'outside'
      // The person may have saved files while a card was open: what is held is what is theirs now.
      if (held && hands && (named.length > 0 || how === 'outside')) {
        held = await hands.person()
        if (how === 'outside') large = held.files.filter((p) => sizeOf(p) > COPY_MAX)
        const still = new Set(held.files)
        if (named.some((f) => !still.has(f.path))) {
          throw new ToolError(
            "The person's files changed while they were asked.",
            'Run the command again.',
          )
        }
      }
      if (how !== 'sandbox' && !outsideBash) {
        throw new ToolError(
          `The command could not run outside the sandbox: bash is not in ${SYSTEM_DIRS.join(', ')}.`,
          'Do the work inside the sandbox.',
        )
      }
      mkdirSync(env.stateDir, { recursive: true, mode: 0o700 })
      const number = ++count
      const log = logOf(number)
      const cwdOf = join(env.stateDir, `job-${number}.cwd`)
      // The files this command may change with the person's say-so (person_files, or all of them outside the
      // sandbox): a copy of each is kept first, and what it takes from them is reported.
      const released = how === 'sandbox' ? named.map((f) => f.path) : (held?.files ?? [])
      const protect =
        how === 'sandbox' ? (held?.files ?? []).filter((p) => !released.includes(p)) : []
      const before = new Map<string, { hash: string | null; bytes?: Buffer }>()
      let kept = 0
      for (const path of released) {
        if (large.includes(path)) {
          notes.push(`[${shown(path)} is over 16 MiB: no copy of it was kept]`)
        } else {
          await env.beforeWrite?.(path, undefined, true)
        }
        const bytes = large.includes(path) ? null : readOr(path)
        const keep = bytes !== null && kept + bytes.length <= COMPARE_MAX
        if (keep) kept += bytes.length
        before.set(path, {
          hash: bytes && createHash('sha256').update(bytes).digest('hex'),
          ...(keep && { bytes }),
        })
      }
      let spec: SandboxSpec | undefined
      if (guard && how === 'sandbox') {
        // The one file outside the project the command may write: where its EXIT trap leaves its directory.
        writeFileSync(cwdOf, '', { mode: 0o600 })
        try {
          spec = guard.spec({
            cwd: dir,
            writableFile: cwdOf,
            output: log,
            argv: ['bash', '-c', START, '_', cwdOf],
            env: { ...commandEnv(), [COMMAND_VAR]: run },
            ...(protect.length > 0 && { protect }),
          })
        } catch (error) {
          throw new ToolError(
            `The command could not run: ${(error as Error).message}.`,
            'Run it with outside_sandbox, and the person is asked.',
          )
        }
      }
      let fd: number
      try {
        fd = openSync(log, 'w', 0o600)
      } catch (error) {
        for (const extra of spec?.fds ?? []) closeSync(extra)
        throw error
      }
      let child: ReturnType<typeof spawn>
      try {
        child = spec
          ? spawn(spec.file, spec.args, {
              cwd: dir,
              detached: true,
              stdio: ['ignore', fd, fd, ...spec.fds],
              env: spec.env,
            })
          : guard
            ? spawn(outsideBash as string, ['-c', START_CHECKED, '_', cwdOf, dir], {
                cwd: dir,
                detached: true,
                stdio: ['ignore', fd, fd],
                env: { ...outsideEnv(commandEnv(), guard.writable()), [COMMAND_VAR]: run },
              })
            : spawn('bash', ['-c', START, '_', cwdOf], {
                cwd: dir,
                detached: true,
                stdio: ['ignore', fd, fd],
                env: { ...commandEnv(), [COMMAND_VAR]: run },
              })
      } finally {
        closeSync(fd)
        for (const extra of spec?.fds ?? []) closeSync(extra)
      }
      if (child.pid === undefined) {
        const [error] = (await once(child, 'error')) as [Error]
        throw new ToolError(`The command could not be started: ${error.message}.`, 'Try again.')
      }
      // A job never keeps this process alive; `close` ends it.
      child.unref()
      writeFileSync(join(env.stateDir, `job-${number}.pid`), String(child.pid), { mode: 0o600 })
      const job: Job = {
        number,
        command,
        started: now(),
        pid: child.pid,
        log,
        offset: 0,
        reported: false,
        sandboxed: how === 'sandbox',
        ended: new Promise((resolve) =>
          child.once('exit', async (code, end) => {
            // The outer bwrap can exit a moment before the namespace's init has: the end counts once the
            // group is gone or only dead, or after SETTLE_MS, when what lives on is a process the command left.
            if (how === 'sandbox') {
              for (const until = Date.now() + SETTLE_MS; Date.now() < until; ) {
                if (!groupExists(child.pid as number) || onlyDead(child.pid as number)) break
                await new Promise((r) => setTimeout(r, 50))
              }
            }
            job.end = { code, signal: end }
            resolve(job.end)
          }),
        ),
      }
      jobs.set(number, job)
      const { result, digest } = await report(job, wait, signal, notes, async () => {
        if (!held || !hands) return []
        // Write access to the person's files lasts the call: a job that kept it, or a process it left in the
        // background (`&`, nohup, setsid -f), could change them in later turns with no card, after this turn's save
        // took their bytes for the command's and /rewind's promise. SIGKILL to the group ends the PID namespace.
        const stopped = !signal.aborted && how === 'sandbox' && released.length > 0 && alive(job)
        if (stopped) {
          signalGroup(job.pid, 'SIGKILL')
          await waitEnd(job, STOP_WAIT_MS, new AbortController().signal)
        }
        if (!job.end) {
          return before.size > 0
            ? ["[The command still runs: what it changes in the person's files is not reported.]"]
            : []
        }
        const more: string[] = stopped
          ? [
              '[The command was stopped when its call returned: one given person_files does not outlive its call. Run it again with a longer wait_sec.]',
            ]
          : []
        // What a sandboxed command that ended within its call changed is the agent's from now on.
        if (how === 'sandbox') await hands.ended(held)
        const changed: PersonChanged['files'] = []
        for (const [path, was] of before) {
          const now = readOr(path)
          const hash = now && createHash('sha256').update(now).digest('hex')
          if (hash === was.hash) continue
          const lost = was.bytes ? gone(was.bytes, now) : null
          changed.push({ path: relative(realOr(env.cwd), path), gone: lost, removed: now === null })
          more.push(
            lost !== null
              ? `[${shown(path)}: ${lost} of the person's lines are gone${now ? '' : ', and the file with them'}; a copy was kept first]`
              : `[${shown(path)}, which holds the person's work, was changed]`,
          )
        }
        // Kept beside the result: the person can look back at what their say-so cost them.
        if (changed.length > 0) {
          await env.personChanged?.({
            how: how === 'sandbox' ? 'sandbox' : 'outside',
            job: number,
            files: changed,
          })
        }
        if (job.end.code !== 0 && protect.length > 0) {
          const rest = held.unheld
            ? ` ${held.unheld} more of the person's files are not held (over the limit, or with a name that is not UTF-8).`
            : ''
          more.push(
            `[These files hold the person's uncommitted work and sandboxed commands cannot change, move or delete them: ${list(protect)}. Change one with edit, or run the command again with person_files naming the ones it must change, and the person is asked.${rest}]`,
          )
        }
        const linked = held.linked.filter((p) => !linkedNoted.has(p))
        if (how === 'sandbox' && linked.length > 0) {
          for (const p of linked) linkedNoted.add(p)
          more.push(
            `[${list(linked)}: the person's work, with a second name (a hard link); a command can change it through that name.]`,
          )
        }
        return more
      })
      if (job.end) carry(job)
      lastResult.set(command, digest)
      return result
    },
  })

  const outputBase = z.object({
    job: z.number().int().describe("The job's number."),
    wait_sec: WAIT,
  })
  const outputGuarded = outputBase.extend({
    stop: z
      .boolean()
      .optional()
      .describe('Stop the job (all its processes) first, then report how it ended.'),
  })
  const bashOutput = tool({
    name: 'bash_output',
    description:
      'Waits up to wait_sec seconds for a job that bash left running, and returns what it ' +
      'printed since the last look, with its exit code once it has ended.' +
      (guard ? ' With stop, it stops the job instead of waiting.' : ''),
    // `stop` only with a guard: without one the schema is as it always was.
    inputSchema: (guard ? outputGuarded : outputBase) as typeof outputGuarded,
    // Waiting again on a job that still runs is the way to follow it, not a loop; asking again
    // about one that has ended is.
    loopKey: (input) => {
      const job = jobs.get(Number(input.job))
      return job && !job.end ? null : input.job
    },
    execute: async ({ job: number, wait_sec, stop }, { signal }) => {
      const job = jobs.get(number)
      if (stop && job) {
        if (!job.end && alive(job)) signalGroup(job.pid, 'SIGKILL')
        await waitEnd(job, STOP_WAIT_MS, new AbortController().signal)
        return (await report(job, 0, signal)).result
      }
      if (stop) {
        // A job an earlier turn started: its pid file names its process group, while it still runs.
        const pid = earlierGroup(number)
        if (pid) {
          signalGroup(pid, 'SIGKILL')
          return `job ${number} was started by an earlier turn of this session; it is stopped. Its output is in ${logOf(number)}.`
        }
      }
      const before = job ? undefined : earlier(number)
      if (before) return before
      if (!job) {
        const known = [...jobs.keys()].join(', ') || 'none yet'
        throw new ToolError(
          `job must be the number of a job bash started (${known}).`,
          "Use the number bash's result gave.",
        )
      }
      return (await report(job, waitOf(wait_sec), signal)).result
    },
  })

  return {
    tools: [bash, bashOutput],
    cwd,
    /**
     * The jobs whose process group still lives: what the command names when it leaves them
     * running. A command that ended after starting `server &` counts, since its server lives on.
     */
    current: () => waitingOn && { log: waitingOn.log },
    running: () =>
      [...jobs.values()]
        // A sandboxed job whose command ended lives on while a process it left in the background does; a dead
        // entry a PID 1 that does not reap (a container's) leaves in its group is not one (`alive`, onlyDead).
        .filter(alive)
        .map((job) => ({
          number: job.number,
          pid: job.pid,
          command: job.command,
          log: job.log,
          ended: job.ended,
          started: job.started,
          sandboxed: job.sandboxed === true,
        })),
    endedLogs: () =>
      [...jobs.values()]
        .filter((job) => job.end !== undefined && (job.sandboxed === true || !alive(job)))
        .map((job) => job.log),
    kill() {
      for (const job of jobs.values()) if (alive(job)) signalGroup(job.pid, 'SIGKILL')
    },
    /** Ends every job's process group: SIGTERM (SIGKILL in the sandbox), then SIGKILL for what is left after a grace. */
    async close() {
      const live = [...jobs.values()].filter(alive)
      // A sandboxed job's init ignores SIGTERM and the command, in its own session, never sees it.
      for (const job of live) signalGroup(job.pid, job.sandboxed ? 'SIGKILL' : 'SIGTERM')
      const until = Date.now() + CLOSE_GRACE_MS
      while (live.some(alive) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      for (const job of live) if (alive(job)) signalGroup(job.pid, 'SIGKILL')
    },
  }
}
