import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { ToolError } from '../engine/tool.js'
import { openPermissions, type Remembered } from '../session/permissions.js'
import { openSources } from '../session/sources.js'
import type { AskAnswer, Asker, AskRequest } from './ask.js'
import {
  folderState,
  type GitSettings,
  gitSettings,
  hooksHeld,
  nearestGit,
  repoFor,
  repoOf,
  same,
  type Trusted,
} from './hands.js'
import {
  bareOnTheWay,
  escapeCommand,
  inGitTree,
  irreversible,
  namesStellarator,
  plainPrefix,
  prefixCovers,
  rememberable,
  requestId,
} from './policy.js'
import { writableOf } from './programs.js'
import { type ProxyServer, startProxy } from './proxy.js'
import {
  addable,
  checkedFolders,
  hiddenNames,
  hiddenPaths,
  openSandbox,
  outsideEnv,
  outsideProgram,
  proxySocketPath,
  realOr,
  type SandboxSpec,
  tilde,
  under,
  type Wide,
  type Writable,
  wideOf,
  writableTmp,
} from './sandbox.js'
import { driveCase, windowsProfiles, wslDrives } from './wsl.js'

/**
 * One per session: the remembered answers, the session's outside sources, the proxy and the sandbox, and the
 * rules that decide when a command, a connection, a read or a write may go ahead and when the person is asked.
 * The tools get a `Guard` for each turn.
 */

export interface Guard {
  /** Whether commands run in the sandbox (false: the sandbox cannot run, every command asks). */
  readonly sandboxed: boolean
  /**
   * The folders a sandboxed command can write besides the temporary ones, read at each call: `writableOf`, which
   * keeps every folder bound in this process, and the folders added for this run.
   */
  writable(): Writable
  /** How a command runs; throws ToolError when the person (or headless mode) refuses. */
  command(
    o: {
      command: string
      cwd: string
      outside: boolean
      prefix?: string
      /** A sandboxed job of this session still runs: it could change the folder or plant a program meanwhile. */
      busy?: boolean
      /**
       * The files that hold the person's uncommitted work (hands.ts): how many there are, how many of them are
       * too large to copy, and the ones a sandboxed command asks to change (`person_files`), each with the
       * person's uncommitted lines (null: a binary file).
       */
      person?: { held: number; large: number; named: { path: string; lines: number | null }[] }
    },
    signal: AbortSignal,
  ): Promise<'sandbox' | 'outside'>
  spec(o: {
    cwd: string
    writableFile: string
    /** The file the command's output goes to (sandbox.ts). */
    output?: string
    argv: string[]
    env: NodeJS.ProcessEnv
    /** The person's files this command may not change (hands.ts). */
    protect?: string[]
  }): SandboxSpec
  /** A bash call starts: hosts allowed 'once' and refusals of the last call are forgotten. */
  callStarted(): void
  /** Lines for the result of the call that just ran: hosts refused while it ran. */
  notes(): string[]
  /** The real path judged and its identity, which the open file must still have. */
  read(
    abs: string,
    signal: AbortSignal,
  ): Promise<{ path: string; outside: boolean; dev: number; ino: number }>
  write(abs: string, signal: AbortSignal): Promise<string>
  /**
   * Whether to trust the git repository whose .git is at `path` (a real path), which is not the one first found in
   * the project: git runs outside the sandbox on it. Never remembered here: the guard keeps an "always" (hands.ts).
   * 'refused': an asker refused it in the person's place (Auto), which is not the person's no: not kept, so Ask
   * asks. The notes say so.
   */
  trustRepo(path: string, signal: AbortSignal): Promise<AskAnswer | 'refused'>
}

export interface Containment {
  readonly sandbox: { platform: 'bwrap' | 'seatbelt' } | { unavailable: string }
  /**
   * The start folder: why it is wide (commands read it and write nothing in it, and nothing in it is inside), or
   * that it lies in a place where keys are kept.
   */
  readonly folder: { wide?: Wide; inKeys?: true }
  /**
   * The folders added, the file's and this run's, that pass the check now (`checkedFolders`), read at each call:
   * a path in one is inside, and the sandbox binds the same list.
   */
  folders(): readonly string[]
  /**
   * Adds a folder: `remember` writes it to this project's file, else it lasts for this run. `make` makes a folder
   * not there yet. Resolves with its real path; rejects with `AddRefused` where it may not be added (nothing is
   * made or listed then).
   */
  addFolder(path: string, o: { remember: boolean; make?: boolean }): Promise<string>
  /**
   * The guard for one turn: requests go to `asker`, aborted with `signal`. The turn is open until `signal`
   * aborts or the next turn starts; a connection with no turn open (a job left running) is refused, so the
   * caller aborts `signal` when the turn ends. `readOnly` (plan mode): commands run only in the sandbox, with the
   * project read-only, and no file is written; a command reaches only hosts already allowed (the registries
   * and what the person answered "always" before), and a new host is refused without a card, so no "always"
   * is given during a plan; what would need more is refused without asking.
   */
  turn(o: { asker: Asker; signal: AbortSignal; readOnly?: boolean }): Guard
  /** What the person answered "always" to in this project, as its file holds it now. */
  remembered(): Readonly<Remembered>
  /** Forgets one "always" answer, in the file too: its request asks again. */
  forget(kind: keyof Remembered, value: string): Promise<void>
  close(): Promise<void>
}

/** A folder `addFolder` did not add: `message` is the person's line; `missing`, that it is not there yet. */
export class AddRefused extends Error {
  constructor(
    message: string,
    readonly missing: boolean,
  ) {
    super(message)
    this.name = 'AddRefused'
  }
}

/** Package registries every command may reach on port 443 without asking. */
const REGISTRIES = new Set(
  `registry.npmjs.org registry.yarnpkg.com pypi.org files.pythonhosted.org crates.io static.crates.io index.crates.io proxy.golang.org sum.golang.org rubygems.org index.rubygems.org repo.maven.apache.org repo1.maven.org`.split(
    ' ',
  ),
)

/** Whether a command reaches this host and port without asking: the package registries, on 443. */
export const reachedWithoutAsking = (host: string, port: number): boolean =>
  port === 443 && REGISTRIES.has(host)

/** A `.env` file that may hold secrets; the example and template copies do not. */
const SECRET_FILE = /^\.env(\..+)?$|^\.envrc$|^\.dev\.vars(\..+)?$/
const EXAMPLE_FILE = /\.(example|sample|template|dist)$/
/** Whether a file of this name (a base name) may hold secrets: the read tool asks before reading it. */
export const secretFile = (name: string) => SECRET_FILE.test(name) && !EXAMPLE_FILE.test(name)

const ONCE_ALWAYS_NO = ['once', 'always', 'no'] as const
const ONCE_NO = ['once', 'no'] as const
const NOT_THE_ONE =
  'The git repository here is not the one Stellarator trusts, so this asks each time.'
/** A local address is never allowed by `--allow network_host`, which answers only 'once': a person must. */
const ALWAYS_NO = ['always', 'no'] as const

/**
 * The real path a write to `abs` lands on: the file's, or, for a file not there yet, its nearest existing
 * folder's plus the rest. A link that points at nothing yet is followed to where it points.
 */
function realTarget(abs: string, depth = 0): string {
  try {
    return realpathSync(abs)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || depth > 40) throw error
  }
  let link = false
  try {
    link = lstatSync(abs).isSymbolicLink()
  } catch {
    // Nothing by that name.
  }
  if (link) return realTarget(resolve(dirname(abs), readlinkSync(abs)), depth + 1)
  const parent = dirname(abs)
  if (parent === abs) return abs
  return join(realTarget(parent, depth + 1), basename(abs))
}

export async function openContainment(o: {
  cwd: string
  home: string
  sessionDir: string
  /** Folders added for this run only (`-p --add-dir`): never written to the file. */
  folders?: string[]
}): Promise<Containment> {
  const project = driveCase(realpathSync(o.cwd), wslDrives())
  const runDir = join(o.home, 'run')
  await mkdir(runDir, { recursive: true, mode: 0o700 })
  chmodSync(runDir, 0o700)
  const permissions = await openPermissions(o.home, project)
  const sources = await openSources(o.sessionDir)

  interface Turn {
    asker: Asker
    signal: AbortSignal
    /** Plan mode: a host not already allowed is refused without a card. */
    readOnly: boolean
    /** Counts bash calls, so an answer that arrives after its call ended is not kept for the next. */
    call: number
    /** This call's host:port subjects (a local one ends in " (local)"): allowed once, refused. */
    once: Set<string>
    refused: Set<string>
    /** The person said no to a host in this call: other new hosts are refused without asking. */
    declined: boolean
    /** Whether the note saying so was made. */
    declinedNoted: boolean
    notes: string[]
    /** Network requests still open, by request id. */
    pending: Map<string, Promise<boolean>>
    /** The credential places as found in this bash call, once looked for. */
    places?: Places
    /** Files with other names the person let the model read once: not asked again this turn. */
    linkedReads: Set<string>
    /** Whether the note that a wide folder is read-only to commands was made in this turn. */
    wideNoted: boolean
  }
  let current: Turn | undefined

  // Requests go to the person one at a time.
  let chain: Promise<unknown> = Promise.resolve()
  const ask = (
    asker: Asker,
    request: Omit<AskRequest, 'sources' | 'id'> & { subject: string },
    signal: AbortSignal,
  ): Promise<AskAnswer> => {
    const { subject, ...rest } = request
    // What the model controls (a folder's name, a path, a source) is shown escaped, as the command is.
    const full: AskRequest = {
      id: requestId(request.kind, subject),
      ...rest,
      ...(rest.target === undefined ? {} : { target: escapeCommand(rest.target) }),
      ...(rest.addDir === undefined ? {} : { addDir: escapeCommand(rest.addDir) }),
      sources: sources.list.map(escapeCommand),
    }
    const answer = chain.then(
      () =>
        new Promise<AskAnswer>((resolve) => {
          // An abort, a rejection or an answer that was not offered is a no.
          if (signal.aborted) return resolve('no')
          const aborted = () => resolve('no')
          signal.addEventListener('abort', aborted, { once: true })
          // Called inside a promise, so an asker that throws at once is a no like one that rejects.
          Promise.resolve()
            .then(() => asker.ask(full, signal))
            .then(
              (a) => {
                signal.removeEventListener('abort', aborted)
                resolve(full.options.includes(a) ? a : 'no')
              },
              () => {
                signal.removeEventListener('abort', aborted)
                resolve('no')
              },
            )
        }),
    )
    chain = answer.catch(() => {})
    return answer
  }

  /** Saves an 'always'; when that fails the answer still holds this time, and the next result says so. */
  const remember = async (
    turn: Turn,
    kind: 'hosts' | 'commands' | 'writes' | 'reads',
    value: string,
  ) => {
    try {
      await permissions.add(kind, value)
    } catch (e) {
      turn.notes.push(
        `[allowed this time, but the answer could not be remembered: ${(e as Error).message}]`,
      )
    }
  }

  /**
   * Allowed per host and port. `local`: the host's addresses on this machine or its local network; those need
   * their own answer, which names them, holds only while the name resolves to the same ones, and also covers
   * the same host:port as a public host. The proxy has one token per session, so it cannot know which command
   * connected: the card says so.
   */
  const allow = async (host: string, port: number, local: readonly string[]): Promise<boolean> => {
    const target = `${host.includes(':') ? `[${host}]` : host}:${port}`
    const addresses = [...local].sort().join(', ')
    const subject = local.length > 0 ? `${target} (local ${addresses})` : target
    const covers = (v: string) =>
      v === subject || (local.length === 0 && v.startsWith(`${target} (local `))
    if (local.length === 0 && reachedWithoutAsking(host, port)) return true
    if (permissions.remembered.hosts.some(covers)) return true
    const turn = current
    if (!turn || turn.signal.aborted) return false
    if ([...turn.once].some(covers)) return true
    if (turn.refused.has(subject)) return false
    // A plan may read from hosts already allowed, as fetching docs is planning, but no card is
    // shown: an "always" given during a plan would outlast it.
    if (turn.readOnly) {
      if (turn.refused.size === 0) {
        turn.notes.push(
          '[plan mode: the sandbox refused a connection to a host not already allowed, without asking; the person can allow it once out of plan mode]',
        )
      }
      turn.refused.add(subject)
      return false
    }
    if (turn.declined) {
      if (!turn.declinedNoted) {
        turn.declinedNoted = true
        turn.notes.push(
          '[the sandbox refused connections to other new hosts in this call without asking, since the person said no to one]',
        )
      }
      turn.refused.add(subject)
      return false
    }
    const shown = local.length > 0 && addresses !== host ? `${target} (${addresses})` : target
    const where =
      local.length > 0 ? `${shown}, an address on this machine or its local network` : target
    const id = requestId('network_host', subject)
    let pending = turn.pending.get(id)
    if (!pending) {
      const call = turn.call
      pending = (async () => {
        const answer = await ask(
          turn.asker,
          {
            subject,
            kind: 'network_host',
            title: `Let a command of this session reach ${where}${local.length > 0 ? ', outside the sandbox' : ''}.`,
            target: shown,
            options: local.length > 0 ? ALWAYS_NO : ONCE_ALWAYS_NO,
          },
          turn.signal,
        )
        // The answer is this connection's; it is kept for the call only while that call runs.
        const same = call === turn.call
        if (answer === 'no') {
          // Refused in the person's place (Auto): other new hosts are still answered on their own.
          const words = turn.asker.refusal?.(id)
          if (same) {
            turn.refused.add(subject)
            if (!words) turn.declined = true
          }
          turn.notes.push(
            `[the sandbox refused a connection to ${where}: ${words ? `${words.message} ${words.hint}` : 'the person did not allow it'}]`,
          )
          return false
        }
        if (same) turn.once.add(subject)
        if (answer === 'always') await remember(turn, 'hosts', subject)
        return true
      })().finally(() => {
        if (turn.pending.get(id) === pending) turn.pending.delete(id)
      })
      turn.pending.set(id, pending)
    }
    return pending
  }

  const linux = process.platform === 'linux'
  const home = realOr(homedir())
  // Commands read a wide folder and write nothing in it, so it can hold what the sandbox hides (`wideOf`).
  const wide = wideOf(project, homedir(), o.home)
  const run = (o.folders ?? []).map((f) => realOr(resolve(f)))
  // Each run folder gets its first look, as an added one does, before it is listed or bound: a .git a command
  // makes there during the run is not trusted by a later session started there.
  for (const f of run) {
    if (existsSync(f)) await repoOf(f, folderState(o.sessionDir, f), o.home, undefined, project)
  }
  /** The folders added, as the file and this run list them, unchecked: what the sandbox is given too. */
  const entries = () => {
    const stored = permissions.remembered.folders
    return [...stored, ...run.filter((f) => !stored.includes(f))]
  }
  const folders = () =>
    checkedFolders(entries(), { start: project, home: homedir(), stellaratorHome: o.home }).folders
  // Counted as writable (`everBound`) from now, before a command binds them: a program an earlier run left in
  // one is not trusted meanwhile.
  folders()
  const started = await startProxy({
    listen: linux ? { path: proxySocketPath(runDir) } : { port: 0 },
    allow,
  })
  let proxy: ProxyServer | undefined = started
  const opened = await openSandbox({
    project,
    stellaratorHome: o.home,
    runDir,
    proxy:
      started.socketPath !== undefined
        ? { socketPath: started.socketPath }
        : { port: started.port as number },
    proxyToken: started.token,
    folders: entries,
  }).catch((e: Error) => ({ unavailable: e.message }))
  if ('unavailable' in opened) {
    // No command will reach it: no proxy, and no folder made for its socket outside the run folder.
    proxy = undefined
    await started.close()
    const folder = started.socketPath && dirname(started.socketPath)
    if (folder && folder !== runDir) rmSync(folder, { recursive: true, force: true })
  }
  const sandbox = 'unavailable' in opened ? undefined : opened
  const unavailable = 'unavailable' in opened ? opened.unavailable : ''
  const state: Containment['sandbox'] = sandbox ? { platform: sandbox.platform } : { unavailable }

  /** The credential places by the real path they have or would have: one not made yet is judged too. */
  const hidden = () =>
    hiddenNames(homedir(), o.home).map((name) => {
      try {
        return realTarget(name)
      } catch {
        return name
      }
    })
  /**
   * The folder `path` is inside: the start folder unless it is wide, or a folder added (`added`, called only when the
   * start folder does not hold it: the check walks each added folder's git places); else none.
   */
  const holderOf = (path: string, added: () => readonly string[]) =>
    !wide && under(path, project) ? project : added().find((f) => under(path, f))
  const inProject = (path: string) => holderOf(path, folders) !== undefined
  /** Whether `/add-dir` may take `dir` now: true, or the line that says why not. */
  const mayAdd = (dir: string, added: readonly string[]) =>
    addable(dir, { start: project, home: homedir(), stellaratorHome: o.home, folders: added })
  /**
   * The folder `/add-dir` would take to make `path` (a real path outside every folder) inside: under a wide start
   * folder the first folder below it on the way, else the path's own folder; none where that may not be added.
   */
  const addDirOf = (path: string, added: readonly string[]) => {
    let dir = dirname(path)
    if (wide && under(path, project)) {
      if (dir === project) return undefined
      while (dirname(dir) !== project) dir = dirname(dir)
    }
    return mayAdd(dir, added) === true ? dir : undefined
  }
  // macOS's disks ignore letter case (and fold Unicode: `ſ` is `s`) by default, so `.GIT/hooks` is `.git/hooks`
  // and `.SSH` is `.ssh` there. Identity is compared as well, which holds whatever the disk folds.
  const fold = (p: string) =>
    process.platform === 'darwin' ? p.normalize('NFKC').toLowerCase() : p
  const inside = (path: string, dir: string) => under(fold(path), fold(dir))
  const idOf = (path: string) => {
    try {
      const found = statSync(path)
      return `${found.dev}:${found.ino}`
    } catch {
      return undefined // Not there (yet).
    }
  }

  /**
   * The credential places, looked for once per bash call (the walk is not cheap): the names, the real paths
   * (sandbox.ts `hiddenPaths`: the places, their real paths, the targets of links inside them, their other
   * mounts) and their identities; and, when first needed, the identities of the regular files inside them.
   */
  interface Places {
    names: string[]
    places: string[]
    ids: Set<string>
    files?: { ids: Set<string>; complete: boolean }
  }
  const findPlaces = (): Places => {
    // Never the home folder or above it, should a hidden name be a link there: that would hide everything.
    // In a wide folder the link targets in it are hidden too, as the sandbox hides them.
    const places = [...hidden(), ...hiddenPaths(homedir(), o.home, project, wide)].filter(
      (p) => !under(home, realOr(p)),
    )
    const ids = new Set<string>()
    for (const place of places) {
      const id = idOf(place)
      if (id) ids.add(id)
    }
    return { names: hiddenNames(homedir(), o.home), places, ids }
  }

  /** How many entries the walk for hidden files' identities looks at, in all, before it gives up. */
  const FILES_MAX = 50_000
  /**
   * Hidden folders that walk leaves out: browser profiles, apps' sandboxes and the keyring hold many files and no
   * dotfile manager hard-links into them, so they would only make it stop early.
   */
  const UNWALKED = [
    '.mozilla',
    'snap/firefox/common/.mozilla',
    'snap/chromium',
    '.config/google-chrome',
    '.config/chromium',
    '.config/BraveSoftware',
    '.config/microsoft-edge',
    '.var/app',
    '.local/share/keyrings',
    'Library/Application Support/Google/Chrome',
    'Library/Application Support/Firefox',
    'Library/Application Support/BraveSoftware',
    'Library/Application Support/Microsoft Edge',
  ]
  /** The same in each Windows profile (WSL), besides the list above. */
  const UNWALKED_WINDOWS = [
    'AppData/Local/Google',
    'AppData/Local/Chromium',
    'AppData/Local/Microsoft/Edge',
    'AppData/Local/BraveSoftware',
    'AppData/Local/Vivaldi',
    'AppData/Roaming/Mozilla',
    'AppData/Roaming/Opera Software',
  ]
  const hiddenFiles = (known: Places) => {
    if (known.files) return known.files
    const ids = new Set<string>()
    let entries = 0
    const seen = new Set<string>()
    const walk = (dir: string, depth: number): boolean => {
      let list: string[]
      try {
        list = readdirSync(dir)
      } catch {
        return true
      }
      for (const name of list) {
        if (++entries > FILES_MAX) return false
        const path = join(dir, name)
        let found: ReturnType<typeof lstatSync>
        try {
          found = lstatSync(path)
        } catch {
          continue
        }
        if (found.isFile()) ids.add(`${found.dev}:${found.ino}`)
        else if (found.isDirectory() && depth < 16 && !walk(path, depth + 1)) return false
      }
      return true
    }
    let complete = true
    const unwalked = [
      ...UNWALKED.map((name) => join(homedir(), name)),
      ...windowsProfiles(wslDrives()).flatMap((profile) =>
        [...UNWALKED, ...UNWALKED_WINDOWS].map((name) => join(profile, name)),
      ),
    ].map(realOr)
    for (const place of known.places) {
      const real = realOr(place)
      if (seen.has(real) || unwalked.some((dir) => under(real, dir))) continue
      seen.add(real)
      try {
        if (!statSync(real).isDirectory()) continue
      } catch {
        continue
      }
      if (!walk(real, 0)) {
        complete = false
        break
      }
    }
    known.files = { ids, complete }
    return known.files
  }

  /** The real path and identity of `abs` and of each folder above it as named: a link anywhere on the way. */
  const steps = (abs: string, real: string) => {
    const out: { path: string; id: string | undefined }[] = []
    for (let at = abs; ; at = dirname(at)) {
      const path = at === abs ? real : realOr(at)
      out.push({ path, id: idOf(path) })
      if (dirname(at) === at) return out
    }
  }

  /**
   * Whether `abs` (its real path `real`) is a credential place: by the name it was given, by the real path and
   * the identity of itself and each folder on the way (another mount or hard-linked name of a hidden file or
   * folder too), and for a file with `links` > 1 by the identity of every file inside the hidden folders. 'unknown'
   * when that last walk stopped at its bound.
   */
  const isHidden = (known: Places, abs: string, real: string, links: number) => {
    if (known.names.some((name) => inside(abs, name))) return true
    for (const step of steps(abs, real)) {
      if (known.places.some((place) => inside(step.path, place))) return true
      if (step.id && known.ids.has(step.id)) return true
    }
    if (links <= 1) return false
    const files = hiddenFiles(known)
    const id = idOf(real)
    if (id && files.ids.has(id)) return true
    return files.complete ? false : 'unknown'
  }

  /** Whether `real` or a folder on the way to it (by name, real path or identity) is the folder `dir`. */
  const within = (abs: string, real: string, dir: string) => {
    const id = idOf(dir)
    return inside(real, realOr(dir)) || steps(abs, real).some((step) => id && step.id === id)
  }

  const inKeys = findPlaces().places.some((place) => under(project, realOr(place)))

  /** The temporary folders `write` changes without asking: /tmp and $TMPDIR, by the sandbox's rule. */
  const temporary = (path: string) =>
    ['/tmp', tmpdir()].some((dir) => {
      const tmp = writableTmp(project, dir)
      return tmp !== undefined && under(path, tmp)
    })

  return {
    sandbox: state,
    folder: { ...(wide && { wide }), ...(inKeys && { inKeys: true }) },
    folders,
    async addFolder(path, { remember, make }) {
      const judge = (real: string) => {
        const verdict = mayAdd(real, folders())
        if (verdict !== true) throw new AddRefused(verdict, false)
      }
      let real = resolve(path)
      try {
        // Until it holds still: the drive's spelling can name a link the typed spelling missed (a folder that minds
        // case), and the link is followed before anything is judged or made.
        for (let i = 0; ; i++) {
          const next = driveCase(realTarget(real), wslDrives())
          if (next === real) break
          if (i === 40) throw new Error('its links do not end')
          real = next
        }
      } catch (e) {
        throw new AddRefused(
          `${tilde(resolve(path))} cannot be added: ${(e as Error).message}.`,
          false,
        )
      }
      judge(real)
      if (!existsSync(real)) {
        if (!make) throw new AddRefused(`${tilde(real)} is not there.`, true)
        await mkdir(real, { recursive: true })
        // Made through whatever lies on the way now: judged again where it is.
        real = driveCase(realpathSync(real), wslDrives())
        judge(real)
      }
      // Its first look, checked against the folders above it, is recorded before it is listed: a .git made there
      // by a command afterwards is not trusted by this session or a later one.
      await repoOf(real, folderState(o.sessionDir, real), o.home, undefined, project).catch(
        (e: Error) => {
          throw new AddRefused(`${tilde(real)} cannot be added: ${e.message}.`, false)
        },
      )
      if (remember) await permissions.add('folders', real)
      else if (!run.includes(real)) run.push(real)
      return real
    },
    turn({ asker, signal, readOnly }) {
      const turn: Turn = {
        asker,
        signal,
        readOnly: readOnly === true,
        call: 0,
        once: new Set(),
        refused: new Set(),
        declined: false,
        declinedNoted: false,
        notes: [],
        pending: new Map(),
        linkedReads: new Set(),
        wideNoted: false,
      }
      current = turn
      const writable = (): Writable => writableOf(project, o.home, folders())
      /**
       * Whether git, run as the person's command in `dir` (a real path in a git tree), would find the repository
       * Stellarator trusts and nothing a command can change would run: `allowed`, or `reason`, the card's words,
       * for a rule that failed (none for a repository that could not be looked at).
       */
      const gitAllowed = async (dir: string): Promise<{ allowed: boolean; reason?: string }> => {
        const repo = await repoFor(dir, {
          start: project,
          folders: folders(),
          sessionDir: o.sessionDir,
          home: o.home,
        }).catch(() => undefined)
        if (!repo) return { allowed: false }
        if (repo.top === null || !repo.git) {
          const holder = holderOf(dir, folders)
          return {
            allowed: false,
            reason:
              holder !== undefined && holder !== project
                ? `The git repository in ${escapeCommand(holder)} is not one Stellarator trusts, so this asks each time. Start Stellarator in that folder to trust it.`
                : NOT_THE_ONE,
          }
        }
        if (repo.untrusted || !under(dir, repo.top)) return { allowed: false, reason: NOT_THE_ONE }
        // git finds the nearest .git, or a bare repository on the way, or the one GIT_DIR names.
        if (
          bareOnTheWay(dir, repo.top) ||
          process.env.GIT_DIR ||
          !same(await nearestGit(dir), repo.git)
        ) {
          return { allowed: false, reason: NOT_THE_ONE }
        }
        const trusted = { ...repo, writable: writable() } as Trusted
        let read: GitSettings
        try {
          read = await gitSettings(trusted)
        } catch (error) {
          return {
            allowed: false,
            reason: `Git's settings for this repository can be changed by commands, so this asks each time: ${escapeCommand((error as Error).message)}.`,
          }
        }
        const hooks = await hooksHeld(trusted, read)
        return hooks === true
          ? { allowed: true }
          : {
              allowed: false,
              reason: `This repository runs hooks from ${escapeCommand(hooks)}, which commands can change, so this asks each time.`,
            }
      }
      /** The error for a no: the asker's words when it refused in the person's place, else the person's no. */
      const refusedBy = (
        kind: AskRequest['kind'],
        subject: string,
        person: string,
        next: string,
      ) => {
        const words = asker.refusal?.(requestId(kind, subject))
        return words ? new ToolError(words.message, words.hint) : new ToolError(person, next)
      }
      return {
        sandboxed: sandbox !== undefined,
        writable,

        async trustRepo(path, callSignal) {
          const answer = await ask(
            asker,
            {
              subject: path,
              kind: 'git_repo',
              title: `Trust the git repository at ${escapeCommand(path)}? It was not here when Stellarator first looked at this project, or Stellarator has run in a folder above it, so a sandboxed command may have made it, and git runs outside the sandbox.`,
              target: path,
              // An "always" given during a plan would outlast it.
              options: readOnly ? ONCE_NO : ONCE_ALWAYS_NO,
            },
            callSignal,
          )
          const words = answer === 'no' ? asker.refusal?.(requestId('git_repo', path)) : undefined
          if (!words) return answer
          turn.notes.push(
            `[the git repository at ${escapeCommand(path)} was not trusted: ${words.message} ${words.hint}]`,
          )
          return 'refused'
        },

        async command({ command, cwd, outside, prefix, busy, person }, callSignal) {
          if (readOnly) {
            if (sandbox && !outside) return 'sandbox'
            throw new ToolError(
              sandbox
                ? 'Plan mode is read-only: a command runs only in the sandbox, where the project cannot be changed.'
                : `Plan mode is read-only, and the sandbox cannot run here (${unavailable}), so no command runs.`,
              'Investigate with what is left and propose the plan; the person leaves plan mode with /plan.',
            )
          }
          if (sandbox && !outside) {
            if (!person?.named.length) return 'sandbox'
            // One card for the files the command asks to change. Never remembered: the next command asks again.
            const files = person.named.map(
              ({ path, lines }) =>
                `${escapeCommand(relative(project, path))}: ${lines === null ? 'a binary file' : `${lines} uncommitted ${lines === 1 ? 'line' : 'lines'}`}.`,
            )
            const answer = await ask(
              asker,
              {
                subject: `${command}\0${person.named.map((f) => f.path).join('\0')}`,
                kind: 'person_files',
                title:
                  'Let this command change files that hold your uncommitted work? A copy of each is kept first, and /rewind of this turn puts the copies back.',
                details: files,
                command: escapeCommand(command),
                options: ONCE_NO,
              },
              callSignal,
            )
            if (answer === 'no') {
              throw refusedBy(
                'person_files',
                `${command}\0${person.named.map((f) => f.path).join('\0')}`,
                'The person did not allow this command to change those files.',
                'Leave them as they are, change one with edit, or ask the person.',
              )
            }
            return 'sandbox'
          }
          const dir = realOr(cwd)
          const inTree = inGitTree(dir)
          const danger = irreversible(command) || namesStellarator(command)
          // The shell gives the real folder it will run in; one that is not (a link swapped in) is not judged.
          const inside = dir === cwd && inProject(dir)
          // In a git tree, `git` and `gh` may still be remembered where git itself would find the trusted
          // repository and could run nothing a command can change; else why not, for the card.
          const gitRule =
            inTree && sandbox && inside && !danger && /^(git|gh)$/.test(command.split(' ')[0] ?? '')
              ? await gitAllowed(dir)
              : undefined
          const git = inTree && gitRule?.allowed !== true
          // An entry that could never have been remembered (one planted in the file) never applies.
          const covered = permissions.remembered.commands.some(
            (p) => rememberable(p) && prefixCovers(p, command),
          )
          // A remembered prefix that starts the command but does not cover it: more than plain words follow.
          const starts = covered
            ? undefined
            : permissions.remembered.commands.find(
                (p) => rememberable(p) && command.startsWith(`${p} `),
              )
          // The program the outside command will run (shell.ts gives it `outsideEnv`'s PATH): one in or linked
          // into a folder commands can write could have been planted.
          let planted = false
          if (covered || starts !== undefined) {
            const reach = writable()
            planted =
              outsideProgram(
                command.split(' ')[0] as string,
                outsideEnv(process.env, reach),
                reach,
              ) === undefined
          }
          const why =
            sources.list.length > 0
              ? 'this session has read outside content'
              : busy
                ? 'a sandboxed command of this session is still running'
                : planted
                  ? 'its program is in a folder commands can write, or not found'
                  : undefined
          // Without the sandbox every command asks, a remembered one too.
          if (sandbox && covered && !git && why === undefined && !danger && inside) {
            return 'outside'
          }
          const stored = plainPrefix(command, prefix)
          const always = sandbox !== undefined && !git && inside && !danger && rememberable(stored)
          let title = sandbox
            ? 'Run a command outside the sandbox.'
            : `The sandbox cannot run here (${escapeCommand(unavailable)}): run this command without it?`
          const could = sandbox !== undefined && !git && !danger && inside
          if (could && covered) {
            title += ` A remembered permission does not apply: ${why}.`
          }
          // Why a remembered permission does not apply, for an asker that answers in the person's place.
          const lapsed = !could
            ? undefined
            : covered
              ? why
              : starts === undefined
                ? undefined
                : (why ??
                  `a permission you gave covers "${escapeCommand(starts)}" followed by plain words only`)
          if (person?.held) {
            const count = person.held === 1 ? '1 file holds' : `${person.held} files hold`
            const large = person.large ? `, but not of ${person.large} over 16 MiB` : ''
            title += ` ${count} your uncommitted work; a copy of each is kept first${large}, and /rewind of this turn puts the copies back if the command ends within its call.`
          }
          // Last, so the card ends with it.
          if (gitRule?.allowed === false && gitRule.reason && rememberable(stored)) {
            title += ` ${gitRule.reason}`
          }
          const answer = await ask(
            asker,
            {
              subject: `${dir}\0${command}`,
              kind: 'unsandboxed',
              title,
              ...(always && {
                details: [
                  `"Always" allows, for this project, every command that starts with: ${escapeCommand(stored)}`,
                ],
              }),
              command: escapeCommand(command),
              target: dir,
              ...(lapsed !== undefined && { lapsed }),
              ...(namesStellarator(command) && { atMachine: true as const }),
              options: always ? ONCE_ALWAYS_NO : ONCE_NO,
            },
            callSignal,
          )
          if (answer === 'no') {
            throw refusedBy(
              'unsandboxed',
              `${dir}\0${command}`,
              'The person did not allow this command to run outside the sandbox.',
              'Do the work inside the sandbox, or ask the person.',
            )
          }
          if (answer === 'always') await remember(turn, 'commands', stored)
          return 'outside'
        },

        spec(c) {
          if (!sandbox) throw new Error(`the sandbox cannot run here: ${unavailable}`)
          const made = sandbox.spec(readOnly ? { ...c, readOnly } : c)
          if (wide && !readOnly && !turn.wideNoted) {
            turn.wideNoted = true
            const added = folders().map(escapeCommand).join(', ') || 'none yet'
            turn.notes.push(
              `[Commands cannot change ${escapeCommand(project)} in this session: it is read-only to them. They write in the temporary folders and in the folders the person added: ${added}.]`,
            )
          }
          for (const folder of made.skipped) {
            const line = `[${escapeCommand(folder)} is no longer a folder commands may be given, so they cannot write there.]`
            if (!turn.notes.includes(line)) turn.notes.push(line)
          }
          return made
        },

        callStarted() {
          turn.call++
          turn.pending.clear()
          turn.once.clear()
          turn.refused.clear()
          turn.declined = turn.declinedNoted = false
          turn.notes.length = 0
          turn.places = undefined
        },

        notes() {
          return turn.notes.splice(0)
        },

        async read(abs, callSignal) {
          let path: string
          let found: { dev: number; ino: number; nlink: number }
          try {
            path = realpathSync(abs)
            found = statSync(path)
          } catch {
            throw new ToolError(`There is no file at ${abs}.`, 'Check the path.')
          }
          const { dev, ino, nlink } = found
          if (under(path, '/proc')) throw new ToolError('read does not open /proc.', 'Use bash.')
          turn.places ??= findPlaces()
          const secret = isHidden(turn.places, abs, path, nlink)
          if (secret === true) {
            asker.refused?.('read', escapeCommand(abs), 'where credentials are kept')
            throw new ToolError(
              `${abs} is where credentials are kept; commands and read cannot see it.`,
              'Ask the person to do this themselves.',
            )
          }
          if (secret === 'unknown' && !turn.linkedReads.has(path)) {
            const answer = await ask(
              asker,
              {
                subject: path,
                kind: 'read_secret',
                title: `Let the model read ${escapeCommand(path)}, which has other names (hard links) that may be where credentials are kept.`,
                target: path,
                secret: 'linked',
                options: ONCE_NO,
              },
              callSignal,
            )
            if (answer === 'no') {
              throw refusedBy(
                'read_secret',
                path,
                `The person did not allow reading ${abs}.`,
                'Work without it, or ask the person.',
              )
            }
            turn.linkedReads.add(path)
          }
          // Other sessions' and this one's saved state, snapshots and logs are not the model's: only this session's
          // own job logs, which the bash tool sends it to. Their content is the commands' output, like bash_output's,
          // so it is no outside source, and it is redacted as every tool result is. By name and by identity, so
          // another mount of the folder is the folder.
          if (within(abs, path, join(o.home, 'sessions'))) {
            const shell = idOf(join(o.sessionDir, 'shell'))
            const own =
              shell !== undefined &&
              idOf(dirname(path)) === shell &&
              /^job-\d+\.log$/.test(fold(basename(path)))
            if (!own) {
              throw new ToolError(
                `${abs} is in Stellarator's sessions folder; read opens only this session's job logs there.`,
                "Use bash_output for a job's output.",
              )
            }
            return { path, outside: false, dev, ino }
          }
          // Read by `holderOf` only for a path the start folder does not hold, which is all `addDirOf` is for.
          let added: readonly string[] = []
          const holder = holderOf(path, () => (added = folders()))
          const name = fold(basename(path))
          if (secretFile(name) && !permissions.remembered.reads.includes(path)) {
            const addDir = holder === undefined ? addDirOf(path, added) : undefined
            const answer = await ask(
              asker,
              {
                subject: path,
                kind: 'read_secret',
                title: `Let the model read ${escapeCommand(path)}, which may hold secrets.`,
                target: path,
                ...(holder !== undefined
                  ? { secret: 'folder', inFolder: escapeCommand(relative(holder, path)) }
                  : { secret: 'outside', ...(addDir !== undefined && { addDir }) }),
                options: ONCE_ALWAYS_NO,
              },
              callSignal,
            )
            if (answer === 'no') {
              throw refusedBy(
                'read_secret',
                path,
                `The person did not allow reading ${abs}.`,
                'Work without it, or ask the person.',
              )
            }
            if (answer === 'always') await remember(turn, 'reads', path)
          }
          if (holder === undefined) {
            await sources.add(`file: ${path}`)
            return { path, outside: true, dev, ino }
          }
          return { path, outside: false, dev, ino }
        },

        async write(abs, callSignal) {
          if (readOnly) {
            throw new ToolError(
              `Plan mode is read-only: ${abs} was not written.`,
              'Propose the change in the plan instead; the person leaves plan mode with /plan.',
            )
          }
          let path: string
          try {
            path = realTarget(abs)
          } catch (e) {
            throw new ToolError(
              `${abs} cannot be written: ${(e as Error).message}.`,
              'Check the path.',
            )
          }
          let links = 1
          try {
            links = statSync(path).nlink
          } catch {
            // Not there yet: one name once written.
          }
          // Never the agent's to change: what holds the permissions, what git runs, where credentials are.
          turn.places ??= findPlaces()
          const never = within(resolve(abs), path, o.home)
            ? "Stellarator's own folder"
            : fold(path).split(sep).includes('.git')
              ? 'a git folder'
              : isHidden(turn.places, resolve(abs), path, links) === true
                ? 'where credentials are kept'
                : undefined
          if (never) {
            asker.refused?.('write', escapeCommand(path), never)
            throw new ToolError(
              `${path} is ${never}; the agent cannot change it.`,
              'Ask the person to do it themselves.',
            )
          }
          // Read by `holderOf` only for a path the start folder does not hold, which is all `addDirOf` is for.
          let added: readonly string[] = []
          const title =
            links > 1
              ? 'Change a file that has other names (hard links), maybe outside the project.'
              : holderOf(path, () => (added = folders())) !== undefined || temporary(path)
                ? undefined
                : 'Write a file outside the project.'
          if (title === undefined) return path
          const plain = links === 1
          if (plain && sources.list.length === 0 && permissions.remembered.writes.includes(path)) {
            return path
          }
          // Adding a folder answers a plain write outside; a file with other names asks wherever it is.
          const addDir = plain ? addDirOf(path, added) : undefined
          const answer = await ask(
            asker,
            {
              subject: path,
              kind: 'write_outside',
              title,
              target: path,
              ...(addDir !== undefined && { addDir }),
              options: plain ? ONCE_ALWAYS_NO : ONCE_NO,
            },
            callSignal,
          )
          if (answer === 'no') {
            throw refusedBy(
              'write_outside',
              path,
              `The person did not allow writing ${path}.`,
              'Write inside the project, or ask the person.',
            )
          }
          if (answer === 'always') await remember(turn, 'writes', path)
          return path
        },
      }
    },
    remembered: () => permissions.remembered,
    forget: (kind, value) => permissions.remove(kind, value),
    async close() {
      current = undefined
      await sandbox?.close()
      await proxy?.close()
    },
  }
}
