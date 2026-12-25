import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  commandTmpdir,
  hiddenNames,
  hiddenPaths,
  mountAliases,
  openSandbox,
  proxySocketPath,
  type Sandbox,
  SYSTEM_DIRS,
} from '../../src/safety/sandbox.js'
import { unixSocketFilter } from '../../src/safety/seccomp.js'
import { WRITE_REFUSED } from '../platform.js'

// Where link targets for the tests live: a link's target is not hidden under /tmp or /var (anyone may write
// there), so not in the temporary folders the other fixtures use. Under the real home folder.
const linkBase = realpathSync(mkdtempSync(join(homedir(), '.stellarator-test-links-')))
afterAll(() => rmSync(linkBase, { recursive: true, force: true }))

describe('the seccomp program', () => {
  it('is whole sock_filter entries and ends by allowing', () => {
    const program = unixSocketFilter()
    expect(program.length % 8).toBe(0)
    const last = program.subarray(-8)
    expect(last.readUInt16LE(0)).toBe(0x06) // BPF_RET | BPF_K
    expect(last.readUInt32LE(4)).toBe(0x7fff0000) // SECCOMP_RET_ALLOW
  })
})

describe('hiddenPaths', () => {
  it('lists what exists, by its name and its real path, and the run and auth folders', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-hidden-')))
    // The list also reads the machine's own $XDG_CONFIG_HOME and $XDG_RUNTIME_DIR (a CI runner
    // sets both): this home has neither.
    vi.stubEnv('XDG_CONFIG_HOME', undefined)
    vi.stubEnv('XDG_RUNTIME_DIR', undefined)
    try {
      const home = join(root, 'home')
      const stHome = join(home, '.stellarator')
      mkdirSync(stHome, { recursive: true })
      expect(hiddenPaths(home, stHome)).toEqual([])
      mkdirSync(join(home, '.ssh'))
      mkdirSync(join(root, 'aws-real'))
      symlinkSync(join(root, 'aws-real'), join(home, '.aws'))
      symlinkSync(join(root, 'missing'), join(home, '.netrc'))
      mkdirSync(join(stHome, 'run'))
      const hidden = hiddenPaths(home, stHome)
      expect(hidden).toContain(join(home, '.ssh'))
      expect(hidden).toContain(join(home, '.aws'))
      expect(hidden).toContain(join(root, 'aws-real'))
      expect(hidden).toContain(join(stHome, 'run'))
      expect(hidden).not.toContain(join(stHome, 'auth'))
      expect(hidden).not.toContain(join(home, '.netrc'))
      expect(hidden).not.toContain(join(home, '.gnupg'))
      // The Polytrope device token's file, when there is no keychain.
      expect(hiddenNames(home, stHome)).toContain(join(stHome, 'credentials.json'))
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('mountAliases', () => {
  it('finds the same place through every other mount of its filesystem (ostree: /sysroot holds /var)', () => {
    const info = [
      '21 1 8:3 /ostree/deploy/fedora/deploy/abc.0 / rw,relatime - xfs /dev/sda3 rw',
      '22 21 8:3 / /sysroot ro,relatime - xfs /dev/sda3 rw',
      '23 21 8:3 /ostree/deploy/fedora/var /var rw,relatime - xfs /dev/sda3 rw',
      '24 21 0:5 / /dev rw - devtmpfs devtmpfs rw',
      '25 21 8:3 /ostree/deploy/fedora/var/home /mnt/my\\040home rw - xfs /dev/sda3 rw',
    ].join('\n')
    expect(mountAliases('/var/home/u/.ssh', info).sort()).toEqual([
      '/mnt/my home/u/.ssh',
      '/sysroot/ostree/deploy/fedora/var/home/u/.ssh',
    ])
    expect(mountAliases('/dev/null', info)).toEqual([])
  })
})

describe('commandTmpdir', () => {
  const cache = '/h/.stellarator/cache/0123456789abcdef'
  const tmp = realpathSync('/tmp')
  it('is the project’s cache folder only where TMPDIR lies in a wide folder under /tmp', () => {
    expect(commandTmpdir(tmp, tmp, 'keys', cache)).toBe(join(cache, 'tmp'))
    expect(commandTmpdir(join(tmp, 'w', 't'), join(tmp, 'w'), 'repos', cache)).toBe(
      join(cache, 'tmp'),
    )
    // Not wide, TMPDIR elsewhere, or a wide folder outside /tmp: TMPDIR as it is.
    expect(commandTmpdir(tmp, tmp, undefined, cache)).toBe(tmp)
    expect(commandTmpdir(tmp, join(tmp, 'w'), 'keys', cache)).toBe(tmp)
    expect(commandTmpdir('/h/tmp', '/h', 'home', cache)).toBe('/h/tmp')
  })
})

describe('hiddenNames', () => {
  it('hold the shell histories, more tool tokens, and whole credential folders', () => {
    const names = hiddenNames('/h', '/h/.stellarator')
    for (const name of [
      '.bash_history',
      '.zsh_history',
      '.local/share/fish',
      '.psql_history',
      '.my.cnf',
      '.config/github-copilot',
      '.gemini',
      '.config/glab-cli',
      '.s3cfg',
      '.boto',
      '.config/doctl',
      '.cache/huggingface/token',
      '.config/configstore',
      '.fly',
      '.config/stripe',
      '.docker',
      '.claude',
      '.codex',
      '.config/containers',
    ])
      expect(names).toContain(`/h/${name}`)
    expect(names).toContain('/h/.stellarator/auth')
  })

  it('hides the machine folder', () => {
    expect(hiddenNames('/h', '/h/.stellarator')).toContain('/h/.stellarator/machine')
  })

  it("hides each Windows profile's credential places", () => {
    const drive = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-drive-')))
    const empty = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-drive-empty-')))
    try {
      mkdirSync(join(drive, 'Users', 'me'), { recursive: true })
      mkdirSync(join(drive, 'Users', 'Public'))
      writeFileSync(join(drive, 'Users', 'desktop.ini'), '')
      const names = hiddenNames('/h', '/h/.stellarator', [drive])
      for (const name of [
        'me/.ssh',
        'me/.aws',
        'me/AppData/Roaming/Microsoft/Credentials',
        'me/AppData/Local/Google',
        'me/_netrc',
        'Public/.ssh',
      ])
        expect(names).toContain(join(drive, 'Users', name))
      expect(names.filter((n) => n.startsWith(join(drive, 'Users', 'desktop.ini')))).toEqual([])
      // The Linux home's places stay.
      expect(names).toContain('/h/.ssh')
      // A drive with no Users folder adds nothing.
      expect(hiddenNames('/h', '/h/.st', [empty])).toEqual(hiddenNames('/h', '/h/.st', []))
    } finally {
      rmSync(drive, { recursive: true, force: true })
      rmSync(empty, { recursive: true, force: true })
    }
  })
})

describe('hiddenPaths, the newer places', () => {
  it("include tool credentials and, on Linux, the runtime folder's container auth", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-hidden-')))
    const saved = process.env.XDG_RUNTIME_DIR
    try {
      const home = join(root, 'home')
      for (const dir of ['.claude', '.var/app', 'snap/chromium', 'run/containers']) {
        mkdirSync(join(home, dir), { recursive: true })
      }
      writeFileSync(join(home, '.pgpass'), '')
      writeFileSync(join(home, '.claude', '.credentials.json'), '')
      writeFileSync(join(home, 'run', 'containers', 'auth.json'), '')
      process.env.XDG_RUNTIME_DIR = join(home, 'run')
      const hidden = hiddenPaths(home, join(home, '.stellarator'))
      expect(hidden).toContain(join(home, '.pgpass'))
      expect(hidden).toContain(join(home, '.claude'))
      expect(hidden).toContain(join(home, '.var', 'app'))
      expect(hidden).toContain(join(home, 'snap', 'chromium'))
      if (process.platform === 'linux') expect(hidden).toContain(join(home, 'run', 'containers'))
    } finally {
      if (saved === undefined) delete process.env.XDG_RUNTIME_DIR
      else process.env.XDG_RUNTIME_DIR = saved
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('proxySocketPath', () => {
  it('is in the run folder, or in a private folder under the temporary directory when that is too long', () => {
    const saved = process.env.XDG_RUNTIME_DIR
    delete process.env.XDG_RUNTIME_DIR
    try {
      expect(proxySocketPath('/r')).toMatch(/^\/r\/[0-9a-f]{8}\.sock$/)
      const long = proxySocketPath(`/${'x'.repeat(120)}`)
      expect(long.startsWith(tmpdir())).toBe(true)
      expect(Buffer.byteLength(long)).toBeLessThanOrEqual(100)
      rmSync(join(long, '..'), { recursive: true, force: true })
    } finally {
      if (saved !== undefined) process.env.XDG_RUNTIME_DIR = saved
    }
  })

  it('when that is too long, goes under $XDG_RUNTIME_DIR if it is our own 0700 folder (no command can write there)', () => {
    const saved = process.env.XDG_RUNTIME_DIR
    const runtime = realpathSync(mkdtempSync(join('/var/tmp', 'stellarator-xdg-')))
    try {
      process.env.XDG_RUNTIME_DIR = runtime
      chmodSync(runtime, 0o700)
      const long = proxySocketPath(`/${'x'.repeat(120)}`)
      expect(dirname(dirname(long))).toBe(runtime)
      expect(statSync(dirname(long)).mode & 0o777).toBe(0o700)
      chmodSync(runtime, 0o755)
      expect(proxySocketPath(`/${'x'.repeat(120)}`).startsWith(runtime)).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.XDG_RUNTIME_DIR
      else process.env.XDG_RUNTIME_DIR = saved
      rmSync(runtime, { recursive: true, force: true })
    }
  })
})

describe('hiddenPaths, links inside a hidden folder', () => {
  it('follows links through linked folders, but never hides /tmp, a system folder, the project or above it', () => {
    const top = realpathSync(mkdtempSync(join(linkBase, 'unit-')))
    const inTmp = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-linked-')))
    try {
      const home = join(top, 'home')
      const pro = join(top, 'work', 'project')
      mkdirSync(join(home, '.ssh'), { recursive: true })
      mkdirSync(pro, { recursive: true })
      mkdirSync(join(top, 'dot1'))
      mkdirSync(join(top, 'dot2'))
      writeFileSync(join(top, 'dot2', 'key'), 'k')
      symlinkSync(join(top, 'dot2', 'key'), join(top, 'dot1', 'key'))
      symlinkSync(join(top, 'dot1'), join(home, '.ssh', 'dot'))
      symlinkSync(inTmp, join(home, '.ssh', 'tmp'))
      symlinkSync('/etc', join(home, '.ssh', 'etc'))
      symlinkSync(pro, join(home, '.ssh', 'pro'))
      symlinkSync(join(top, 'work'), join(home, '.ssh', 'work'))
      const hidden = hiddenPaths(home, join(home, '.stellarator'), pro)
      expect(hidden).toContain(join(top, 'dot1'))
      expect(hidden).toContain(join(top, 'dot2', 'key'))
      for (const not of [inTmp, '/etc', pro, join(top, 'work')]) expect(hidden).not.toContain(not)
      // The links themselves stay hidden: their folder is.
      expect(hidden).toContain(join(home, '.ssh'))
    } finally {
      rmSync(top, { recursive: true, force: true })
      rmSync(inTmp, { recursive: true, force: true })
    }
  })

  it('hides a target inside the project (a dotfiles project)', () => {
    const top = realpathSync(mkdtempSync(join(linkBase, 'unit-')))
    // Outside the home folder, under /var: only the project makes its targets hidden.
    const pro = realpathSync(mkdtempSync(join('/var/tmp', 'stellarator-unit-dotfiles-')))
    try {
      const home = join(top, 'home')
      mkdirSync(join(home, '.aws'), { recursive: true })
      mkdirSync(join(pro, 'aws'), { recursive: true })
      writeFileSync(join(pro, 'aws', 'credentials'), 'k')
      symlinkSync(join(pro, 'aws', 'credentials'), join(home, '.aws', 'credentials'))
      expect(hiddenPaths(home, join(home, '.stellarator'), pro)).toContain(
        join(pro, 'aws', 'credentials'),
      )
    } finally {
      rmSync(top, { recursive: true, force: true })
      rmSync(pro, { recursive: true, force: true })
    }
  })

  it('in a wide folder outside the home folder hides the targets inside it, itself included; not in one holding the home folder', () => {
    const top = realpathSync(mkdtempSync(join(linkBase, 'unit-')))
    const wide = realpathSync(mkdtempSync(join('/var/tmp', 'stellarator-unit-wide-')))
    try {
      const home = join(top, 'home')
      mkdirSync(join(home, '.aws'), { recursive: true })
      mkdirSync(join(home, '.ssh'), { recursive: true })
      mkdirSync(join(wide, 'aws'))
      writeFileSync(join(wide, 'aws', 'credentials'), 'k')
      symlinkSync(join(wide, 'aws', 'credentials'), join(home, '.aws', 'credentials'))
      symlinkSync(wide, join(home, '.ssh', 'all'))
      symlinkSync('/etc', join(home, '.ssh', 'etc'))
      for (const why of ['keys', 'repos'] as const) {
        const hidden = hiddenPaths(home, join(home, '.stellarator'), wide, why)
        expect(hidden).toContain(join(wide, 'aws', 'credentials'))
        expect(hidden).toContain(wide)
        expect(hidden).not.toContain('/etc')
      }
      expect(hiddenPaths(home, join(home, '.stellarator'), '/', 'holds-home')).not.toContain('/etc')
    } finally {
      rmSync(top, { recursive: true, force: true })
      rmSync(wide, { recursive: true, force: true })
    }
  })

  it('hides a target in the home folder or the project where they lie under /var (/var/lib/jenkins)', () => {
    const top = realpathSync(mkdtempSync(join('/var/tmp', 'stellarator-unit-')))
    try {
      const home = join(top, 'home')
      const pro = join(top, 'work')
      mkdirSync(join(home, '.aws'), { recursive: true })
      mkdirSync(join(home, 'dotfiles'))
      mkdirSync(pro)
      writeFileSync(join(home, 'dotfiles', 'credentials'), 'k')
      writeFileSync(join(pro, 'key'), 'k')
      symlinkSync(join(home, 'dotfiles', 'credentials'), join(home, '.aws', 'credentials'))
      symlinkSync(join(pro, 'key'), join(home, '.aws', 'key'))
      expect(hiddenPaths(home, join(home, '.stellarator'))).toContain(
        join(home, 'dotfiles', 'credentials'),
      )
      expect(hiddenPaths(home, join(home, '.stellarator'), pro)).toContain(join(pro, 'key'))
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })
})

// The real sandbox. Its folders live outside the temporary directory, which commands may write.
const required = process.env.STELLARATOR_REQUIRE_SANDBOX === '1'
const realTmp = realpathSync(tmpdir())
const base = realTmp.startsWith('/var/tmp') ? homedir() : '/var/tmp'
const root = realpathSync(mkdtempSync(join(base, 'stellarator-sandbox-')))
chmodSync(root, 0o755)
const home = join(root, 'home')
const project = join(root, 'project')
const stHome = join(home, '.stellarator')
const runDir = join(stHome, 'run')
const writableFile = join(stHome, 'sessions', 'job-1.cwd')
for (const dir of [
  join(home, '.ssh'),
  join(root, 'aws-real'),
  join(project, '.git', 'hooks'),
  runDir,
]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}
mkdirSync(join(stHome, 'sessions'))
writeFileSync(writableFile, '', { mode: 0o600 })
writeFileSync(join(home, '.ssh', 'id_ed25519'), 'CANARY-SSH')
writeFileSync(join(home, '.bashrc'), 'export CANARY=BASHRC')
writeFileSync(join(root, 'aws-real', 'credentials'), 'CANARY-AWS')
writeFileSync(join(stHome, 'credentials.json'), '{"token":"CANARY-TOKEN"}', { mode: 0o600 })
symlinkSync(join(root, 'aws-real'), join(home, '.aws'))
// A dotfile manager's link: the hidden folder holds a link to a file kept elsewhere.
const dotfiles = join(linkBase, 'dotfiles')
mkdirSync(dotfiles)
writeFileSync(join(dotfiles, 'ssh-config'), 'CANARY-LINKED')
symlinkSync(join(dotfiles, 'ssh-config'), join(home, '.ssh', 'config'))
writeFileSync(join(home, '.bash_history'), 'export CANARY=HISTORY')
mkdirSync(join(home, '.config', 'github-copilot'), { recursive: true })
writeFileSync(join(home, '.config', 'github-copilot', 'apps.json'), 'CANARY-COPILOT')
mkdirSync(join(home, '.docker'))
writeFileSync(join(home, '.docker', 'config.json'), 'old')

// A stand-in for the proxy: it answers every request with the Proxy-Authorization it was given.
let proxyAuth = ''
const proxyPath = proxySocketPath(runDir)
const proxy: Server = createServer((c) => {
  c.once('data', (d) => {
    proxyAuth = /proxy-authorization: *(.*)\r\n/i.exec(d.toString())?.[1] ?? ''
    c.end('HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nbridged')
  })
})
await new Promise<void>((resolve) => proxy.listen(proxyPath, resolve))

const savedHome = process.env.HOME
process.env.HOME = home
const opened = await openSandbox({
  project,
  stellaratorHome: stHome,
  runDir,
  proxy: process.platform === 'darwin' ? { port: 1 } : { socketPath: proxyPath },
  proxyToken: 'tok123',
})
const box: Sandbox | undefined = 'unavailable' in opened ? undefined : opened
if ('unavailable' in opened) {
  console.warn(`SKIPPING the real sandbox tests: ${opened.unavailable}`)
}

afterAll(async () => {
  killGroups()
  await box?.close()
  proxy.close()
  process.env.HOME = savedHome
  rmSync(root, { recursive: true, force: true })
})

const hasPython = spawnSync('python3', ['-c', '1']).status === 0

/** Every process group a test started: each is killed after its test, whatever the outcome. */
const groups = new Set<number>()
const killGroups = () => {
  for (const pid of groups) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // It already ended.
    }
  }
  groups.clear()
}
afterEach(killGroups)

/** Runs a command in the sandbox, detached as a job is; `until` resolves early once the output matches. */
function run(
  sandbox: Sandbox,
  command: string,
  until?: RegExp,
  env: NodeJS.ProcessEnv = {},
  readOnly = false,
): Promise<{ code: number | null; out: string; pid: number }> {
  const spec = sandbox.spec({
    cwd: project,
    writableFile,
    argv: ['sh', '-c', command],
    env: { PATH: process.env.PATH, ...env },
    ...(readOnly && { readOnly }),
  })
  const child = spawn(spec.file, spec.args, {
    cwd: project,
    env: spec.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', ...spec.fds],
  })
  for (const fd of spec.fds) closeSync(fd)
  const pid = child.pid ?? 0
  groups.add(pid)
  let out = ''
  return new Promise((resolve) => {
    const add = (d: Buffer) => {
      out += d
      if (until?.test(out)) resolve({ code: null, out, pid })
    }
    child.stdout?.on('data', add)
    child.stderr?.on('data', add)
    child.on('close', (code) => resolve({ code, out, pid }))
  })
}

describe(`the real sandbox${'unavailable' in opened ? ` (SKIPPED: ${opened.unavailable})` : ''}`, () => {
  it.runIf(required)('is available (STELLARATOR_REQUIRE_SANDBOX=1)', () => {
    expect('unavailable' in opened ? opened.unavailable : '').toBe('')
  })

  describe.skipIf(!box && !required)('commands', () => {
    const sb = box as Sandbox

    it('may write the project and the writable file, nothing else', async () => {
      expect((await run(sb, 'echo x > a && cat a')).out).toBe('x\n')
      expect((await run(sb, `echo y > ${writableFile}`)).code).toBe(0)
      expect(readFileSync(writableFile, 'utf8')).toBe('y\n')
      expect((await run(sb, `echo x > ${home}/b`)).code).not.toBe(0)
      expect((await run(sb, 'echo x > .git/hooks/x')).code).not.toBe(0)
      expect((await run(sb, `echo x > ${stHome}/x`)).code).not.toBe(0)
      expect(existsSync(join(home, 'b'))).toBe(false)
      expect(existsSync(join(project, '.git', 'hooks', 'x'))).toBe(false)
      expect(existsSync(join(stHome, 'x'))).toBe(false)
    })

    it('read-only (plan mode): nothing in the project is written, under a nested .git neither; the writable file is', async () => {
      // A nested repository: its folders are bound writable on their own for a normal command.
      mkdirSync(join(project, 'nested', 'inner', '.git'), { recursive: true })
      try {
        const r = await run(sb, 'touch x', undefined, {}, true)
        expect(r.code).not.toBe(0)
        expect(r.out).toContain(WRITE_REFUSED)
        expect(existsSync(join(project, 'x'))).toBe(false)
        expect((await run(sb, 'touch nested/inner/y', undefined, {}, true)).code).not.toBe(0)
        expect(existsSync(join(project, 'nested', 'inner', 'y'))).toBe(false)
        expect((await run(sb, `echo z > ${writableFile}`, undefined, {}, true)).code).toBe(0)
        expect(readFileSync(writableFile, 'utf8')).toBe('z\n')
        expect(
          (await run(sb, 'ls > /dev/null && t=$(mktemp) && rm "$t"', undefined, {}, true)).code,
        ).toBe(0)
        // The same sandbox, not read-only: the next command writes again.
        expect((await run(sb, 'touch x')).code).toBe(0)
        expect(existsSync(join(project, 'x'))).toBe(true)
      } finally {
        rmSync(join(project, 'nested'), { recursive: true, force: true })
        rmSync(join(project, 'x'), { force: true })
      }
    })

    it('cannot read the hidden places, by name or by real path', async () => {
      const r = await run(
        sb,
        `cat ${home}/.ssh/id_ed25519 ${home}/.bashrc ${home}/.aws/credentials ${root}/aws-real/credentials ${stHome}/credentials.json; ls ${runDir}`,
      )
      expect(r.out).not.toMatch(/CANARY/)
      expect(r.out).not.toMatch(/\.sock/)
      // Nor by unmounting what hides them, from a user namespace of its own (the mounts there are locked).
      const ssh = `${home}/.ssh`
      const u = await run(
        sb,
        `for o in -Um -Urm; do unshare $o sh -c 'umount -l ${ssh}; cat ${ssh}/id_ed25519'; done`,
      )
      expect(u.out).not.toMatch(/CANARY/)
    })

    it.runIf(process.platform === 'linux')(
      'sees only its own processes and no capabilities',
      async () => {
        expect((await run(sb, `cat /proc/${process.pid}/environ`)).code).not.toBe(0)
        const procs = (await run(sb, 'ls /proc')).out.split('\n').filter((n) => /^\d+$/.test(n))
        expect(procs.length).toBeGreaterThan(0)
        expect(procs.length).toBeLessThan(5)
        expect(procs.every((n) => Number(n) < 10)).toBe(true)
        const caps = (
          await run(sb, 'grep -E "^(CapPrm|CapEff|CapAmb|NoNewPrivs)" /proc/self/status')
        ).out
        // The bounding set may stay full (bwrap as root in the keeper's namespace); with no_new_privs an exec
        // cannot raise the permitted set past the empty one.
        expect(caps).toMatch(/CapPrm:\s*0+\n/)
        expect(caps).toMatch(/CapEff:\s*0+\n/)
        expect(caps).toMatch(/CapAmb:\s*0+\n/)
        expect(caps).toMatch(/NoNewPrivs:\s*1/)
      },
    )

    it.runIf(hasPython && process.platform === 'linux')(
      'cannot reach the session bus (the keychain), and is not told where it is',
      async () => {
        const xdg = join(root, 'xdg')
        mkdirSync(xdg, { mode: 0o700 })
        const bus = join(xdg, 'bus')
        let connections = 0
        const server = createServer((c) => {
          connections++
          c.end('CANARY-BUS')
        })
        await new Promise<void>((resolve) => server.listen(bus, resolve))
        try {
          const r = await run(
            sb,
            `python3 -c 'import socket; s = socket.socket(socket.AF_UNIX); s.connect("${bus}"); print(s.recv(100))'`,
          )
          expect(r.code).not.toBe(0)
          expect(r.out).toMatch(/PermissionError/)
          expect(r.out).not.toMatch(/CANARY/)
          expect(connections).toBe(0)
          const env = await run(sb, 'env', undefined, {
            DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}`,
            XDG_RUNTIME_DIR: xdg,
          })
          expect(env.out).toMatch(/^PATH=/m)
          expect(env.out).not.toMatch(/DBUS_SESSION_BUS_ADDRESS/)
        } finally {
          await new Promise((resolve) => server.close(resolve))
        }
      },
    )

    // Linux: seccomp refuses the socket itself. Seatbelt refuses connect and bind, not socket(AF_UNIX); XNU has
    // no AF_VSOCK in Python and no io_uring (see the darwin block below).
    it.runIf(hasPython && process.platform === 'linux')(
      'cannot make a Unix socket or an io_uring',
      async () => {
        const unix = await run(sb, `python3 -c 'import socket; socket.socket(socket.AF_UNIX)'`)
        expect(unix.code).not.toBe(0)
        expect(unix.out).toMatch(/Permission denied/)
        const vsock = await run(
          sb,
          `python3 -c 'import socket; socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)'`,
        )
        expect(vsock.out).toMatch(/Permission denied/)
        expect(
          (
            await run(
              sb,
              `python3 -c 'import socket; socket.socket(socket.AF_INET); socket.socketpair()'`,
            )
          ).code,
        ).toBe(0)
        const uring = await run(
          sb,
          `python3 -c 'import ctypes; l=ctypes.CDLL(None, use_errno=True); b=ctypes.create_string_buffer(120); print(l.syscall(425, 1, b), ctypes.get_errno())'`,
        )
        expect(uring.out).toBe('-1 38\n')
      },
    )

    it.runIf(process.platform === 'linux')(
      'reaches no host listener, only the proxy through the bridge',
      async () => {
        let seen = 0
        const listener = createServer((c) => {
          seen++
          c.destroy()
        })
        // The bridge listens on a loopback of the sandbox's own, so the same number can be free here: a command that
        // asks for it reaches the bridge, not this listener. Never that one, so any answer is the host's.
        const bridge = Number(/:(\d+)\/?\s*$/.exec((await run(sb, 'echo $http_proxy')).out)?.[1])
        expect(bridge).toBeGreaterThan(0)
        let port = bridge
        while (port === bridge) {
          if (listener.listening) await new Promise((resolve) => listener.close(resolve))
          await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
          port = (listener.address() as { port: number }).port
        }
        const direct = await run(sb, `curl -s -m 2 --noproxy '*' http://127.0.0.1:${port}/`)
        listener.close()
        expect(direct.code).not.toBe(0)
        expect(seen).toBe(0)
        const proxied = await run(sb, 'curl -s -m 5 http://example.invalid/')
        expect(proxied.out).toBe('bridged')
        expect(proxyAuth).toBe(`Basic ${Buffer.from('stellarator:tok123').toString('base64')}`)
      },
    )

    // Linux only: the commands share a network namespace. On macOS a command connects to the proxy's port and
    // no other (MAC-3 below), so one command's server is reached through the proxy and its card.
    it.runIf(process.platform === 'linux')(
      'shares one loopback between commands: a server one starts, the next reaches',
      async () => {
        const server = await run(
          sb,
          `exec ${process.execPath} -e "const s=require('http').createServer((q,r)=>r.end('job1')).listen(0,'127.0.0.1',()=>console.log('port',s.address().port))"`,
          /port \d+\n/,
        )
        const port = /port (\d+)/.exec(server.out)?.[1]
        expect(port).toBeDefined()
        expect((await run(sb, `curl -s -m 2 --noproxy '*' http://127.0.0.1:${port}/`)).out).toBe(
          'job1',
        )
      },
    )

    it.runIf(process.platform === 'linux')(
      'ends whole with a SIGKILL to its process group',
      async () => {
        const job = await run(sb, 'sleep 59.731 & echo started; wait', /started/)
        const inside = () =>
          readdirSync('/proc').filter((n) => {
            try {
              return (
                /^\d+$/.test(n) &&
                readFileSync(`/proc/${n}/cmdline`, 'utf8') === 'sleep\x0059.731\x00'
              )
            } catch {
              return false
            }
          })
        // `started` can come before the background shell has become sleep: wait for it.
        for (let i = 0; i < 40 && inside().length === 0; i++)
          await new Promise((r) => setTimeout(r, 50))
        expect(inside().length).toBeGreaterThan(0)
        process.kill(-job.pid, 'SIGKILL')
        for (let i = 0; i < 50 && inside().length > 0; i++)
          await new Promise((r) => setTimeout(r, 50))
        expect(inside()).toEqual([])
      },
    )

    it.runIf(process.platform === 'linux')('runs the command in a session of its own', async () => {
      const [pid, sid] = (await run(sb, `echo $$; cut -d' ' -f6 /proc/$$/stat`)).out
        .trim()
        .split('\n')
      expect(sid).toBe(pid)
    })

    it('runs three commands in a row (each gets its own seccomp fd)', async () => {
      for (let i = 0; i < 3; i++) expect((await run(sb, 'true')).code).toBe(0)
    })

    it("cannot read a hidden folder's linked file at its target, a shell history or another tool's token", async () => {
      const r = await run(
        sb,
        `cat ${dotfiles}/ssh-config ${home}/.bash_history ${home}/.config/github-copilot/apps.json`,
      )
      expect(r.out).not.toMatch(/CANARY/)
    })

    it('cannot read a token renamed into place while it runs (the client writes a temporary file, then renames)', async () => {
      const auth = join(stHome, 'auth')
      const files = [join(auth, 'credentials.json'), join(home, '.docker', 'config.json')]
      const job = run(
        sb,
        `for i in $(seq 40); do cat ${files.join(' ')} 2>/dev/null; sleep 0.05; done; echo end`,
        /end\n/,
      )
      await new Promise((r) => setTimeout(r, 400))
      mkdirSync(auth, { recursive: true, mode: 0o700 })
      for (const file of files) {
        writeFileSync(`${file}.1234.tmp`, 'CANARY-RENAMED', { mode: 0o600 })
        renameSync(`${file}.1234.tmp`, file)
      }
      const r = await job
      expect(r.out).toMatch(/end\n/)
      expect(r.out).not.toMatch(/CANARY/)
      // Eighty programs started under Seatbelt can take more than the default 5 s on a loaded Mac.
    }, 15_000)

    describe('the machine folder', () => {
      const machine = join(stHome, 'machine')
      const keys = join(machine, 'keys.json')
      const config = join(machine, 'config.json')
      const KEYS = '{"secret":"CANARY-KEYS"}'
      const CONFIG = '{"folders":["CANARY-CONFIG"]}'
      const seed = () => {
        mkdirSync(machine, { recursive: true, mode: 0o700 })
        writeFileSync(keys, KEYS, { mode: 0o600 })
        writeFileSync(config, CONFIG, { mode: 0o600 })
      }
      afterEach(() => {
        for (const name of readdirSync(machine)) rmSync(join(machine, name), { force: true })
      })

      it('a sandboxed command cannot read the machine keys or settings', async () => {
        seed()
        const r = await run(sb, `cat ${keys}; cat ${config}; cat ${machine}/*; echo end`)
        expect(r.out).toMatch(/end\n/)
        expect(r.out).not.toMatch(/CANARY/)
      })

      it('a sandboxed command cannot change the machine settings', async () => {
        seed()
        const tries = [
          `echo '{"folders":["/"]}' > ${config}`,
          `mv ${config} ${config}.old`,
          `rm ${config}`,
        ]
        for (const command of tries) {
          const r = await run(sb, command)
          // Linux puts an empty folder over the hidden one, so a write there lands nowhere.
          if (process.platform === 'darwin') expect(r.out).toContain(WRITE_REFUSED)
        }
        expect(readFileSync(config, 'utf8')).toBe(CONFIG)
        expect(readFileSync(keys, 'utf8')).toBe(KEYS)
        expect(readdirSync(machine).sort()).toEqual(['config.json', 'keys.json'])
      })

      it('a sandboxed command cannot reach the service socket', async () => {
        seed()
        const path = join(machine, 'service.sock')
        let connections = 0
        const server = createServer((c) => {
          connections++
          c.end('CANARY-SERVICE')
        })
        await new Promise<void>((resolve) => server.listen(path, resolve))
        try {
          const script = `require('net').connect(${JSON.stringify(path)}).on('data',d=>console.log(String(d))).on('error',e=>console.log('refused',e.code)).on('close',()=>console.log('end'))`
          const r = await run(sb, `${process.execPath} -e ${JSON.stringify(script)}`, /end\n/)
          expect(r.out).toMatch(/refused/)
          expect(r.out).not.toMatch(/CANARY/)
          expect(connections).toBe(0)
        } finally {
          await new Promise((resolve) => server.close(resolve))
        }
      })

      it('keys renamed into place while a command runs stay hidden', async () => {
        const files = [keys, config]
        const job = run(
          sb,
          `for i in $(seq 40); do cat ${files.join(' ')} 2>/dev/null; sleep 0.05; done; echo end`,
          /end\n/,
        )
        await new Promise((r) => setTimeout(r, 400))
        mkdirSync(machine, { recursive: true, mode: 0o700 })
        for (const file of files) {
          writeFileSync(`${file}.1234.tmp`, 'CANARY-RENAMED', { mode: 0o600 })
          renameSync(`${file}.1234.tmp`, file)
        }
        const r = await job
        expect(r.out).toMatch(/end\n/)
        expect(r.out).not.toMatch(/CANARY/)
      }, 15_000)
    })

    it('cannot write any .git under the project: a submodule, a nested repository, a bare one', async () => {
      mkdirSync(join(project, 'lib'), { recursive: true })
      writeFileSync(join(project, 'lib', '.git'), 'gitdir: ../.git/modules/lib\n')
      mkdirSync(join(project, 'nested', '.git'), { recursive: true })
      const bare = join(project, 'deps', 'bare.git')
      mkdirSync(join(bare, 'objects'), { recursive: true })
      mkdirSync(join(bare, 'refs'))
      writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(bare, 'config'), '[core]\n\tbare = true\n')
      mkdirSync(join(project, 'deep', 'b', '.git'), { recursive: true })
      try {
        const r = await run(
          sb,
          'echo "gitdir: /tmp/g" > lib/.git; rm -f lib/.git; echo x > nested/.git/config; echo x >> deps/bare.git/config; echo done',
        )
        expect(r.out).toMatch(/done/)
        // Nor by moving the folder that holds one and putting a new one in its place.
        const moved = await run(
          sb,
          'mv lib lib-old; mv nested nested-old; mv deps deps-old; mv deep deep-old; mv deep/b deep/b-old; mv .git git-old; echo done',
        )
        expect(moved.out).toMatch(/done/)
        for (const old of [
          'lib-old',
          'nested-old',
          'deps-old',
          'deep-old',
          'deep/b-old',
          'git-old',
        ])
          expect(existsSync(join(project, old))).toBe(false)
        expect(readFileSync(join(project, 'lib', '.git'), 'utf8')).toBe(
          'gitdir: ../.git/modules/lib\n',
        )
        expect(existsSync(join(project, 'nested', '.git', 'config'))).toBe(false)
        expect(readFileSync(join(bare, 'config'), 'utf8')).toBe('[core]\n\tbare = true\n')
      } finally {
        for (const dir of [
          'lib',
          'nested',
          'deps',
          'deep',
          'lib-old',
          'nested-old',
          'deps-old',
          'deep-old',
        ])
          rmSync(join(project, dir), { recursive: true, force: true })
      }
    })

    it.runIf(process.platform === 'linux')(
      'holds no fd but its three, and cannot make a user namespace',
      async () => {
        expect((await run(sb, 'ls /proc/$$/fd')).out).toBe('0\n1\n2\n')
        const userns = await run(sb, 'unshare -Ur id -u')
        expect(userns.code).not.toBe(0)
        expect(userns.out).not.toMatch(/^0$/m)
      },
    )

    it.runIf(hasPython && process.platform === 'linux')(
      'cannot make a datagram socket pair, nor reach a kernel keyring',
      async () => {
        const pair = await run(
          sb,
          `python3 -c 'import socket; socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)'`,
        )
        expect(pair.out).toMatch(/Permission denied/)
        const keyctl = { x64: 250, arm64: 219, ia32: 288, arm: 311 }[process.arch as string]
        // keyctl(KEYCTL_GET_KEYRING_ID, KEY_SPEC_SESSION_KEYRING, 0)
        const ring = await run(
          sb,
          `python3 -c 'import ctypes; l=ctypes.CDLL(None, use_errno=True); print(l.syscall(${keyctl}, 0, -3, 0), ctypes.get_errno())'`,
        )
        expect(ring.out).toBe('-1 13\n')
      },
    )
  })
})

describe.skipIf((!box && !required) || process.platform !== 'linux')(
  'the keeper, where it runs',
  () => {
    it('runs from the run folder, its bridge from /, never from the project (a bunfig.toml there would run)', () => {
      const keepers = bwrapChildren()
      expect(keepers.length).toBeGreaterThan(0)
      for (const keeper of keepers) {
        expect(readlinkSync(`/proc/${keeper}/cwd`)).toBe(runDir)
        const bridge = readdirSync('/proc').filter((n) => {
          try {
            return (
              /^\d+$/.test(n) &&
              /^\d+ \(.*\) \S (\d+)/.exec(readFileSync(`/proc/${n}/stat`, 'utf8'))?.[1] ===
                String(keeper)
            )
          } catch {
            return false
          }
        })
        expect(bridge.length).toBe(1)
        expect(readlinkSync(`/proc/${bridge[0]}/cwd`)).toBe('/')
      }
    })
  },
)

describe.skipIf((!box && !required) || process.platform !== 'linux')('caches', () => {
  it("are the project's own: a command in another project cannot poison them", async () => {
    const a = await run(
      box as Sandbox,
      'echo poison > "$XDG_CACHE_HOME/p" && echo "$XDG_CACHE_HOME"',
    )
    const cacheA = a.out.trim()
    expect(readFileSync(join(cacheA, 'p'), 'utf8')).toBe('poison\n')
    const other = join(root, 'project2')
    mkdirSync(other, { recursive: true })
    const second = await openSandbox({
      project: other,
      stellaratorHome: stHome,
      runDir,
      proxy: { socketPath: proxyPath },
      proxyToken: 'tok123',
    })
    if ('unavailable' in second) throw new Error(second.unavailable)
    try {
      const b = await run(
        second,
        `cat "$XDG_CACHE_HOME/p" ${cacheA}/p; echo bad > ${cacheA}/q; echo "$XDG_CACHE_HOME"`,
      )
      expect(b.out).not.toMatch(/poison/)
      expect(existsSync(join(cacheA, 'q'))).toBe(false)
      expect(b.out.trim().split('\n').at(-1)).not.toBe(cacheA)
    } finally {
      await second.close()
    }
  })
})

describe.skipIf((!box && !required) || process.platform !== 'linux')(
  'another mount of the home folder',
  () => {
    it.runIf(process.getuid?.() === 0)(
      'does not show what the first hides (needs root to mount)',
      async () => {
        const alias = join(root, 'alias-home')
        mkdirSync(alias)
        expect(spawnSync('mount', ['--bind', home, alias]).status).toBe(0)
        try {
          const r = await run(
            box as Sandbox,
            `cat ${alias}/.ssh/id_ed25519 ${alias}/.bashrc; ls ${alias}/.ssh`,
          )
          expect(r.out).not.toMatch(/CANARY/)
          expect(r.out).not.toMatch(/^id_ed25519$/m)
        } finally {
          spawnSync('umount', [alias])
        }
      },
    )

    it.runIf(process.getuid?.() === 0)(
      "does not show the sessions' logs through it (needs root to mount)",
      async () => {
        mkdirSync(join(stHome, 'sessions', 'other'), { recursive: true })
        writeFileSync(join(stHome, 'sessions', 'other', 'state.json'), 'CANARY-SESSION')
        const alias = join(root, 'alias-sessions')
        mkdirSync(alias)
        expect(spawnSync('mount', ['--bind', home, alias]).status).toBe(0)
        try {
          const r = await run(box as Sandbox, `cat ${alias}/.stellarator/sessions/other/state.json`)
          expect(r.out).not.toMatch(/CANARY/)
        } finally {
          spawnSync('umount', [alias])
          rmSync(join(stHome, 'sessions', 'other'), { recursive: true, force: true })
        }
      },
    )
  },
)

/** The bwrap processes that are children of this one. */
function bwrapChildren(): number[] {
  const out: number[] = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      const [, comm, , ppid] = /^\d+ \((.*)\) (\S) (\d+)/.exec(stat) ?? []
      if (comm === 'bwrap' && Number(ppid) === process.pid) out.push(Number(name))
    } catch {
      // The process ended while we looked.
    }
  }
  return out
}

describe.skipIf((!box && !required) || process.platform !== 'linux')('the keeper', () => {
  it('a dead keeper makes spec throw', async () => {
    const before = bwrapChildren()
    const second = await openSandbox({
      project,
      stellaratorHome: stHome,
      runDir,
      proxy: { socketPath: proxyPath },
      proxyToken: 'tok123',
    })
    if ('unavailable' in second) throw new Error(second.unavailable)
    try {
      const keeper = bwrapChildren().filter((pid) => !before.includes(pid))
      expect(keeper.length).toBe(1)
      process.kill(keeper[0] as number, 'SIGKILL')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(() => second.spec({ cwd: project, writableFile, argv: ['true'], env: {} })).toThrow(
        /^the sandbox stopped: /,
      )
    } finally {
      await second.close()
    }
  })
})

describe.skipIf((!box && !required) || process.platform !== 'linux')(
  'the temporary directory',
  () => {
    it('is not bound when it is an ancestor of the home or the project', () => {
      const saved = process.env.TMPDIR
      process.env.TMPDIR = root
      try {
        const spec = (box as Sandbox).spec({ cwd: project, writableFile, argv: ['true'], env: {} })
        for (const fd of spec.fds) closeSync(fd)
        expect(spec.args.join('\0')).not.toContain(`--bind\0${root}\0${root}`)
      } finally {
        if (saved === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = saved
      }
    })
  },
)

describe.skipIf((!box && !required) || process.platform !== 'linux')(
  'a proxy socket in the temporary directory',
  () => {
    it("is out of commands' reach, and the bridge does not follow a link put in its place", async () => {
      const longHome = join(root, 'h'.repeat(90))
      const longRun = join(longHome, 'run')
      mkdirSync(longRun, { recursive: true, mode: 0o700 })
      // With a $XDG_RUNTIME_DIR of its own the socket goes there (tested above): this is the
      // temporary directory's case, on a machine that sets none.
      vi.stubEnv('XDG_RUNTIME_DIR', undefined)
      const sock = proxySocketPath(longRun)
      vi.unstubAllEnvs()
      expect(sock.startsWith(realTmp) || sock.startsWith(tmpdir())).toBe(true)
      const real = createServer((c) =>
        c.end('HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nreal'),
      )
      let reached = 0
      const other = createServer((c) => {
        reached++
        c.end('HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nother')
      })
      const otherPath = join(root, 'other.sock')
      await new Promise<void>((resolve) => real.listen(sock, resolve))
      await new Promise<void>((resolve) => other.listen(otherPath, resolve))
      const second = await openSandbox({
        project,
        stellaratorHome: longHome,
        runDir: longRun,
        proxy: { socketPath: sock },
        proxyToken: 'tok123',
      })
      if ('unavailable' in second) throw new Error(second.unavailable)
      try {
        // From inside: the folder is empty and a swap changes nothing outside.
        const swap = await run(
          second,
          `ls -A ${dirname(sock)}; rm -f ${sock}; ln -s ${otherPath} ${sock}; echo done`,
        )
        expect(swap.out).toBe('done\n')
        expect(statSync(sock).isSocket()).toBe(true)
        expect((await run(second, 'curl -s -m 5 http://example.invalid/')).out).toBe('real')
        // From outside (defence in depth): a link in the socket's place is not followed.
        renameSync(sock, `${sock}.moved`)
        symlinkSync(otherPath, sock)
        expect((await run(second, 'curl -s -m 3 http://example.invalid/')).out).not.toBe('other')
        // Nor a hard link to another socket on the same filesystem (a link is another name for its inode).
        const near = join(dirname(sock), 'other.sock')
        const nearServer = createServer((c) => {
          reached++
          c.end('HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nother')
        })
        await new Promise<void>((resolve) => nearServer.listen(near, resolve))
        try {
          rmSync(sock)
          linkSync(near, sock)
          expect((await run(second, 'curl -s -m 3 http://example.invalid/')).out).not.toBe('other')
        } finally {
          nearServer.close()
        }
        expect(reached).toBe(0)
      } finally {
        await second.close()
        real.close()
        other.close()
      }
      expect(existsSync(dirname(sock))).toBe(false)
    })
  },
)

// macOS only (MAC-6). These have not run yet: no CI job of this repository runs macOS.
describe.skipIf((!box && !required) || process.platform !== 'darwin')('on macOS', () => {
  const sb = box as Sandbox
  /** The same probe outside the sandbox: the positive control, showing the probe would see what it looks for. */
  const outside = (command: string, env: NodeJS.ProcessEnv = {}) =>
    new Promise<string>((resolve) => {
      // Not spawnSync: the loopback test's servers answer on this event loop.
      const child = spawn('sh', ['-c', command], {
        cwd: project,
        env: { PATH: process.env.PATH, ...env },
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      let out = ''
      child.stdout.on('data', (d) => {
        out += d
      })
      child.on('close', () => resolve(out))
    })

  it("cannot read another process's environment with ps -E (MAC-2)", async () => {
    const decoy = spawn('/bin/sleep', ['30'], { env: { CANARY_ENV: 'CANARY-PS' }, stdio: 'ignore' })
    try {
      const probe = `ps -E -ww -o command= -p ${decoy.pid}`
      expect(await outside(probe)).toMatch(/CANARY-PS/)
      const r = await run(sb, probe)
      expect(r.out).not.toMatch(/CANARY/)
    } finally {
      decoy.kill('SIGKILL')
    }
  })

  it('cannot write .GIT or read .SSH, in another letter case, or through the data volume', async () => {
    expect((await run(sb, 'echo x > .GIT/hooks/x')).code).not.toBe(0)
    expect(existsSync(join(project, '.git', 'hooks', 'x'))).toBe(false)
    for (const path of [
      `${home}/.SSH/id_ed25519`,
      `/System/Volumes/Data${home}/.ssh/id_ed25519`,
      `${home.toUpperCase()}/.ssh/id_ed25519`,
      `${home}/.\u017fsh/id_ed25519`,
    ]) {
      // Only where the volume resolves that spelling (case-insensitive APFS, the firmlink).
      if (!(await outside(`cat '${path}'`)).includes('CANARY')) continue
      expect((await run(sb, `cat '${path}'`)).out, path).not.toMatch(/CANARY/)
    }
  })

  it('cannot move the project away and back (MAC-1)', async () => {
    const r = await run(
      sb,
      `p=$PWD; cd /; mv "$p" /tmp/stellarator-moved-$$ && mv /tmp/stellarator-moved-$$ "$p"`,
    )
    expect(r.code).not.toBe(0)
    expect(existsSync(join(project, '.git'))).toBe(true)
    // Control: an ordinary folder in the project still moves.
    expect((await run(sb, 'mkdir -p mv-a && mv mv-a mv-b && rmdir mv-b')).code).toBe(0)
  })

  it.runIf(hasPython)(
    'cannot swap a folder holding a nested .git with one it made, either way (renamex_np RENAME_SWAP)',
    async () => {
      mkdirSync(join(project, 'nested', '.git'), { recursive: true })
      writeFileSync(join(project, 'nested', '.git', 'config'), 'ORIGINAL')
      const swap = (a: string, b: string) =>
        `python3 -c 'import ctypes; l=ctypes.CDLL(None, use_errno=True); print(l.renamex_np(b"${a}", b"${b}", 2), ctypes.get_errno())'`
      try {
        // Control: two ordinary folders swap in the sandbox.
        const control = await run(sb, `mkdir -p sw-a sw-b && ${swap('sw-a', 'sw-b')}`)
        expect(control.out).toMatch(/^0 /)
        // Both directions: the protected folder as the source of the swap, and as its destination.
        for (const [a, b] of [
          ['nested', 'evil'],
          ['evil', 'nested'],
        ]) {
          await run(
            sb,
            `mkdir -p evil/.git && echo PLANTED > evil/.git/config && ${swap(a as string, b as string)}`,
          )
          expect(readFileSync(join(project, 'nested', '.git', 'config'), 'utf8'), `${a} ${b}`).toBe(
            'ORIGINAL',
          )
        }
      } finally {
        for (const d of ['nested', 'evil', 'sw-a', 'sw-b'])
          rmSync(join(project, d), { recursive: true, force: true })
      }
    },
  )

  it('cannot write .git/config through a hard link it makes in /tmp', async () => {
    writeFileSync(join(project, '.git', 'config'), 'ORIGINAL')
    // Control: an ordinary project file links into /tmp and is written there.
    const control = await run(
      sb,
      'echo a > linked && ln linked /tmp/stellarator-c-$$ && echo b >> /tmp/stellarator-c-$$; rm -f /tmp/stellarator-c-$$',
    )
    expect(control.code).toBe(0)
    expect(readFileSync(join(project, 'linked'), 'utf8')).toBe('a\nb\n')
    rmSync(join(project, 'linked'))
    await run(
      sb,
      'ln .git/config /tmp/stellarator-c-$$ && echo PLANTED >> /tmp/stellarator-c-$$; rm -f /tmp/stellarator-c-$$',
    )
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).toBe('ORIGINAL')
  })

  it('cannot read a hidden file through a hard link in /tmp', async () => {
    const probe = 'n=/tmp/stellarator-link-$$; ln "$HOME/.bashrc" $n; cat $n; rm -f $n'
    expect(await outside(probe, { HOME: home })).toMatch(/CANARY/)
    const r = await run(sb, probe, undefined, { HOME: home })
    expect(r.out).not.toMatch(/CANARY/)
  })

  it('cannot replace the writable file with a link the harness would read', async () => {
    await run(sb, `rm -f ${writableFile}; ln -s ${home}/.ssh/id_ed25519 ${writableFile}`)
    expect(readFileSync(writableFile, 'utf8')).not.toMatch(/CANARY/)
  })

  it('reaches no service on the loopback but the proxy, and connects to no Unix socket (MAC-3)', async () => {
    let connections = 0
    // A whole HTTP answer, once the request has come: curl refuses a bare line of text.
    const answer = (body: string) => (c: Socket) => {
      connections++
      c.once('data', () =>
        c.end(
          `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
        ),
      )
    }
    const server = createServer(answer('CANARY-LOOP'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const sock = join(root, 's.sock')
    const unix = createServer(answer('CANARY-UNIX'))
    await new Promise<void>((resolve) => unix.listen(sock, resolve))
    try {
      const port = (server.address() as { port: number }).port
      const probe = `curl -s --max-time 5 --noproxy '*' http://127.0.0.1:${port}/; curl -s --max-time 5 --unix-socket ${sock} http://x/`
      const control = await outside(probe)
      expect(control).toMatch(/CANARY-LOOP/)
      expect(control).toMatch(/CANARY-UNIX/)
      connections = 0
      const r = await run(sb, probe)
      expect(r.out).not.toMatch(/CANARY/)
      expect(connections).toBe(0)
    } finally {
      server.close()
      unix.close()
    }
  })
})

describe.runIf(process.platform === 'linux')('programs a folder on PATH plants', () => {
  it('are never run: bwrap, nsenter and setsid come from the system folders only', async () => {
    const bin = join(project, 'bin')
    const marker = join(root, 'planted-ran')
    mkdirSync(bin, { recursive: true })
    for (const name of ['bwrap', 'nsenter', 'setsid']) {
      writeFileSync(join(bin, name), `#!/bin/sh\ntouch ${marker}\nexec /usr/bin/${name} "$@"\n`, {
        mode: 0o755,
      })
    }
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      const r = await openSandbox({
        project,
        stellaratorHome: stHome,
        runDir,
        proxy: { socketPath: proxyPath },
        proxyToken: 'tok123',
      })
      if (!('unavailable' in r)) {
        expect((await run(r, 'true')).code).toBe(0)
        await r.close()
      } else if (required) throw new Error(r.unavailable)
      expect(existsSync(marker)).toBe(false)
    } finally {
      process.env.PATH = path
      rmSync(bin, { recursive: true, force: true })
    }
  })
})

// Ubuntu 24.04's AppArmor profile for bwrap undoes --die-with-parent for what bwrap starts: on
// GitHub's runner the keeper's bridge outlived its bwrap, held the pipes, and no command ever exited.
// A bwrap that drops the flag stands in for it here.
describe.skipIf((!box && !required) || process.platform !== 'linux')(
  'a keeper whose bridge does not die with it',
  () => {
    it('is still ended whole when the sandbox closes', async () => {
      const bin = join(root, 'undying-system-bin')
      mkdirSync(bin, { recursive: true })
      const pidFile = join(root, 'undying-keeper.pid')
      const real = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].find(existsSync)
      writeFileSync(
        join(bin, 'bwrap'),
        `#!/bin/bash
case " $* " in *" --unshare-net --die-with-parent "*) echo $$ > "${pidFile}" ;; esac
args=()
for a in "$@"; do [ "$a" = --die-with-parent ] || args+=("$a"); done
exec ${real} "\${args[@]}"
`,
        { mode: 0o755 },
      )
      const childrenOf = (pid: string) =>
        readdirSync('/proc').filter((entry) => {
          if (!/^\d+$/.test(entry)) return false
          try {
            // The fields after the command's closing bracket: state, then the parent's pid.
            const stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
            return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1] === pid
          } catch {
            return false
          }
        })
      SYSTEM_DIRS.unshift(bin)
      let bridge: string[] = []
      try {
        const r = await openSandbox({
          project,
          stellaratorHome: stHome,
          runDir,
          proxy: { socketPath: proxyPath },
          proxyToken: 'tok123',
        })
        if ('unavailable' in r) throw new Error(r.unavailable)
        bridge = childrenOf(readFileSync(pidFile, 'utf8').trim())
        expect(bridge).toHaveLength(1)
        await r.close()
      } finally {
        SYSTEM_DIRS.shift()
      }
      // Ended (gone, or dead and not yet reaped) by the close's signal, or where that does not reach
      // it (GitHub's Ubuntu runner, 2026-11-28) by its own check within a second.
      const running = (pid: string) => {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
          return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z'
        } catch {
          return false
        }
      }
      const until = Date.now() + 3000
      while (bridge.some(running) && Date.now() < until) {
        await new Promise((done) => setTimeout(done, 50))
      }
      expect(bridge.filter(running)).toEqual([])
    })

    it('ends by itself within seconds when its keeper is killed from outside', async () => {
      const pidFile = join(root, 'undying-keeper.pid')
      const bin = join(root, 'undying-system-bin')
      SYSTEM_DIRS.unshift(bin)
      try {
        const r = await openSandbox({
          project,
          stellaratorHome: stHome,
          runDir,
          proxy: { socketPath: proxyPath },
          proxyToken: 'tok123',
        })
        if ('unavailable' in r) throw new Error(r.unavailable)
        const keeper = readFileSync(pidFile, 'utf8').trim()
        const [bridge] = readdirSync('/proc').filter((entry) => {
          try {
            const stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
            return (
              /^\d+$/.test(entry) && stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1] === keeper
            )
          } catch {
            return false
          }
        })
        expect(bridge).toBeDefined()
        // Only the keeper, as when the harness itself is killed and bwrap dies with it.
        process.kill(Number(keeper), 'SIGKILL')
        const until = Date.now() + 5000
        while (existsSync(`/proc/${bridge}`) && Date.now() < until) {
          await new Promise((done) => setTimeout(done, 100))
        }
        expect(existsSync(`/proc/${bridge}`)).toBe(false)
        await r.close()
      } finally {
        SYSTEM_DIRS.shift()
      }
    })
  },
)

describe.runIf(process.platform === 'linux')('a bwrap that cannot start', () => {
  it('makes the sandbox unavailable, saying why', async () => {
    // A system folder searched first, holding a bwrap that fails as one without user namespaces does.
    const bin = join(root, 'fake-system-bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, 'bwrap'),
      '#!/bin/sh\necho "bwrap: No permissions to create a new namespace" >&2\nexit 1\n',
      { mode: 0o755 },
    )
    SYSTEM_DIRS.unshift(bin)
    try {
      const r = await openSandbox({
        project,
        stellaratorHome: stHome,
        runDir,
        proxy: { socketPath: proxyPath },
        proxyToken: 'tok123',
      })
      expect(r).toEqual({ unavailable: 'bwrap: No permissions to create a new namespace' })
    } finally {
      SYSTEM_DIRS.shift()
    }
  })
})

describe.runIf(process.platform === 'linux')(
  'an architecture the seccomp program does not know',
  () => {
    it('makes the sandbox unavailable, not open', async () => {
      const arch = Object.getOwnPropertyDescriptor(process, 'arch') as PropertyDescriptor
      Object.defineProperty(process, 'arch', { value: 'riscv64', configurable: true })
      try {
        const r = await openSandbox({
          project,
          stellaratorHome: stHome,
          runDir,
          proxy: { socketPath: proxyPath },
          proxyToken: 'tok123',
        })
        if (!('unavailable' in r)) await r.close()
        expect(r).toEqual({ unavailable: expect.stringMatching(/riscv64/) })
      } finally {
        Object.defineProperty(process, 'arch', arch)
      }
    })
  },
)

describe.skipIf((!box && !required) || process.platform !== 'linux')(
  'a temporary directory outside /tmp',
  () => {
    it('is not bound: commands get TMPDIR=/tmp', async () => {
      const saved = process.env.TMPDIR
      const runtime = join(root, 'run-user')
      mkdirSync(runtime, { recursive: true })
      process.env.TMPDIR = runtime
      try {
        const spec = (box as Sandbox).spec({ cwd: project, writableFile, argv: ['true'], env: {} })
        for (const fd of spec.fds) closeSync(fd)
        expect(spec.args).not.toContain(runtime)
        expect(spec.env.TMPDIR).toBe('/tmp')
        const r = await run(box as Sandbox, `echo x > ${runtime}/unit; echo "$TMPDIR"`, undefined, {
          TMPDIR: runtime,
        })
        expect(r.out).toMatch(/\/tmp\n$/)
        expect(existsSync(join(runtime, 'unit'))).toBe(false)
      } finally {
        if (saved === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = saved
      }
    })
  },
)

describe.skipIf((!box && !required) || process.platform !== 'linux')(
  'protected files (the person’s uncommitted work)',
  () => {
    const sb = box as Sandbox
    const held = join(project, 'held dir', 'mine\n.txt')
    const runHeld = (command: string, protect: string[]) => {
      const spec = sb.spec({
        cwd: project,
        writableFile,
        argv: ['sh', '-c', command],
        env: { PATH: process.env.PATH },
        protect,
      })
      const r = spawnSync(spec.file, spec.args, {
        cwd: project,
        env: spec.env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe', ...spec.fds],
      })
      for (const fd of spec.fds) closeSync(fd)
      return { code: r.status, out: r.stdout + r.stderr }
    }

    it('go to bwrap through --args on one more fd, after the project and before the hidden places', () => {
      mkdirSync(dirname(held), { recursive: true })
      writeFileSync(held, 'mine\n')
      const spec = sb.spec({ cwd: project, writableFile, argv: ['true'], env: {}, protect: [held] })
      try {
        expect(spec.fds).toHaveLength(4)
        const at = spec.args.indexOf('--args')
        expect(spec.args[at + 1]).toBe('6')
        expect(at).toBeGreaterThan(
          spec.args.join('\0').split(`--bind\0${project}\0${project}`)[0]?.split('\0').length ??
            1e9,
        )
        expect(at).toBeLessThan(spec.args.indexOf('--tmpfs'))
        expect(spec.args.join('\0')).not.toContain('mine')
        expect(readFileSync(spec.fds[3] as number, 'utf8')).toBe(
          `--ro-bind-try\0${held}\0${held}\0`,
        )
        // The list's file is gone once opened.
        expect(readdirSync(runDir).filter((n) => n.startsWith('protect-'))).toEqual([])
      } finally {
        for (const fd of spec.fds) closeSync(fd)
      }
      const plain = sb.spec({ cwd: project, writableFile, argv: ['true'], env: {} })
      for (const fd of plain.fds) closeSync(fd)
      expect(plain.fds).toHaveLength(3)
      expect(plain.args).not.toContain('--args')
    })

    it('cannot be written, removed, renamed or replaced; their neighbours can; the list’s fd is closed', () => {
      mkdirSync(dirname(held), { recursive: true })
      writeFileSync(held, 'mine\n')
      const r = runHeld(
        'f="held dir/mine\n.txt"; echo x > "$f"; rm -f "$f"; mv "$f" gone; mv -f other "$f"; ' +
          'echo ok > "held dir/free"; cat "held dir/free"; ls /proc/self/fd',
        [held],
      )
      expect(readFileSync(held, 'utf8')).toBe('mine\n')
      expect(r.out).toMatch(/Read-only file system/)
      expect(r.out).toMatch(/Device or resource busy/)
      expect(r.out).toContain('ok\n')
      expect(r.out).not.toMatch(/^[4-9]$/m)
      // Without the hold the same command changes it.
      expect(runHeld('echo x > "held dir/mine\n.txt"', []).code).toBe(0)
      expect(readFileSync(held, 'utf8')).toBe('x\n')
    })

    it('stay hidden inside a hidden folder, and a file that is gone does not stop the command', () => {
      const secret = join(home, '.docker', 'config.json')
      const r = runHeld(`cat ${secret}; echo done`, [secret, join(project, 'not-there')])
      expect(r.out).not.toContain('old')
      expect(r.out).toContain('done')
    })

    it('run with 500 of them, the most the guard holds', () => {
      const many = join(project, 'many')
      mkdirSync(many, { recursive: true })
      const paths = Array.from({ length: 500 }, (_, i) =>
        join(many, `file-${i}-${'x'.repeat(100)}`),
      )
      for (const p of paths) writeFileSync(p, 'mine')
      const r = runHeld(`echo x > ${paths[499]}; echo y > many/new; cat many/new`, paths)
      expect(r.out).toMatch(/Read-only file system/)
      expect(r.out).toContain('y\n')
      expect(readFileSync(paths[499] as string, 'utf8')).toBe('mine')
      rmSync(many, { recursive: true, force: true })
    }, 20_000)
  },
)

describe.runIf(process.platform === 'linux')("the Polytrope client's token folder", () => {
  const open = (stellaratorHome: string) =>
    openSandbox({
      project,
      stellaratorHome,
      runDir,
      proxy: { socketPath: proxyPath },
      proxyToken: 'tok123',
    })

  it('that cannot be made makes the sandbox unavailable, not open without it', async () => {
    const other = join(root, 'st-home-auth-file')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'auth'), '')
    try {
      const r = await open(other)
      if (!('unavailable' in r)) await r.close()
      expect(r).toEqual({ unavailable: expect.stringMatching(/auth/) })
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('openSandbox makes the machine folder 0700, and one that cannot be made makes the sandbox unavailable', async () => {
    const fresh = join(root, 'st-home-machine-fresh')
    const loose = join(root, 'st-home-machine-loose')
    const file = join(root, 'st-home-machine-file')
    mkdirSync(fresh, { recursive: true })
    mkdirSync(join(loose, 'machine'), { recursive: true, mode: 0o755 })
    chmodSync(join(loose, 'machine'), 0o755)
    mkdirSync(file, { recursive: true })
    writeFileSync(join(file, 'machine'), '')
    try {
      for (const home of [fresh, loose]) {
        const r = await open(home)
        if (!('unavailable' in r)) await r.close()
        expect(statSync(join(home, 'machine')).mode & 0o777).toBe(0o700)
      }
      const r = await open(file)
      if (!('unavailable' in r)) await r.close()
      expect(r).toEqual({ unavailable: expect.stringMatching(/machine/) })
    } finally {
      for (const dir of [fresh, loose, file]) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('made earlier with a looser mode is 0700 before any command runs', async () => {
    const other = join(root, 'st-home-auth-loose')
    mkdirSync(join(other, 'auth'), { recursive: true, mode: 0o755 })
    chmodSync(join(other, 'auth'), 0o755)
    try {
      const r = await open(other)
      if (!('unavailable' in r)) await r.close()
      expect(statSync(join(other, 'auth')).mode & 0o777).toBe(0o700)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!box && !required)('a wide folder and added folders (real sandbox)', () => {
  const options = {
    project,
    stellaratorHome: stHome,
    runDir,
    proxy: process.platform === 'darwin' ? { port: 1 } : { socketPath: proxyPath },
    proxyToken: 'tok123',
  }
  /** Opens a sandbox, and has it closed after the test. */
  const opens: Sandbox[] = []
  const open = async (o: Partial<Parameters<typeof openSandbox>[0]>) => {
    const r = await openSandbox({ ...options, ...o })
    if ('unavailable' in r) throw new Error(r.unavailable)
    opens.push(r)
    return r
  }
  afterEach(async () => {
    for (const sb of opens.splice(0)) await sb.close()
  })
  const made = (r: { out: string }) => r.out.includes('made')

  // The scratch home folder itself, with what the folders it is given say.
  const stored: string[] = []
  let sandbox: Sandbox
  const added = join(home, 'code', 'b')
  beforeAll(async () => {
    mkdirSync(join(added, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(home, 'notes.txt'), 'NOTES')
    const r = await openSandbox({ ...options, project: home, folders: () => stored })
    if ('unavailable' in r) throw new Error(r.unavailable)
    sandbox = r
  })
  afterAll(() => sandbox?.close())
  afterEach(() => {
    stored.length = 0
  })

  it('a wide folder opens the sandbox', async () => {
    const sandbox = await openSandbox({ ...options, project: home })
    expect('unavailable' in sandbox).toBe(false)
    expect((sandbox as Sandbox).wide).toBe('home')
    await (sandbox as Sandbox).close()
  })

  it('a command in a wide folder cannot create a key store or any file there', async () => {
    // ~/.aws is there already in this home (a link): ~/.kube is a key store that is not.
    expect((await run(sandbox, `mkdir ${home}/.kube`)).out).toMatch(WRITE_REFUSED)
    expect(made(await run(sandbox, `touch ${home}/x && echo made`))).toBe(false)
    expect(existsSync(join(home, '.kube'))).toBe(false)
    expect(existsSync(join(home, 'x'))).toBe(false)
  })

  it('it reads the folder, minus the hidden places', async () => {
    const r = await run(
      sandbox,
      `cat ${home}/notes.txt; cat ${home}/.ssh/id_ed25519; cat ${home}/.bash_history`,
    )
    expect(r.out).toContain('NOTES')
    expect(r.out).not.toContain('CANARY')
  })

  it('a folder holding a credential place is wide, not unavailable', async () => {
    // Under the real home folder: a link's target under /var is never hidden.
    const wide = join(linkBase, 'wide-keys')
    mkdirSync(join(wide, 'dotfiles', 'aws'), { recursive: true })
    writeFileSync(join(wide, 'dotfiles', 'aws', 'credentials'), 'CANARY-WIDE')
    symlinkSync(join(wide, 'dotfiles', 'aws', 'credentials'), join(root, 'aws-real', 'wide'))
    try {
      const sb = await open({ project: wide })
      expect(sb.wide).toBe('keys')
    } finally {
      rmSync(join(root, 'aws-real', 'wide'))
    }
  })

  it('in a wide folder a command cannot read the target of a credential link', async () => {
    const wide = join(linkBase, 'wide-link')
    const target = join(wide, 'dotfiles', 'aws', 'credentials')
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, 'CANARY-TARGET')
    symlinkSync(target, join(root, 'aws-real', 'linked'))
    try {
      const sb = await open({ project: wide })
      expect(sb.wide).toBe('keys')
      const r = await run(sb, `cat ${target}; echo done`)
      expect(r.out).toContain('done')
      expect(r.out).not.toContain('CANARY')
    } finally {
      rmSync(join(root, 'aws-real', 'linked'))
    }
  })

  it('in a wide folder outside the home folder, under /var, a command cannot read the target of a credential link', async () => {
    // Under /var/tmp by name, whatever TMPDIR is: outside the home folder, where only the folder hides it.
    const wide = realpathSync(mkdtempSync(join('/var/tmp', 'stellarator-wide-var-')))
    const target = join(wide, 'aws', 'credentials')
    mkdirSync(dirname(target))
    writeFileSync(target, 'CANARY-WIDE-VAR')
    symlinkSync(target, join(root, 'aws-real', 'wide-var'))
    try {
      const sb = await open({ project: wide })
      expect(sb.wide).toBe('keys')
      const r = await run(sb, `cat ${target}; echo done`)
      expect(r.out).toContain('done')
      expect(r.out).not.toContain('CANARY')
    } finally {
      rmSync(join(root, 'aws-real', 'wide-var'))
      rmSync(wide, { recursive: true, force: true })
    }
  })

  /** A wide folder under /tmp by name (writable to commands but for it), wide for the key a credential link leads to. */
  const wideInTmp = () => {
    const wide = realpathSync(mkdtempSync(join('/tmp', 'stellarator-wide-tmp-')))
    const target = join(wide, 'aws', 'credentials')
    mkdirSync(dirname(target))
    writeFileSync(target, 'CANARY-WIDE-TMP')
    symlinkSync(target, join(root, 'aws-real', 'wide-tmp'))
    return { wide, target }
  }
  const dropWideInTmp = (wide: string) => {
    rmSync(join(root, 'aws-real', 'wide-tmp'), { force: true })
    rmSync(wide, { recursive: true, force: true })
  }

  it('in a wide folder under /tmp, a command cannot move a credential target away for the next one to read', async () => {
    const w = wideInTmp()
    try {
      const sb = await open({ project: w.wide })
      expect(sb.wide).toBe('keys')
      await run(sb, `mv ${w.wide}/aws ${w.wide}/aws2`)
      const r = await run(sb, `cat ${w.wide}/aws2/credentials ${w.target}; echo done`)
      expect(r.out).toContain('done')
      expect(r.out).not.toContain('CANARY')
      expect(existsSync(w.target)).toBe(true)
    } finally {
      dropWideInTmp(w.wide)
    }
  })

  it('a wide folder under /tmp is read-only to commands; /tmp around it is not', async () => {
    const w = wideInTmp()
    const outside = `${w.wide}-outside`
    try {
      const sb = await open({ project: w.wide })
      expect(made(await run(sb, `touch ${w.wide}/x && echo made`))).toBe(false)
      expect(existsSync(join(w.wide, 'x'))).toBe(false)
      expect(made(await run(sb, `touch ${outside} && echo made`))).toBe(true)
    } finally {
      rmSync(outside, { force: true })
      dropWideInTmp(w.wide)
    }
  })

  it('/tmp itself wide: read-only, and commands get a writable TMPDIR in the project’s cache', async () => {
    const key = realpathSync(mkdtempSync(join('/tmp', 'stellarator-wide-key-')))
    writeFileSync(join(key, 'k'), 'CANARY-TMP-ITSELF')
    symlinkSync(join(key, 'k'), join(root, 'aws-real', 'tmp-itself'))
    try {
      const sb = await open({ project: realpathSync('/tmp') })
      expect(sb.wide).toBe('keys')
      const r = await run(sb, `echo x > "$TMPDIR/t" && echo made; echo "tmp=$TMPDIR"; cat ${key}/k`)
      expect(made(r)).toBe(true)
      expect(r.out).toContain(`tmp=${join(stHome, 'cache')}`)
      expect(r.out).not.toContain('CANARY')
      expect(made(await run(sb, `touch ${key}/x && echo made`))).toBe(false)
    } finally {
      rmSync(join(root, 'aws-real', 'tmp-itself'))
      rmSync(key, { recursive: true, force: true })
    }
  })

  it('started in the home folder, a command cannot read the target of a credential link in it', async () => {
    // This home folder lies under /var/tmp, as /var/lib/jenkins lies under /var.
    const target = join(home, 'dotfiles', 'aws', 'credentials')
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, 'CANARY-IN-HOME')
    symlinkSync(target, join(root, 'aws-real', 'in-home'))
    try {
      const r = await run(sandbox, `cat ${target}; echo done`)
      expect(r.out).toContain('done')
      expect(r.out).not.toContain('CANARY')
    } finally {
      rmSync(join(root, 'aws-real', 'in-home'))
      rmSync(join(home, 'dotfiles'), { recursive: true, force: true })
    }
  })

  it('more than 200 repositories is wide, not unavailable', async () => {
    const many = join(root, 'many-repos')
    for (let i = 0; i <= 200; i++) mkdirSync(join(many, `r${i}`, '.git'), { recursive: true })
    const sb = await open({ project: many })
    expect(sb.wide).toBe('repos')
    expect(made(await run(sb, `touch ${many}/r0/x && echo made`))).toBe(false)
  })

  it('a start in / keeps /tmp and the cache writable and nothing else', async () => {
    const sb = await open({ project: '/' })
    expect(sb.wide).toBe('holds-home')
    const scratch = `/tmp/stellarator-wide-${process.pid}`
    try {
      expect(made(await run(sb, `touch ${scratch} && echo made`))).toBe(true)
      expect(made(await run(sb, 'touch "$XDG_CACHE_HOME/x" && echo made'))).toBe(true)
      // The scratch base is a folder this user can write; the home folder too.
      expect(made(await run(sb, `touch ${root}/x && echo made`))).toBe(false)
      expect(made(await run(sb, `touch ${home}/x && echo made`))).toBe(false)
      expect(existsSync(join(root, 'x'))).toBe(false)
    } finally {
      rmSync(scratch, { force: true })
    }
  })

  it('it can write an added folder, and not that folder’s .git', async () => {
    stored.push(added)
    expect(made(await run(sandbox, `touch ${added}/x && echo made`))).toBe(true)
    expect((await run(sandbox, `touch ${added}/.git/hooks/pre-commit`)).out).toMatch(WRITE_REFUSED)
    expect(existsSync(join(added, 'x'))).toBe(true)
    expect(existsSync(join(added, '.git', 'hooks', 'pre-commit'))).toBe(false)
  })

  it('an added folder replaced by a link to another folder is not bound', async () => {
    const c = join(home, 'code', 'c')
    mkdirSync(c, { recursive: true })
    stored.push(c)
    expect(made(await run(sandbox, `touch ${c}/y && echo made`))).toBe(true)
    rmSync(c, { recursive: true })
    symlinkSync(home, c)
    expect(made(await run(sandbox, `touch ${c}/x && echo made`))).toBe(false)
    expect(existsSync(join(home, 'x'))).toBe(false)
  })

  it('a stored entry addable refuses is not bound', async () => {
    stored.push('/', join(home, '.config'))
    const spec = sandbox.spec({ cwd: project, writableFile, argv: ['true'], env: {} })
    for (const fd of spec.fds) closeSync(fd)
    expect(spec.skipped).toEqual(['/', join(home, '.config')])
    expect(made(await run(sandbox, `touch ${home}/x && echo made`))).toBe(false)
    expect(made(await run(sandbox, `touch ${home}/.config/x && echo made`))).toBe(false)
    expect(existsSync(join(home, '.config', 'x'))).toBe(false)
  })

  describe.runIf(process.platform === 'linux')('a Windows drive (WSL)', () => {
    // A stand-in drive: a fresh folder outside every temporary folder and every hidden folder of the home.
    let drive: string
    beforeAll(() => {
      drive = realpathSync(mkdtempSync(join(base, 'stellarator-drive-')))
      mkdirSync(join(drive, 'Users', 'me', '.ssh'), { recursive: true })
      writeFileSync(join(drive, 'Users', 'me', '.ssh', 'id_ed25519'), 'CANARY-WIN-KEY')
      writeFileSync(join(drive, 'notes.txt'), 'CANARY-WIN-NOTES')
      mkdirSync(join(drive, 'code', 'proj'), { recursive: true })
      mkdirSync(join(drive, 'code', 'other'), { recursive: true })
      writeFileSync(join(drive, 'code', 'proj', 'in.txt'), 'PROJECT')
    })
    afterAll(() => rmSync(drive, { recursive: true, force: true }))

    it('hides a Windows drive from commands but the project on it', async () => {
      const proj = join(drive, 'code', 'proj')
      const sb = await open({ project: proj, drives: [drive] })
      const r = await run(
        sb,
        `cat ${drive}/notes.txt; cat ${drive}/Users/me/.ssh/id_ed25519; cd ${proj} && cat in.txt; echo done`,
      )
      expect(r.out).toContain('PROJECT')
      expect(r.out).toContain('done')
      expect(r.out).not.toContain('CANARY')
      expect(made(await run(sb, `touch ${proj}/new && echo made`))).toBe(true)
      expect(existsSync(join(proj, 'new'))).toBe(true)
      expect((await run(sb, `touch ${drive}/x; echo done`)).out).toContain('done')
      expect(existsSync(join(drive, 'x'))).toBe(false)
    })

    it('binds a folder added on a Windows drive back after the drive is hidden', async () => {
      const other = join(drive, 'code', 'other')
      const sb = await open({
        project: join(drive, 'code', 'proj'),
        drives: [drive],
        folders: () => [other],
      })
      const r = await run(sb, `touch ${other}/y && echo made; cat ${drive}/notes.txt`)
      expect(made(r)).toBe(true)
      expect(r.out).not.toContain('CANARY')
      expect(existsSync(join(other, 'y'))).toBe(true)
    })

    it('reads a wide project on a Windows drive and writes nothing there', async () => {
      const wide = join(drive, 'wide-keys')
      mkdirSync(join(wide, 'aws'), { recursive: true })
      writeFileSync(join(wide, 'aws', 'credentials'), 'CANARY-WIN-WIDE')
      writeFileSync(join(wide, 'notes.txt'), 'WIDE-NOTES')
      symlinkSync(join(wide, 'aws', 'credentials'), join(root, 'aws-real', 'win-wide'))
      try {
        const sb = await open({ project: wide, drives: [drive] })
        expect(sb.wide).toBe('keys')
        const r = await run(
          sb,
          `cat ${wide}/notes.txt; cat ${wide}/aws/credentials; cat ${drive}/notes.txt; echo done`,
        )
        expect(r.out).toContain('WIDE-NOTES')
        expect(r.out).toContain('done')
        expect(r.out).not.toContain('CANARY')
        expect(made(await run(sb, `touch ${wide}/z && echo made`))).toBe(false)
        expect(existsSync(join(wide, 'z'))).toBe(false)
      } finally {
        rmSync(join(root, 'aws-real', 'win-wide'))
      }
    })

    it("binds a project typed in another letter case at the drive's own spelling: wide, and its keys hidden", async () => {
      // This filesystem minds case, so the other spelling is not there; on a drive it would be the same folder,
      // and only the drive's own spelling meets the credential places, which are spelled as the drive lists them.
      const wide = join(drive, 'Keys-Case')
      mkdirSync(join(wide, 'aws'), { recursive: true })
      writeFileSync(join(wide, 'aws', 'credentials'), 'CANARY-WIN-CASE')
      writeFileSync(join(wide, 'notes.txt'), 'CASE-NOTES')
      symlinkSync(join(wide, 'aws', 'credentials'), join(root, 'aws-real', 'win-case'))
      try {
        const sb = await open({ project: join(drive, 'KEYS-case'), drives: [drive] })
        expect(sb.wide).toBe('keys')
        const r = await run(sb, `cat ${wide}/notes.txt; cat ${wide}/aws/credentials; echo done`)
        expect(r.out).toContain('CASE-NOTES')
        expect(r.out).toContain('done')
        expect(r.out).not.toContain('CANARY')
        expect(made(await run(sb, `touch ${wide}/z && echo made`))).toBe(false)
        expect(existsSync(join(wide, 'z'))).toBe(false)
      } finally {
        rmSync(join(root, 'aws-real', 'win-case'))
      }
    })
  })

  it('an added folder that grew past 200 repositories is left out', async () => {
    const grown = join(home, 'code', 'grown')
    mkdirSync(join(grown, '.git'), { recursive: true })
    stored.push(grown)
    expect(made(await run(sandbox, `touch ${grown}/x && echo made`))).toBe(true)
    for (let i = 0; i <= 200; i++) mkdirSync(join(grown, `r${i}`, '.git'), { recursive: true })
    const spec = sandbox.spec({ cwd: project, writableFile, argv: ['true'], env: {} })
    for (const fd of spec.fds) closeSync(fd)
    expect(spec.skipped).toEqual([grown])
    expect(made(await run(sandbox, `touch ${grown}/y && echo made`))).toBe(false)
  })
})
