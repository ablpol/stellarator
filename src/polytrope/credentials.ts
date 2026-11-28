import { spawn } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { stellaratorHome } from '../prompt.js'
import { outsideEnv } from '../safety/sandbox.js'
import { childEnv } from '../tools/env.js'

/** What sign-in leaves on this machine: the device token and which device it belongs to. */
export interface Credential {
  token: string
  deviceId: string
  deviceName: string
}

/** Runs a command with optional stdin. Code 127 means "no such command", 124 "timed out". */
export type Runner = (
  cmd: string,
  args: string[],
  stdin?: string,
) => Promise<{ code: number; stdout: string; stderr?: string }>

const KEYCHAIN_TIMEOUT_MS = 10_000
/** macOS's keychain command, at the one place the system keeps it. */
const SECURITY = '/usr/bin/security'

/**
 * The real runner: stdin is written then closed, stdout and stderr are collected (stderr only to
 * tell a missing entry from a failure; it is never shown), a missing command answers 127,
 * and a command still running after `timeoutMs` (a locked keychain can wait on an unlock prompt)
 * is killed and answers 124.
 */
export function spawnRunner(timeoutMs = KEYCHAIN_TIMEOUT_MS): Runner {
  return (cmd, args, stdin) =>
    new Promise((resolve) => {
      let out = ''
      let errors = ''
      let done = false
      const finish = (code: number) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ code, stdout: out, stderr: errors })
      }
      // Run outside the sandbox: no secret in its environment, and no PATH folder a sandboxed command can write.
      const child = spawn(cmd, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: outsideEnv(childEnv(process.env), process.cwd()),
      })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(124)
      }, timeoutMs)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d: string) => {
        out += d
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (d: string) => {
        errors += d
      })
      child.on('error', (e: NodeJS.ErrnoException) => finish(e.code === 'ENOENT' ? 127 : 1))
      child.on('close', (code) => finish(code ?? 1))
      child.stdin.on('error', () => {})
      child.stdin.end(stdin ?? '')
    })
}

const isCredential = (v: unknown): v is Credential => {
  const c = v as Credential | null
  return (
    typeof c === 'object' &&
    c !== null &&
    typeof c.token === 'string' &&
    typeof c.deviceId === 'string' &&
    typeof c.deviceName === 'string'
  )
}

/**
 * The keychain's value: the token as it is, then base64 of the device's id and name. A plain read of the store prints
 * the token itself, which the redaction of its value hides; base64 of the whole credential would pass it unseen. A
 * token with a space, a quote or a backslash has no such value: it is kept in the file.
 */
const encode = (c: Credential): string | null =>
  /[\s"\\]/.test(c.token) || c.token === ''
    ? null
    : `${c.token} ${Buffer.from(JSON.stringify({ deviceId: c.deviceId, deviceName: c.deviceName })).toString('base64')}`

/**
 * The values to redact for a credential: its token, and the keychain value an earlier version kept (base64 of the
 * whole credential), which holds the token where a redaction of its value does not see it.
 */
export const secretsOf = (c: Credential): string[] => [
  c.token,
  ...(OLD.has(c) ? [OLD.get(c) as string] : []),
]
/** The keychain value a credential was decoded from, when an earlier version kept it. Never saved with it. */
const OLD = new WeakMap<Credential, string>()

/** A keychain value, or one an earlier version kept: base64 of the whole credential. */
const decode = (value: string): Credential | null => {
  try {
    const [token, device] = value.trim().split(' ')
    const v =
      device === undefined
        ? JSON.parse(Buffer.from(token ?? '', 'base64').toString('utf8'))
        : { token, ...JSON.parse(Buffer.from(device, 'base64').toString('utf8')) }
    if (isCredential(v) && device === undefined) OLD.set(v, token as string)
    return isCredential(v) ? v : null
  } catch {
    return null
  }
}

/** A temporary copy older than this is left over from a crash, whatever its pid. */
const STALE_TMP_MS = 10_000
const TMP_NAME = /^credentials\.json\.(\d+)\.tmp$/

/**
 * Makes `<home>/auth` (0700, in a 0700 home), the folder the sandbox hides from an agent's commands,
 * and answers it. The token file and its temporary copy live only in it: a rename never lands on a
 * path the sandbox masks one file at a time, which would unmask it. The sandbox makes it too, before
 * its first command, so it is hidden from the first (sandbox.ts `openSandbox`).
 */
export function authFolder(home: string): string {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  chmodSync(home, 0o700)
  const dir = join(home, 'auth')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  return dir
}

/** Whether the temporary copy `name` in `dir` is left from a crash: its writer is gone, or it is old. */
function stale(dir: string, name: string): boolean {
  const pid = Number(TMP_NAME.exec(name)?.[1])
  if (pid === process.pid) return true
  try {
    if (Date.now() - statSync(join(dir, name)).mtimeMs > STALE_TMP_MS) return true
  } catch {
    return false
  }
  try {
    process.kill(pid, 0)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Keeps the device token for each server: in the system keychain when there is one, otherwise in
 * `<home>/auth/credentials.json` (0600, in a 0700 folder). The token only ever travels on stdin,
 * never in argv. A `<home>/credentials.json` an earlier version left is read until the first
 * write moves it into auth/; reading changes nothing on disk.
 */
export function credentialStore(
  o: {
    home?: string
    platform?: NodeJS.Platform
    run?: Runner
    env?: NodeJS.ProcessEnv
    exists?: (path: string) => boolean
  } = {},
) {
  const platform = o.platform ?? process.platform
  const run = o.run ?? spawnRunner()
  const env = o.env ?? process.env
  // The keychain helpers are taken from the system's own folders, never through PATH, which a
  // planted program earlier on it would turn into a reader of every new token.
  const secretTool =
    platform === 'linux'
      ? (['/usr/bin/secret-tool', '/bin/secret-tool'].find(o.exists ?? existsSync) ?? '')
      : ''
  const keychain =
    env.STELLARATOR_KEYCHAIN !== 'off' && (platform === 'darwin' || secretTool !== '')
  const home = () => o.home ?? stellaratorHome()
  const file = () => join(home(), 'auth', 'credentials.json')
  const legacy = () => join(home(), 'credentials.json')
  const account = (server: string) => `polytrope:${server}`

  const parse = (path: string): Record<string, Credential> => {
    try {
      const v = JSON.parse(readFileSync(path, 'utf8'))
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {}
    } catch {
      return {}
    }
  }
  /**
   * The stored entries: auth/'s file, or the old `<home>/credentials.json` while auth/ holds none.
   * Once auth/ holds the file, an old one left beside it (its delete failed) is never read back,
   * so an entry removed since cannot return from it.
   */
  const readFile = () => (existsSync(file()) ? parse(file()) : parse(legacy()))
  /** The temporary copies a crash left, in auth/ and by the old name in home, with what they hold. */
  const strays = () => {
    const found: { path: string; held: Record<string, Credential> }[] = []
    for (const d of [join(home(), 'auth'), home()]) {
      let names: string[] = []
      try {
        names = readdirSync(d)
      } catch {}
      for (const name of names)
        if (TMP_NAME.test(name) && stale(d, name))
          found.push({ path: join(d, name), held: parse(join(d, name)) })
    }
    return found
  }
  /** Deletes the copies `strays` finds; answers those it could not delete. */
  const clearStrays = () => {
    const left: string[] = []
    for (const { path } of strays())
      try {
        rmSync(path, { force: true })
      } catch {
        left.push(path)
      }
    return left
  }
  /** Writes every entry to auth/'s file, then deletes an old `<home>/credentials.json`, best effort. */
  const writeFile = (all: Record<string, Credential>) => {
    const tmp = join(authFolder(home()), `credentials.json.${process.pid}.tmp`)
    try {
      const fd = openSync(tmp, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify(all))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, file())
    } catch (e) {
      rmSync(tmp, { force: true })
      throw e
    }
    // Its entries are in auth/ now; one that cannot be deleted is ignored and tried again next write.
    try {
      rmSync(legacy(), { force: true })
    } catch {}
  }
  const dropFromFile = (server: string) => {
    const all = readFile()
    // An old file still there is moved (or deleted) by this write.
    if (!(server in all) && !existsSync(legacy())) return
    delete all[server]
    writeFile(all)
  }
  /** A keychain command that fails, is missing or hangs is "no keychain", never an error. */
  const attempt = async (
    cmd: string,
    args: string[],
    stdin?: string,
  ): Promise<{ code: number; stdout: string; stderr?: string }> => {
    try {
      return await run(cmd, args, stdin)
    } catch {
      return { code: 1, stdout: '', stderr: 'the runner failed' }
    }
  }
  /**
   * Whether the keychain holds no entry for `acct`, after a lookup or clear (`r`) did not return
   * one. `security` exits 44 for none. `secret-tool` exits 1 and says nothing both for none and for
   * a locked item, so on Linux `search`, which lists a locked item without unlocking it, decides:
   * printing nothing (exit 0), there is none; listing it, it is there, locked; failing itself (no
   * D-Bus, no secret service, no program), there is no keychain to hold one. A timeout (124),
   * likely an unlock prompt waiting, is never "none".
   */
  const none = async (acct: string, r: { code: number }) => {
    if (platform === 'darwin') return r.code === 44
    if (r.code === 124) return false
    const s = await attempt(secretTool, ['search', 'service', 'stellarator', 'account', acct])
    return s.code === 0 ? s.stdout.trim() === '' : s.code !== 124
  }
  const quote = (s: string) => `"${s.replace(/[\\"]/g, '\\$&').replace(/[\r\n]/g, ' ')}"`

  const keychainSave = async (server: string, c: Credential): Promise<boolean> => {
    const value = encode(c)
    if (value === null) return false
    const acct = account(server)
    const r =
      platform === 'darwin'
        ? await attempt(
            SECURITY,
            ['-i'],
            `add-generic-password -U -s stellarator -a ${quote(acct)} -w ${quote(value)}\n`,
          )
        : await attempt(
            secretTool,
            [
              'store',
              '--label',
              'Stellarator (Polytrope)',
              'service',
              'stellarator',
              'account',
              acct,
            ],
            value,
          )
    if (r.code !== 0) return false
    // A write only counts once it reads back as the same credential (`security -i` can exit 0 on a failure).
    const back = await keychainLoad(server)
    return (
      typeof back === 'object' &&
      back?.token === c.token &&
      back.deviceId === c.deviceId &&
      back.deviceName === c.deviceName
    )
  }
  /** The entry, null when there is none, `unreadable` when the keychain did not answer. */
  const keychainLoad = async (server: string): Promise<Credential | null | 'unreadable'> => {
    const acct = account(server)
    const r =
      platform === 'darwin'
        ? await attempt(SECURITY, ['find-generic-password', '-s', 'stellarator', '-a', acct, '-w'])
        : await attempt(secretTool, ['lookup', 'service', 'stellarator', 'account', acct])
    if (r.code === 0) return decode(r.stdout)
    return (await none(acct, r)) ? null : 'unreadable'
  }
  /** Whether the entry is gone: deleted, or there was none. */
  const keychainRemove = async (server: string): Promise<boolean> => {
    const acct = account(server)
    if (platform === 'darwin') {
      const r = await attempt(SECURITY, [
        'delete-generic-password',
        '-s',
        'stellarator',
        '-a',
        acct,
      ])
      return r.code === 0 || (await none(acct, r))
    }
    // `clear` exits 0 or 1 whether or not it deleted anything: the entry is gone when none is found.
    const r = await attempt(secretTool, ['clear', 'service', 'stellarator', 'account', acct])
    return none(acct, r.code === 0 ? { code: 1, stdout: '' } : r)
  }

  return {
    /** Where the credentials are kept when there is no keychain. */
    file,
    /** Whether a keychain is tried at all (`STELLARATOR_KEYCHAIN=off`, or none on this system). */
    keychain,
    /**
     * The credential for this server only, null when there is none, or `unreadable` when the
     * keychain holds an entry it cannot read now (locked, or the unlock prompt not answered in
     * time). Changes nothing on disk.
     */
    async read(server: string): Promise<Credential | null | 'unreadable'> {
      // A file entry exists only when the keychain did not hold the latest save, so it wins.
      const f = readFile()[server]
      if (isCredential(f)) return f
      return keychain ? keychainLoad(server) : null
    },
    /** The credential for this server only, or null when there is none or it cannot be read. */
    async load(server: string): Promise<Credential | null> {
      const c = await this.read(server)
      return c === 'unreadable' ? null : c
    },
    /**
     * Every credential this machine holds for this server, each token once: the file's, an old
     * `<home>/credentials.json`'s, the keychain's (an older one can stay behind a file entry), and
     * any a crashed save left in a temporary copy. `unreadable` when the keychain holds an entry it
     * cannot read now, so there may be one more. Changes nothing on disk: login and logout sign
     * these out, then the writes and `clearStrays` delete them.
     */
    async found(server: string): Promise<{ credentials: Credential[]; unreadable: boolean }> {
      const kept = keychain ? await keychainLoad(server) : null
      const all = [
        readFile()[server],
        parse(legacy())[server],
        kept,
        ...strays().map((s) => s.held[server]),
      ]
      const credentials: Credential[] = []
      for (const c of all)
        if (isCredential(c) && !credentials.some((x) => x.token === c.token)) credentials.push(c)
      return { credentials, unreadable: kept === 'unreadable' }
    },
    /**
     * Every credential the files hold, for any server: the file's, an old `<home>/credentials.json`'s and
     * a crashed save's temporary copies. For redaction: a command outside the sandbox can read those
     * files whole, another server's entry too. Changes nothing on disk.
     */
    inFiles(): Credential[] {
      return [parse(file()), parse(legacy()), ...strays().map((s) => s.held)].flatMap((held) =>
        Object.values(held).filter(isCredential),
      )
    },
    /**
     * Saves to the keychain, or to the 0600 file when there is no working keychain: `file and
     * keychain` when the file holds it but an older keychain entry could not be removed.
     */
    async save(server: string, c: Credential): Promise<'keychain' | 'file' | 'file and keychain'> {
      if (keychain && (await keychainSave(server, c))) {
        dropFromFile(server)
        return 'keychain'
      }
      // The file first: if it cannot be written, the previous keychain entry is still there.
      writeFile({ ...readFile(), [server]: c })
      if (keychain && !(await keychainRemove(server))) return 'file and keychain'
      return 'file'
    },
    /**
     * Forgets this server's credential everywhere it may be kept, the keychain unless `keychain`
     * is false. Answers where it could not be removed from (`the keychain`, a file's path); empty
     * when it is gone.
     */
    async remove(server: string, o: { keychain?: boolean } = {}): Promise<string[]> {
      const left: string[] = []
      if (keychain && o.keychain !== false && !(await keychainRemove(server)))
        left.push('the keychain')
      try {
        dropFromFile(server)
      } catch {
        left.push(file())
      }
      return [...left, ...clearStrays()]
    },
    /**
     * Deletes the temporary copies a crash left (their writer gone, or older than 10 s), once their
     * tokens are signed out; answers those it could not delete.
     */
    clearStrays,
  }
}
