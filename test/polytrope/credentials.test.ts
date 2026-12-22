import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  authFolder,
  type Credential,
  credentialStore,
  SecretUnreadable,
  secretSlot,
  secretsOf,
  spawnRunner,
} from '../../src/polytrope/credentials'
import { redactor } from '../../src/safety/redact'

const S = 'http://127.0.0.1:9'
const TOKEN = 'plt_SECRET-token-value'
const cred: Credential = { token: TOKEN, deviceId: 'dev1', deviceName: 'my laptop' }
const b64 = (c: unknown) => Buffer.from(JSON.stringify(c)).toString('base64')

const homes: string[] = []
const tmpHome = () => {
  const h = join(mkdtempSync(join(tmpdir(), 'stl-cred-')), 'home')
  homes.push(h)
  return h
}
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(join(h, '..'), { recursive: true, force: true })
})

type Call = { cmd: string; args: string[]; stdin?: string }
const fake = (answer: (c: Call) => { code: number; stdout: string }) => {
  const calls: Call[] = []
  return {
    calls,
    run: async (cmd: string, args: string[], stdin?: string) => {
      const c = { cmd, args, stdin }
      calls.push(c)
      return answer(c)
    },
  }
}
/** A keychain that remembers what was written and answers lookups with it. */
const memory = () => {
  let held = ''
  return fake((c) => {
    if (c.args[0] === 'store') held = c.stdin ?? ''
    else if (c.args[0] === '-i') held = /-w "([^"]*)"/.exec(c.stdin ?? '')?.[1] ?? ''
    else if (c.args[0] === 'lookup' || c.args[0] === 'find-generic-password')
      return { code: 0, stdout: held }
    else if (c.args[0] === 'search') return { code: 0, stdout: held ? '[/1]\nlabel = x\n' : '' }
    return { code: 0, stdout: '' }
  })
}
/** A Linux machine with secret-tool in /usr/bin only. */
const usrBin = (p: string) => p === '/usr/bin/secret-tool'
const mode = (p: string) => statSync(p).mode & 0o777
/** A pid no process has: above the kernel's largest. */
const DEAD = 999_999_999
/** `secret-tool search` with nothing found: exit 0, no output. */
const searchNone = (c: Call) => (c.args[0] === 'search' ? { code: 0, stdout: '' } : undefined)

describe('file store', () => {
  const off = { STELLARATOR_KEYCHAIN: 'off' }
  it('writes 0600 in a 0700 home, round-trips, and keeps other servers', async () => {
    const home = tmpHome()
    const s = credentialStore({ home, env: off })
    expect(await s.save(S, cred)).toBe('file')
    expect(s.file()).toBe(join(home, 'auth', 'credentials.json'))
    expect(mode(join(home, 'auth', 'credentials.json'))).toBe(0o600)
    expect(mode(join(home, 'auth'))).toBe(0o700)
    expect(mode(home)).toBe(0o700)
    expect(await s.load(S)).toEqual(cred)
    expect(await s.load('http://other')).toBeNull()
    const o = { ...cred, deviceId: 'dev2' }
    await s.save('http://other', o)
    await s.remove(S)
    expect(await s.load(S)).toBeNull()
    expect(await s.load('http://other')).toEqual(o)
  })
  it('returns null for a damaged file', async () => {
    const home = tmpHome()
    const s = credentialStore({ home, env: off })
    await s.save(S, cred)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(home, 'auth', 'credentials.json'), '{nope')
    expect(await s.load(S)).toBeNull()
  })
})

describe('what a plain read of the keychain prints', () => {
  it('names the token as it is, so the redaction of its value hides it in every form', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const f = memory()
      const s = credentialStore({
        home: tmpHome(),
        platform,
        exists: usrBin,
        run: f.run,
        env: {},
      })
      expect(await s.save(S, cred)).toBe('keychain')
      // `security find-generic-password ... -w` or `secret-tool lookup ...`, as an outside command runs it.
      const lookup = platform === 'darwin' ? 'find-generic-password' : 'lookup'
      const printed = (await f.run('x', [lookup])).stdout
      const shown = redactor({ values: [TOKEN], patterns: true })(printed)
      expect(shown).not.toContain(TOKEN)
      for (const word of shown.split(/[^A-Za-z0-9+/=_-]+/)) {
        expect(Buffer.from(word, 'base64').toString('latin1')).not.toContain(TOKEN)
      }
      expect(await s.load(S)).toEqual(cred)
    }
  })
  it('an entry an earlier version kept still loads', async () => {
    const f = fake(() => ({ code: 0, stdout: `${b64(cred)}\n` }))
    const s = credentialStore({ home: tmpHome(), platform: 'darwin', run: f.run, env: {} })
    expect(await s.load(S)).toEqual(cred)
  })
  it('the value of an entry an earlier version kept is redacted too: it holds the token in base64', async () => {
    const f = fake(() => ({ code: 0, stdout: `${b64(cred)}\n` }))
    const s = credentialStore({ home: tmpHome(), platform: 'darwin', run: f.run, env: {} })
    const loaded = await s.load(S)
    expect(secretsOf(loaded as NonNullable<typeof loaded>)).toEqual([TOKEN, b64(cred)])
    expect(JSON.stringify(loaded)).not.toContain(b64(cred))
  })
  it('the value of an entry kept now needs only the token redacted', async () => {
    const f = memory()
    const s = credentialStore({ home: tmpHome(), platform: 'darwin', run: f.run, env: {} })
    await s.save(S, cred)
    expect(secretsOf((await s.load(S)) as NonNullable<Awaited<ReturnType<typeof s.load>>>)).toEqual(
      [TOKEN],
    )
  })
  it('a token with a space or a quote is not put in the keychain', async () => {
    for (const token of ['plt_a b', 'plt_a"b', 'plt_a\\b']) {
      const f = memory()
      const s = credentialStore({ home: tmpHome(), platform: 'darwin', run: f.run, env: {} })
      expect(await s.save(S, { ...cred, token })).toBe('file')
      expect(f.calls.filter((c) => c.args[0] === '-i')).toHaveLength(0)
    }
  })
})

describe('macOS keychain', () => {
  it('saves through stdin only and loads from stdout', async () => {
    const f = memory()
    const home = tmpHome()
    const s = credentialStore({ home, platform: 'darwin', run: f.run, env: {} })
    expect(await s.save(S, cred)).toBe('keychain')
    expect(f.calls.filter((c) => c.args[0] === '-i')).toHaveLength(1)
    expect(f.calls[0].cmd).toBe('/usr/bin/security')
    expect(f.calls[0].args).toEqual(['-i'])
    expect(f.calls[0].stdin).toContain(`-w "${TOKEN} `)
    expect(f.calls[0].stdin).toContain(`-a "polytrope:${S}"`)
    for (const c of f.calls) expect(JSON.stringify(c.args)).not.toContain(TOKEN)
    for (const c of f.calls) expect(JSON.stringify(c.args)).not.toContain(b64(cred))
    expect(await s.load(S)).toEqual(cred)
    const last = f.calls.at(-1)
    expect(last?.args).toEqual([
      'find-generic-password',
      '-s',
      'stellarator',
      '-a',
      `polytrope:${S}`,
      '-w',
    ])
    for (const c of f.calls) expect(JSON.stringify(c.args)).not.toContain(TOKEN)
    for (const c of f.calls) expect(JSON.stringify(c.args)).not.toContain(b64(cred))
  })
  it('a write that exits 0 but cannot be read back falls back to the file and keeps it', async () => {
    const f = fake(() => ({ code: 0, stdout: '' }))
    const home = tmpHome()
    const s = credentialStore({ home, platform: 'darwin', run: f.run, env: {} })
    expect(await s.save(S, cred)).toBe('file')
    expect(f.calls.filter((c) => c.args[0] === '-i')).toHaveLength(1)
    const file = credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } })
    expect(await file.load(S)).toEqual(cred)
  })
  it('remove clears the keychain entry', async () => {
    const f = fake(() => ({ code: 0, stdout: '' }))
    await credentialStore({ home: tmpHome(), platform: 'darwin', run: f.run, env: {} }).remove(S)
    expect(f.calls[0].args.slice(0, 5)).toEqual([
      'delete-generic-password',
      '-s',
      'stellarator',
      '-a',
      `polytrope:${S}`,
    ])
  })
})

describe('Linux keychain', () => {
  it('stores the value on stdin, not argv', async () => {
    const f = memory()
    const s = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      exists: usrBin,
      run: f.run,
      env: {},
    })
    expect(await s.save(S, cred)).toBe('keychain')
    expect(f.calls[0].cmd).toBe('/usr/bin/secret-tool')
    expect(f.calls[0].args.slice(0, 1)).toEqual(['store'])
    expect(f.calls[0].args).toContain(`polytrope:${S}`)
    expect(f.calls[0].stdin).toBe(
      `${TOKEN} ${b64({ deviceId: cred.deviceId, deviceName: cred.deviceName })}`,
    )
    expect(JSON.stringify(f.calls[0].args)).not.toContain(TOKEN)
    expect(JSON.stringify(f.calls[0].args)).not.toContain(b64(cred))
  })
  it('finds secret-tool in /usr/bin, then /bin, never through PATH', async () => {
    const f = memory()
    const s = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      exists: (p) => p === '/bin/secret-tool',
      run: f.run,
      env: { PATH: '/home/ada/.local/bin' },
    })
    expect(await s.save(S, cred)).toBe('keychain')
    expect(f.calls.map((c) => c.cmd)).toEqual(['/bin/secret-tool', '/bin/secret-tool'])
    const none = fake(() => ({ code: 0, stdout: '' }))
    const n = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      exists: () => false,
      run: none.run,
      env: {},
    })
    expect(await n.save(S, cred)).toBe('file')
    await n.load(S)
    await n.remove(S)
    expect(none.calls).toHaveLength(0)
  })
  it('falls back to the file when the keychain fails', async () => {
    const f = fake((c) => searchNone(c) ?? { code: 1, stdout: '' })
    const home = tmpHome()
    const s = credentialStore({ home, platform: 'linux', exists: usrBin, run: f.run, env: {} })
    expect(await s.save(S, cred)).toBe('file')
    expect(await s.load(S)).toEqual(cred)
  })
  it('a timed-out or missing keychain also falls back; only a timed-out one may keep an older entry', async () => {
    for (const [code, where] of [
      [127, 'file'],
      [124, 'file and keychain'],
    ] as const) {
      const f = fake(() => ({ code, stdout: '' }))
      const s = credentialStore({
        home: tmpHome(),
        platform: 'linux',
        exists: usrBin,
        run: f.run,
        env: {},
      })
      expect(await s.save(S, cred)).toBe(where)
    }
  })
  it('a keychain save removes the file entry for that server only', async () => {
    const home = tmpHome()
    const file = credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } })
    await file.save(S, cred)
    await file.save('http://other', cred)
    const f = memory()
    await credentialStore({ home, platform: 'linux', exists: usrBin, run: f.run, env: {} }).save(
      S,
      cred,
    )
    expect(await file.load(S)).toBeNull()
    expect(await file.load('http://other')).toEqual(cred)
  })
  it('a corrupt keychain value loads as null without throwing', async () => {
    for (const v of [
      '%%%not-base64',
      b64('x'),
      b64({ token: 1 }),
      Buffer.from('{bad').toString('base64'),
    ]) {
      const f = fake(() => ({ code: 0, stdout: v }))
      const s = credentialStore({
        home: tmpHome(),
        platform: 'linux',
        exists: usrBin,
        run: f.run,
        env: {},
      })
      expect(await s.load(S)).toBeNull()
    }
  })
  it('STELLARATOR_KEYCHAIN=off never calls the runner', async () => {
    const f = fake(() => ({ code: 0, stdout: '' }))
    const s = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      run: f.run,
      env: { STELLARATOR_KEYCHAIN: 'off' },
    })
    await s.save(S, cred)
    await s.load(S)
    await s.remove(S)
    expect(f.calls).toHaveLength(0)
  })
})

describe('a keychain that keeps an older entry', () => {
  it('load returns the newer file credential, and the keychain entry is cleared best-effort', async () => {
    const old = { ...cred, token: 'plt_old' }
    const f = fake((c) =>
      c.args[0] === 'lookup' ? { code: 0, stdout: b64(old) } : { code: 0, stdout: '' },
    )
    const s = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      exists: usrBin,
      run: f.run,
      env: {},
    })
    expect(await s.save(S, cred)).toBe('file')
    expect(f.calls.some((c) => c.args[0] === 'clear')).toBe(true)
    expect(await s.load(S)).toEqual(cred)
  })
})

describe('a failed file write', () => {
  it('leaves no temp file behind and rethrows', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'auth', 'credentials.json'), { recursive: true })
    const s = credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } })
    await expect(s.save(S, cred)).rejects.toThrow()
    expect(readdirSync(home)).toEqual(['auth'])
    expect(readdirSync(join(home, 'auth'))).toEqual(['credentials.json'])
  })
  it('keeps the file and its temporary copy inside auth/, never directly in home', async () => {
    const home = tmpHome()
    const s = credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } })
    await s.save(S, cred)
    await s.save('http://other', cred)
    await s.remove(S)
    await s.load('http://other')
    // Nothing is ever written or renamed outside auth/: home holds only the folder.
    expect(readdirSync(home)).toEqual(['auth'])
    expect(mode(join(home, 'auth'))).toBe(0o700)
    expect(readdirSync(join(home, 'auth'))).toEqual(['credentials.json'])
  })
  it('remove and clearStrays delete a temporary copy a crash left (its process gone, or old); a read leaves it', async () => {
    const home = tmpHome()
    const s = credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } })
    await s.save(S, cred)
    const dead = join(home, 'auth', `credentials.json.${DEAD}.tmp`)
    writeFileSync(dead, TOKEN)
    writeFileSync(join(home, 'auth', 'other.txt'), 'keep')
    await s.load(S)
    await s.found(S)
    expect(existsSync(dead)).toBe(true)
    expect(s.clearStrays()).toEqual([])
    expect(readdirSync(join(home, 'auth')).sort()).toEqual(['credentials.json', 'other.txt'])
    // A copy whose writer still runs is its write in progress, until it is old.
    const live = join(home, 'auth', `credentials.json.${process.ppid}.tmp`)
    writeFileSync(live, TOKEN)
    await s.remove('http://other')
    expect(existsSync(live)).toBe(true)
    utimesSync(live, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    await s.remove('http://other')
    expect(existsSync(live)).toBe(false)
  })
  it('clears the old name of a temporary copy, directly in home, in remove only', async () => {
    const home = tmpHome()
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, `credentials.json.${DEAD}.tmp`), TOKEN)
    const s = credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } })
    await s.load(S)
    expect(readdirSync(home)).toEqual([`credentials.json.${DEAD}.tmp`])
    await s.remove(S)
    expect(readdirSync(home)).toEqual([])
  })
  it('a read changes nothing on disk, not even a missing home', async () => {
    const home = tmpHome()
    const s = credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } })
    expect(await s.load(S)).toBeNull()
    expect(await s.found(S)).toEqual({ credentials: [], unreadable: false })
    expect(existsSync(home)).toBe(false)
  })
})

describe('default runner', () => {
  it('writes stdin, closes it and collects stdout', async () => {
    expect(await spawnRunner()('cat', [], 'hello')).toEqual({
      code: 0,
      stdout: 'hello',
      stderr: '',
    })
  })
  it('collects stderr apart from stdout', async () => {
    expect(await spawnRunner()('sh', ['-c', 'echo oops >&2; exit 1'])).toEqual({
      code: 1,
      stdout: '',
      stderr: 'oops\n',
    })
  })
  it('gives the keychain program no secret from the environment', async () => {
    const saved = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-ant-never-to-the-keychain-program'
    try {
      expect(
        (await spawnRunner()('sh', ['-c', 'echo "$' + '{ANTHROPIC_API_KEY:-none}"'])).stdout,
      ).toBe('none\n')
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = saved
    }
  })
  it('answers 127 for a missing binary', async () => {
    expect((await spawnRunner()('stellarator-no-such-binary', [])).code).toBe(127)
  })
  it('kills a command that hangs and answers 124', async () => {
    const t = Date.now()
    expect((await spawnRunner(150)('sleep', ['30'])).code).toBe(124)
    expect(Date.now() - t).toBeLessThan(5000)
  })
})

describe('a keychain that cannot be read now', () => {
  const linux = (answer: (c: Call) => { code: number; stdout: string; stderr?: string }) => {
    const f = fake(answer)
    return {
      f,
      s: credentialStore({
        home: tmpHome(),
        platform: 'linux',
        exists: usrBin,
        run: f.run,
        env: {},
      }),
    }
  }
  it('read tells a missing entry from one that cannot be read, on Linux', async () => {
    expect(await linux((c) => searchNone(c) ?? { code: 1, stdout: '' }).s.read(S)).toBeNull()
    // A timeout is likely an unlock prompt: the entry may be there.
    const slow = linux(() => ({ code: 124, stdout: '' })).s
    expect(await slow.read(S)).toBe('unreadable')
    expect(await slow.load(S)).toBeNull()
    // A keychain whose search fails too (no D-Bus, no secret service, no program) holds nothing.
    for (const answer of [
      { code: 127, stdout: '' },
      { code: 1, stdout: '', stderr: 'Cannot autolaunch D-Bus without X11 $DISPLAY' },
      { code: 2, stdout: '' },
    ])
      expect(await linux(() => answer).s.read(S)).toBeNull()
    expect(await linux(() => ({ code: 0, stdout: b64(cred) })).s.read(S)).toEqual(cred)
  })
  it('read tells a missing entry from one that cannot be read, on macOS', async () => {
    const at = (code: number) =>
      credentialStore({
        home: tmpHome(),
        platform: 'darwin',
        run: fake(() => ({ code, stdout: '' })).run,
        env: {},
      })
    expect(await at(44).read(S)).toBeNull()
    for (const code of [36, 51, 124, 1]) expect(await at(code).read(S)).toBe('unreadable')
  })
  it('a file entry is read without asking the keychain', async () => {
    const home = tmpHome()
    await credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } }).save(S, cred)
    const f = fake(() => ({ code: 124, stdout: '' }))
    const s = credentialStore({ home, platform: 'linux', exists: usrBin, run: f.run, env: {} })
    expect(await s.read(S)).toEqual(cred)
  })
})

describe('remove reports what it could not remove', () => {
  it('is empty when the keychain deleted it or never had it', async () => {
    for (const [platform, code] of [
      ['darwin', 0],
      ['darwin', 44],
      ['linux', 0],
    ] as const) {
      const f = fake(() => ({ code, stdout: '' }))
      const s = credentialStore({ home: tmpHome(), platform, exists: usrBin, run: f.run, env: {} })
      expect(await s.remove(S)).toEqual([])
    }
  })
  it('names the keychain when its delete fails or times out', async () => {
    for (const code of [124, 51]) {
      const f = fake(() => ({ code, stdout: '' }))
      const s = credentialStore({ home: tmpHome(), platform: 'darwin', run: f.run, env: {} })
      expect(await s.remove(S)).toEqual(['the keychain'])
    }
  })
  it('names the file when it cannot be rewritten, without throwing', async () => {
    const home = tmpHome()
    const s = credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } })
    await s.save(S, cred)
    // A folder named as the temporary copy, with a file in it, makes the rewrite fail.
    const tmp = join(home, 'auth', `credentials.json.${process.pid}.tmp`)
    mkdirSync(tmp)
    writeFileSync(join(tmp, 'x'), '')
    expect(await s.remove(S)).toEqual([join(home, 'auth', 'credentials.json'), tmp])
  })
})

describe('a save that falls back to the file', () => {
  it('keeps the previous keychain entry when the file cannot be written', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'auth', 'credentials.json'), { recursive: true })
    // The write fails at the keychain (code 1), so the file is tried, and it fails too.
    const f = fake((c) =>
      c.args[0] === 'store' ? { code: 1, stdout: '' } : { code: 0, stdout: '' },
    )
    const s = credentialStore({ home, platform: 'linux', exists: usrBin, run: f.run, env: {} })
    await expect(s.save(S, cred)).rejects.toThrow()
    expect(f.calls.some((c) => c.args[0] === 'clear')).toBe(false)
  })
})

describe('the token file in auth/', () => {
  it('authFolder makes <home>/auth, 0700 in a 0700 home', () => {
    const home = tmpHome()
    expect(authFolder(home)).toBe(join(home, 'auth'))
    expect(mode(home)).toBe(0o700)
    expect(mode(join(home, 'auth'))).toBe(0o700)
  })
  it('reads an old <home>/credentials.json until the first write moves it into auth/', async () => {
    const home = tmpHome()
    const off = { STELLARATOR_KEYCHAIN: 'off' }
    const old = { ...cred, token: 'plt_old' }
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'credentials.json'), JSON.stringify({ [S]: old }))
    const s = credentialStore({ home, env: off })
    expect(await s.load(S)).toEqual(old)
    expect(readdirSync(home)).toEqual(['credentials.json'])
    await s.save('http://other', cred)
    expect(readdirSync(home)).toEqual(['auth'])
    expect(JSON.parse(readFileSync(join(home, 'auth', 'credentials.json'), 'utf8'))).toEqual({
      [S]: old,
      'http://other': cred,
    })
  })
  it('once auth/ holds the file, an old one left beside it is never read back, but found names its token', async () => {
    const home = tmpHome()
    const off = { STELLARATOR_KEYCHAIN: 'off' }
    const s = credentialStore({ home, env: off })
    await s.save(S, cred)
    const old = { ...cred, token: 'plt_old' }
    writeFileSync(join(home, 'credentials.json'), JSON.stringify({ [S]: old, 'http://x': old }))
    expect(await s.load(S)).toEqual(cred)
    expect(await s.load('http://x')).toBeNull()
    expect(await s.found(S)).toEqual({ credentials: [cred, old], unreadable: false })
    // The next write deletes it; a removed entry does not come back from it.
    await s.remove(S)
    expect(readdirSync(home)).toEqual(['auth'])
    expect(await s.load(S)).toBeNull()
  })
  it('an old file that cannot be deleted does not stop the store; the next write tries again', async () => {
    const home = tmpHome()
    const off = { STELLARATOR_KEYCHAIN: 'off' }
    // A folder with a file in it: a plain delete fails.
    mkdirSync(join(home, 'credentials.json'), { recursive: true })
    writeFileSync(join(home, 'credentials.json', 'x'), '')
    const s = credentialStore({ home, env: off })
    expect(await s.save(S, cred)).toBe('file')
    expect(await s.load(S)).toEqual(cred)
    // Deletable now (a plain file): the next write deletes it.
    rmSync(join(home, 'credentials.json'), { recursive: true })
    writeFileSync(join(home, 'credentials.json'), '{}')
    expect(await s.load(S)).toEqual(cred)
    await s.save('http://other', cred)
    expect(readdirSync(home)).toEqual(['auth'])
  })
  it('found answers every token held for the server: the file, the keychain behind it, a crashed copy', async () => {
    const home = tmpHome()
    await credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } }).save(S, cred)
    const kept = { ...cred, token: 'plt_keychain' }
    const lost = { ...cred, token: 'plt_lost' }
    writeFileSync(
      join(home, 'auth', `credentials.json.${DEAD}.tmp`),
      JSON.stringify({ [S]: lost, 'http://other': { ...cred, token: 'plt_x' } }),
    )
    const f = fake((c) =>
      c.args[0] === 'lookup' ? { code: 0, stdout: b64(kept) } : { code: 0, stdout: '' },
    )
    const s = credentialStore({ home, platform: 'linux', exists: usrBin, run: f.run, env: {} })
    expect(await s.found(S)).toEqual({ credentials: [cred, kept, lost], unreadable: false })
    expect(s.clearStrays()).toEqual([])
    expect(readdirSync(join(home, 'auth'))).toEqual(['credentials.json'])
    const locked = credentialStore({
      home,
      platform: 'darwin',
      run: fake(() => ({ code: 51, stdout: '' })).run,
      env: {},
    })
    expect(await locked.found(S)).toEqual({ credentials: [cred], unreadable: true })
  })
})

describe('a locked Linux keyring', () => {
  // secret-tool lookup and clear exit 1 silently on a locked item, as for none; search lists it.
  const locked = (c: Call) =>
    c.args[0] === 'search'
      ? {
          code: 0,
          stdout: '[/1]\nlabel = Stellarator (Polytrope)\n',
          stderr: 'secret-tool: Cannot get secret of a locked object\n',
        }
      : { code: 1, stdout: '' }
  it('reads as unreadable, not as none', async () => {
    const f = fake(locked)
    const s = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      exists: usrBin,
      run: f.run,
      env: {},
    })
    expect(await s.read(S)).toBe('unreadable')
    expect(f.calls.map((c) => c.args[0])).toEqual(['lookup', 'search'])
  })
  it('a clear that left the item is not counted as removed', async () => {
    const s = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      exists: usrBin,
      run: fake(locked).run,
      env: {},
    })
    expect(await s.remove(S)).toEqual(['the keychain'])
  })
  it('a save that falls back to the file says the old keychain entry is still there', async () => {
    const home = tmpHome()
    const s = credentialStore({
      home,
      platform: 'linux',
      exists: usrBin,
      run: fake(locked).run,
      env: {},
    })
    expect(await s.save(S, cred)).toBe('file and keychain')
    expect(await credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off' } }).load(S)).toEqual(
      cred,
    )
  })
  it('remove with keychain false leaves the keychain alone', async () => {
    const f = fake(locked)
    const s = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      exists: usrBin,
      run: f.run,
      env: {},
    })
    expect(await s.remove(S, { keychain: false })).toEqual([])
    expect(f.calls).toHaveLength(0)
  })
})

describe('a keychain that does not answer at all (no D-Bus, no secret service)', () => {
  const dbus = 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY\n'
  const store = () => {
    const home = tmpHome()
    return {
      home,
      s: credentialStore({
        home,
        platform: 'linux',
        exists: usrBin,
        run: fake(() => ({ code: 1, stdout: '', stderr: dbus })).run,
        env: {},
      }),
    }
  }
  it('holds nothing: read is null, found is readable, save goes to the file, remove counts it gone', async () => {
    const { home, s } = store()
    expect(await s.read(S)).toBeNull()
    expect(await s.found(S)).toEqual({ credentials: [], unreadable: false })
    expect(await s.save(S, cred)).toBe('file')
    expect(readdirSync(join(home, 'auth'))).toEqual(['credentials.json'])
    expect(await s.remove(S)).toEqual([])
  })
  it('a search that times out is not that: the entry may be there', async () => {
    const f = fake((c) =>
      c.args[0] === 'search' ? { code: 124, stdout: '' } : { code: 1, stdout: '' },
    )
    const s = credentialStore({
      home: tmpHome(),
      platform: 'linux',
      exists: usrBin,
      run: f.run,
      env: {},
    })
    expect(await s.read(S)).toBe('unreadable')
    expect(await s.remove(S)).toEqual(['the keychain'])
  })
})

describe('route keys', () => {
  const SENTINEL = `sk-ant-sentinel-${'Z9'.repeat(20)}4f2a`
  const HEAD = SENTINEL.slice(0, -4)
  const off = { STELLARATOR_KEYCHAIN: 'off' }
  const linux = (home: string, f: { run: ReturnType<typeof fake>['run'] }) =>
    credentialStore({ home, platform: 'linux', exists: usrBin, run: f.run, env: {} })
  const darwin = (home: string, f: { run: ReturnType<typeof fake>['run'] }) =>
    credentialStore({ home, platform: 'darwin', run: f.run, env: {} })

  it('saves a route key to the keychain: on stdin, never in argv', async () => {
    for (const make of [linux, darwin]) {
      const f = memory()
      const s = make(tmpHome(), f)
      expect(await s.saveRoute('anthropic', SENTINEL)).toBe('keychain')
      expect(f.calls.every((c) => !c.args.join(' ').includes(HEAD))).toBe(true)
      expect(f.calls.some((c) => c.stdin?.includes(SENTINEL))).toBe(true)
      expect(
        f.calls.some(
          (c) => c.args.includes('route:anthropic') || c.stdin?.includes('route:anthropic'),
        ),
      ).toBe(true)
      expect(await s.readRoute('anthropic')).toBe(SENTINEL)
      expect(existsSync(s.file())).toBe(false)
    }
  })
  it('saves to the file where there is no keychain: 0600 in 0700', async () => {
    const home = tmpHome()
    const s = credentialStore({ home, env: off })
    expect(await s.saveRoute('anthropic', SENTINEL)).toBe('file')
    expect(mode(s.file())).toBe(0o600)
    expect(mode(join(home, 'auth'))).toBe(0o700)
    expect(await s.readRoute('anthropic')).toBe(SENTINEL)
    expect(await s.readRoute('openai')).toBeNull()
  })
  it('darwin: security exits 51 on the write -> locked, nothing written', async () => {
    const f = fake((c) =>
      c.args[0] === '-i' ? { code: 51, stdout: '' } : { code: 44, stdout: '' },
    )
    const s = darwin(tmpHome(), f)
    expect(await s.saveRoute('anthropic', SENTINEL)).toBe('locked')
    expect(existsSync(s.file())).toBe(false)
  })
  it('linux: store exits 1 and search exits 0 with nothing -> locked, nothing written', async () => {
    const f = fake((c) => searchNone(c) ?? { code: 1, stdout: '' })
    const s = linux(tmpHome(), f)
    expect(await s.saveRoute('anthropic', SENTINEL)).toBe('locked')
    expect(existsSync(s.file())).toBe(false)
  })
  it('linux: a call that timed out (124) -> locked', async () => {
    const f = fake((c) =>
      c.args[0] === 'store' ? { code: 124, stdout: '' } : { code: 1, stdout: '' },
    )
    const s = linux(tmpHome(), f)
    expect(await s.saveRoute('anthropic', SENTINEL)).toBe('locked')
    expect(existsSync(s.file())).toBe(false)
  })
  it('linux: the search itself fails (no secret service) -> file', async () => {
    const s = linux(
      tmpHome(),
      fake(() => ({ code: 1, stdout: '' })),
    )
    expect(await s.saveRoute('anthropic', SENTINEL)).toBe('file')
    expect(JSON.parse(readFileSync(s.file(), 'utf8')).routes).toEqual({ anthropic: SENTINEL })
    expect(s.routeInFile('anthropic')).toBe(true)
  })
  it('reads a locked entry as unreadable, not as none', async () => {
    const f = fake((c) =>
      c.args[0] === 'search' ? { code: 0, stdout: '[/1]\n' } : { code: 1, stdout: '' },
    )
    expect(await linux(tmpHome(), f).readRoute('anthropic')).toBe('unreadable')
  })
  it('the file wins over an older keychain entry', async () => {
    const home = tmpHome()
    await linux(home, memory()).saveRoute('anthropic', 'sk-ant-old-0000')
    const f = memory()
    await linux(home, f).saveRoute('anthropic', 'sk-ant-old-0000')
    expect(await credentialStore({ home, env: off }).saveRoute('anthropic', SENTINEL)).toBe('file')
    // A store that has the keychain too reads the file's entry first.
    const s = linux(home, f)
    expect(await s.readRoute('anthropic')).toBe(SENTINEL)
  })
  it('a keychain save drops the file entry', async () => {
    const home = tmpHome()
    await credentialStore({ home, env: off }).saveRoute('anthropic', 'sk-ant-old-0000')
    const s = linux(home, memory())
    expect(await s.saveRoute('anthropic', SENTINEL)).toBe('keychain')
    expect(s.routeInFile('anthropic')).toBe(false)
    expect(await s.readRoute('anthropic')).toBe(SENTINEL)
  })
  it('removes a route and leaves the Polytrope sign-in', async () => {
    const home = tmpHome()
    const mem = memory()
    let cleared = false
    const f = {
      calls: mem.calls,
      run: async (cmd: string, args: string[], stdin?: string) => {
        if (args[0] === 'clear') cleared = true
        // The value is gone once cleared: a lookup finds nothing, and so does a search.
        if (cleared && args[0] === 'lookup') return { code: 1, stdout: '' }
        if (cleared && args[0] === 'search') return { code: 0, stdout: '' }
        return mem.run(cmd, args, stdin)
      },
    }
    const s = linux(home, f)
    await credentialStore({ home, env: off }).save(S, cred)
    await s.saveRoute('anthropic', SENTINEL)
    await credentialStore({ home, env: off }).saveRoute('openai', 'sk-fake-1111')
    await s.removeRoute('anthropic')
    await s.removeRoute('openai')
    expect(cleared).toBe(true)
    expect(f.calls.some((c) => c.args[0] === 'clear' && c.args.includes('route:anthropic'))).toBe(
      true,
    )
    expect(await s.readRoute('anthropic')).toBeNull()
    expect(await s.readRoute('openai')).toBeNull()
    expect(s.routeInFile('openai')).toBe(false)
    expect(await credentialStore({ home, env: off }).load(S)).toEqual(cred)
  })
  it('removing with a locked keychain says so; a full removal answers nothing left', async () => {
    const home = tmpHome()
    const locked = fake((c) =>
      c.args[0] === 'search' ? { code: 0, stdout: '[/1]\n' } : { code: 1, stdout: '' },
    )
    const s = linux(home, locked)
    await credentialStore({ home, env: off }).saveRoute('anthropic', SENTINEL)
    expect(await s.removeRoute('anthropic')).toEqual(['the keychain'])
    expect(s.routeInFile('anthropic')).toBe(false)
    const gone = fake((c) =>
      c.args[0] === 'search' ? { code: 0, stdout: '' } : { code: 0, stdout: '' },
    )
    expect(await linux(home, gone).removeRoute('anthropic')).toEqual([])
    expect(await credentialStore({ home, env: off }).removeRoute('anthropic')).toEqual([])
  })
  it('a write that succeeds but reads back locked leaves no entry behind', async () => {
    const f = fake((c) =>
      c.args[0] === 'store' ? { code: 0, stdout: '' } : (searchNone(c) ?? { code: 1, stdout: '' }),
    )
    const s = linux(tmpHome(), f)
    expect(await s.saveRoute('anthropic', SENTINEL)).toBe('locked')
    expect(f.calls.some((c) => c.args[0] === 'clear' && c.args.includes('route:anthropic'))).toBe(
      true,
    )
    expect(existsSync(s.file())).toBe(false)
  })
  it('routeInFile tells a key the file holds from one the keychain holds', async () => {
    const home = tmpHome()
    const s = linux(home, memory())
    await s.saveRoute('anthropic', SENTINEL)
    expect(s.routeInFile('anthropic')).toBe(false)
    const file = credentialStore({ home: tmpHome(), env: off })
    await file.saveRoute('anthropic', SENTINEL)
    expect(file.routeInFile('anthropic')).toBe(true)
    expect(file.routeInFile('constructor')).toBe(false)
    await file.removeRoute('anthropic')
    expect(file.routeInFile('anthropic')).toBe(false)
  })
  it('keeps the Polytrope entries of a file when a route is added', async () => {
    const s = credentialStore({ home: tmpHome(), env: off })
    await s.save(S, cred)
    await s.saveRoute('anthropic', SENTINEL)
    expect(await s.load(S)).toEqual(cred)
    expect(s.inFiles()).toEqual([cred])
    await s.remove(S)
    expect(await s.readRoute('anthropic')).toBe(SENTINEL)
  })
  it('lists the route values of the file, the legacy file and a stray copy', async () => {
    const home = tmpHome()
    const s = credentialStore({ home, env: off })
    await s.saveRoute('anthropic', SENTINEL)
    mkdirSync(home, { recursive: true })
    writeFileSync(
      join(home, 'credentials.json'),
      JSON.stringify({ routes: { openai: 'sk-fake-legacy' } }),
    )
    const stray = join(home, 'auth', `credentials.json.${DEAD}.tmp`)
    writeFileSync(stray, JSON.stringify({ routes: { gemini: 'sk-fake-stray' } }))
    expect(s.routesInFiles().sort()).toEqual([SENTINEL, 'sk-fake-legacy', 'sk-fake-stray'].sort())
  })
})

describe('secretSlot', () => {
  const slotOf = (home: string, k: ReturnType<typeof fake>, extra = {}) =>
    secretSlot({
      account: 'thing:x',
      file: join(home, 'machine', 'thing.txt'),
      platform: 'linux',
      run: k.run,
      env: {},
      exists: usrBin,
      ...extra,
    })

  it('keeps one line in the keychain, reads it back, and leaves no file', async () => {
    const home = tmpHome()
    let held = ''
    const k = fake((c) => {
      if (c.args[0] === 'store') held = c.stdin ?? ''
      else if (c.args[0] === 'clear') held = ''
      else if (c.args[0] === 'lookup') return { code: 0, stdout: held }
      else if (c.args[0] === 'search') return { code: 0, stdout: held ? '[/1]\n' : '' }
      return { code: 0, stdout: '' }
    })
    const s = slotOf(home, k)
    expect(await s.load()).toBeUndefined()
    await s.save('one line')
    expect(await s.load()).toBe('one line')
    expect(k.calls.find((c) => c.args[0] === 'store')?.stdin).toBe('one line')
    expect(existsSync(join(home, 'machine', 'thing.txt'))).toBe(false)
    await s.remove()
    expect(await s.load()).toBeUndefined()
  })

  it('writes a 0600 file when there is no keychain, and remove clears it', async () => {
    const home = tmpHome()
    const s = secretSlot({
      account: 'thing:x',
      file: join(home, 'machine', 'thing.txt'),
      env: { STELLARATOR_KEYCHAIN: 'off' },
    })
    await s.save('one line')
    expect(mode(join(home, 'machine', 'thing.txt'))).toBe(0o600)
    expect(await s.load()).toBe('one line')
    await s.remove()
    expect(await s.load()).toBeUndefined()
  })

  it('falls back to the file when the keychain refuses, and throws when the file fails too', async () => {
    const home = tmpHome()
    const refuse = fake(() => ({ code: 1, stdout: '' }))
    const s = slotOf(home, refuse as never)
    await s.save('one line')
    expect(await s.load()).toBe('one line')
    const bad = join(home, 'blocked')
    mkdirSync(bad, { recursive: true })
    await expect(slotOf(home, refuse as never, { file: bad }).save('x')).rejects.toThrow()
  })

  it('a keychain that cannot be read now is unreadable, not empty', async () => {
    const locked = fake((c) =>
      c.args[0] === 'search' ? { code: 0, stdout: '[/1]\nlabel = x\n' } : { code: 1, stdout: '' },
    )
    await expect(slotOf(tmpHome(), locked as never).load()).rejects.toBeInstanceOf(SecretUnreadable)
  })
})
