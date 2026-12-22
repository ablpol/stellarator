import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { keyStore, type MachineKeys } from '../../src/machine-service/keys'
import { toBase64 } from '../../src/machines/bytes'
import { SecretUnreadable } from '../../src/polytrope/credentials'

const SERVER = 'https://polytrope.example'
const bytes = (n: number) => new Uint8Array(32).fill(n)
const keys: MachineKeys = {
  id: 'machine-1',
  name: 'ada-laptop',
  system: 'linux',
  keyPair: { secretKey: bytes(1), publicKey: bytes(2) },
  accountKey: bytes(3),
  generation: 4,
  next: { accountKey: bytes(5), generation: 5, at: 1_700_000_000_000 },
}
const off = { STELLARATOR_KEYCHAIN: 'off' }

const homes: string[] = []
const tmpHome = () => {
  const h = join(mkdtempSync(join(tmpdir(), 'stl-keys-')), 'home')
  homes.push(h)
  return h
}
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(join(h, '..'), { recursive: true, force: true })
})

type Call = { cmd: string; args: string[]; stdin?: string }
type Answer = (c: Call) => { code: number; stdout: string } | undefined
const recorded = (answer: Answer = () => undefined) => {
  const calls: Call[] = []
  const run = async (cmd: string, args: string[], stdin?: string) => {
    const c = { cmd, args, stdin }
    calls.push(c)
    return answer(c) ?? { code: 0, stdout: '' }
  }
  return { calls, run }
}
/** A Linux keychain that remembers what was stored. */
const memory = () => {
  let held = ''
  return recorded((c) => {
    if (c.args[0] === 'store') held = c.stdin ?? ''
    else if (c.args[0] === 'lookup') return { code: 0, stdout: held }
    else if (c.args[0] === 'search') return { code: 0, stdout: held ? '[/1]\n' : '' }
    else if (c.args[0] === 'clear') held = ''
    return undefined
  })
}
const usrBin = (p: string) => p === '/usr/bin/secret-tool'
const withKeychain = (home: string, run: ReturnType<typeof recorded>['run'], server = SERVER) =>
  keyStore({ home, server, env: {}, platform: 'linux', run, exists: usrBin })
const mode = (p: string) => statSync(p).mode & 0o777

describe('the machine key store', () => {
  it('saves and loads the keys, next included, and removes them', async () => {
    const home = tmpHome()
    const s = keyStore({ home, server: SERVER, env: off })
    expect(await s.load()).toBeUndefined()
    await s.save(keys)
    expect(await s.load()).toEqual(keys)
    const { next: _n, ...plain } = keys
    await s.save(plain)
    expect(await s.load()).toEqual(plain)
    await s.remove()
    expect(await s.load()).toBeUndefined()
  })

  it('the file is 0600 in machine/, one line, and never holds the keys as plain JSON', async () => {
    const home = tmpHome()
    await keyStore({ home, server: SERVER, env: off }).save(keys)
    const file = join(home, 'machine', 'keys.json')
    expect(mode(file)).toBe(0o600)
    expect(mode(join(home, 'machine'))).toBe(0o700)
    const text = readFileSync(file, 'utf8')
    expect(text.trim().split('\n')).toHaveLength(1)
    expect(text).toMatch(
      /^-----BEGIN STELLARATOR MACHINE PRIVATE KEY----- \S+ -----END STELLARATOR MACHINE PRIVATE KEY-----$/,
    )
    expect(text).not.toContain(toBase64(bytes(1)))
    expect(text).not.toContain('secretKey')
    expect(readdirSync(join(home, 'machine'))).toEqual(['keys.json'])
  })

  it('with a keychain the text travels on stdin, never in argv, under machine:<server>', async () => {
    const home = tmpHome()
    const k = memory()
    const s = withKeychain(home, k.run)
    await s.save(keys)
    expect(await s.load()).toEqual(keys)
    const store = k.calls.find((c) => c.args[0] === 'store')
    expect(store?.args).toContain(`machine:${SERVER}`)
    expect(store?.stdin).toMatch(/^-----BEGIN STELLARATOR MACHINE PRIVATE KEY-----/)
    for (const c of k.calls) expect(c.args.join(' ')).not.toContain('BEGIN STELLARATOR')
    expect(readdirSync(join(home, 'machine'))).toEqual([])
  })

  it('keys of another server are not read', async () => {
    const home = tmpHome()
    await keyStore({ home, server: SERVER, env: off }).save(keys)
    expect(
      await keyStore({ home, server: 'https://other.example', env: off }).load(),
    ).toBeUndefined()
    const k = memory()
    await withKeychain(tmpHome(), k.run).save(keys)
    const other = recorded()
    expect(await withKeychain(tmpHome(), other.run, 'https://other.example').load()).toBeUndefined()
    const asked = other.calls.filter((c) => c.args[0] === 'lookup')
    expect(asked.length).toBeGreaterThan(0)
    for (const c of asked) expect(c.args).toContain('machine:https://other.example')
  })

  const OTHER = 'https://other.example'
  it("another server's keys in the file survive check, remove and a failed save, and still load", async () => {
    const home = tmpHome()
    await keyStore({ home, server: SERVER, env: off }).save(keys)
    const file = join(home, 'machine', 'keys.json')
    const held = readFileSync(file, 'utf8')
    const b = keyStore({ home, server: OTHER, env: off })
    await expect(b.check()).rejects.toThrow()
    await b.remove()
    await expect(b.save({ ...keys, id: 'machine-2' })).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe(held)
    expect(await keyStore({ home, server: SERVER, env: off }).load()).toEqual(keys)
  })

  it("a server's keychain keys are read and saved past another server's file, which stays", async () => {
    const home = tmpHome()
    await keyStore({ home, server: SERVER, env: off }).save(keys)
    const file = join(home, 'machine', 'keys.json')
    const held = readFileSync(file, 'utf8')
    const k = memory()
    const b = withKeychain(home, k.run, OTHER)
    await b.save({ ...keys, id: 'machine-2' })
    expect((await b.load())?.id).toBe('machine-2')
    expect(readFileSync(file, 'utf8')).toBe(held)
    await b.remove()
    expect(await b.load()).toBeUndefined()
    expect(readFileSync(file, 'utf8')).toBe(held)
  })

  it('an entry that does not parse throws, and never as not paired', async () => {
    const home = tmpHome()
    const s = keyStore({ home, server: SERVER, env: off })
    await s.save(keys)
    const file = join(home, 'machine', 'keys.json')
    for (const bad of [
      'garbage',
      '-----BEGIN STELLARATOR MACHINE PRIVATE KEY----- bm90IGpzb24= -----END STELLARATOR MACHINE PRIVATE KEY-----',
      `-----BEGIN STELLARATOR MACHINE PRIVATE KEY----- ${Buffer.from(JSON.stringify({ server: SERVER, keys: { id: 1 } })).toString('base64')} -----END STELLARATOR MACHINE PRIVATE KEY-----`,
    ]) {
      writeFileSync(file, bad)
      await expect(s.load()).rejects.toThrow()
    }
  })

  it('a locked keychain is unreadable, not empty', async () => {
    const locked = recorded((c) =>
      c.args[0] === 'lookup'
        ? { code: 1, stdout: '' }
        : c.args[0] === 'search'
          ? { code: 0, stdout: '[/1]\nlabel = x\n' }
          : undefined,
    )
    await expect(withKeychain(tmpHome(), locked.run).load()).rejects.toBeInstanceOf(
      SecretUnreadable,
    )
  })

  it('a keychain that refuses the save falls back to the file, and load finds it there', async () => {
    const home = tmpHome()
    const noService = recorded((c) =>
      c.args[0] === 'store' ||
      c.args[0] === 'search' ||
      c.args[0] === 'lookup' ||
      c.args[0] === 'clear'
        ? { code: 1, stdout: '' }
        : undefined,
    )
    const s = withKeychain(home, noService.run)
    await s.save(keys)
    expect(mode(join(home, 'machine', 'keys.json'))).toBe(0o600)
    expect(await s.load()).toEqual(keys)
  })

  it('check passes on an empty store and leaves it reading as not paired', async () => {
    const s = keyStore({ home: tmpHome(), server: SERVER, env: off })
    await s.check()
    expect(await s.load()).toBeUndefined()
    await s.save(keys)
    await s.check()
    expect(await s.load()).toEqual(keys)
  })

  it('check rejects when neither the keychain nor the file can be written, and the store still reads as not paired', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'machine', `keys.json.${process.pid}.tmp`), { recursive: true })
    const dead = recorded(() => ({ code: 1, stdout: '' }))
    for (const s of [keyStore({ home, server: SERVER, env: off }), withKeychain(home, dead.run)]) {
      await expect(s.check()).rejects.toThrow()
      expect(await s.load()).toBeUndefined()
    }
  })
})

/** Every file under src/ that imports another by a relative path, as absolute paths. */
function importGraph(root: string) {
  const graph = new Map<string, string[]>()
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.tsx?$/.test(e.name)) {
        const text = readFileSync(p, 'utf8')
        const found = [
          ...text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.[^'"]*)['"]/g),
        ].map((m) => resolve(dirname(p), (m[1] as string).replace(/\.js$/, '')))
        graph.set(p.replace(/\.tsx?$/, ''), found)
      }
    }
  }
  walk(root)
  return graph
}

describe('who may read the key store', () => {
  it('only the service and the terminal commands read the key store', () => {
    const src = resolve(__dirname, '../../src')
    const graph = importGraph(src)
    const keysFile = join(src, 'machine-service', 'keys')
    const allowed = ['service', 'trust', 'link', 'pairing', 'commands'].map((n) =>
      join(src, 'machine-service', n),
    )
    expect(graph.get(keysFile)).toContain(join(src, 'polytrope', 'credentials'))
    const users = [...graph].filter(([, deps]) => deps.includes(keysFile)).map(([f]) => f)
    for (const u of users) expect(allowed, relative(src, u)).toContain(u)

    const reaches = (from: string, seen = new Set<string>()): boolean => {
      if (from === keysFile) return true
      if (seen.has(from)) return false
      seen.add(from)
      return (graph.get(from) ?? []).some((d) => reaches(d, seen))
    }
    const barred = (f: string) => {
      const r = relative(src, f)
      return (
        /^(tui|session|engine|tools|safety)\//.test(r) ||
        /^run[^/]*$/.test(r) ||
        (['remote-view', 'served', 'socket'].includes(r.replace(/^.*\//, '')) &&
          !r.startsWith('machine-service/keys'))
      )
    }
    const leaks = [...graph.keys()].filter((f) => barred(f) && f !== keysFile && reaches(f))
    expect(leaks.map((f) => relative(src, f))).toEqual([])
  })
})
