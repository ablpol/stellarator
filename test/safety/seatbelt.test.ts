import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import {
  dropStaleProfiles,
  gitPlaces,
  hiddenNames,
  openSandbox,
  seatbeltEnv,
  seatbeltProfile,
} from '../../src/safety/sandbox.js'

/**
 * Nothing here runs Seatbelt (Linux CI). The profile text is checked exactly, and its meaning by a small
 * evaluator of the SBPL it uses, on these rules (Apple's sandbox, as Chromium's, Codex's and Anthropic's
 * sandbox-runtime profiles rely on them): every rule whose operation and one of whose filters match applies, the
 * last such rule wins, `(deny default)` answers what nothing matches; `subpath` matches the path and everything
 * under it; a rule's filters are alternatives; `file-read*` and `file-write*` cover every file-read-… and
 * file-write-… operation.
 */

type Filter = { kind: string; arg: string }
type Rule = { action: 'allow' | 'deny'; ops: string[]; filters: Filter[] }

/** Reads SBPL into nested lists of symbols and strings (strings marked by a leading `"`). */
function parse(text: string): unknown[] {
  const out: unknown[] = []
  const stack: unknown[][] = [out]
  let i = 0
  while (i < text.length) {
    const c = text[i] as string
    if (/\s/.test(c)) i++
    else if (c === '(') {
      const list: unknown[] = []
      ;(stack.at(-1) as unknown[]).push(list)
      stack.push(list)
      i++
    } else if (c === ')') {
      stack.pop()
      if (stack.length === 0) throw new Error(`unbalanced ) at ${i}`)
      i++
    } else if (c === '"') {
      let s = ''
      i++
      for (;;) {
        const d = text[i]
        if (d === undefined) throw new Error('unterminated string')
        if (d === '"') break
        if (d === '\\') {
          const e = text[i + 1]
          if (e !== '\\' && e !== '"') throw new Error(`unexpected escape \\${e}`)
          s += e
          i += 2
        } else {
          s += d
          i++
        }
      }
      i++
      ;(stack.at(-1) as unknown[]).push(`"${s}`)
    } else {
      const m = /^[^\s()"]+/.exec(text.slice(i))
      if (!m) throw new Error(`unexpected ${c} at ${i}`)
      ;(stack.at(-1) as unknown[]).push(m[0])
      i += m[0].length
    }
  }
  if (stack.length !== 1) throw new Error('unbalanced (')
  return out
}

function rules(profile: string): Rule[] {
  const forms = parse(profile) as unknown[][]
  expect(forms[0]).toEqual(['version', '1'])
  expect(forms[1]).toEqual(['deny', 'default'])
  return forms.slice(2).map((form) => {
    const [action, ...rest] = form as [string, ...unknown[]]
    if (action !== 'allow' && action !== 'deny') throw new Error(`not a rule: ${action}`)
    const ops = rest.filter((x): x is string => typeof x === 'string')
    const filters = rest
      .filter((x): x is unknown[] => Array.isArray(x))
      .map((f) => {
        // `(remote ip "localhost:N")` and `(local ip …)` have two parts; a long string is
        // `(string-append "…" "…")`.
        const [kind, ...parts] = (f as unknown[]).map((x) =>
          Array.isArray(x) ? joined(x) : x,
        ) as string[]
        const arg =
          kind === 'remote' || kind === 'local'
            ? `${parts.shift()} ${parts.shift()}`
            : parts.shift()
        if (parts.length > 0 || typeof arg !== 'string') throw new Error(`filter ${f}`)
        return { kind: kind as string, arg: arg.replace(/^"|(?<= )"/, '') }
      })
    return { action, ops, filters }
  })
}

/** `(string-append "a" "b")` as the one string it makes. */
function joined(form: unknown[]): string {
  const [head, ...parts] = form
  if (head !== 'string-append' || parts.some((x) => typeof x !== 'string' || !x.startsWith('"')))
    throw new Error(`not a string: ${form}`)
  return `"${parts.map((x) => (x as string).slice(1)).join('')}`
}

/** Every string literal in the profile, as written (escapes included), in UTF-8 bytes. */
const literalSizes = (profile: string) =>
  [...profile.matchAll(/"(?:\\.|[^"\\])*"/g)].map((m) => Buffer.byteLength(m[0]))

const opMatches = (rule: string, op: string) =>
  rule === op || (rule.endsWith('*') && op.startsWith(rule.slice(0, -1)))

function filterMatches(f: Filter, subject: string): boolean {
  switch (f.kind) {
    case 'literal':
      return subject === f.arg
    case 'subpath':
      return subject === f.arg || subject.startsWith(`${f.arg}/`)
    case 'regex':
      return new RegExp(f.arg).test(subject)
    case 'sysctl-name':
    case 'global-name':
    case 'ipc-posix-name':
      return subject === f.arg
    case 'sysctl-name-prefix':
      return subject.startsWith(f.arg)
    case 'remote':
    case 'local':
      throw new Error('use ip')
    default:
      throw new Error(`unknown filter ${f.kind}`)
  }
}

/** Whether `op` on `subject` is allowed: the last matching rule, else deny. */
function allowed(profile: string, op: string, subject = ''): boolean {
  let verdict = false
  for (const r of rules(profile)) {
    if (!r.ops.some((o) => opMatches(o, op))) continue
    if (r.filters.length > 0 && !r.filters.some((f) => filterMatches(f, subject))) continue
    verdict = r.action === 'allow'
  }
  return verdict
}

/** Network rules are `(remote ip "localhost:N")` / `(local ip …)`: matched by hand. */
function netAllowed(profile: string, op: string, where: 'remote' | 'local', target: string) {
  let verdict = false
  for (const form of parse(profile) as unknown[][]) {
    const [action, ...rest] = form as [string, ...unknown[]]
    if (action !== 'allow' && action !== 'deny') continue
    const ops = rest.filter((x): x is string => typeof x === 'string')
    if (!ops.some((o) => opMatches(o, op))) continue
    const filters = rest.filter((x): x is string[] => Array.isArray(x))
    const hit =
      filters.length === 0 ||
      filters.some(([kind, proto, addr]) => {
        if (kind !== where || proto !== 'ip' || !addr) return false
        const want = addr.slice(1)
        return want === target || (want.endsWith(':*') && target.startsWith(want.slice(0, -1)))
      })
    if (hit) verdict = action === 'allow'
  }
  return verdict
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-seatbelt-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
// A real folder (hidden folders are matched as a folder) and a file that is not there.
const ssh = join(root, 'Users', 'me', '.ssh')
mkdirSync(ssh, { recursive: true })
const home = join(root, 'Users', 'me')
const netrc = join(home, '.netrc')
const project = '/private/tmp/w"e\\ird/proj'
const stHome = `${home}/.stellarator`
const cache = `${stHome}/cache/0123456789abcdef`
const writableFile = `${stHome}/sessions/s1/shell/job-1.cwd`
const output = `${stHome}/sessions/s1/shell/job-1.log`
const base = {
  project,
  stellaratorHome: stHome,
  writableFile,
  output,
  tmpdir: '/private/var/folders/xy/T',
  hidden: [ssh, netrc],
  gits: [`${project}/.git`, `${project}/lib/sub/.git`, `${project}/bare.git`],
  cache,
  proxyPort: 49152,
}
const profile = seatbeltProfile(base)
const DATA = '/System/Volumes/Data'

describe('seatbeltProfile: its text', () => {
  it('escapes every literal: each path reads back exactly, whatever it holds', () => {
    // The parser refuses any escape but \\ and \", so a quote or backslash left raw fails here.
    const paths = rules(profile).flatMap((r) => r.filters.map((f) => f.arg))
    expect(paths).toContain(project)
    expect(paths).toContain('/private/var/folders/xy/T')
    expect(paths).toContain(writableFile)
    expect(profile).not.toMatch(/undefined|NaN/)
    const { tmpdir: _, ...noTmp } = base
    expect(seatbeltProfile(noTmp)).not.toMatch(/undefined|folders\/xy/)
    // A path with a newline, a paren and quotes still parses as one string.
    const odd = seatbeltProfile({ ...base, project: '/private/tmp/a)\n("b"\\' })
    expect(rules(odd).flatMap((r) => r.filters.map((f) => f.arg))).toContain(
      '/private/tmp/a)\n("b"\\',
    )
  })

  it('allows exactly these, in this order (every allow rule, whole)', () => {
    const allows = rules(profile)
      .filter((r) => r.action === 'allow')
      .map((r) =>
        `${r.ops.join(' ')} ${r.filters.map((f) => `${f.kind}=${f.arg}`).join(' ')}`.trim(),
      )
    expect(allows).toEqual([
      'process-exec',
      'process-fork',
      'signal target=same-sandbox',
      'process-info* target=same-sandbox',
      'file-read*',
      `file-read-metadata literal=${output}`,
      `file-write* subpath=${project} subpath=/private/tmp subpath=/private/var/folders/xy/T literal=/dev/null literal=/dev/tty subpath=/dev/fd`,
      `file-read* file-write* subpath=${cache}`,
      `file-write-data literal=${writableFile}`,
      'sysctl-read',
      'ipc-posix-sem',
      'ipc-posix-shm-read-data ipc-posix-name=apple.shm.notification_center',
      'file-ioctl subpath=/dev',
      'mach-lookup global-name=com.apple.system.opendirectoryd.libinfo global-name=com.apple.system.notification_center global-name=com.apple.system.logger global-name=com.apple.logd global-name=com.apple.trustd.agent global-name=com.apple.bsd.dirhelper global-name=com.apple.cfprefsd.daemon global-name=com.apple.cfprefsd.agent global-name=com.apple.diagnosticd',
      'user-preference-read',
      'network-outbound remote=ip localhost:49152',
      'network-inbound local=ip localhost:*',
      'network-bind local=ip localhost:*',
    ])
  })

  it('stays small with 200 git places and the whole macOS hidden list: one regex per folder, short strings', () => {
    const saved = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    let names: string[]
    // A machine's own $XDG_CONFIG_HOME (a CI runner sets one) adds its folders to the list.
    vi.stubEnv('XDG_CONFIG_HOME', undefined)
    try {
      names = hiddenNames('/Users/somebody', '/Users/somebody/.stellarator')
    } finally {
      Object.defineProperty(process, 'platform', saved)
      vi.unstubAllEnvs()
    }
    const gits = Array.from({ length: 200 }, (_, i) => `${project}/packages/package-${i}/.git`)
    const big = seatbeltProfile({
      ...base,
      stellaratorHome: '/Users/somebody/.stellarator',
      cache: '/Users/somebody/.stellarator/cache/0123456789abcdef',
      writableFile: '/Users/somebody/.stellarator/sessions/s1/shell/job-1.cwd',
      // Made-up paths only: every folder above a place adds a regex, and how deep this machine's temporary
      // folder lies (seven folders on macOS) is not what is counted here.
      hidden: names,
      gits,
    })
    expect(Buffer.byteLength(big)).toBeLessThan(64 * 1024)
    // Old TinyScheme may cap a string at 256 bytes: every literal, escapes and quotes included, is shorter.
    expect(Math.max(...literalSizes(big))).toBeLessThan(256)
    expect((big.match(/\(regex /g) ?? []).length).toBeLessThan(60)
    // And it still means the same.
    // (Not there here, so matched as a file: the folder itself.)
    const kelvin = '/Users/somebody/Library/\u212aeychains'
    expect(allowed(big, 'file-read-data', kelvin)).toBe(false)
    expect(allowed(big, 'file-write-data', `${project}/packages/package-199/.git/config`)).toBe(
      false,
    )
    expect(allowed(big, 'file-write-data', `${project}/packages/PACKAGE-7/.GIT/config`)).toBe(false)
    expect(allowed(big, 'file-write-unlink', `${project}/packages/package-42`)).toBe(false)
    expect(allowed(big, 'file-write-data', `${project}/packages/package-42/src/a.ts`)).toBe(true)
    expect(allowed(big, 'file-read-data', '/Users/somebody/.CONFIG/gh')).toBe(false)
    expect(allowed(big, 'file-read-data', '/Users/somebody/.configs')).toBe(true)
  })

  it('refuses a proxy port that is not a port', () => {
    for (const proxyPort of [0, 65536, 1.5, Number.NaN])
      expect(() => seatbeltProfile({ ...base, proxyPort })).toThrow(/port/)
  })
})

describe('seatbeltProfile: what a command may do (MAC-1, MAC-2, MAC-3, MAC-8, MAC-9, caches)', () => {
  const read = (p: string) => allowed(profile, 'file-read-data', p)
  const write = (p: string) => allowed(profile, 'file-write-data', p)
  const create = (p: string) => allowed(profile, 'file-write-create', p)
  const unlink = (p: string) => allowed(profile, 'file-write-unlink', p)

  it('lets a command ask what its output file is (fstat) and read none of it: cat and Node ask that of their stdout', () => {
    const sessions = `${stHome}/sessions`
    mkdirSync(sessions, { recursive: true })
    const hidden = [...base.hidden, sessions]
    const held = seatbeltProfile({ ...base, hidden })
    expect(allowed(held, 'file-read-metadata', output)).toBe(true)
    expect(allowed(held, 'file-read-data', output)).toBe(false)
    expect(allowed(held, 'file-read-metadata', `${sessions}/s1/shell/job-0.log`)).toBe(false)
    const { output: _, ...without } = base
    expect(allowed(seatbeltProfile({ ...without, hidden }), 'file-read-metadata', output)).toBe(
      false,
    )
  })

  it('writes the project, /tmp and the temporary directory, but no .git and nothing in the Stellarator folder', () => {
    expect(write(`${project}/src/a.ts`)).toBe(true)
    expect(write('/private/tmp/x')).toBe(true)
    expect(write('/private/var/folders/xy/T/x')).toBe(true)
    for (const git of base.gits) {
      expect(write(`${git}/config`)).toBe(false)
      expect(create(`${git}/hooks/pre-commit`)).toBe(false)
    }
    expect(write(`${stHome}/permissions.json`)).toBe(false)
    expect(write(`${home}/.zshrc`)).toBe(false)
  })

  it('cannot move the project, a folder above it, or a folder holding a nested .git away and back (MAC-1)', () => {
    // A rename is checked as file-write-unlink on its source: `mv "$PWD" /tmp/x`, `mv /tmp/w*` and the like.
    expect(unlink(project)).toBe(false)
    expect(unlink('/private/tmp/w"e\\ird')).toBe(false)
    expect(unlink('/private/tmp')).toBe(false)
    expect(unlink(`${project}/lib`)).toBe(false)
    expect(unlink(`${project}/lib/sub`)).toBe(false)
    expect(unlink(`${project}/lib/sub/.git`)).toBe(false)
    expect(unlink(`${project}/.git`)).toBe(false)
    // The Stellarator folder (STELLARATOR_HOME may be under /tmp) and the folders above it, the cache too.
    expect(unlink(stHome)).toBe(false)
    expect(unlink(home)).toBe(false)
    expect(unlink(cache)).toBe(false)
    // A folder above a hidden place.
    expect(unlink(join(root, 'Users'))).toBe(false)
    // What lies in them still moves.
    expect(unlink(`${project}/src`)).toBe(true)
    expect(unlink(`${project}/lib/other`)).toBe(true)
    expect(unlink('/private/tmp/scratch')).toBe(true)
    expect(unlink(`${cache}/npm`)).toBe(true)
  })

  it('the writable file is only written, never removed, replaced or linked over', () => {
    expect(write(writableFile)).toBe(true)
    expect(unlink(writableFile)).toBe(false)
    expect(create(writableFile)).toBe(false)
  })

  it("reads and writes this project's cache only, no other project's (SHARED-CACHE on macOS)", () => {
    expect(write(`${cache}/npm/x`)).toBe(true)
    expect(read(`${cache}/npm/x`)).toBe(true)
    expect(read(`${stHome}/cache/fedcba9876543210/npm/x`)).toBe(false)
    expect(write(`${stHome}/cache/fedcba9876543210/npm/x`)).toBe(false)
    expect(write(`${stHome}/cache/x`)).toBe(false)
  })

  it('hides the hidden places in any letter case and through /System/Volumes/Data', () => {
    for (const p of [
      `${ssh}/id_ed25519`,
      ssh,
      netrc,
      `${ssh.toUpperCase()}/ID_ED25519`,
      `${home}/.SSH/id_ed25519`,
      `${home}/.NetRC`,
      `${DATA}${ssh}/id_ed25519`,
      `${DATA}${home}/.Ssh/x`,
    ]) {
      expect(read(p), p).toBe(false)
      expect(write(p), p).toBe(false)
    }
    // The two non-ASCII letters APFS folds to ASCII: long s (U+017F) and the Kelvin sign (U+212A).
    for (const p of [`${home}/.\u017fsh/id_ed25519`, `${home}/.\u017f\u017fH`])
      expect(read(p), p).toBe(false)
    // Not a prefix match: .sshd and .netrc2 are not hidden.
    expect(read(`${home}/.sshd`)).toBe(true)
    expect(read(`${home}/.netrc2`)).toBe(true)
  })

  it('folds case and the data volume for every write it refuses too (.GIT, the Stellarator folder)', () => {
    expect(write(`${project}/.GIT/config`)).toBe(false)
    expect(write(`${project}/LIB/Sub/.Git/hooks/x`)).toBe(false)
    expect(write(`${DATA}${project}/.git/config`)).toBe(false)
    expect(write(`${stHome.replace('.stellarator', '.STELLARATOR')}/permissions.json`)).toBe(false)
    expect(unlink(project.toUpperCase())).toBe(false)
    expect(unlink(`${DATA}${project}`)).toBe(false)
  })

  it("reads no other process's arguments or environment, by any sysctl spelling (MAC-2)", () => {
    expect(allowed(profile, 'sysctl-read', 'kern.ostype')).toBe(true)
    for (const name of ['kern.procargs', 'kern.procargs2', 'kern.procargs2.123', 'kern.procargs.1'])
      expect(allowed(profile, 'sysctl-read', name), name).toBe(false)
  })

  it("reaches only the proxy's port on the loopback (MAC-3, NET-3)", () => {
    expect(netAllowed(profile, 'network-outbound', 'remote', 'localhost:49152')).toBe(true)
    for (const port of [22, 3000, 5432, 8888, 9222, 9229, 2375])
      expect(netAllowed(profile, 'network-outbound', 'remote', `localhost:${port}`)).toBe(false)
    expect(profile).not.toMatch(/remote ip "localhost:\*"/)
    expect(netAllowed(profile, 'network-outbound', 'remote', '*:443')).toBe(false)
    // A dev server may still listen; the proxy reaches it on a card.
    expect(netAllowed(profile, 'network-bind', 'local', 'localhost:3000')).toBe(true)
  })

  it("no named POSIX shared memory but the notification center's, read only; semaphores yes (MAC-9, MAC-8)", () => {
    expect(allowed(profile, 'ipc-posix-shm-read-data', 'apple.shm.notification_center')).toBe(true)
    expect(allowed(profile, 'ipc-posix-shm-write-data', 'apple.shm.notification_center')).toBe(
      false,
    )
    expect(allowed(profile, 'ipc-posix-shm-read-data', '/psm_x')).toBe(false)
    expect(allowed(profile, 'ipc-posix-shm-write-data', '/psm_x')).toBe(false)
    expect(allowed(profile, 'ipc-posix-sem', '/mp-x')).toBe(true)
  })

  it("never opens another terminal: no /dev/ttys*, no new pseudo-terminal (the person's keystrokes)", () => {
    expect(read('/dev/ttys003')).toBe(false)
    expect(write('/dev/ttys003')).toBe(false)
    expect(allowed(profile, 'pseudo-tty')).toBe(false)
    expect(read('/dev/null')).toBe(true)
    expect(write('/dev/null')).toBe(true)
    expect(read('/dev/urandom')).toBe(true)
  })

  it('asks none of the keychain daemons', () => {
    for (const name of [
      'com.apple.securityd',
      'com.apple.SecurityServer',
      'com.apple.security.agent',
    ])
      expect(allowed(profile, 'mach-lookup', name)).toBe(false)
    expect(allowed(profile, 'mach-lookup', 'com.apple.system.opendirectoryd.libinfo')).toBe(true)
  })
})

describe("seatbeltEnv: the command's environment on macOS", () => {
  it('sends localhost through the proxy too: no NO_PROXY (only the proxy port is reachable)', () => {
    const env = seatbeltEnv({ PATH: '/usr/bin', NO_PROXY: '*', no_proxy: '*' }, 49152, 'tok', cache)
    expect(env.NO_PROXY).toBeUndefined()
    expect(env.no_proxy).toBeUndefined()
    expect(env.HTTPS_PROXY).toBe('http://stellarator:tok@127.0.0.1:49152')
    expect(env.XDG_CACHE_HOME).toBe(cache)
    // bun's and pnpm's caches in the project's cache too (MAC-8): the home folder is not writable.
    expect(env.BUN_INSTALL_CACHE_DIR).toBe(join(cache, 'bun'))
    expect(env.npm_config_store_dir).toBe(join(cache, 'pnpm-store'))
    expect(env.CLANG_MODULE_CACHE_PATH).toBe(join(cache, 'clang'))
  })
})

describe('the macOS hidden list (MAC-5)', () => {
  const saved = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
  afterEach(() => Object.defineProperty(process, 'platform', saved))
  it("holds every Chromium and Google browser, Safari's container and the HTTP storages", () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    const names = hiddenNames('/Users/me', '/Users/me/.stellarator')
    for (const name of [
      'Library/Keychains',
      'Library/Cookies',
      'Library/HTTPStorages',
      'Library/Safari',
      'Library/Containers/com.apple.Safari',
      'Library/Application Support/Google',
      'Library/Application Support/Chromium',
      'Library/Application Support/Firefox',
      'Library/Application Support/BraveSoftware',
      'Library/Application Support/Microsoft Edge',
      'Library/Application Support/Arc',
      'Library/Application Support/Vivaldi',
      'Library/Application Support/com.operasoftware.Opera',
    ])
      expect(names).toContain(`/Users/me/${name}`)
  })
})

describe('git places (all systems)', () => {
  it('are at most 200: more makes the walk refuse, saying why', () => {
    const p = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-gits-')))
    try {
      for (let i = 0; i < 200; i++) mkdirSync(join(p, `r${i}`, '.git'), { recursive: true })
      expect(gitPlaces(p)).toHaveLength(200)
      mkdirSync(join(p, 'r200', '.git'), { recursive: true })
      expect(() => gitPlaces(p)).toThrow('the project holds more than 200 git repositories')
    } finally {
      rmSync(p, { recursive: true, force: true })
    }
  })

  const required = process.env.STELLARATOR_REQUIRE_SANDBOX === '1'
  it.runIf(required)(
    'more than 200 make the folder wide, not the sandbox unavailable (STELLARATOR_REQUIRE_SANDBOX=1)',
    async () => {
      const p = realpathSync(mkdtempSync(join('/var/tmp', 'stellarator-gits-')))
      const st = join(p, '.st')
      const runDir = join(st, 'run')
      mkdirSync(runDir, { recursive: true, mode: 0o700 })
      const project = join(p, 'project')
      const socketPath = join(runDir, 'x.sock')
      const server = createServer((c) => c.destroy())
      await new Promise<void>((resolve) => server.listen(socketPath, resolve))
      try {
        for (let i = 0; i <= 200; i++)
          mkdirSync(join(project, `r${i}`, '.git'), { recursive: true })
        const opened = await openSandbox({
          project,
          stellaratorHome: st,
          runDir,
          proxy: process.platform === 'darwin' ? { port: 1 } : { socketPath },
          proxyToken: 't',
        })
        if (!('unavailable' in opened)) await opened.close()
        expect('unavailable' in opened ? opened.unavailable : opened.wide).toBe('repos')
      } finally {
        server.close()
        rmSync(p, { recursive: true, force: true })
      }
    },
  )
})

describe('profile files', () => {
  it("removes other runs' profiles older than a minute from the run folder, and nothing else", () => {
    const run = mkdtempSync(join(tmpdir(), 'stellarator-profiles-'))
    try {
      const old = (Date.now() - 120_000) / 1000
      for (const name of [
        'profile-0123456789abcdef.sb',
        'profile-fedcba9876543210.sb',
        'a.sock',
        'x.sb',
      ])
        writeFileSync(join(run, name), '')
      for (const name of ['profile-0123456789abcdef.sb', 'a.sock', 'x.sb'])
        utimesSync(join(run, name), old, old)
      dropStaleProfiles(run)
      expect(readdirSync(run).sort()).toEqual(['a.sock', 'profile-fedcba9876543210.sb', 'x.sb'])
    } finally {
      rmSync(run, { recursive: true, force: true })
    }
  })
})

describe('seatbeltProfile: the person’s files', () => {
  const file = `${project}/src/deep/a.py`
  const held = seatbeltProfile({ ...base, protect: [file, `${project}/no"tes.txt`] })

  it('refuses every write to a protected file, in any letter case, and leaves its neighbours writable', () => {
    for (const path of [
      file,
      `${project}/SRC/deep/A.PY`,
      `${DATA}${file}`,
      `${project}/no"tes.txt`,
    ]) {
      expect(allowed(held, 'file-write-data', path)).toBe(false)
      expect(allowed(held, 'file-write-unlink', path)).toBe(false)
    }
    expect(allowed(held, 'file-write-data', `${project}/src/deep/b.py`)).toBe(true)
    expect(allowed(held, 'file-write-unlink', `${project}/src/deep/b.py`)).toBe(true)
    expect(allowed(held, 'file-write-data', `${file}.bak`)).toBe(true)
    expect(allowed(profile, 'file-write-data', file)).toBe(true)
  })

  it('keeps each folder above a protected file from being moved or removed', () => {
    for (const dir of [`${project}/src/deep`, `${project}/src`]) {
      expect(allowed(held, 'file-write-unlink', dir)).toBe(false)
      expect(allowed(profile, 'file-write-unlink', dir)).toBe(true)
    }
    expect(allowed(held, 'file-write-unlink', `${project}/other`)).toBe(true)
  })
})

describe('seatbeltProfile: read-only (plan mode)', () => {
  const plan = seatbeltProfile({ ...base, readOnly: true })

  it('writes nothing in the project, in any letter case, though it lies under /private/tmp; the writable file, the cache and /tmp still', () => {
    for (const path of [
      `${project}/src/a.ts`,
      `${project.toUpperCase()}/x`,
      `${DATA}${project}/x`,
    ]) {
      expect(allowed(plan, 'file-write-data', path)).toBe(false)
      expect(allowed(plan, 'file-write-create', path)).toBe(false)
      expect(allowed(plan, 'file-write-unlink', path)).toBe(false)
    }
    expect(allowed(plan, 'file-write-data', writableFile)).toBe(true)
    expect(allowed(plan, 'file-write-data', `${cache}/npm/x`)).toBe(true)
    expect(allowed(plan, 'file-write-data', '/private/tmp/scratch')).toBe(true)
    expect(allowed(plan, 'file-read-data', `${project}/src/a.ts`)).toBe(true)
    expect(allowed(profile, 'file-write-data', `${project}/src/a.ts`)).toBe(true)
  })
})

describe('seatbeltProfile: a wide folder under /private/tmp', () => {
  const project = '/private/tmp/wide'
  const added = `${project}/b`
  const profile = seatbeltProfile({ ...base, project, wide: true, folders: [added] })

  it('is read-only to commands, though /private/tmp is writable; a folder added in it is not', () => {
    for (const op of ['file-write-data', 'file-write-create', 'file-write-unlink'])
      expect(allowed(profile, op, `${project}/aws/credentials`)).toBe(false)
    // In any letter case, as the disk folds it.
    expect(allowed(profile, 'file-write-data', '/private/tmp/WIDE/x')).toBe(false)
    expect(allowed(profile, 'file-write-data', '/private/tmp/scratch')).toBe(true)
    expect(allowed(profile, 'file-write-data', `${added}/src/a.ts`)).toBe(true)
    expect(allowed(profile, 'file-write-data', `${cache}/npm/x`)).toBe(true)
    expect(allowed(profile, 'file-write-data', writableFile)).toBe(true)
  })
})

describe('seatbeltProfile: a wide folder and added folders', () => {
  const added = `${root}/code/b`
  const target = `${home}/dotfiles/aws/credentials`
  const wide = {
    ...base,
    project: home,
    wide: true,
    folders: [added],
    hidden: [ssh, netrc, target],
    gits: [`${added}/sub/.git`],
  }
  const profile = seatbeltProfile(wide)

  it('a wide project is absent from the allow rule, and a credential link’s target in it stays unreadable', () => {
    for (const path of [`${home}/notes.txt`, `${home}/.kube`, `${DATA}${home}/x`]) {
      expect(allowed(profile, 'file-write-data', path)).toBe(false)
      expect(allowed(profile, 'file-write-create', path)).toBe(false)
    }
    expect(allowed(profile, 'file-read-data', `${home}/notes.txt`)).toBe(true)
    expect(allowed(profile, 'file-read-data', target)).toBe(false)
    expect(allowed(profile, 'file-read-data', target.toUpperCase())).toBe(false)
    // The temporary folders, the cache and the writable file still.
    expect(allowed(profile, 'file-write-data', '/private/tmp/scratch')).toBe(true)
    expect(allowed(profile, 'file-write-data', `${cache}/npm/x`)).toBe(true)
    expect(allowed(profile, 'file-write-data', writableFile)).toBe(true)
  })

  it('an added folder is in the allow rule, its .git in the deny rule; plan mode makes it read-only', () => {
    expect(allowed(profile, 'file-write-data', `${added}/src/a.ts`)).toBe(true)
    for (const path of [
      `${added}/.git/hooks/pre-commit`,
      `${added}/.GIT/config`,
      `${added}/sub/.git/config`,
    ])
      expect(allowed(profile, 'file-write-data', path)).toBe(false)
    expect(allowed(profile, 'file-write-unlink', added)).toBe(false)
    const plan = seatbeltProfile({ ...wide, readOnly: true })
    expect(allowed(plan, 'file-write-data', `${added}/src/a.ts`)).toBe(false)
    expect(allowed(plan, 'file-write-data', '/private/tmp/scratch')).toBe(true)
  })
})
