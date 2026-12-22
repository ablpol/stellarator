import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { openPermissions, storedFolders, storedTrusted } from '../../src/session/permissions.js'
import { openSources } from '../../src/session/sources.js'

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'stellarator-perm-'))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

test('remembered answers survive reopen, without duplicates', async () => {
  const first = await openPermissions(home, '/work/a')
  expect(first.remembered).toEqual({ hosts: [], commands: [], writes: [], reads: [], folders: [] })
  await first.add('hosts', 'api.x.com')
  await first.add('hosts', 'api.x.com')
  await first.add('commands', 'git push')
  const again = await openPermissions(home, '/work/a')
  expect(again.remembered.hosts).toEqual(['api.x.com'])
  expect(again.remembered.commands).toEqual(['git push'])
  const other = await openPermissions(home, '/work/b')
  expect(other.remembered.hosts).toEqual([])
})

test('two sessions in one project merge their answers', async () => {
  const a = await openPermissions(home, '/work/a')
  const b = await openPermissions(home, '/work/a')
  await a.add('hosts', 'one.x')
  await b.add('hosts', 'two.x')
  expect(b.remembered.hosts).toEqual(['one.x', 'two.x'])
  expect((await openPermissions(home, '/work/a')).remembered.hosts).toEqual(['one.x', 'two.x'])
})

test('two processes adding and forgetting answers at once lose none of them', async () => {
  const module = new URL('../../src/session/permissions.ts', import.meta.url).href
  const seed = await openPermissions(home, '/work/a')
  for (let i = 0; i < 20; i++) await seed.add('hosts', `gone-${i}.x`)
  // Each adds its own 20 answers and forgets half of the seeded ones, interleaved with the other.
  const child = `
    const { openPermissions } = await import(${JSON.stringify(module)})
    const [home, who] = process.argv.slice(1)
    const p = await openPermissions(home, '/work/a')
    for (let i = 0; i < 20; i++) {
      await p.add('commands', who + '-' + i)
      if (i % 2 === Number(who === 'b')) await p.remove('hosts', 'gone-' + i + '.x')
    }
  `
  const run = promisify(execFile)
  await Promise.all(
    ['a', 'b'].map((who) =>
      run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child, home, who]),
    ),
  )
  const after = (await openPermissions(home, '/work/a')).remembered
  expect([...after.commands].sort()).toEqual(
    ['a', 'b'].flatMap((who) => Array.from({ length: 20 }, (_, i) => `${who}-${i}`)).sort(),
  )
  expect(after.hosts).toEqual([])
}, 60_000)

test('a lock left by a process that died holding it is taken over once it is old', async () => {
  const p = await openPermissions(home, '/work/a')
  await p.add('hosts', 'one.x')
  const dir = join(home, 'permissions')
  const [name] = await readdir(dir)
  const lock = join(dir, `${name}.lock`)
  await writeFile(lock, '')
  const old = new Date(Date.now() - 60_000)
  await utimes(lock, old, old)
  await p.add('hosts', 'two.x')
  expect(p.remembered.hosts).toEqual(['one.x', 'two.x'])
  expect(await readdir(dir)).toEqual([name])
})

test('a remembered answer can be forgotten for good; forgetting one not there changes nothing', async () => {
  const p = await openPermissions(home, '/work/a')
  await p.remove('hosts', 'api.x.com')
  expect(await readdir(home)).toEqual([])
  await p.add('hosts', 'api.x.com')
  await p.add('hosts', 'two.x')
  await p.remove('hosts', 'api.x.com')
  expect(p.remembered.hosts).toEqual(['two.x'])
  expect((await openPermissions(home, '/work/a')).remembered.hosts).toEqual(['two.x'])
  const dir = join(home, 'permissions')
  const [name] = await readdir(dir)
  const before = (await stat(join(dir, name as string))).mtimeMs
  await p.remove('commands', 'never added')
  expect((await stat(join(dir, name as string))).mtimeMs).toBe(before)
  expect((await stat(join(dir, name as string))).mode & 0o777).toBe(0o600)
})

test('a forgotten answer stays forgotten in every holder: each reads the file when it changed', async () => {
  const a = await openPermissions(home, '/work/a')
  const b = await openPermissions(home, '/work/a')
  await a.add('commands', 'make build')
  // Another holder (another session or process) sees it without writing anything itself.
  expect(b.remembered.commands).toEqual(['make build'])
  await a.remove('commands', 'make build')
  expect(b.remembered.commands).toEqual([])
  // Its next answer writes the file as it is now plus that answer, never the forgotten one back.
  await b.add('hosts', 'two.x')
  expect((await openPermissions(home, '/work/a')).remembered).toMatchObject({
    commands: [],
    hosts: ['two.x'],
  })
})

test('the file is 0600 in a 0700 folder', async () => {
  const p = await openPermissions(home, '/work/a')
  await p.add('writes', '/etc/x')
  const dir = join(home, 'permissions')
  expect((await stat(dir)).mode & 0o777).toBe(0o700)
  const [name] = await readdir(dir)
  expect(name).toMatch(/^[0-9a-f]{16}\.json$/)
  expect((await stat(join(dir, name as string))).mode & 0o777).toBe(0o600)
})

test('a file that does not parse is an error naming it', async () => {
  const p = await openPermissions(home, '/work/a')
  await p.add('reads', '/x')
  const dir = join(home, 'permissions')
  const [name] = await readdir(dir)
  await writeFile(join(dir, name as string), '{nope')
  await expect(openPermissions(home, '/work/a')).rejects.toThrow(name as string)
})

test('sources survive reopen, without duplicates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stellarator-src-'))
  try {
    const s = await openSources(dir)
    expect(s.list).toEqual([])
    await s.add('https://a.x')
    await s.add('https://a.x')
    await s.add('/etc/hosts')
    expect((await openSources(dir)).list).toEqual(['https://a.x', '/etc/hosts'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const fileIn = async (dir: string): Promise<string> => {
  const sub = join(dir, 'permissions')
  const name = (await readdir(sub)).find((n) => n.endsWith('.json'))
  return join(sub, name as string)
}

test('writes trusted and folders, and a second holder reads them', async () => {
  const a = await openPermissions(home, '/work/a')
  const b = await openPermissions(home, '/work/a')
  await a.setTrusted(true)
  await a.add('folders', '/data/x')
  expect(b.trusted).toBe(true)
  expect(b.remembered.folders).toEqual(['/data/x'])
  expect(storedFolders(home, '/work/a')).toEqual(['/data/x'])
  await a.remove('folders', '/data/x')
  expect(b.remembered.folders).toEqual([])
})

test('reads a file without either key', async () => {
  const first = await openPermissions(home, '/work/a')
  await first.add('hosts', 'h.x')
  const file = await fileIn(home)
  await writeFile(
    file,
    JSON.stringify({ project: '/work/a', hosts: ['h.x'], commands: [], writes: [], reads: [] }),
  )
  const again = await openPermissions(home, '/work/a')
  expect(again.trusted).toBeUndefined()
  expect(again.remembered).toEqual({
    hosts: ['h.x'],
    commands: [],
    writes: [],
    reads: [],
    folders: [],
  })
  expect(storedFolders(home, '/work/a')).toEqual([])
})

test('keeps trusted when a folder is added and folders when trust is set', async () => {
  const p = await openPermissions(home, '/work/a')
  await p.setTrusted(false)
  await p.add('folders', '/data/x')
  await p.setTrusted(true)
  const again = await openPermissions(home, '/work/a')
  expect(again.trusted).toBe(true)
  expect(again.remembered.folders).toEqual(['/data/x'])
  expect(JSON.parse(await readFile(await fileIn(home), 'utf8')).trusted).toBe(true)
})

test('drops a folders entry that is not an absolute path', async () => {
  const first = await openPermissions(home, '/work/a')
  await first.add('hosts', 'h.x')
  await writeFile(
    await fileIn(home),
    JSON.stringify({
      project: '/work/a',
      hosts: [],
      commands: [],
      writes: [],
      reads: [],
      folders: ['relative/x', 7, '/abs'],
    }),
  )
  const again = await openPermissions(home, '/work/a')
  expect(again.remembered.folders).toEqual(['/abs'])
  expect(storedFolders(home, '/work/a')).toEqual(['/abs'])
})

test('a damaged file is not trusted and holds no folder', async () => {
  const first = await openPermissions(home, '/work/a')
  await first.add('folders', '/data/x')
  const p = await openPermissions(home, '/work/a')
  await writeFile(await fileIn(home), '{ broken')
  expect(p.trusted).toBe(false)
  expect(p.remembered.folders).toEqual([])
  expect(storedFolders(home, '/work/a')).toEqual([])
  await expect(p.setTrusted(true)).rejects.toThrow(/Could not read/)
})

test('the recorded answer is read at once, for the first paint; none when missing or damaged', async () => {
  expect(storedTrusted(home, '/work/a')).toBeUndefined()
  const p = await openPermissions(home, '/work/a')
  await p.setTrusted(false)
  expect(storedTrusted(home, '/work/a')).toBe(false)
  await p.setTrusted(true)
  expect(storedTrusted(home, '/work/a')).toBe(true)
  await writeFile(await fileIn(home), '{ broken')
  expect(storedTrusted(home, '/work/a')).toBeUndefined()
})
