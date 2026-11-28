import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  type Dirent,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { unixSocketFilter } from './seccomp.js'

/**
 * The operating system's hold on every command: bubblewrap on Linux, Seatbelt on macOS.
 *
 * Linux: one keeper per session, a bwrap with its own user and network namespaces whose only process is the
 * bridge from a port on that private loopback to the proxy's Unix socket outside. Every command is a fresh bwrap
 * started inside the keeper's namespaces (`nsenter`), with its own PID namespace (it sees no other process, the
 * harness included), its own mounts (the whole system read-only; the project, /tmp and the project's cache
 * writable; every .git under the project read-only; the credential places hidden), no capabilities, and the
 * seccomp program (seccomp.ts). So the commands of one session share a loopback (a server one starts, the next
 * reaches), and their only way out is the proxy. The keeper's namespaces are held open as fds and handed to
 * `nsenter` as `/proc/self/fd/N`, so a command can never join the namespaces of a process that took the
 * keeper's pid; the command itself does not hold them.
 *
 * macOS: `sandbox-exec` with a deny-default profile built for each command.
 */

const HIDDEN = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.config/gcloud',
  '.config/gh',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.docker',
  '.git-credentials',
  '.config/git/credentials',
  '.password-store',
  '.local/share/keyrings',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.gem/credentials',
  '.terraform.d/credentials.tfrc.json',
  '.vault-token',
  '.config/op',
  '.mozilla',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  '.config/vivaldi',
  '.config/opera',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.config/fish',
  'snap/firefox/common/.mozilla',
  'snap/chromium',
  '.var/app',
  '.config/containers',
  '.claude',
  '.codex',
  '.pgpass',
  '.m2/settings.xml',
  '.gradle/gradle.properties',
  '.config/rclone',
  '.yarnrc.yml',
  // Shell and REPL histories: people type `export X_KEY=...` and passwords there.
  '.bash_history',
  '.zsh_history',
  '.histfile',
  '.local/share/fish',
  '.psql_history',
  '.mysql_history',
  '.python_history',
  '.node_repl_history',
  '.sqlite_history',
  '.rediscli_history',
  // More tools' tokens and passwords.
  '.my.cnf',
  '.config/github-copilot',
  '.gemini',
  '.config/glab-cli',
  '.s3cfg',
  '.boto',
  '.config/doctl',
  '.cache/huggingface/token',
  '.huggingface/token',
  '.config/configstore',
  '.fly',
  '.wrangler',
  '.config/.wrangler',
  '.vercel',
  '.local/share/com.vercel.cli',
  '.config/stripe',
  '.config/netlify',
  '.netlify',
  '.config/hub',
  '.terraformrc',
]

const HIDDEN_MACOS = [
  'Library/Keychains',
  'Library/Cookies',
  'Library/HTTPStorages',
  'Library/Safari',
  // Safari's cookies since macOS 10.15, unencrypted.
  'Library/Containers/com.apple.Safari',
  // Chrome and its Beta, Dev and Canary.
  'Library/Application Support/Google',
  'Library/Application Support/Chromium',
  'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Arc',
  'Library/Application Support/Vivaldi',
  'Library/Application Support/com.operasoftware.Opera',
]

/** How long the keeper and the probe command may take to start. */
const START_MS = 5_000

/**
 * The keeper's one process, CommonJS for `node -e` (or `bun -e`): a port on the private loopback, each
 * connection piped to the proxy's Unix socket.
 */
const BRIDGE = `
const fs = require('fs')
const net = require('net')
const target = process.env.STELLARATOR_BRIDGE_SOCKET
// The proxy's socket as it is now: a later connection goes only to this same inode.
const pin = fs.lstatSync(target)
const server = net.createServer((c) => {
  // Only the proxy's own socket, never a link (symbolic or hard) put in its place.
  let same = false
  try {
    const now = fs.lstatSync(target)
    same = now.isSocket() && now.dev === pin.dev && now.ino === pin.ino
  } catch {}
  if (!same) return c.destroy()
  const u = net.connect(target)
  c.pipe(u)
  u.pipe(c)
  c.on('error', () => u.destroy())
  u.on('error', () => c.destroy())
})
server.listen(0, '127.0.0.1', () => process.stdout.write('ready ' + server.address().port + '\\n'))
// Gone with its bwrap, whatever ended that: --die-with-parent does not reach this process where
// AppArmor confines what bwrap starts (Ubuntu 24.04), and it would hold its pipes open for good.
const parent = process.ppid
setInterval(() => process.ppid === parent || process.exit(0), 1000)
`

/**
 * Places commands may not read, as they exist now: what exists of `hiddenNames` (each also by its real path when
 * it is a link), the real path of every link inside a hidden folder (a dotfile manager's `~/.aws/credentials ->
 * ~/dotfiles/...`), leftovers of the legacy token file's atomic writes (`credentials.json.*.tmp`), and each of
 * these again wherever another mount of the same filesystem shows it (`/sysroot/ostree/.../var/home` on an ostree
 * system, a second bind of the home folder). Computed at every spawn, so a folder made later is hidden too.
 */
export function hiddenPaths(home: string, stellaratorHome: string, project?: string): string[] {
  return hiddenPlaces(home, stellaratorHome, project, false)
}

/** `hiddenPaths`, or with `everyTarget` every link target it follows, also those it would not hide. */
function hiddenPlaces(
  home: string,
  stellaratorHome: string,
  project: string | undefined,
  everyTarget: boolean,
): string[] {
  const out = new Set<string>()
  const mountinfo = readMountinfo()
  const realHome = realOr(home)
  const temporary = [realOr('/tmp'), realOr(tmpdir())]
  /**
   * Whether a link's target may be hidden: never the home folder or above it (that would hide everything), a
   * temporary folder or a system folder (a link there can be steered by whoever writes it, or would hide what
   * every command needs), or the project or above it. The link itself stays hidden with its folder.
   */
  const hideable = (target: string) =>
    !under(realHome, target) &&
    !temporary.some((t) => under(target, t)) &&
    !SYSTEM_PLACES.some((p) => under(target, p)) &&
    !/^\/lib[^/]*(\/|$)/.test(target) &&
    !(under(target, '/var') && !under(target, '/var/home')) &&
    !(project !== undefined && (under(target, project) || under(project, target)))
  const add = (path: string) => {
    let real: string
    try {
      real = realpathSync(path)
    } catch {
      return false // It does not exist (or is a link to nothing): nothing to read.
    }
    out.add(path)
    out.add(real)
    for (const alias of mountAliases(real, mountinfo)) if (sameFile(alias, real)) out.add(alias)
    return true
  }
  const names = hiddenNames(home, stellaratorHome)
  try {
    for (const name of readdirSync(stellaratorHome))
      if (/^credentials\.json\..+\.tmp$/.test(name)) names.push(join(stellaratorHome, name))
  } catch {
    // No Stellarator folder yet.
  }
  for (const path of names) {
    if (!add(path) || !isDir(path)) continue
    // The links inside, and the links inside the folders they lead to, LINK_LEVELS deep.
    const seen = new Set<string>()
    let dirs = [path]
    for (let level = 0; level < LINK_LEVELS && dirs.length > 0; level++) {
      const next: string[] = []
      for (const dir of dirs) {
        for (const target of linkTargets(dir)) {
          if (seen.has(target) || seen.size >= LINK_FOLLOWED || under(realHome, target)) continue
          if (!everyTarget && !hideable(target)) continue
          seen.add(target)
          add(target)
          if (isDir(target)) next.push(target)
        }
      }
      dirs = next
    }
  }
  return [...out]
}

/** Folders a link's target is never hidden in (besides /lib*, and /var but /var/home). */
const SYSTEM_PLACES = [
  '/usr',
  '/etc',
  '/bin',
  '/sbin',
  '/opt',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/run',
]

/** How deep, and through how many entries, `linkTargets` looks inside one folder. */
const LINK_DEPTH = 4
const LINK_ENTRIES = 2_000
/** How many links deep targets are followed into linked folders, and how many targets one hidden place adds. */
const LINK_LEVELS = 3
const LINK_FOLLOWED = 200

/** The real path of every link inside `dir` (not followed further), at most LINK_DEPTH folders down. */
function linkTargets(dir: string): string[] {
  const out: string[] = []
  let entries = 0
  const walk = (at: string, depth: number) => {
    let list: Dirent[]
    try {
      list = readdirSync(at, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of list) {
      if (++entries > LINK_ENTRIES) return
      const path = join(at, entry.name)
      if (entry.isSymbolicLink()) {
        const real = realOr(path)
        if (real !== path) out.push(real)
      } else if (entry.isDirectory() && depth < LINK_DEPTH) walk(path, depth + 1)
    }
  }
  walk(dir, 1)
  return out
}

const readMountinfo = () => {
  try {
    return readFileSync('/proc/self/mountinfo', 'utf8')
  } catch {
    return '' // Not Linux.
  }
}

const sameFile = (a: string, b: string) => {
  try {
    const x = statSync(a)
    const y = statSync(b)
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}

/** A mountinfo field: spaces, tabs, newlines and backslashes come as octal escapes. */
const unescapeMount = (field: string) =>
  field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  )

/**
 * Every other path that shows the real path `path`, from `/proc/self/mountinfo`'s text: the mount that holds
 * `path` (the longest mount point above it) shows its filesystem's `root + rest`; every other mount of the same
 * filesystem (major:minor) whose root holds that shows it too, at its mount point plus what is left.
 */
export function mountAliases(path: string, mountinfo: string): string[] {
  const mounts = mountinfo
    .split('\n')
    .map((line) => line.split(' '))
    .filter((f) => f.length > 4)
    .map((f) => ({
      dev: f[2],
      root: unescapeMount(f[3] as string),
      point: unescapeMount(f[4] as string),
    }))
  let holder: (typeof mounts)[number] | undefined
  for (const m of mounts) {
    if (under(path, m.point) && (!holder || m.point.length >= holder.point.length)) holder = m
  }
  if (!holder) return []
  const inFs = join(holder.root, path.slice(holder.point === '/' ? 0 : holder.point.length))
  const out = new Set<string>()
  for (const m of mounts) {
    if (m === holder || m.dev !== holder.dev || !under(inFs, m.root)) continue
    const alias = join(m.point, inFs.slice(m.root === '/' ? 0 : m.root.length))
    if (alias !== path) out.add(alias)
  }
  return [...out]
}

/**
 * Every place commands may not read, whether it exists or not: what `hiddenPaths` picks from. The list under
 * the home folder (`.config/...` also under a relocated $XDG_CONFIG_HOME), `<stellaratorHome>/run`,
 * `<stellaratorHome>/auth` (the Polytrope client's token and its temporary copy), the legacy
 * `<stellaratorHome>/credentials.json`, and on Linux `$XDG_RUNTIME_DIR/containers` (podman's login).
 */
export function hiddenNames(home: string, stellaratorHome: string): string[] {
  const list = [...HIDDEN, ...(process.platform === 'darwin' ? HIDDEN_MACOS : [])]
  const names = list.map((name) => join(home, name))
  const config = process.env.XDG_CONFIG_HOME
  if (config?.startsWith('/') && config !== join(home, '.config')) {
    for (const name of list)
      if (name.startsWith('.config/')) names.push(join(config, name.slice(8)))
  }
  names.push(
    join(stellaratorHome, 'run'),
    join(stellaratorHome, 'auth'),
    join(stellaratorHome, 'credentials.json'),
  )
  const runtime = process.env.XDG_RUNTIME_DIR
  if (process.platform === 'linux' && runtime) names.push(join(runtime, 'containers'))
  return names
}

/**
 * What commands may not read, by real path: the credential places, and the sessions' folders, whose logs hold
 * the output of commands run outside the sandbox (the harness reads them; commands may not).
 */
function hiddenFromCommands(stellaratorHome: string, project?: string): string[] {
  const sessions = realOr(join(stellaratorHome, 'sessions'))
  const paths = hiddenPaths(homedir(), stellaratorHome, project).map(realOr)
  if (!isDir(sessions)) return [...new Set(paths)]
  // Also wherever another mount of its filesystem shows it, as the other hidden places.
  const aliases = mountAliases(sessions, readMountinfo()).filter((a) => sameFile(a, sessions))
  return [...new Set([...paths, sessions, ...aliases])]
}

/**
 * Where the proxy's Unix socket goes: `<runDir>/<8 hex>.sock`, or, when that path is longer than 100 bytes (a
 * socket path holds about 104-108), the same name in a fresh 0700 folder under the temporary directory.
 */
export function proxySocketPath(runDir: string): string {
  const name = `${randomBytes(4).toString('hex')}.sock`
  const path = join(runDir, name)
  if (Buffer.byteLength(path) <= 100) return path
  // $XDG_RUNTIME_DIR when it is our own 0700 folder (no command can write there, so none can swap the socket
  // between the bridge's check and its connect); else the temporary directory, which the bridge's inode check
  // guards.
  const runtime = process.env.XDG_RUNTIME_DIR
  const base =
    runtime?.startsWith('/') &&
    privateFolder(runtime) &&
    Buffer.byteLength(join(runtime, 'stellarator-XXXXXX', name)) <= 100
      ? runtime
      : tmpdir()
  return join(mkdtempSync(join(base, 'stellarator-')), name)
}

/** Whether `path` is a real folder this user owns that no one else may read or write. */
const privateFolder = (path: string) => {
  try {
    const st = lstatSync(path)
    return st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0
  } catch {
    return false
  }
}

/** Whether `path` is `dir` or inside it. */
export const under = (path: string, dir: string) =>
  path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)

/**
 * The temporary directory `dir` (by default $TMPDIR) as a real path, or undefined when it is `/`, the home folder or
 * above it, the project or above it, or inside a dot folder of the home folder (`~/.config/...`, where programs
 * keep settings and credentials): making it writable would open what the sandbox closes. The write tool asks the
 * same of a folder before it calls it temporary.
 */
export function writableTmp(project: string, dir = tmpdir()): string | undefined {
  const tmp = realOr(dir)
  const home = realOr(homedir())
  if (tmp === '/' || under(home, tmp) || under(project, tmp)) return undefined
  if (under(tmp, home) && relative(home, tmp).startsWith('.')) return undefined
  return tmp
}

export interface SandboxSpec {
  file: string
  args: string[]
  env: NodeJS.ProcessEnv
  fds: number[]
}

export interface Sandbox {
  platform: 'bwrap' | 'seatbelt'
  /**
   * How to spawn one command (`argv` is what runs inside). `fds` are freshly opened for this spawn (the seccomp
   * program, the keeper's namespaces): pass them as stdio 3, 4, ... and close them right after `spawn`. Throws
   * when the sandbox has stopped (the keeper died). Spawn with `cwd` as well (on macOS nothing else sets it) and
   * `detached`: on Linux a SIGKILL to that process group ends the whole sandbox, the command's processes too.
   */
  spec(o: {
    cwd: string
    writableFile: string
    /**
     * The file the command's output goes to, when it is one in a hidden place (a job's log). On macOS the
     * command may then ask what its output is (`fstat`), nothing more: refused that, `cat` fails and Node aborts
     * as it starts. Linux checks nothing on a file that is already open.
     */
    output?: string
    argv: string[]
    env: NodeJS.ProcessEnv
    /** Files (real paths in the project) this command may read but not change, move or delete (hands.ts). */
    protect?: string[]
    /** Plan mode: the whole project is read-only for this command. */
    readOnly?: boolean
  }): SandboxSpec
  close(): Promise<void>
}

export interface SandboxOptions {
  /** A real path. */
  project: string
  stellaratorHome: string
  /** `<home>/run`, 0700, made by the caller. */
  runDir: string
  /** Linux: the proxy's Unix socket; macOS: its loopback port. */
  proxy: { socketPath: string } | { port: number }
  proxyToken: string
}

/**
 * The system's own folders for programs. The harness runs bwrap, nsenter, setsid and bash (and what the machine's
 * facts call) only from these, never from the person's PATH: a PATH entry a command may write (a project's
 * `.venv/bin`, `node_modules/.bin`, a relative entry) would run a planted program outside the sandbox.
 */
export const SYSTEM_DIRS =
  process.platform === 'darwin'
    ? ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin']
    : ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin']

/** Variables whose folders a program runs or loads code from; `outsideEnv` filters each. */
const LOAD_PATHS = [
  'PATH',
  'LD_LIBRARY_PATH',
  'PYTHONPATH',
  'NODE_PATH',
  'PERL5LIB',
  'RUBYLIB',
  'GEM_PATH',
]

/** Whether `path` is absolute and neither it nor its real path lies where a sandboxed command can write. */
function outsideWritable(path: string, project: string): boolean {
  const tmp = writableTmp(project)
  const writable = [project, '/tmp', ...(tmp ? [tmp] : [])].flatMap((d) => [d, realOr(d)])
  return isAbsolute(path) && ![path, realOr(path)].some((p) => writable.some((w) => under(p, w)))
}

/**
 * The environment for a command outside the sandbox: no LD_PRELOAD, BASH_ENV or ENV, and in PATH and the library and module paths
 * no relative or empty entry and no folder a sandboxed command can write (the project, /tmp, the temporary folder
 * as `writableTmp` allows it), so nothing it planted there runs or loads outside. An empty PATH becomes the
 * system folders.
 */
export function outsideEnv(env: NodeJS.ProcessEnv, project: string): NodeJS.ProcessEnv {
  // BASH_ENV and ENV are files bash sources before the command: a relative one is read from the project.
  const { LD_PRELOAD: _preload, BASH_ENV: _bashEnv, ENV: _env, ...out } = env
  for (const name of LOAD_PATHS) {
    const value = out[name]
    if (value === undefined) continue
    const kept = value
      .split(':')
      .filter((entry) => outsideWritable(entry, project))
      .join(':')
    if (kept) out[name] = kept
    else if (name === 'PATH') out[name] = SYSTEM_DIRS.join(':')
    else delete out[name]
  }
  return out
}

/**
 * The real path of the program `name` as `env`'s PATH finds it, when that lies outside what a sandboxed command
 * can write (a link in a PATH folder into the project does not count); undefined otherwise or when not found.
 */
export function outsideProgram(
  name: string,
  env: NodeJS.ProcessEnv,
  project: string,
): string | undefined {
  for (const dir of (env.PATH ?? '').split(':')) {
    const path = join(dir, name)
    try {
      accessSync(path, constants.X_OK)
      if (!statSync(path).isFile()) continue
    } catch {
      continue
    }
    const real = realOr(path)
    return outsideWritable(real, project) ? real : undefined
  }
  return undefined
}

/** The program `name` in the system's folders (`dirs`), or undefined. */
export function systemProgram(
  name: string,
  dirs: readonly string[] = SYSTEM_DIRS,
): string | undefined {
  for (const dir of dirs) {
    const path = join(dir, name)
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch {
      // Not here.
    }
  }
  return undefined
}

const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** The real path, or the path itself when it does not resolve. */
export const realOr = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * The command's environment: the proxy on the loopback, and caches in `cache`. The session bus's address is left
 * out (tidiness: no Unix socket can be reached from the sandbox anyway).
 */
function sandboxEnv(
  env: NodeJS.ProcessEnv,
  port: number,
  token: string,
  cache: string,
): NodeJS.ProcessEnv {
  const proxy = `http://stellarator:${token}@127.0.0.1:${port}`
  const noProxy = 'localhost,127.0.0.1,::1'
  const { DBUS_SESSION_BUS_ADDRESS: _bus, ...rest } = env
  return {
    ...rest,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    XDG_CACHE_HOME: cache,
    npm_config_cache: join(cache, 'npm'),
    BUN_INSTALL_CACHE_DIR: join(cache, 'bun'),
    npm_config_store_dir: join(cache, 'pnpm-store'),
    GOCACHE: join(cache, 'go-build'),
    GOMODCACHE: join(cache, 'go-mod'),
  }
}

/**
 * macOS: `sandboxEnv` without NO_PROXY. Commands reach only the proxy's port on the loopback, so localhost too
 * goes through the proxy, and a dev server there through its card.
 */
export function seatbeltEnv(
  env: NodeJS.ProcessEnv,
  port: number,
  token: string,
  cache: string,
): NodeJS.ProcessEnv {
  const { NO_PROXY: _a, no_proxy: _b, ...rest } = sandboxEnv(env, port, token, cache)
  // clang's module cache defaults to $DARWIN_USER_CACHE_DIR, which commands may not write.
  return { ...rest, CLANG_MODULE_CACHE_PATH: join(cache, 'clang') }
}

/**
 * The project's own cache folder, `<stellaratorHome>/cache/<16 hex of the project's path's sha256>` (0700):
 * commands of one project cannot plant what another project's commands later run from a cache.
 */
export const projectCacheDir = (stellaratorHome: string, project: string) =>
  join(stellaratorHome, 'cache', createHash('sha256').update(project).digest('hex').slice(0, 16))

export async function openSandbox(o: SandboxOptions): Promise<Sandbox | { unavailable: string }> {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    return { unavailable: `no sandbox for ${process.platform}` }
  }
  // The sandbox can hide only places outside the project: a project that holds one would let commands make it.
  const project = realOr(o.project)
  // Also the target of a link in a hidden folder: hiding it would hide part of the project.
  const held = [
    ...hiddenNames(homedir(), o.stellaratorHome).map(realOr),
    ...hiddenPlaces(homedir(), o.stellaratorHome, undefined, true),
  ].find((path) => under(path, project))
  if (held) {
    return {
      unavailable: `the project holds ${held}, where credentials are kept; start Stellarator in a project folder`,
    }
  }
  // The Polytrope client's token folder, made (0700) before any command runs so it is always hidden whole: a
  // file hidden on its own is shown again when it is renamed over while a command runs. One that cannot be made
  // could not be hidden whole, so there is no sandbox.
  const auth = join(o.stellaratorHome, 'auth')
  try {
    mkdirSync(auth, { recursive: true, mode: 0o700 })
    chmodSync(auth, 0o700)
  } catch (error) {
    return { unavailable: `${auth} cannot be made: ${(error as Error).message}` }
  }
  const cache = projectCacheDir(o.stellaratorHome, project)
  mkdirSync(cache, { recursive: true, mode: 0o700 })
  return process.platform === 'linux' ? openBwrap(o, cache) : openSeatbelt(o, cache)
}

/** Runs `true` in the sandbox: undefined when it exits 0, else why not. */
async function probe(sandbox: Sandbox, o: SandboxOptions): Promise<string | undefined> {
  const writableFile = join(o.runDir, `probe-${randomBytes(4).toString('hex')}`)
  writeFileSync(writableFile, '', { mode: 0o600, flag: 'wx' })
  try {
    const spec = sandbox.spec({
      cwd: o.project,
      writableFile,
      argv: ['true'],
      env: { PATH: process.env.PATH },
    })
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(spec.file, spec.args, {
        cwd: o.project,
        env: spec.env,
        stdio: ['ignore', 'ignore', 'pipe', ...spec.fds],
      })
    } finally {
      for (const fd of spec.fds) closeSync(fd)
    }
    let stderr = ''
    child.stderr?.on('data', (d) => {
      stderr += d
    })
    const result = await new Promise<number | string>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve('the sandbox did not run a test command within 5 s')
      }, START_MS)
      child.on('error', (e) => {
        clearTimeout(timer)
        resolve(e.message)
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        resolve(code ?? `signal ${signal}`)
      })
    })
    if (result === 0) return undefined
    return (
      firstLine(stderr) ??
      (typeof result === 'string' ? result : `the sandbox's test command failed (exit ${result})`)
    )
  } finally {
    unlinkSync(writableFile)
  }
}

const firstLine = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean)

/** Folders `gitPlaces` does not look into: dependencies and build output, large and never a repository's. */
const GIT_SKIP = new Set([
  'node_modules',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.tox',
  '.next',
  '.gradle',
])
/** How many folders `gitPlaces` reads at most. */
const GIT_FOLDERS = 10_000
/** How many git places a project may hold: each is a mount (Linux) or rules (macOS) at every command's start. */
const GIT_PLACES = 200

/**
 * What git reads its settings and hooks from under the project: every `.git` file or folder (the project's own,
 * a submodule's, a linked worktree's, a nested repository's) and every bare repository (a folder holding HEAD,
 * objects and refs). Found by a walk of at most GIT_FOLDERS folders that skips GIT_SKIP and does not follow links.
 * Throws past GIT_PLACES (1,000 nested repositories took 3.9 s per command start): the sandbox is then
 * unavailable, or the command does not run.
 */
export function gitPlaces(project: string): string[] {
  const out: string[] = []
  const add = (path: string) => {
    out.push(path)
    if (out.length > GIT_PLACES)
      throw new Error(`the project holds more than ${GIT_PLACES} git repositories`)
  }
  const queue = [project]
  for (let read = 0; queue.length > 0 && read < GIT_FOLDERS; read++) {
    const dir = queue.shift() as string
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    const has = (name: string, dirent: (e: Dirent) => boolean) =>
      entries.some((e) => e.name === name && dirent(e))
    if (
      dir !== project &&
      has('HEAD', (e) => e.isFile()) &&
      has('objects', (e) => e.isDirectory()) &&
      has('refs', (e) => e.isDirectory())
    ) {
      add(dir)
      continue
    }
    for (const e of entries) {
      const path = join(dir, e.name)
      if (e.name === '.git') {
        if (e.isFile() || e.isDirectory()) add(path)
      } else if (e.isDirectory() && !GIT_SKIP.has(e.name)) queue.push(path)
    }
  }
  return out
}

async function openBwrap(
  o: SandboxOptions,
  cache: string,
): Promise<Sandbox | { unavailable: string }> {
  if (!['x64', 'ia32', 'arm64', 'arm'].includes(process.arch)) {
    return {
      unavailable: `the sandbox's seccomp program does not know this processor (${process.arch})`,
    }
  }
  const where = SYSTEM_DIRS.join(', ')
  const bwrap = systemProgram('bwrap')
  if (!bwrap) return { unavailable: `bubblewrap (bwrap) is not installed in ${where}` }
  const nsenter = systemProgram('nsenter')
  if (!nsenter) return { unavailable: `nsenter (util-linux) is not installed in ${where}` }
  const setsid = systemProgram('setsid')
  if (!setsid) return { unavailable: `setsid (util-linux) is not installed in ${where}` }
  if (!('socketPath' in o.proxy))
    return { unavailable: 'the Linux sandbox needs the proxy on a Unix socket' }

  // A socket outside the run folder (the fallback under the temporary directory, which commands may write) is
  // hidden from commands, so none can swap it for a link to another socket the bridge would then reach.
  const socketDir = dirname(o.proxy.socketPath)
  const socketDirHidden = !under(realOr(socketDir), realOr(o.runDir))
  const socketDirOurs =
    socketDirHidden &&
    /^stellarator-[A-Za-z0-9]{6}$/.test(basename(socketDir)) &&
    [tmpdir(), realOr(tmpdir()), process.env.XDG_RUNTIME_DIR].includes(dirname(socketDir))

  const seccompFile = join(o.runDir, `seccomp-${randomBytes(4).toString('hex')}.bpf`)
  writeFileSync(seccompFile, unixSocketFilter(), { mode: 0o600, flag: 'wx' })

  const keeperEnv: NodeJS.ProcessEnv = {
    PATH: SYSTEM_DIRS.join(':'),
    STELLARATOR_BRIDGE_SOCKET: o.proxy.socketPath,
  }
  // A compiled Bun binary runs as bun (and so runs -e) only with this set.
  if (process.versions.bun) keeperEnv.BUN_BE_BUN = '1'
  // No --dev: with it bwrap makes a nested user namespace, which nsenter could not join.
  const keeper = spawn(
    bwrap,
    [
      '--ro-bind',
      '/',
      '/',
      '--unshare-user',
      '--unshare-net',
      '--die-with-parent',
      '--info-fd',
      '3',
      // Never in the project: a Bun binary run as bun reads ./bunfig.toml (its preload) and ./.env.
      '--chdir',
      '/',
      '--',
      process.execPath,
      '-e',
      BRIDGE,
    ],
    // Its own process group, so that stopping it ends the bridge with it at once (see BRIDGE).
    { cwd: o.runDir, env: keeperEnv, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], detached: true },
  )
  let stderr = ''
  keeper.stderr?.on('data', (d) => {
    if (stderr.length < 4096) stderr += d
  })
  let ended: string | undefined
  const exited = new Promise<void>((resolve) => {
    keeper.on('error', (e) => {
      ended ??= e.message
      resolve()
    })
    keeper.on('exit', (code, signal) => {
      ended ??= signal
        ? `bubblewrap was stopped by ${signal}`
        : `bubblewrap exited with code ${code}`
      resolve()
    })
  })
  const why = () => firstLine(stderr) ?? ended ?? 'its keeper is no longer running'

  let userNs: number | undefined
  let netNs: number | undefined
  let closed = false
  const stop = async () => {
    closed = true
    if (keeper.exitCode === null && keeper.signalCode === null && ended === undefined)
      keeper.kill('SIGKILL')
    // The bridge too, which may have outlived a keeper that ended by itself.
    try {
      if (keeper.pid !== undefined) process.kill(-keeper.pid, 'SIGKILL')
    } catch {
      // No one left in the group.
    }
    // Where that signal does not reach the bridge it leaves by itself within a second; its pipes
    // must not hold this program open until then.
    for (const stream of keeper.stdio) stream?.destroy()
    await exited
    for (const fd of [userNs, netNs]) if (fd !== undefined) closeSync(fd)
    userNs = netNs = undefined
    try {
      unlinkSync(seccompFile)
    } catch {
      // Already gone.
    }
    if (socketDirOurs) rmSync(socketDir, { recursive: true, force: true })
  }

  const started = await new Promise<{ pid: number; port: number } | string>((resolve) => {
    let info = ''
    let out = ''
    let pid: number | undefined
    let port: number | undefined
    const timer = setTimeout(() => resolve('bubblewrap did not start within 5 s'), START_MS)
    const done = () => {
      if (pid === undefined || port === undefined) return
      clearTimeout(timer)
      resolve({ pid, port })
    }
    keeper.stdio[3]?.on('data', (d) => {
      info += d
      const m = /"child-pid"\s*:\s*(\d+)/.exec(info)
      if (m) pid = Number(m[1])
      done()
    })
    keeper.stdout?.on('data', (d) => {
      out += d
      const m = /^ready (\d+)$/m.exec(out)
      if (m) port = Number(m[1])
      done()
    })
    // After 'close' every pipe is read, so the reason holds bwrap's whole stderr.
    keeper.on('close', () => {
      clearTimeout(timer)
      resolve(why())
    })
  })
  if (typeof started === 'string') {
    await stop()
    return { unavailable: started }
  }
  const { pid, port } = started

  try {
    userNs = openSync(`/proc/${pid}/ns/user`, 'r')
    netNs = openSync(`/proc/${pid}/ns/net`, 'r')
    // The pid is the keeper's child only if its parent is the keeper: else it was reused before we opened it.
    const ppid = Number(
      /^\d+ \(.*\) \S (\d+)/s.exec(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.[1],
    )
    if (ppid !== keeper.pid) throw new Error('the keeper ended while it started')
  } catch (e) {
    await stop()
    return { unavailable: `bubblewrap's keeper could not be held: ${(e as Error).message}` }
  }

  /** Whether the keeper's process still lives and still has the network namespace we hold. */
  const alive = () => {
    if (closed || netNs === undefined || keeper.exitCode !== null || keeper.signalCode !== null)
      return false
    try {
      const now = statSync(`/proc/${pid}/ns/net`)
      const held = fstatSync(netNs)
      return now.ino === held.ino && now.dev === held.dev
    } catch {
      return false
    }
  }

  const sandbox: Sandbox = {
    platform: 'bwrap',
    spec(c) {
      if (closed) throw new Error('the sandbox stopped: it was closed')
      if (!alive() || userNs === undefined || netNs === undefined)
        throw new Error(`the sandbox stopped: ${why()}`)
      const fds: number[] = []
      try {
        fds.push(openSync(seccompFile, 'r'))
        // Opening the held fds by their /proc path gives new fds on the same namespaces: a dup.
        fds.push(openSync(`/proc/self/fd/${userNs}`, 'r'))
        fds.push(openSync(`/proc/self/fd/${netNs}`, 'r'))
      } catch (e) {
        for (const fd of fds) closeSync(fd)
        throw e
      }
      const args = [
        '--user=/proc/self/fd/4',
        '--net=/proc/self/fd/5',
        '--preserve-credentials',
        '--',
        bwrap,
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--bind',
        '/tmp',
        '/tmp',
      ]
      // Only /tmp: the temporary directory may be anywhere ($XDG_RUNTIME_DIR, which systemd reads units from).
      if (socketDirHidden) args.push('--tmpfs', socketDir)
      args.push(c.readOnly ? '--ro-bind' : '--bind', o.project, o.project)
      // Every folder from the project down to each git place is bound onto itself first: a mount point cannot be
      // renamed, so a command cannot move the folder away and put a new .git in its place.
      const gits = gitPlaces(o.project)
      const holders = new Set<string>()
      for (const git of gits) {
        for (let dir = dirname(git); dir !== o.project && under(dir, o.project); dir = dirname(dir))
          holders.add(dir)
      }
      // And every folder down to a file of the person's (`protect`): moved whole into a folder git ignores,
      // the files would no longer be listed, and the next command could remove them there.
      for (const file of c.protect ?? []) {
        for (
          let dir = dirname(file);
          dir !== o.project && under(dir, o.project);
          dir = dirname(dir)
        )
          holders.add(dir)
      }
      // Read-only, the project holds nothing a command could move: no folder in it is bound writable again.
      if (!c.readOnly)
        for (const dir of [...holders].sort((a, b) => a.length - b.length))
          args.push('--bind', dir, dir)
      for (const git of gits) args.push('--ro-bind', git, git)
      // The person's files, read-only over themselves: after the project's binds, before the hidden places (so
      // nothing hidden is uncovered). Through --args on one more fd, so no number of paths meets the argument
      // limit; `-try`, since the person may have removed one since it was listed.
      if (c.protect?.length) {
        const file = join(o.runDir, `protect-${randomBytes(8).toString('hex')}.args`)
        try {
          writeFileSync(file, c.protect.map((p) => `--ro-bind-try\0${p}\0${p}\0`).join(''), {
            mode: 0o600,
            flag: 'wx',
          })
          fds.push(openSync(file, 'r'))
        } catch (e) {
          for (const fd of fds) closeSync(fd)
          throw e
        } finally {
          rmSync(file, { force: true })
        }
        args.push('--args', '6')
      }
      if (existsSync(o.stellaratorHome))
        args.push('--ro-bind', o.stellaratorHome, o.stellaratorHome)
      // Of the caches, only this project's, writable.
      args.push('--tmpfs', dirname(cache), '--bind', cache, cache)
      // By real path only: bwrap cannot mount over a link's name, and the list holds every link's real path.
      // Before the writable file, which may lie in a hidden folder (the session's).
      for (const path of hiddenFromCommands(o.stellaratorHome, o.project)) {
        args.push(...(isDir(path) ? ['--tmpfs', path] : ['--ro-bind', '/dev/null', path]))
      }
      args.push(
        '--bind',
        c.writableFile,
        c.writableFile,
        '--unshare-pid',
        '--unshare-ipc',
        // Inside the keeper's user namespace bwrap runs with every capability (as root it keeps them for the
        // command, which could then unmount what hides the credential places): drop them all.
        '--cap-drop',
        'ALL',
        '--seccomp',
        '3',
        '--chdir',
        c.cwd,
        '--',
        // The command in a session of its own, so it has no terminal to push input into. Not bwrap's
        // --new-session: that makes the namespace's init a session leader too, outside the job's process group,
        // and a SIGKILL to the group would leave it and the command running.
        setsid,
        '-w',
        '--',
        // Without fds 4 and 5, the keeper's namespaces, which nsenter and bwrap leave open.
        '/bin/sh',
        '-c',
        'exec 4<&- 5<&- "$@"',
        'sh',
        ...c.argv,
      )
      const env = { ...sandboxEnv(c.env, port, o.proxyToken, cache), TMPDIR: '/tmp' }
      return { file: nsenter, args, env, fds }
    },
    close: stop,
  }

  const failed = await probe(sandbox, o).catch((e: Error) => e.message)
  if (failed !== undefined) {
    await stop()
    return { unavailable: failed }
  }
  return sandbox
}

/** A string as an SBPL literal. */
const sbpl = (s: string) => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

/**
 * A string as SBPL, each literal under 256 bytes (older TinyScheme caps a string there): longer ones are joined
 * with `string-append` from pieces of at most 120 bytes, escapes never split.
 */
function str(s: string): string {
  const pieces = ['']
  for (const ch of s) {
    if (Buffer.byteLength((pieces.at(-1) as string) + ch) > 120) pieces.push('')
    pieces[pieces.length - 1] += ch
  }
  return pieces.length === 1 ? sbpl(s) : `(string-append ${pieces.map(sbpl).join(' ')})`
}

/** The firmlink every macOS path under /Users, /private, /Applications... also has. */
const DATA_VOLUME = '/System/Volumes/Data'

/**
 * A path as a regex in any letter case: each ASCII letter both ways, s and k also as the two non-ASCII letters
 * APFS folds to them (U+017F long s, U+212A Kelvin sign), every other regex character escaped.
 */
const fold = (path: string) =>
  path.replace(/[a-zA-Z]|[\\^$.|?*+()[\]{}]/g, (c) => {
    const l = c.toLowerCase()
    if (l === 's') return '(s|S|\u017f)'
    if (l === 'k') return '(k|K|\u212a)'
    return /[a-z]/.test(l) ? `[${l}${l.toUpperCase()}]` : `\\${c}`
  })

/**
 * Regex filters matching each place (`[path, deep]`: deep also matches everything in it) in any letter case and
 * through the data volume's firmlink: APFS is case-insensitive by default, and which spelling Seatbelt sees is not
 * proven. One regex per folder the places share (the project for what is in it, else the place's parent), so the
 * profile stays small. Used only to refuse, so matching too much can only refuse more.
 */
function anyCase(places: [string, boolean][], project: string): string {
  const groups = new Map<string, Set<string>>()
  for (const [path, deep] of places) {
    const base = path !== project && under(path, project) ? project : dirname(path)
    const key = `${deep ? '/' : '$'}${base}`
    const rest = base === '/' ? path.slice(1) : path.slice(base.length + 1)
    groups.set(key, (groups.get(key) ?? new Set()).add(rest))
  }
  return [...groups]
    .map(([key, rests]) => {
      const base = key.slice(1) === '/' ? '' : key.slice(1)
      const end = key[0] === '/' ? '(/|$)' : '$'
      const regex = `^(${fold(DATA_VOLUME)})?${fold(base)}/(${[...rests].map(fold).join('|')})${end}`
      return `(regex ${str(regex)})`
    })
    .join(' ')
}

/** `path` and every folder above it but `/`. */
function andAbove(path: string): string[] {
  const out: string[] = []
  for (let dir = path; dir !== '/' && dir !== '.'; dir = dirname(dir)) out.push(dir)
  return out
}

/**
 * The Seatbelt profile for one command. Every path is a real path (Seatbelt matches real paths); the last rule
 * that matches wins.
 */
export function seatbeltProfile(o: {
  project: string
  stellaratorHome: string
  writableFile: string
  /** The file the command's output goes to: its kind and size may be asked, its bytes not read. */
  output?: string
  /** Left out when it must not be writable (see writableTmp). */
  tmpdir?: string
  hidden: string[]
  /** `gitPlaces(project)`. */
  gits: string[]
  /** This project's cache folder, under `<stellaratorHome>/cache`. */
  cache: string
  /** The proxy's loopback port: the one port commands may connect to. */
  proxyPort: number
  /** The person's files (hands.ts): no write, and neither they nor the folders above them moved or removed. */
  protect?: string[]
  /** Plan mode: no write anywhere in the project. */
  readOnly?: boolean
}): string {
  if (!Number.isInteger(o.proxyPort) || o.proxyPort < 1 || o.proxyPort > 65_535)
    throw new Error(`the proxy's port is not a port: ${o.proxyPort}`)
  const hidden = o.hidden.map((p): [string, boolean] => [p, isDir(p)])
  const gits = [...new Set([join(o.project, '.git'), ...o.gits])]
  // Seatbelt checks a rename against its source's path only, not the folders it holds: each place it protects,
  // and every folder above one, may not be removed or moved, so a command cannot move the project (under /tmp)
  // or a folder that holds a nested .git away, change its .git and move it back. (The places themselves, and
  // what is in the Stellarator folder but the cache, are refused every write already.)
  const fixed = new Set([o.project, o.cache])
  for (const place of [o.project, o.cache, o.stellaratorHome, ...gits, ...o.hidden])
    for (const dir of andAbove(dirname(place)))
      if (!under(dir, o.stellaratorHome) || dir === o.cache) fixed.add(dir)
  const protect = o.protect ?? []
  for (const file of protect)
    for (const dir of andAbove(dirname(file))) if (under(dir, o.project)) fixed.add(dir)
  const deny = (places: [string, boolean][]) => anyCase(places, o.project)
  // No lookup of the keychain's daemons (com.apple.securityd, com.apple.SecurityServer, com.apple.security.*):
  // with deny default, a command cannot ask them for a stored token, and ~/Library/Keychains is hidden.
  const services = [
    'com.apple.system.opendirectoryd.libinfo',
    'com.apple.system.notification_center',
    'com.apple.system.logger',
    'com.apple.logd',
    'com.apple.trustd.agent',
    'com.apple.bsd.dirhelper',
    'com.apple.cfprefsd.daemon',
    'com.apple.cfprefsd.agent',
    'com.apple.diagnosticd',
  ]
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow file-read*)',
    // The credential places, every project's cache, and the terminals: a command could read the person's
    // keystrokes from another terminal's /dev/ttys*. So no pseudo-terminal either (`script`, `expect` fail).
    `(deny file-read* ${deny([...hidden, [dirname(o.cache), true]])} (regex "^/dev/ttys[0-9]+$"))`,
    ...(o.output ? [`(allow file-read-metadata (literal ${str(o.output)}))`] : []),
    `(allow file-write* (subpath ${str(o.project)}) (subpath "/private/tmp")${o.tmpdir ? ` (subpath ${str(o.tmpdir)})` : ''}` +
      ' (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))',
    // The hidden paths too: a project that is the home folder would otherwise let a command write ~/.ssh.
    `(deny file-write* ${deny([...gits.map((g): [string, boolean] => [g, true]), [o.stellaratorHome, true], ...hidden, ...protect.map((p): [string, boolean] => [p, false])])})`,
    // Plan mode: before the cache's and the writable file's rules, which may lie in a project that is the home folder.
    ...(o.readOnly ? [`(deny file-write* ${deny([[o.project, true]])})`] : []),
    `(allow file-read* file-write* (subpath ${str(o.cache)}))`,
    `(deny file-write-unlink ${deny([...fixed].map((p): [string, boolean] => [p, false]))})`,
    // Written only: not removed or replaced (by a link the harness would then read).
    `(allow file-write-data (literal ${str(o.writableFile)}))`,
    '(allow sysctl-read)',
    // Another process's arguments and environment (`ps -E`): the name may carry the pid after it.
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    // Named semaphores (Python's multiprocessing locks); named shared memory stays refused: any of the
    // person's segments could be opened by name.
    '(allow ipc-posix-sem)',
    // Except the notification center's, which libnotify reads.
    '(allow ipc-posix-shm-read-data (ipc-posix-name "apple.shm.notification_center"))',
    '(allow file-ioctl (subpath "/dev"))',
    `(allow mach-lookup ${services.map((s) => `(global-name ${str(s)})`).join(' ')})`,
    '(allow user-preference-read)',
    // Only the proxy: every other service on this machine's loopback goes through it and its card.
    `(allow network-outbound (remote ip "localhost:${o.proxyPort}"))`,
    '(allow network-inbound (local ip "localhost:*"))',
    '(allow network-bind (local ip "localhost:*"))',
  ].join('\n')
}

/**
 * Removes the run folder's profile files older than a minute: ones a session that ended without `close` (killed,
 * crashed) left. Sessions share the folder, and a live one removes its own a minute after it wrote them.
 */
export function dropStaleProfiles(runDir: string): void {
  const before = Date.now() - 60_000
  for (const name of readdirSync(runDir)) {
    if (!/^profile-[0-9a-f]{16}\.sb$/.test(name)) continue
    const file = join(runDir, name)
    const st = lstatSync(file, { throwIfNoEntry: false })
    if (st?.isFile() && st.mtimeMs < before) rmSync(file, { force: true })
  }
}

async function openSeatbelt(
  o: SandboxOptions,
  cache: string,
): Promise<Sandbox | { unavailable: string }> {
  const exec = '/usr/bin/sandbox-exec'
  if (!existsSync(exec)) return { unavailable: 'sandbox-exec is not installed' }
  if (!('port' in o.proxy))
    return { unavailable: 'the macOS sandbox needs the proxy on a loopback port' }
  const { port } = o.proxy
  dropStaleProfiles(o.runDir)
  // Darwin's realpath(3): the on-disk letter case, which the exact allows must match.
  const real = (path: string) => {
    try {
      return realpathSync.native(path)
    } catch {
      return path
    }
  }
  // Each command's profile goes in a 0600 file in the run folder (hidden from commands), not in argv: it may be
  // tens of KB. sandbox-exec reads it as it starts; a file is removed a minute later, the rest at close.
  const written: { path: string; at: number }[] = []
  const drop = (older: number) => {
    while (written.length > 0 && (written[0] as { at: number }).at <= older)
      rmSync((written.shift() as { path: string }).path, { force: true })
  }
  let closed = false
  const sandbox: Sandbox = {
    platform: 'seatbelt',
    spec(c) {
      if (closed) throw new Error('the sandbox stopped: it was closed')
      const project = real(o.project)
      const profile = seatbeltProfile({
        project,
        stellaratorHome: real(o.stellaratorHome),
        writableFile: real(c.writableFile),
        // Made after this: its folder's real path, and its own name.
        ...(c.output && { output: join(real(dirname(c.output)), basename(c.output)) }),
        tmpdir: writableTmp(project),
        hidden: hiddenFromCommands(o.stellaratorHome, project),
        gits: gitPlaces(project),
        cache: real(cache),
        proxyPort: port,
        protect: c.protect?.map(real),
        readOnly: c.readOnly,
      })
      drop(Date.now() - 60_000)
      const file = join(o.runDir, `profile-${randomBytes(8).toString('hex')}.sb`)
      writeFileSync(file, profile, { mode: 0o600, flag: 'wx' })
      written.push({ path: file, at: Date.now() })
      return {
        file: exec,
        args: ['-f', file, ...c.argv],
        env: seatbeltEnv(c.env, port, o.proxyToken, cache),
        fds: [],
      }
    },
    async close() {
      closed = true
      drop(Number.POSITIVE_INFINITY)
    },
  }
  const failed = await probe(sandbox, o).catch((e: Error) => e.message)
  return failed === undefined ? sandbox : { unavailable: failed }
}
