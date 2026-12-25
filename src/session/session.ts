import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  createReadStream,
  type Dirent,
  existsSync,
  constants as fsConstants,
  readdirSync,
  readFileSync,
  readlinkSync,
  unlinkSync,
} from 'node:fs'
import {
  appendFile,
  chmod,
  copyFile,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { newState, type SavedState } from '../engine/state.js'
import { gitOn, trustedGit } from '../safety/hands.js'
import { outsideRun } from '../safety/programs.js'
import { jobsLive } from '../tools/shell.js'

/**
 * One run's folder, `<home>/sessions/<project>/<id>/`: the saved conversation (`state.json`), an
 * append-only log (`events.jsonl`), the bytes of each file before the agent first changed it in a
 * turn (`files/<n>`, listed in `files/index.jsonl`), a digest of the bytes each of the agent's
 * writes left (`files/written.jsonl`), the system prompt it started with (`instructions.txt`), what
 * it ran with (`meta.json`), a line a turn (`turns.jsonl`), the state before each turn
 * (`turns/<n>.json`) and the shell's working folder then (`turns/<n>.cwd`), and until the next turn
 * what the last rewind wrote over, to undo it (`rewound/`). The folders are 0700
 * and the files 0600. Beside the folder, `<id>.lock` names the process using it (see `takeLock`).
 */
export interface Session {
  id: string
  dir: string
  /** The state the session was opened with, then the last one saved. */
  state: SavedState
  /** The frozen system prompt, null until `setInstructions`. */
  instructions: string | null
  /** `provider/model` the session last ran with, or undefined (a session from before this field). */
  model: string | undefined
  /** What the session last ran with, as `setModel` recorded it, and whether it is in plan mode. */
  meta: { model?: string; effort?: string; baseUrl?: string; plan?: true; local?: true }
  /** Records the model, and the effort and address it runs with (absent ones are cleared). */
  setModel(model: string, o?: { effort?: string; baseUrl?: string }): Promise<void>
  /** Records plan mode (/plan), so a restart, /resume or a crash keeps it; a fork copies it. */
  setPlan(on: boolean): Promise<void>
  /** The name `/rename` gave it, or undefined. A fork does not take it. */
  name: string | undefined
  setName(name: string): Promise<void>
  /** The turn in progress or last begun; 0 before the first. */
  turn: number
  /**
   * Starts turn `turn + 1`: keeps the state as it stands in turns/<n>.json (only the messages added
   * since the turn before, unless a compaction rewrote them), the shell's working folder in
   * turns/<n>.cwd, and a line in turns.jsonl.
   */
  beginTurn(prompt: string): Promise<number>
  /**
   * Marks the state as lap `lap` leaves it, between two tool calls or after a turn; the number `rewind` takes to come
   * back to it. The conversation is then as last saved: a call whose answer the model had not seen yet is told so.
   */
  markLap(lap: number): Promise<number>
  /** The turns that can be rewound to (those with a kept state), oldest first. */
  turns(): Promise<Turn[]>
  /**
   * Puts the conversation, the files and the shell's folder back to before turn `n`, and drops
   * those turns and their snapshots: see `Rewind`. With `preview` it only says what it would do.
   */
  rewind(n: number, o?: { preview?: boolean }): Promise<Rewind>
  /** The last rewind, while it can be undone (until the next turn begins): the prompt it went back before. */
  rewound(): Promise<{ prompt: string } | null>
  /**
   * Undoes the last rewind: the conversation, the turns, and every file it wrote over go back to
   * how it found them, unless changed since (bytes or mode): such a file is left, and the bytes the
   * rewind took from it are kept and named. With `preview` it only says what it would do.
   */
  undoRewind(o?: { preview?: boolean }): Promise<UndoRewind>
  /**
   * What the session changed: each file the agent's `edit` or `write` touched in a turn still kept,
   * with the copy of its bytes from before the first (`copy`, null when it did not exist), and the
   * files under `cwd` changed since the first turn began that have no copy (`commands`: a command's
   * or the person's work), searched as a rewind searches them. It reads only.
   */
  changes(): Promise<{
    files: { path: string; copy: string | null }[]
    commands: string[]
    partial: boolean
  }>
  /** Releases the lock. The session must not be used after. */
  close(): Promise<void>
  /**
   * Saves the state, and first records what each file snapshot since the last save now holds: the
   * loop saves as each call ends, so that is what the agent's `edit` or `write` left there.
   */
  save(state: SavedState): Promise<void>
  event(e: { type: string; [k: string]: unknown }): Promise<void>
  /**
   * Keeps the file's bytes before its first change. `from` is the file as the tools checked and opened it, read
   * from its start; null says it did not exist. Left out, the file is copied by name (no guard checked it).
   * `command`: taken before a command the person let change the file (person_files, or outside the sandbox),
   * not before the agent's own write.
   */
  snapshot(absPath: string, from?: FileHandle | null, command?: boolean): Promise<void>
  /** Stores the system prompt; a second, different text is refused unless `replace`. */
  setInstructions(text: string, o?: { replace?: boolean }): Promise<void>
}

/**
 * What a rewind to before turn `n` did, or with `preview` would do (it then writes nothing and does
 * not search for `unrestorable`). Every file `edit` or `write` changed in turn `n` or later goes
 * back to its bytes before that (one that did not exist is removed), unless someone changed it
 * after the agent's last write: such a file is never overwritten or removed. The paths are
 * relative to `cwd`.
 */
export interface Rewind {
  /** The files put back. */
  restored: string[]
  /**
   * The files left as they are: changed (bytes or mode) since the agent's last write to them, or
   * between its writes (by the person, a command, or a crash before the write was recorded), now
   * reached through a link, or that could not be written (a name too long, a read-only folder).
   */
  changed: string[]
  /**
   * Of `changed`, why some were left: `mode`, their mode changed after the agent's write; `part`,
   * a write in place failed after it began, so every name of the file holds part of it (its copy
   * in `copies` holds the bytes to put back).
   */
  why: Record<string, 'mode' | 'part'>
  /**
   * Of `restored`, the files put back to the bytes the person left in them during the turns undone,
   * kept just before the agent wrote over them, not to the bytes before turn `n`: going back further
   * would undo the person's own change.
   */
  yours: string[]
  /**
   * Of `restored`, the files put back to bytes kept just before the agent wrote over them again, whoever changed
   * them since its write before (the person, or a command such as a formatter): not to the bytes before turn `n`.
   */
  between: string[]
  /**
   * Where the bytes from before turn `n` of each file in `changed` that had any are kept: a rewind
   * leaves these copies in the session's files folder, out of the index, and never reuses their
   * numbers. Empty with `preview`.
   */
  copies: { name: string; copy: string }[]
  /**
   * Files under `cwd` modified since the turn began that have no snapshot (a command changed
   * them), at most 200; `.git` and build folders git ignores are not walked.
   */
  unrestorable: string[]
  /** The search for `unrestorable` stopped early, at 200 files or at its time limit. */
  partial: boolean
  /**
   * Folders under `cwd` the search passed over by their name (dist, build, node_modules...) as
   * build output, because git could not say whether it ignores them. Empty with `preview`.
   */
  skipped: string[]
  prompt: string
}

/** What undoing a rewind did, or with `preview` would do; as `Rewind`, the paths relative to `cwd`. */
export interface UndoRewind {
  restored: string[]
  /** Left as they are: changed since the rewind, or not writable. */
  changed: string[]
  why: Record<string, 'mode' | 'part'>
  /** Where the bytes the rewind took from each file in `changed` are kept. Empty with `preview`. */
  copies: { name: string; copy: string }[]
  /** The prompt of the turn the rewind went back before. */
  prompt: string
  /** What the rewind found changed by commands: neither it nor the undo touched them. */
  unrestorable: string[]
}

/**
 * rewound/undo.json: what a rewind wrote over, so it can be undone until the next turn begins.
 * Beside it, the ledgers as the rewind found them, and in rewound/files the bytes it wrote over.
 */
interface UndoRecord {
  prompt: string
  /**
   * Each file the rewind wrote, in order: the copy of what it found (relative to the session's
   * folder; null when nothing was there) with its mode, and the digest and mode of what it left
   * (`left` 'part' when a write in place failed part way: never the same bytes).
   */
  files: {
    path: string
    copy: string | null
    mode?: number
    left: string | null
    leftMode?: number
    /**
     * What an undo did with it, written as it goes, so one that stopped part way is run again
     * from where it stopped: put back, or left with the rewind's copy moved to `copy` (in the
     * files folder; null when it had none).
     */
    undone?: { restored: true } | { copy: string | null; why?: 'mode' | 'part' }
  }[]
  /** The turn records and copies the rewind dropped, relative to the folder: removed when the undo expires. */
  drop: string[]
  /** The rewind's `unrestorable`. */
  unrestorable: string[]
}

/** A name in `UndoRecord.drop`: only these are ever removed by it. */
const DROPPED = /^(turns\/\d+\.(json|cwd)|files\/\d+)$/

export interface Turn {
  n: number
  at: number
  /** The first 200 characters of the prompt's first line. */
  prompt: string
  /**
   * Not a turn of the person's: a place marked within or after one, as a lap of the checks ended (`markLap`), which a
   * rewind can go to as it goes to a turn.
   */
  lap?: number
}

export interface Meta {
  model?: string
  effort?: string
  baseUrl?: string
  plan?: true
  /** Kept off remote access (`--local`) for the session's life: a resume without the flag does not clear it. */
  local?: true
  name?: string
  cwd: string
  forkedFrom?: { id: string; turn: number }
  /** Made by this version or a later one: a folder with no session but such is asked whether it is trusted. */
  since?: 2
}

/**
 * A line of files/index.jsonl. One without `turn` was written before turns and counts as turn 0.
 * `mode` is the file's permission bits, kept from turn 1 on (turn 0 is never rewound to).
 */
interface Kept {
  path: string
  n: number
  existed: boolean
  turn?: number
  mode?: number
  /**
   * A second copy in its turn, of bytes the agent's write did not leave (the person changed the file after
   * it): how many of written.jsonl's lines for the path came before it, so a rewind walks only the writes since.
   */
  mid?: number
  /**
   * The second copy was taken before a command the person let change the file, which the guard let through
   * only as holding the person's own work: the bytes are the person's. Otherwise (before the agent's own
   * write) they may be a command's, a formatter's say.
   */
  person?: boolean
}

/**
 * A line of files/written.jsonl: the digest of what a turn's write left at `path` (`hash`) and of
 * what was there when it began (`from`), null if nothing, and the permission bits it left (`mode`,
 * absent when nothing was left). Lines from before `from` or `mode` lack them.
 */
interface Wrote {
  turn: number
  path: string
  hash: string | null
  from?: string | null
  mode?: number
}

/**
 * turns/<n>.json when it holds only the messages added since turn `from`, whose state held `count`;
 * the other fields are the state's own. A file without `delta` is the whole state.
 */
type TurnRecord = SavedState & { delta?: { from: number; count: number } }

const SAFE_ID = /^[A-Za-z0-9_-]+$/

let lastIdMs = 0

/**
 * A new id: the UTC time to the millisecond and 6 random hex digits, `20261120-013602-123-a1b2c3`,
 * so sorting ids by name sorts them by time. Ids made in one process never share a millisecond.
 */
function newId(): string {
  lastIdMs = Math.max(Date.now(), lastIdMs + 1)
  const t = new Date(lastIdMs).toISOString() // 2026-11-20T01:36:02.123Z
  const stamp = `${t.slice(0, 10).replaceAll('-', '')}-${t.slice(11, 19).replaceAll(':', '')}-${t.slice(20, 23)}`
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

/** The permission bits of `file`, undefined when it cannot be read. */
const modeOf = async (file: string): Promise<number | undefined> => {
  const info = await stat(file).catch(() => null)
  return info ? info.mode & 0o7777 : undefined
}

/** Every byte of the open file `from`, read from its start whatever its position, into a new 0600 file `to`. */
async function copyFrom(from: FileHandle, to: string): Promise<void> {
  const out = await open(to, 'w', 0o600)
  try {
    const buffer = Buffer.alloc(64 * 1024)
    for (let at = 0; ; ) {
      const { bytesRead } = await from.read(buffer, 0, buffer.length, at)
      if (bytesRead === 0) break
      await out.write(buffer, 0, bytesRead)
      at += bytesRead
    }
  } finally {
    await out.close()
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Writes `file` whole or not at all: a temporary file in the same folder, flushed, renamed. */
export async function writeAtomic(file: string, data: string): Promise<void> {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw new Error(`Could not write ${file}: ${message(error)}`, { cause: error })
  }
}

/** The file's text, or null when it does not exist. */
async function readIfThere(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

/**
 * The lines of an append-only `.jsonl` file, parsed, and `torn`: a last line a crash cut off in the
 * middle of its append (it has no line break), which is not parsed. A bad line before it is an
 * error, or with `skipBad` passed over.
 */
export async function readJsonl<T>(
  file: string,
  skipBad = false,
): Promise<{ rows: T[]; text: string; torn: string }> {
  const text = (await readIfThere(file)) ?? ''
  const lines = text.split('\n')
  const torn = lines.pop() ?? ''
  const rows: T[] = []
  for (const line of lines) {
    try {
      if (line !== '') rows.push(JSON.parse(line) as T)
    } catch (error) {
      if (!skipBad) throw new Error(`Could not read ${file}: ${message(error)}`, { cause: error })
    }
  }
  return { rows, text, torn }
}

/** `readJsonl`, with a torn last line dropped from the file so the next append starts clean. */
async function mendJsonl<T>(file: string, skipBad = false): Promise<T[]> {
  const { rows, text, torn } = await readJsonl<T>(file, skipBad)
  if (torn !== '') await writeAtomic(file, text.slice(0, -torn.length))
  return rows
}

const jsonl = (rows: unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

/** The folder holding the sessions of `cwd`. */
export const projectDir = (home: string, cwd: string): string =>
  join(home, 'sessions', createHash('sha256').update(cwd).digest('hex').slice(0, 16))

/**
 * Whether a job still runs in a session whose commands can write in `project` (a real path): a session of the
 * project or of a folder above it, in this process or another; `except` is a session's folder to leave out. A
 * sandboxed job keeps the mounts it started with: no read-only bind on a .git made since, and one on each of the
 * person's files held then, which a rename over the file takes away.
 */
export function jobsNear(home: string, project: string, except?: string): boolean {
  for (let dir = project; ; dir = dirname(dir)) {
    const sessions = projectDir(home, dir)
    let ids: string[] = []
    try {
      ids = readdirSync(sessions)
    } catch {
      // No session was ever opened in this folder.
    }
    for (const id of ids) {
      const session = join(sessions, id)
      if (session !== except && jobsLive(join(session, 'shell'))) return true
    }
    if (dirname(dir) === dir) return false
  }
}

/** `meta.json` of the session in `dir`, or null for a session from before it. */
export async function readMeta(dir: string): Promise<Meta | null> {
  const file = join(dir, 'meta.json')
  const text = await readIfThere(file)
  try {
    return text === null ? null : (JSON.parse(text) as Meta)
  } catch (error) {
    throw new Error(`Could not read ${file}: ${message(error)}`, { cause: error })
  }
}

/** Locks this process holds, removed as it exits if `close` was never called. */
const held = new Set<string>()
/** The newest open `Session` of each lock this process holds; an earlier one is retired. */
const owners = new Map<string, { retired: boolean }>()
const RETIRED = 'This session was opened again in this process; use the newer one.'
process.on('exit', () => {
  for (const lock of held) {
    try {
      unlinkSync(lock)
    } catch {
      // Already gone: nothing to release.
    }
  }
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const readOr = (file: string): string => {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

/**
 * When process `pid` started, as this system tells it, null when no such process runs, undefined
 * where that cannot be read (then only whether the pid runs is checked). Linux gives field 22 of
 * /proc/<pid>/stat, counted after the command's name, which may hold spaces; macOS gives it
 * through the system's ps (`outsideRun`, for `project`). A pid runs one process at a time, so pid
 * and start name a process for good. `platform` and `ps` are given by tests.
 */
export function startOf(
  pid: number,
  project: string,
  platform: string = process.platform,
  ps: typeof spawnSync = spawnSync,
): string | null | undefined {
  if (platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? undefined
    } catch (error) {
      return isMissing(error) ? null : undefined
    }
  }
  if (platform === 'darwin') {
    // ps writes the start in local time and the locale's words: run where the time zone or the
    // language differs, it would read another time for a live holder, and its lock be taken.
    // The system's ps with no secret in its environment, never one a sandboxed command planted
    // in a project folder on PATH: this runs outside the sandbox at every session open.
    const run = outsideRun('ps', project)
    if (!run) return undefined
    const out = ps(run.file, ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
      env: { ...run.env, LC_ALL: 'C', TZ: 'UTC' },
    })
    if (out.error || out.signal) return undefined
    // ps exits 1 and prints nothing for a pid with no process.
    if (out.status !== 0) return null
    const start = String(out.stdout).trim()
    if (start === '') return null
    // Anything but the C locale's `Mon Nov  2 09:12:03 2026` is a ps we do not know: unknown.
    return /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]?\d \d\d:\d\d:\d\d \d{4}$/.test(start)
      ? start
      : undefined
  }
  return undefined
}

/**
 * This machine, and on Linux its pid namespace, which a hostname does not name: a Mac's follows
 * the network, and containers on the host's network share the host's while each counts its own
 * pids. Linux's machine-id is made once per install, macOS's hardware id never changes; where
 * neither can be read, the hostname stands in, as it did before locks named the machine.
 */
let machineId: string | undefined
function machine(project: string): string {
  if (machineId !== undefined) return machineId
  let id = readOr('/etc/machine-id') || readOr('/var/lib/dbus/machine-id')
  if (process.platform === 'darwin') {
    // The system's ioreg, never one a sandboxed command planted in a project folder on PATH.
    const run = outsideRun('ioreg', project)
    const ioreg =
      run &&
      spawnSync(run.file, ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        env: run.env,
        timeout: 2000,
      })
    id = /"IOPlatformUUID" = "([^"]+)"/.exec(ioreg?.stdout ?? '')?.[1] ?? ''
  }
  let namespace = ''
  try {
    namespace = readlinkSync('/proc/self/ns/pid')
  } catch {
    // No /proc, or not Linux: one pid namespace per machine.
  }
  machineId = machineOf({ platform: process.platform, id, host: hostname(), namespace })
  return machineId
}

/**
 * The machine's name from what was read. A VM cloned from an image keeps its machine-id and the
 * init namespace's inode, so on a shared home two clones would read as one machine and take each
 * other's live locks: off macOS the hostname goes in too. A Mac's hostname follows the network,
 * so there its hardware id stands alone.
 */
export function machineOf(o: {
  platform: string
  id: string
  host: string
  namespace: string
}): string {
  const names = o.platform === 'darwin' ? [o.id || o.host] : [o.id, o.host]
  return [...names, o.namespace].filter(Boolean).join(' ')
}

/** What a lock records: the hostname (for the message), machine, pid and that process's start. */
export interface Holder {
  host: string
  machine?: string
  pid: number
  start?: string
  /** Held by the machine service for remote access (`openSession`'s `served`). */
  served?: true
}

/**
 * The lock's holder; earlier versions wrote `host:pid` or a plain pid. Null when it is neither.
 * Those earlier builds read this JSON lock as no holder, so as stale, and would take a live
 * session's lock: they were builds of this branch only, as 0.1.0 is not released, so nothing out
 * there runs them.
 */
function holderOf(text: string, here: string): Holder | null {
  try {
    const holder = JSON.parse(text) as Partial<Holder> | null
    if (
      typeof holder?.host === 'string' &&
      Number.isInteger(holder.pid) &&
      (holder.pid as number) > 0
    ) {
      return holder as Holder
    }
  } catch {
    // Not JSON: a lock of an earlier version, or damage.
  }
  const old = /^(?:(.+):)?([1-9][0-9]*)$/.exec(text)
  return old ? { host: old[1] ?? here, pid: Number(old[2]) } : null
}

/** Error codes of a filesystem that cannot make hard links (some network and FUSE ones). */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'ENOSYS'])

/**
 * Puts a file holding `text` at `lock` only if nothing is there, throwing EEXIST otherwise: `from`
 * (which holds `text`) is linked into place, or where links cannot be made, `lock` is created
 * exclusively and written.
 */
async function place(from: string, lock: string, text: string): Promise<void> {
  try {
    await link(from, lock)
    return
  } catch (error) {
    if (!NO_LINKS.has((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
  const handle = await open(lock, 'wx', 0o600)
  try {
    await handle.writeFile(text)
  } finally {
    await handle.close()
  }
}

/** How long a lock may stay empty while its maker writes it, where links cannot be made. */
const EMPTY_MS = 5000

/**
 * Whether `holder`'s process is running: one of another machine counts as running (it cannot be checked
 * from here), one of this machine by its pid and the start time the lock recorded.
 */
function live(holder: Holder, here: string, machineId: string, project: string): boolean {
  const { host, pid, start } = holder
  const local = holder.machine === undefined ? host === here : holder.machine === machineId
  if (!local) return true
  const now = startOf(pid, project)
  return now === undefined ? alive(pid) : now !== null && (start ?? now) === now
}

/**
 * The live process holding session `id` of `cwd`, by `takeLock`'s own test; null when it is free or the lock is
 * stale. It reads only: nothing on disk changes.
 */
export async function lockHolder(o: {
  home: string
  cwd: string
  id: string
}): Promise<Holder | null> {
  const text = await readIfThere(`${join(projectDir(o.home, o.cwd), o.id)}.lock`)
  const here = hostname()
  const holder = text === null ? null : holderOf(text, here)
  return holder && live(holder, here, machine(o.cwd), o.cwd) ? holder : null
}

/** A session folder's `state.json`, parsed; null when it has none. It takes no lock. */
export async function readSaved(dir: string): Promise<SavedState | null> {
  const file = join(dir, 'state.json')
  const text = await readIfThere(file)
  try {
    return text === null ? null : (JSON.parse(text) as SavedState)
  } catch (error) {
    throw new Error(`Could not read ${file}: ${message(error)}`, { cause: error })
  }
}

/**
 * Takes `lock` for this process, or throws naming the live process that holds it. The lock holds
 * a `Holder`, written to a file of its own first and then linked into place, so a lock is never
 * seen half written (where links cannot be made, an empty lock is given EMPTY_MS to be written).
 * A lock of another machine is live: its process cannot be checked from here. A lock of this
 * machine whose process (that pid, started then) is gone is stale, whatever the hostname was when
 * it was written; so is one that reads as no holder. A lock of an earlier version names no
 * machine, and its hostname decides.
 */
export async function takeLock(
  lock: string,
  id: string,
  project: string,
  served?: true,
): Promise<void> {
  const unique = () => `${lock}.${process.pid}.${randomBytes(4).toString('hex')}`
  const temp = `${unique()}.tmp`
  const here = hostname()
  const self: Holder = {
    host: here,
    machine: machine(project),
    pid: process.pid,
    start: startOf(process.pid, project) ?? undefined,
    ...(served && { served }),
  }
  const mine = JSON.stringify(self)
  await writeFile(temp, mine, { mode: 0o600, flag: 'wx' })
  try {
    for (;;) {
      try {
        await place(temp, lock, mine)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const text = await readIfThere(lock)
      if (text === null) continue
      // Where links cannot be made, a lock is created empty and written a moment later: it is
      // waited for, and only one left empty for EMPTY_MS (its process died between the two) is
      // stale. Taking it sooner would let two processes both hold it.
      if (text === '') {
        const made = (await stat(lock).catch(() => null))?.mtimeMs
        if (made !== undefined && Date.now() - made < EMPTY_MS) {
          await new Promise((done) => setTimeout(done, 50))
          continue
        }
      }
      const holder = holderOf(text, here)
      if (holder) {
        const { host, pid, start } = holder
        const local = holder.machine === undefined ? host === here : holder.machine === self.machine
        if (local && pid === process.pid && (start ?? self.start) === self.start) break
        if (live(holder, here, self.machine as string, project)) {
          throw new Error(
            holder.served
              ? `Session ${id} is held by the machine service for remote access (process ${pid}). ` +
                  'It lets go ten minutes after its work ends. ' +
                  `To take it now, stop it from your other device, or run: kill ${pid}`
              : `Session ${id} is in use by process ${pid}${local && host === here ? '' : ` on ${host}`}. ` +
                  'Close it there, or start a new session. ' +
                  // A crashed container's lock names another machine for good (its own pid namespace),
                  // on the same hostname: only the person can tell it is gone.
                  `If no other Stellarator runs this session, remove ${lock}.`,
          )
        }
      }
      // A stale lock is moved aside under a name of our own: of two processes taking it over,
      // only one rename finds it, and the other starts over and finds the winner's lock. One that
      // moved the winner's new lock instead (it was not the text read above) puts it back.
      const aside = `${unique()}.stale`
      try {
        await rename(lock, aside)
      } catch (error) {
        if (isMissing(error)) continue
        throw error
      }
      const taken = await readIfThere(aside)
      if (taken !== null && taken !== text) await place(aside, lock, taken).catch(() => {})
      await rm(aside, { force: true })
    }
  } finally {
    await rm(temp, { force: true })
  }
  held.add(lock)
}

/**
 * `path` with every link resolved, its own name's too, so two spellings of one file are one
 * snapshot. A link to nothing yet resolves to the file a write through it would create; a path
 * that does not exist resolves its nearest existing folder.
 */
async function realFile(path: string, links = 0): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  let target: string | null = null
  try {
    target = await readlink(path)
  } catch (error) {
    // Not a link (EINVAL), or nothing there at all.
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EINVAL' && code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
  if (target !== null) {
    // The limit the kernel itself puts on a chain of links.
    if (links >= 40) throw new Error(`Too many links on the way to ${path}`)
    return realFile(resolve(dirname(path), target), links + 1)
  }
  const parent = dirname(path)
  if (parent === path) return path
  return join(await realFile(parent, links), basename(path))
}

/**
 * Puts `copy`'s bytes at `file` whole or not at all: a temporary copy beside it, hidden so file
 * watchers and listings pass it over, renamed into place only if `file` still holds `expected`.
 * That check comes last, but a write between it and the rename is still lost: no portable rename
 * replaces a file only if its bytes are unchanged, so the window is narrowed, not closed. A file
 * with other names (hard links, as pnpm makes to its store) is written in place after the same
 * check instead: a rename would give this name a new file and leave the others the agent's bytes.
 * So is a file the hands-off guard holds (`held`): a sandboxed job still running has it bound
 * read-only, and a rename over it would take the bind away, letting the job write over these bytes.
 * A file that is not there is always made by the rename: nothing binds or links it.
 * That write is not whole or nothing: one that fails or a crash part way leaves part of the bytes
 * on every name. The rewind keeps the copy of a file it could not put back, so the copy is the
 * recovery: a failure is named (PartWritten), and a rewind run again after a crash finds the file
 * changed and keeps and names its copy.
 */
/** A write in place that failed after it began: the file holds part of what it held. */
class PartWritten extends Error {}

async function restoreAtomic(
  copy: string,
  file: string,
  mode: number | undefined,
  expected: string | null,
  held: boolean,
): Promise<void> {
  // A file that is gone has no other name and no bind left to keep: it is made again below.
  const there = await lstat(file).catch(() => null)
  if (there && (held || there.nlink > 1)) {
    if ((await hashOf(file)) !== expected) throw new Error(`${file} changed just now`)
    const handle = await open(file, 'r+')
    try {
      await handle.truncate(0)
      let at = 0
      for await (const chunk of createReadStream(copy)) {
        await handle.write(chunk, 0, chunk.length, at)
        at += chunk.length
      }
      await handle.sync()
    } catch (error) {
      throw new PartWritten(`${file} was written in part: ${message(error)}`)
    } finally {
      await handle.close()
    }
    if (mode !== undefined) await chmod(file, mode)
    return
  }
  const temp = join(
    dirname(file),
    `.${basename(file)}.stellarator-${randomBytes(4).toString('hex')}.tmp`,
  )
  try {
    await copyFile(copy, temp, fsConstants.COPYFILE_EXCL)
    // Flushed first: once its mode may lack the owner's write bit, only root could open it to.
    await flush(temp)
    // No mode given: the file keeps the one it has, not the copy's 0600.
    const keep = mode ?? (await modeOf(file))
    if (keep !== undefined) await chmod(temp, keep)
    if ((await hashOf(file)) !== expected) throw new Error(`${file} changed just now`)
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

/** Makes the bytes of `file` durable before anything that points at them is written. */
async function flush(file: string): Promise<void> {
  const handle = await open(file, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * A digest of the bytes at `file`, null when nothing is there. It is read as a stream, so a file
 * of any size gets a digest of its own. Anything that cannot be read (a folder, say) gets a value
 * no other call returns: two reads that both failed say nothing about whether the bytes match.
 */
async function hashOf(file: string): Promise<string | null> {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    return hash.digest('hex')
  } catch (error) {
    if (isMissing(error)) return null
    const code = (error as NodeJS.ErrnoException).code ?? message(error)
    return `not a file: ${code} ${randomBytes(8).toString('hex')}`
  }
}

/** The sha256 of the open file `from`, read from its start whatever its position. */
async function hashFrom(from: FileHandle): Promise<string> {
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(64 * 1024)
  for (let at = 0; ; ) {
    const { bytesRead } = await from.read(buffer, 0, buffer.length, at)
    if (bytesRead === 0) break
    hash.update(buffer.subarray(0, bytesRead))
    at += bytesRead
  }
  return hash.digest('hex')
}

const digest = (messages: unknown[]): string =>
  createHash('sha256').update(JSON.stringify(messages)).digest('hex')

/** The state before turn `n` of the session in `dir`, put together from its kept records. */
async function stateBefore(dir: string, n: number): Promise<SavedState> {
  const records: TurnRecord[] = []
  for (let at = n; ; ) {
    const file = join(dir, 'turns', `${at}.json`)
    let record: TurnRecord
    try {
      record = JSON.parse(await readFile(file, 'utf8')) as TurnRecord
    } catch (error) {
      throw new Error(`Could not read ${file}: ${message(error)}`, { cause: error })
    }
    records.push(record)
    if (!record.delta) break
    // A record only ever builds on an earlier one; anything else is damage, not a chain to follow.
    if (!(record.delta.from < at)) throw new Error(`Could not read ${file}: it builds on itself.`)
    at = record.delta.from
  }
  let state: SavedState = records.pop() as SavedState
  for (const record of records.reverse()) {
    const { delta, ...rest } = record
    const base = state.messages
    if (!Array.isArray(base) || base.length !== delta?.count || !Array.isArray(rest.messages)) {
      throw new Error(
        `Could not read ${join(dir, 'turns')}: the messages before turn ${n} do not add up.`,
      )
    }
    state = { ...rest, messages: [...base, ...rest.messages] }
  }
  return state
}

const LIMIT = 200
/** How long the search for files changed by commands may take: it is a warning, not a record. */
const SEARCH_MS = 2000
/** How long git may take to list the ignored folders, before and apart from SEARCH_MS. */
const GIT_MS = 1000
/**
 * Names of folders a build makes or a tool caches: large and remade, so not walked where git
 * ignores them. A source folder can bear such a name (Next.js keeps code in src/build/), so one
 * git does not ignore is walked; outside git they are passed over by name, and the rewind says so.
 */
const NOT_WALKED = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
])

/**
 * The folders under `root` git ignores whole, relative to it and ending in '/', in one call; null
 * where git cannot say (not a repository, no git, or no answer within `ms`).
 */
async function gitIgnored(
  root: string,
  ms: number,
  shellDir: string,
  home: string,
): Promise<Set<string> | null> {
  try {
    // git runs outside the sandbox: only on the repo the session's guard trusts, never one a command made.
    const git = await trustedGit(root, shellDir, home)
    if ('off' in git) return null
    const r = await gitOn(
      git.repo,
      root,
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { timeout: ms, cap: 64 * 1024 * 1024, dirArgs: git.dirArgs },
    )
    if (r.code !== 0 || r.cut) return null
    return new Set(
      r.out
        .toString()
        .split('\0')
        .filter((path) => path.endsWith('/')),
    )
  } catch {
    return null
  }
}

/**
 * Files under `root` modified at or after `since` and not in `skip`, relative to `root`, at most
 * LIMIT. `.git`, `skipDir` (the stellarator home) and the NOT_WALKED folders git ignores are not
 * walked; where git cannot say, the NOT_WALKED folders are passed over by name and listed in
 * `skipped`. Links are not followed, and a folder that cannot be read is passed over: the list is
 * a warning, not a record. `partial`: it stopped at LIMIT or after SEARCH_MS of walking. `shellDir`:
 * the session's shell folder, where its guard remembers the repo git may be run on.
 */
async function changedSince(
  root: string,
  since: number,
  skip: Set<string>,
  skipDir: string,
  shellDir: string,
): Promise<{ found: string[]; partial: boolean; skipped: string[] }> {
  const found: string[] = []
  const skipped: string[] = []
  // Git has its own share and the walk's clock starts after it: a slow git would otherwise
  // spend the walk's time, and one that timed out would leave it none.
  const ignored = await gitIgnored(root, GIT_MS, shellDir, skipDir)
  const deadline = Date.now() + SEARCH_MS
  // Git lists an ignored folder once, at its top: one inside it is ignored too.
  const isIgnored = (rel: string, list: Set<string>) => {
    const parts = rel.split('/')
    return parts.some((_, i) => list.has(`${parts.slice(0, i + 1).join('/')}/`))
  }
  let partial = false
  const passOver = (path: string, name: string): boolean => {
    if (name === '.git' || path === skipDir) return true
    if (!NOT_WALKED.has(name)) return false
    const rel = relative(root, path)
    if (ignored !== null) return isIgnored(rel, ignored)
    skipped.push(rel)
    return true
  }
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (partial) return
      if (Date.now() > deadline) {
        partial = true
        return
      }
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!passOver(path, entry.name)) await walk(path)
      } else if (!skip.has(path)) {
        const info = await lstat(path).catch(() => null)
        if (info && info.mtimeMs >= since) {
          if (found.length === LIMIT) partial = true
          else found.push(relative(root, path))
        }
      }
    }
  }
  await walk(root)
  return { found, partial, skipped }
}

/**
 * The id `resume` names in `cwd`'s project: for 'last' the one used last, in `listSessions`'
 * order, passing over sessions that never began a turn while any did (every interface start makes
 * a folder before anything is sent); an error if there is none. One rewound to before its first
 * turn has none left, but its turns folder shows it began one. A fork counts from the start: it
 * holds the conversation the person chose to go on from. Else an id, or the name `/rename` gave
 * exactly one session; an id is looked for first.
 */
async function resolveId(home: string, cwd: string, resume: string): Promise<string> {
  const project = projectDir(home, cwd)
  if (resume === 'last') {
    const list = await listSessions({ home, cwd })
    let last = list[0]
    for (const s of list) {
      const dir = join(project, s.id)
      if (
        s.turns > 0 ||
        (await stat(join(dir, 'turns')).catch(() => null)) ||
        (await readMeta(dir).catch(() => null))?.forkedFrom
      ) {
        last = s
        break
      }
    }
    if (last === undefined) throw new Error(`No session to resume in ${project}`)
    return last.id
  }
  if (SAFE_ID.test(resume)) {
    try {
      await readdir(join(project, resume))
      return resume
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  const named = (await listSessions({ home, cwd })).filter((s) => s.name === resume)
  if (named.length > 1) {
    throw new Error(
      `"${resume}" names ${named.length} sessions in ${project}; resume one by its id: ${named.map((s) => s.id).join(', ')}`,
    )
  }
  if (named[0]) return named[0].id
  throw new Error(
    SAFE_ID.test(resume)
      ? `No session ${resume} in ${project}`
      : `"${resume}" is not a session id, and no session is named that in ${project}`,
  )
}

/**
 * Opens a new session for `cwd` under `home`, or with `resume` an existing one: an id, or 'last'
 * for the newest of this `cwd`. `home` is resolved by the caller. The session is locked to this
 * process until `close` or the process exits.
 */
export function openSession(o: {
  home: string
  cwd: string
  resume?: string | 'last'
  /** The machine service holds it for remote access: its lock says so (`takeLock`). */
  served?: true
  /** Keep it off remote access, for its life (`Meta.local`). */
  local?: true
}): Promise<Session> {
  return openOrFork(o)
}

async function openOrFork(o: {
  home: string
  cwd: string
  resume?: string | 'last'
  served?: true
  local?: true
  fork?: Meta
}): Promise<Session> {
  const project = projectDir(o.home, o.cwd)
  let id: string
  if (o.resume === undefined) {
    id = newId()
    await mkdir(project, { recursive: true, mode: 0o700 })
    await mkdir(join(project, id), { mode: 0o700 })
    // Marked at once, so the folder never holds a session of this version that reads as one from before.
    if (!o.fork)
      await writeAtomic(
        join(project, id, 'meta.json'),
        JSON.stringify({ cwd: o.cwd, since: 2, ...(o.local && { local: true }) }),
      )
  } else {
    id = await resolveId(o.home, o.cwd, o.resume)
  }
  const dir = join(project, id)
  const lock = `${dir}.lock`
  await takeLock(lock, id, o.cwd, o.served)
  try {
    return await load(o, id, dir, lock)
  } catch (error) {
    // An earlier Session of this process still holds the lock: it stays.
    if (!owners.has(lock)) {
      held.delete(lock)
      await rm(lock, { force: true })
    }
    throw error
  }
}

async function load(
  o: { home: string; cwd: string; local?: true; fork?: Meta },
  id: string,
  dir: string,
  lock: string,
): Promise<Session> {
  const files = join(dir, 'files')
  await mkdir(files, { recursive: true, mode: 0o700 })

  const stateFile = join(dir, 'state.json')
  const stateText = await readIfThere(stateFile)
  let state: SavedState
  try {
    state = stateText === null ? newState(id) : (JSON.parse(stateText) as SavedState)
  } catch (error) {
    throw new Error(`Could not read ${stateFile}: ${message(error)}`, { cause: error })
  }
  const instructionsFile = join(dir, 'instructions.txt')
  const metaFile = join(dir, 'meta.json')
  let meta: Meta = o.fork ?? (await readMeta(dir)) ?? { cwd: o.cwd }
  // A session a --local process opens is local for good; one opened without the flag keeps what it was.
  const marking = o.local === true && !meta.local
  if (marking) meta = { ...meta, local: true }
  if (o.fork || marking) await writeAtomic(metaFile, JSON.stringify(meta))
  const indexFile = join(files, 'index.jsonl')
  // What is already kept, one copy per path per turn.
  let kept = await mendJsonl<Kept>(indexFile)
  const keys = new Set(kept.map((k) => `${k.turn ?? 0}:${k.path}`))
  // The path each file was first kept under, by its identity: a file with two names (hard links,
  // or two spellings on a mount that ignores case) is one snapshot under the first, so its first
  // bytes are the ones a rewind puts back. Rebuilt from the index on resume.
  const names = new Map<string, string>()
  const identity = async (path: string): Promise<string | null> => {
    const info = await stat(path).catch((error) => {
      if (isMissing(error)) return null
      throw error
    })
    return info && `${info.dev}:${info.ino}`
  }
  for (const k of kept) {
    const id = await identity(k.path).catch(() => null)
    if (id !== null && !names.has(id)) names.set(id, k.path)
  }
  // The next copy's number: past every number in the index and every copy on disk, so neither a
  // copy a crash left without its index line nor one a rewind dropped is written over.
  let next =
    [
      ...kept.map((k) => k.n),
      ...(await readdir(files)).filter((f) => /^\d+$/.test(f)).map(Number),
    ].reduce((a, b) => Math.max(a, b), -1) + 1
  const turnsFile = join(dir, 'turns.jsonl')
  const turnsDir = join(dir, 'turns')
  // A crash between a turn's kept state and its line leaves a state the next beginTurn overwrites.
  // A bad line is passed over: turns are an aid, the conversation is in state.json.
  let turns = await mendJsonl<Turn>(turnsFile, true)
  // The rewind ledger. The hands-off guard keeps its own record of the agent's writes in shell/wrote.jsonl
  // (run.ts): the two share nothing, so a rewind dropping rows here never makes the guard forget a write.
  const writtenFile = join(files, 'written.jsonl')
  let written = await mendJsonl<Wrote>(writtenFile)
  // Paths snapshot since the last save, the turn each was in and the digest of what the write
  // started from: the next save records what the agent's write left there.
  const pending = new Map<string, { turn: number; from: string | null }>()
  // The last turn's kept messages, to keep only what the next turn adds to them; undefined until
  // read, null when the next turn keeps the whole state.
  let lastKept: { n: number; count: number; digest: string } | null | undefined
  const shellCwd = join(dir, 'shell', 'cwd')
  /** The hands-off guard's record of the agent's writes (safety/hands.ts), read only before a command. */
  const guardFile = join(dir, 'shell', 'wrote.jsonl')
  /**
   * The files the hands-off guard held last (safety/hands.ts): a running job may have them bound read-only. A
   * record that cannot be read counts every file as held.
   */
  const heldNow = async (): Promise<{ has(path: string): boolean }> => {
    // A job of another session (one left by /clear, a resumed one, one of a folder above) binds what its own
    // session held, which this record does not say: while one runs, every file counts as held.
    if (jobsNear(o.home, o.cwd, dir)) return { has: () => true }
    try {
      return new Set<string>(
        JSON.parse((await readIfThere(join(dir, 'shell', 'held.json'))) ?? '[]'),
      )
    } catch {
      return { has: () => true }
    }
  }
  const rewoundDir = join(dir, 'rewound')
  const undoFile = join(rewoundDir, 'undo.json')
  const readUndo = async (): Promise<UndoRecord | null> => {
    const text = await readIfThere(undoFile)
    if (text === null) return null
    try {
      return JSON.parse(text) as UndoRecord
    } catch {
      return null
    }
  }
  /**
   * The last rewind can no longer be undone: what it dropped goes, and its folder. Only what no
   * ledger names: a rewind or an undo that stopped part way may have left them naming it still.
   */
  const expire = async () => {
    const named = new Set([
      ...turns.flatMap((t) => [`turns/${t.n}.json`, `turns/${t.n}.cwd`]),
      ...kept.map((k) => `files/${k.n}`),
    ])
    for (const name of (await readUndo())?.drop ?? []) {
      if (DROPPED.test(name) && !named.has(name)) await rm(join(dir, name), { force: true })
    }
    await rm(rewoundDir, { recursive: true, force: true })
  }
  /** The ledgers the next rewind copies first, and an undo writes back, in the order the rewind writes them. */
  const ledgers = (): [string, string][] => [
    [shellCwd, 'cwd'],
    [stateFile, 'state.json'],
    [indexFile, 'index.jsonl'],
    [writtenFile, 'written.jsonl'],
    [turnsFile, 'turns.jsonl'],
  ]

  // Every write waits for the one before it, so two saves never race to the same rename and two
  // snapshots of one path keep one copy. A Session opened again in this process retires this one.
  const me = { retired: false }
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const guarded = () => (me.retired ? Promise.reject(new Error(RETIRED)) : work())
    const next = queue.then(guarded, guarded)
    queue = next.catch(() => {})
    return next
  }

  /** Opens a turn, or with `lap` marks one of its laps: both are a state a rewind can go back to. */
  const begin = (prompt: string, lap?: number): Promise<number> =>
    serial(async () => {
      // A turn on from here: the rewind before it is kept, and can no longer be undone.
      await expire()
      const turn: Turn = {
        n: session.turn + 1,
        at: Date.now(),
        prompt: (prompt.split('\n')[0] ?? '').slice(0, 200),
        ...(lap !== undefined && { lap }),
      }
      await mkdir(turnsDir, { recursive: true, mode: 0o700 })
      // Kept whole, each turn's copy would hold every earlier message and picture again. While
      // the conversation only grows, a turn keeps what it adds to the turn before; a compaction
      // rewrites it, and the turn after keeps it whole.
      const { messages } = session.state
      if (lastKept === undefined) {
        const last = turns.at(-1)
        lastKept = null
        if (last) {
          const before = await stateBefore(dir, last.n).catch(() => null)
          if (Array.isArray(before?.messages)) {
            lastKept = {
              n: last.n,
              count: before.messages.length,
              digest: digest(before.messages),
            }
          }
        }
      }
      const base = lastKept
      const grows =
        base !== null &&
        Array.isArray(messages) &&
        messages.length >= base.count &&
        digest(messages.slice(0, base.count)) === base.digest
      const record: TurnRecord = grows
        ? {
            ...session.state,
            messages: messages.slice(base.count),
            delta: { from: base.n, count: base.count },
          }
        : session.state
      // The state first and the line after: a line always has its state.
      await writeAtomic(join(turnsDir, `${turn.n}.json`), JSON.stringify(record))
      // The shell's folder, so a rewind puts commands back where they ran; none means the start.
      const cwdCopy = join(turnsDir, `${turn.n}.cwd`)
      try {
        await copyFile(shellCwd, cwdCopy)
      } catch (error) {
        if (!isMissing(error)) throw error
        await rm(cwdCopy, { force: true })
      }
      await appendFile(turnsFile, jsonl([turn]), { mode: 0o600 })
      // Only now: a turn that failed before its line is begun again under the same number, and
      // must build on the turn before it, not on its own unfinished record.
      lastKept = Array.isArray(messages)
        ? { n: turn.n, count: messages.length, digest: digest(messages) }
        : null
      turns = [...turns, turn]
      session.turn = turn.n
      return turn.n
    })

  const session: Session = {
    id,
    dir,
    state,
    instructions: await readIfThere(instructionsFile),
    model: meta.model,
    meta: {
      model: meta.model,
      effort: meta.effort,
      baseUrl: meta.baseUrl,
      plan: meta.plan,
      local: meta.local,
    },
    name: meta.name,
    turn: turns.at(-1)?.n ?? 0,
    save(next) {
      // Taken now: what is written is the state as it was when save was called.
      const text = JSON.stringify(next)
      return serial(async () => {
        if (pending.size > 0) {
          const rows: Wrote[] = []
          for (const [path, { turn, from }] of pending) {
            const hash = await hashOf(path)
            const mode = await modeOf(path)
            rows.push({ turn, path, from, hash, ...(mode !== undefined && { mode }) })
          }
          // Cleared before the append: if it fails, these writes stay unrecorded, and rewind leaves
          // their files. Kept, the next save would record whatever is there by then, the person's
          // later edit included, as the agent's write.
          pending.clear()
          await appendFile(writtenFile, jsonl(rows), { mode: 0o600 })
          written = [...written, ...rows]
        }
        await writeAtomic(stateFile, text)
        session.state = next
      })
    },
    event(e) {
      const line = `${JSON.stringify({ ...e, at: Date.now() })}\n`
      return serial(() => appendFile(join(dir, 'events.jsonl'), line, { mode: 0o600 }))
    },
    snapshot(absPath, from, command) {
      return serial(async () => {
        const turn = session.turn
        // Once the tools checked and opened the file, its path is already the real one and its identity is the
        // open file's: looking the name up again would follow a link put there since.
        const checked = from === undefined ? null : from && (await from.stat())
        const found = from === undefined ? await realFile(absPath) : absPath
        const id =
          from === undefined ? await identity(found) : checked && `${checked.dev}:${checked.ino}`
        let path = found
        if (id !== null) {
          const first = names.get(id)
          // Only while that name is still this file: it may have been removed or replaced since.
          if (first !== undefined && (await identity(first).catch(() => null)) === id) path = first
          else names.set(id, found)
        }
        const key = `${turn}:${path}`
        // Two writes of the agent's before one save are one write, from the bytes the first found.
        const unsaved = pending.get(path)?.turn === turn
        let before = unsaved
          ? undefined
          : from === undefined
            ? await hashOf(path)
            : from && (await hashFrom(from))
        let split = false
        if (unsaved && command && keys.has(key)) {
          // Before a command, a write not saved yet does not say whose the bytes are: the person may have
          // changed the file since the agent wrote it. They are the agent's only when the guard's record of its
          // last write (written at the moment of the write) says so; otherwise the agent's write is recorded as
          // it left the file and a copy is taken, so a rewind gives the person's change back.
          const now = await hashOf(path)
          const rows = (await readJsonl<{ path: string; hash: string }>(guardFile, true)).rows
          const agents = rows.findLast((w) => w.path === path)?.hash
          if (now !== agents) {
            const row: Wrote = {
              turn,
              path,
              from: pending.get(path)?.from ?? null,
              hash: agents ?? now,
            }
            pending.delete(path)
            await appendFile(writtenFile, jsonl([row]), { mode: 0o600 })
            written = [...written, row]
            before = now
            split = true
          }
        }
        if (before !== undefined) pending.set(path, { turn, from: before })
        let mid: number | undefined
        if (keys.has(key)) {
          // Copied already this turn. Copied again only when the bytes are not what the agent's last write left:
          // the person changed the file since, and a rewind must be able to give that change back. The agent's
          // second write before a save is from its own bytes, and no copy is taken.
          const rows = written.filter((w) => w.path === path)
          const last = rows.at(-1)
          const own = unsaved || before == null || last?.turn !== turn || last.hash === before
          if (own && !split) return
          mid = rows.length
        }
        const n = next
        next += 1
        const copy = join(files, String(n))
        let existed = from !== null
        let mode = 0
        // Never by name once the tools checked the file: a link put there since would be followed.
        if (from && checked) {
          mode = checked.mode & 0o7777
          await copyFrom(from, copy)
          await chmod(copy, 0o600)
          await flush(copy)
        } else if (from === undefined) {
          try {
            mode = (await stat(path)).mode & 0o7777
            await copyFile(path, copy)
            await chmod(copy, 0o600)
            await flush(copy)
          } catch (error) {
            if (!isMissing(error)) throw error
            existed = false
          }
        }
        // Turn 0 and its mode are left out, so a session without turns writes the lines it always
        // did; turn 0 is never rewound to.
        const entry: Kept = {
          path,
          n,
          existed,
          ...(turn > 0 && { turn, ...(existed && { mode }) }),
          ...(mid !== undefined && { mid, ...(command && { person: true }) }),
        }
        await appendFile(indexFile, jsonl([entry]), { mode: 0o600 })
        kept = [...kept, entry]
        keys.add(key)
      })
    },
    setInstructions(text, o) {
      return serial(async () => {
        if (session.instructions === text) return
        if (session.instructions !== null && !o?.replace) {
          throw new Error(`The session's instructions are already set in ${instructionsFile}`)
        }
        await writeAtomic(instructionsFile, text)
        session.instructions = text
      })
    },
    setModel(model, settings) {
      return serial(async () => {
        const next: Meta = { ...meta, model, effort: settings?.effort, baseUrl: settings?.baseUrl }
        await writeAtomic(metaFile, JSON.stringify(next))
        meta = next
        session.model = model
        session.meta = {
          model,
          effort: next.effort,
          baseUrl: next.baseUrl,
          plan: next.plan,
          local: next.local,
        }
      })
    },
    setPlan(on) {
      return serial(async () => {
        const next: Meta = { ...meta, plan: on ? true : undefined }
        await writeAtomic(metaFile, JSON.stringify(next))
        meta = next
        session.meta = { ...session.meta, plan: next.plan }
      })
    },
    setName(name) {
      return serial(async () => {
        const next: Meta = { ...meta, name }
        await writeAtomic(metaFile, JSON.stringify(next))
        meta = next
        session.name = name
      })
    },
    beginTurn: (prompt) => begin(prompt),
    markLap: (lap) => begin(`what came after lap ${lap}`, lap),
    turns() {
      // A read: it waits for the writes before it, and works on a retired Session too.
      return queue.then(() => turns.filter((t) => t.lap === undefined))
    },
    rewind(n, options) {
      return serial(async () => {
        const turn = turns.find((t) => t.n === n)
        if (!turn) throw new Error(`There is no turn ${n} to rewind to in session ${id}.`)
        const before = await stateBefore(dir, n)
        // Each path's copies from turn n on, in turn order; the first holds the bytes before turn n.
        const chains = new Map<string, Kept[]>()
        for (const k of kept) {
          if ((k.turn ?? 0) < n) continue
          chains.set(k.path, [...(chains.get(k.path) ?? []), k])
        }
        const lastWrite = (path: string, t: number) =>
          written.findLast((w) => w.path === path && w.turn === t)
        const copyHash = (k: Kept) => (k.existed ? hashOf(join(files, String(k.n))) : null)
        /**
         * Whether putting `path`, which now holds `now`, back loses nothing: what is there now is
         * what the agent's last write left, each of the agent's writes in the turns undone began
         * from what the write before it left (or the bytes before turn n), and between the turns
         * nobody changed it either; or it already holds the bytes going back; or nothing is there
         * now. Its mode counts too: one changed after a write of the agent's (a chmod 600 on a
         * file of secrets, say) is the person's or a command's, and putting it back would undo
         * it. It must still be the path it was, with no link that would carry a write elsewhere.
         */
        const safe = async (
          path: string,
          chain: Kept[],
          now: string | null,
          /** The agent's writes since `chain[0]` was kept. */
          rows: Wrote[],
        ): Promise<boolean | 'mode'> => {
          if ((await realFile(path)) !== path) return false
          if (now !== null) {
            const modeNow = await modeOf(path)
            for (const [i, k] of chain.entries()) {
              // The mode the next turn found, or there now; lines from before `mode` say nothing.
              const found = chain[i + 1] ? chain[i + 1]?.mode : modeNow
              const left = lastWrite(path, k.turn ?? 0)?.mode
              if (left !== undefined && found !== undefined && found !== left) return 'mode'
            }
          }
          const first = chain[0] as Kept
          const original = await copyHash(first)
          if (now === null || now === original) return true
          let left = original
          for (const w of rows) {
            // A line from before `from` was recorded says nothing here; the turn check below holds.
            // A write that found no file follows a removal, which loses nothing.
            if (w.from !== undefined && w.from !== null && w.from !== left) return false
            left = w.hash
          }
          for (const [i, k] of chain.entries()) {
            const next = chain[i + 1]
            // The bytes the next turn found, or there now; none means a removal, which loses nothing.
            const found = next ? await copyHash(next) : now
            if (found !== null && found !== lastWrite(path, k.turn ?? 0)?.hash) return false
          }
          return true
        }

        const restored: string[] = []
        const yours: string[] = []
        const between: string[] = []
        const changed: string[] = []
        const why: Record<string, 'mode' | 'part'> = {}
        const copies: { name: string; copy: string }[] = []
        // A file left as it is keeps its copy of the bytes before turn n: it may be all that is
        // left of the person's work (a formatter run after the agent's edit, say).
        const leave = (name: string, chain: Kept[]) => {
          changed.push(name)
          const first = chain[0] as Kept
          if (first.existed) copies.push({ name, copy: join(files, String(first.n)) })
          // And the bytes the person last left in it within those turns, kept before the agent wrote over them.
          const mine = chain.findLast((k) => k.mid !== undefined)
          if (mine?.existed) copies.push({ name, copy: join(files, String(mine.n)) })
        }
        // What the rewind writes over, kept to undo it: the ledgers first, then each file's bytes
        // just before it is written. Its record is written first and again before each file, so a
        // rewind that stops at any point can be undone, and the next one can expire it.
        const undo: UndoRecord['files'] = []
        const record: UndoRecord = { prompt: turn.prompt, files: undo, drop: [], unrestorable: [] }
        const note = () => writeAtomic(undoFile, JSON.stringify(record))
        const held = await heldNow()
        if (!options?.preview) {
          await expire()
          await mkdir(join(rewoundDir, 'files'), { recursive: true, mode: 0o700 })
          for (const [from, name] of ledgers()) {
            try {
              await copyFile(from, join(rewoundDir, name))
            } catch (error) {
              if (!isMissing(error)) throw error
            }
          }
          await note()
        }
        /** Keeps what is at `path` (`now`) for the undo; throws when it is not those bytes. */
        const keepForUndo = async (path: string, now: string | null) => {
          if (now === null) return { copy: null }
          const copy = join('rewound', 'files', String(undo.length))
          await copyFile(path, join(dir, copy))
          await chmod(join(dir, copy), 0o600)
          await flush(join(dir, copy))
          if ((await hashOf(join(dir, copy))) !== now) {
            await rm(join(dir, copy), { force: true })
            throw new Error(`${path} changed just now`)
          }
          return { copy, ...((await modeOf(path)) !== undefined && { mode: await modeOf(path) }) }
        }
        // In this order, so a crash at any point leaves a rewind that can be run again. Each path
        // is checked just before it is written, so a change the moment before still counts. A
        // path that cannot be put back (a name too long for the temporary copy, a folder that
        // cannot be written) is listed in `changed` and the rest go on, so the rewind finishes.
        for (const [path, all] of chains) {
          const name = relative(o.cwd, path)
          const rows = written.filter((w) => w.path === path)
          // The person's last change within the turns undone, when there is one: the file goes back to it, not
          // further, and only the agent's writes since it are walked. One copy a turn otherwise.
          const mine = all.findLast((k) => k.mid !== undefined)
          const chain = mine
            ? [mine, ...all.filter((k) => k.mid === undefined && (k.turn ?? 0) > (mine.turn ?? 0))]
            : all.filter((k) => k.mid === undefined)
          try {
            const now = await hashOf(path)
            const ok = await safe(
              path,
              chain,
              now,
              mine ? rows.slice(mine.mid) : rows.filter((w) => w.turn >= n),
            )
            if (ok !== true) {
              if (ok === 'mode') why[name] = ok
              leave(name, all)
              continue
            }
            if (!options?.preview) {
              const k = chain[0] as Kept
              const saved = await keepForUndo(path, now)
              const left = k.existed ? await copyHash(k) : null
              // Before the write: a crash after it leaves a record the undo finds done, and one
              // before it a file the undo finds already holding these bytes.
              const entry: UndoRecord['files'][number] = {
                path,
                ...saved,
                left,
                ...(k.existed && k.mode !== undefined && { leftMode: k.mode }),
              }
              undo.push(entry)
              await note()
              try {
                if (k.existed) {
                  // The folder may be gone since: a command removed it.
                  await mkdir(dirname(path), { recursive: true })
                  await restoreAtomic(join(files, String(k.n)), path, k.mode, now, held.has(path))
                } else {
                  if ((await hashOf(path)) !== now) throw new Error(`${path} changed just now`)
                  await rm(path, { force: true })
                }
              } catch (error) {
                if (error instanceof PartWritten) {
                  // Part written: what it held is only in the copy, which the undo keeps and names.
                  entry.left = 'part'
                  delete entry.leftMode
                } else {
                  undo.pop()
                  if (saved.copy) await rm(join(dir, saved.copy), { force: true })
                }
                await note()
                throw error
              }
            }
            restored.push(name)
            if (mine) (mine.person ? yours : between).push(name)
          } catch (error) {
            if (error instanceof PartWritten) why[name] = 'part'
            leave(name, all)
            // The agent's bytes, whole, are only in the undo's copy, which goes when the next turn
            // begins: a copy of it is kept with the others and named, the newest.
            const part = error instanceof PartWritten && undo.at(-1)
            if (part && part.path === path && part.copy) {
              const copy = join(files, String(next))
              next += 1
              await copyFile(join(dir, part.copy), copy)
              copies.push({ name, copy })
            }
          }
        }
        if (options?.preview) {
          return {
            restored,
            yours,
            between,
            changed,
            why,
            copies: [],
            unrestorable: [],
            skipped: [],
            partial: false,
            prompt: turn.prompt,
          }
        }
        // The file clock is coarse and rounds down: a write a few ms after the turn began can
        // read as before it.
        const home = await realpath(o.home).catch(() => resolve(o.home))
        const search = await changedSince(
          o.cwd,
          turn.at - 10,
          new Set(chains.keys()),
          home,
          join(dir, 'shell'),
        )
        const dropped = kept.filter((k) => (k.turn ?? 0) >= n)
        const gone = turns.filter((t) => t.n >= n)
        // What the turns undone kept stays until the next turn begins, so this rewind can be undone.
        // Named before the ledgers stop naming it, so a crash in between leaves nothing for good.
        const keep = new Set(copies.map((c) => c.copy))
        record.unrestorable = search.found
        record.drop = [
          ...gone.flatMap((t) => [`turns/${t.n}.json`, `turns/${t.n}.cwd`]),
          ...dropped.filter((k) => !keep.has(join(files, String(k.n)))).map((k) => `files/${k.n}`),
        ]
        await note()

        try {
          await mkdir(dirname(shellCwd), { recursive: true, mode: 0o700 })
          await copyFile(join(turnsDir, `${n}.cwd`), shellCwd)
        } catch (error) {
          if (!isMissing(error)) throw error
          await rm(shellCwd, { force: true })
        }
        await writeAtomic(stateFile, JSON.stringify(before))
        session.state = before
        kept = kept.filter((k) => (k.turn ?? 0) < n)
        await writeAtomic(indexFile, jsonl(kept))
        for (const k of dropped) keys.delete(`${k.turn ?? 0}:${k.path}`)
        written = written.filter((w) => w.turn < n)
        await writeAtomic(writtenFile, jsonl(written))
        pending.clear()
        turns = turns.filter((t) => t.n < n)
        await writeAtomic(turnsFile, jsonl(turns))
        session.turn = n - 1
        lastKept = undefined
        const line = {
          type: 'rewind',
          turn: n,
          restored: restored.length,
          changed: changed.length,
          // Where the files left as they are have their bytes from before: the notice that named
          // them scrolls away, and the copies' numbers say nothing on their own.
          // A file with a copy of the person's own change as well has both, the earlier first.
          copies: Object.fromEntries(
            [...new Set(copies.map((c) => c.name))].map((name) => {
              const its = copies.filter((c) => c.name === name).map((c) => c.copy)
              return [name, its.length === 1 ? its[0] : its]
            }),
          ),
          at: Date.now(),
        }
        await appendFile(join(dir, 'events.jsonl'), jsonl([line]), { mode: 0o600 })
        return {
          restored,
          yours,
          between,
          changed,
          why,
          copies,
          unrestorable: search.found,
          partial: search.partial,
          skipped: search.skipped,
          prompt: turn.prompt,
        }
      })
    },
    changes() {
      return queue.then(async () => {
        // The index is in the order the copies were taken: a path's first line is its earliest.
        const first = new Map<string, Kept>()
        for (const k of kept) if (!first.has(k.path)) first.set(k.path, k)
        const touched = [...first.values()].map((k) => ({
          path: k.path,
          copy: k.existed ? join(files, String(k.n)) : null,
        }))
        const since = turns[0]?.at
        if (since === undefined) return { files: touched, commands: [], partial: false }
        const home = await realpath(o.home).catch(() => resolve(o.home))
        // The file clock is coarse and rounds down, as for a rewind.
        const search = await changedSince(
          o.cwd,
          since - 10,
          new Set(first.keys()),
          home,
          join(dir, 'shell'),
        )
        return { files: touched, commands: search.found, partial: search.partial }
      })
    },
    rewound() {
      return queue.then(async () => {
        const record = await readUndo()
        return record && { prompt: record.prompt }
      })
    },
    undoRewind(options) {
      return serial(async () => {
        const record = await readUndo()
        if (!record) throw new Error(`There is no rewind to undo in session ${id}.`)
        const restored: string[] = []
        const changed: string[] = []
        const why: Record<string, 'mode' | 'part'> = {}
        const copies: { name: string; copy: string }[] = []
        // Each file's outcome is written down as soon as it is reached, so an undo that stopped part
        // way, run again, neither writes a file twice nor looks for a copy it already moved.
        const note = () =>
          options?.preview ? undefined : writeAtomic(undoFile, JSON.stringify(record))
        const held = await heldNow()
        for (const f of record.files) {
          const name = relative(o.cwd, f.path)
          if (f.undone && 'restored' in f.undone) {
            restored.push(name)
            continue
          }
          let ok = false
          if (!f.undone) {
            try {
              // Only what the rewind left there, by bytes and by mode, through no link put there since.
              const now = await hashOf(f.path)
              const linked = (await realFile(f.path)) !== f.path
              // Already holding what the undo puts there: an undo that stopped after writing it.
              ok = !linked && now === (f.copy ? await hashOf(join(dir, f.copy)) : null)
              if (!ok && !linked && now === f.left) {
                ok = true
                if (now !== null && f.leftMode !== undefined) {
                  if ((await modeOf(f.path)) !== f.leftMode) {
                    why[name] = 'mode'
                    ok = false
                  }
                }
                if (ok && !options?.preview) {
                  if (f.copy) {
                    await mkdir(dirname(f.path), { recursive: true })
                    // With no mode recorded for what the rewind left there, none was checked:
                    // the file keeps the one it has, which may be the person's.
                    const mode = now !== null && f.leftMode === undefined ? undefined : f.mode
                    await restoreAtomic(join(dir, f.copy), f.path, mode, now, held.has(f.path))
                  } else {
                    if ((await hashOf(f.path)) !== now)
                      throw new Error(`${f.path} changed just now`)
                    await rm(f.path, { force: true })
                  }
                }
              }
            } catch (error) {
              ok = false
              if (error instanceof PartWritten) why[name] = 'part'
            }
          }
          if (ok) {
            restored.push(name)
            f.undone = { restored: true }
            await note()
            continue
          }
          changed.push(name)
          const left = f.undone ?? { copy: null, ...(why[name] && { why: why[name] }) }
          if (left.why) why[name] = left.why
          // The bytes the rewind took from it go into the files folder, out of the index, as a
          // rewind keeps a file's earlier bytes: the undo's own folder goes. Where it goes is
          // written down first; a copy still in rewound/ (the move never happened) gets a new
          // number, as one that was never moved does.
          const from = f.copy && join(dir, f.copy)
          if (!options?.preview && from && existsSync(from)) {
            left.copy = join('files', String(next))
            next += 1
            f.undone = left
            await note()
            await rename(from, join(dir, left.copy))
          } else if (!f.undone) {
            f.undone = left
            await note()
          }
          if (left.copy && !options?.preview) copies.push({ name, copy: join(dir, left.copy) })
        }
        const { prompt, unrestorable } = record
        if (options?.preview) return { restored, changed, why, copies: [], prompt, unrestorable }
        // In the rewind's order, the turns last: until they are written the session still reads as
        // rewound, and the undo, run again, writes every one of them again.
        for (const [to, name] of ledgers()) {
          const text = await readIfThere(join(rewoundDir, name))
          if (text === null) await rm(to, { force: true })
          else await writeAtomic(to, text)
        }
        const stateText = await readIfThere(stateFile)
        session.state = stateText === null ? newState(id) : (JSON.parse(stateText) as SavedState)
        kept = await mendJsonl<Kept>(indexFile)
        keys.clear()
        for (const k of kept) keys.add(`${k.turn ?? 0}:${k.path}`)
        written = await mendJsonl<Wrote>(writtenFile)
        turns = await mendJsonl<Turn>(turnsFile, true)
        session.turn = turns.at(-1)?.n ?? 0
        lastKept = undefined
        pending.clear()
        await rm(rewoundDir, { recursive: true, force: true })
        const line = {
          type: 'undo-rewind',
          restored: restored.length,
          changed: changed.length,
          copies: Object.fromEntries(copies.map((c) => [c.name, c.copy])),
          at: Date.now(),
        }
        await appendFile(join(dir, 'events.jsonl'), jsonl([line]), { mode: 0o600 })
        return { restored, changed, why, copies, prompt, unrestorable }
      })
    },
    close() {
      // A retired Session's lock belongs to the newer one.
      if (me.retired) return Promise.resolve()
      return serial(async () => {
        owners.delete(lock)
        held.delete(lock)
        await rm(lock, { force: true })
      })
    },
  }
  const earlier = owners.get(lock)
  if (earlier) earlier.retired = true
  owners.set(lock, me)
  return session
}

/**
 * The sessions of `cwd`, newest first: `at` is the last turn's time or the folder's, whichever is
 * later (a save or a rewind replaces a file in the folder, and that changes its time); `firstLine`
 * the first turn's prompt, '' when none; `prompts` each turn's, and `lastLine` the last turn's.
 * It reads only, and takes no lock.
 */
export async function listSessions(o: { home: string; cwd: string }): Promise<
  {
    id: string
    at: number
    firstLine: string
    lastLine: string
    prompts: string[]
    turns: number
    model?: string
    /** The address the model was last sent to, when one was given. */
    baseUrl?: string
    name?: string
    local?: true
  }[]
> {
  const project = projectDir(o.home, o.cwd)
  let ids: string[]
  try {
    ids = (await readdir(project, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && SAFE_ID.test(entry.name))
      .map((entry) => entry.name)
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  // One session's unreadable file costs only what it would have said, never the list.
  const list = await Promise.all(
    ids.map(async (id) => {
      const dir = join(project, id)
      const rows = await readJsonl<Turn>(join(dir, 'turns.jsonl'), true).then(
        (read) => read.rows.filter((t) => t.lap === undefined),
        () => [],
      )
      const meta = await readMeta(dir).catch(() => null)
      const model = meta?.model
      const name = typeof meta?.name === 'string' ? meta.name : undefined
      const changed = Math.round((await stat(dir).catch(() => null))?.mtimeMs ?? 0)
      return {
        id,
        at: Math.max(rows.at(-1)?.at ?? 0, changed),
        firstLine: rows[0]?.prompt ?? '',
        lastLine: rows.at(-1)?.prompt ?? '',
        prompts: rows.map((row) => row.prompt),
        turns: rows.length,
        ...(model !== undefined && { model }),
        ...(typeof meta?.baseUrl === 'string' && { baseUrl: meta.baseUrl }),
        ...(name !== undefined && { name }),
        ...(meta?.local && { local: true as const }),
      }
    }),
  )
  // Ids sort by the time they were made, which breaks a tie of two turns in one millisecond.
  return list.sort((a, b) => b.at - a.at || (b.id > a.id ? 1 : -1))
}

/**
 * Whether `cwd` has a session made before this version: one whose meta.json lacks `since`, or that has none but
 * holds a conversation (a folder a crash left before its meta.json was written holds none, and is not counted). Such
 * a folder was worked in before trust was asked, and is trusted without asking. An unreadable meta.json counts as
 * neither. It reads only, and takes no lock.
 */
export async function hadSessionsBefore(home: string, cwd: string): Promise<boolean> {
  const project = projectDir(home, cwd)
  let ids: string[]
  try {
    ids = (await readdir(project, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && SAFE_ID.test(entry.name))
      .map((entry) => entry.name)
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
  for (const id of ids) {
    const dir = join(project, id)
    const meta = await readMeta(dir).catch(() => undefined)
    if (meta !== undefined && meta !== null && meta.since !== 2) return true
    if (meta === null && ['state.json', 'events.jsonl'].some((f) => existsSync(join(dir, f))))
      return true
  }
  return false
}

/**
 * A new session of `cwd`, opened and locked, holding `from`'s conversation as it was before
 * `turn` (as it is now when absent), its instructions and model, and none of its turns or file
 * snapshots: the files on disk stay as they are, and the fork can rewind only to its own turns.
 */
export async function forkSession(o: {
  home: string
  cwd: string
  from: Session
  turn?: number
  local?: true
}): Promise<Session> {
  const { from } = o
  let state = from.state
  if (o.turn !== undefined) {
    if (!(await from.turns()).some((t) => t.n === o.turn)) {
      throw new Error(`There is no turn ${o.turn} to fork from in session ${from.id}.`)
    }
    state = await stateBefore(from.dir, o.turn)
  }
  const fork = await openOrFork({
    home: o.home,
    cwd: o.cwd,
    ...(o.local && { local: true as const }),
    // The state before turn `turn`; the current one is the state before the next turn.
    fork: {
      ...from.meta,
      cwd: o.cwd,
      forkedFrom: { id: from.id, turn: o.turn ?? from.turn + 1 },
      since: 2,
    },
  })
  await fork.save({ ...state, id: fork.id })
  if (from.instructions !== null) await fork.setInstructions(from.instructions)
  // The outside content the conversation read stays in it, so the fork's remembered answers stop applying as
  // the original's did. Sources are not kept per turn: all of them are copied, which errs toward asking.
  try {
    await copyFile(join(from.dir, 'sources.json'), join(fork.dir, 'sources.json'))
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  // The shell's folder then, so commands and relative paths go on where they were. The hands-off guard's
  // state as it is now (src/safety/hands.ts), since the files on disk are as they are now: the fork trusts no
  // repo the parent did not (one a command made after the first look) and holds what the parent held.
  const shell = join(from.dir, 'shell')
  const cwd = o.turn === undefined ? join(shell, 'cwd') : join(from.dir, 'turns', `${o.turn}.cwd`)
  await mkdir(join(fork.dir, 'shell'), { mode: 0o700 })
  for (const [src, name] of [
    [cwd, 'cwd'],
    ...['repo.json', 'held.json', 'wrote.jsonl', 'left.jsonl', 'window.json'].map((n) => [
      join(shell, n),
      n,
    ]),
  ] as const) {
    try {
      await copyFile(src, join(fork.dir, 'shell', name))
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  // The parent's jobs run on in its sandbox, which the fork cannot reach: their pid files and logs are linked
  // in, so the fork can see and stop them (bash_output) and numbers its own jobs after them.
  for (const name of await readdir(shell).catch(() => [])) {
    if (!/^job-\d+\.(pid|log)$/.test(name)) continue
    // A copy where a link cannot be made (another filesystem, say): the pid file is what stopping needs. One that
    // cannot be copied either is left out, and the fork goes on without that job.
    await link(join(shell, name), join(fork.dir, 'shell', name))
      .catch(() => copyFile(join(shell, name), join(fork.dir, 'shell', name)))
      .catch(() => undefined)
  }
  return fork
}
