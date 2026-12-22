import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import {
  addFolder,
  approvedBy,
  holdsSelf,
  liveFolders,
  machineDir,
  readConfig,
  removeFolder,
} from '../../src/machine-service/config.js'
import { selfFiles } from '../../src/machine-service/self.js'

/** The Windows drives, in place of the machine's (none off WSL). */
const fake = vi.hoisted(() => ({ drives: [] as string[] }))
vi.mock('../../src/safety/wsl.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/safety/wsl.js')>()),
  wslDrives: () => fake.drives,
}))

const S = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-machine-')))
const userHome = process.env.HOME
afterAll(() => rmSync(S, { recursive: true, force: true }))
afterEach(() => {
  process.env.HOME = userHome
  fake.drives = []
})
let n = 0
/** A fresh Stellarator home and a fresh folder to work in. */
const fresh = () => {
  const root = join(S, `t${++n}`)
  const home = join(root, 'st')
  mkdirSync(home, { recursive: true })
  return { root, home }
}
const dir = (...p: string[]) => {
  mkdirSync(join(...p), { recursive: true })
  return join(...p)
}

describe('config', () => {
  it('no file reads as no folder', () => {
    expect(readConfig(fresh().home)).toEqual({ folders: [] })
  })

  it('a folder is stored by its real path, once', async () => {
    const { root, home } = fresh()
    const shop = dir(root, 'shop')
    symlinkSync(shop, join(root, 'ln'))
    const first = await addFolder(home, `${shop}/`)
    await addFolder(home, shop)
    await addFolder(home, join(root, 'ln'))
    expect(first).toEqual({ folder: shop, wide: false })
    expect(readConfig(home).folders).toEqual([shop])
  })

  it('approves the folder and what is below it, at a path boundary', () => {
    expect(approvedBy('/code/shop', ['/code/shop'])).toBe('/code/shop')
    expect(approvedBy('/code/shop/api/src', ['/code/shop'])).toBe('/code/shop')
    expect(approvedBy('/code/shop-old', ['/code/shop'])).toBeUndefined()
    expect(approvedBy('/code', ['/code/shop'])).toBeUndefined()
  })

  it('a link inside an approved folder that points outside approves nothing', () => {
    const { root } = fresh()
    const approved = dir(root, 'approved')
    const other = dir(root, 'other')
    symlinkSync(other, join(approved, 'link'))
    expect(approvedBy(join(approved, 'link'), [approved])).toBeUndefined()
    expect(approvedBy(join(approved, 'new', 'deep'), [approved])).toBe(approved)
  })

  it("refuses a file, a missing path and a folder inside Stellarator's home; says when a folder is wide", async () => {
    const { root, home } = fresh()
    writeFileSync(join(root, 'file'), '')
    await expect(addFolder(home, join(root, 'file'))).rejects.toThrow(/not a folder/)
    await expect(addFolder(home, join(root, 'missing'))).rejects.toThrow(/not a folder/)
    await expect(addFolder(home, dir(home, 'machine'))).rejects.toThrow(/Stellarator's own folder/)
    const person = dir(root, 'person')
    process.env.HOME = person
    expect((await addFolder(home, person)).wide).toBe(true)
  })

  it('refuses a folder that holds the program, its package folder or the installer link target', async () => {
    const { root, home } = fresh()
    const pkg = dir(root, 'pkg')
    const prog = join(pkg, 'bin', 'cli.js')
    dir(pkg, 'bin')
    writeFileSync(prog, '')
    const files = [prog, pkg, join(root, 'runtime')]
    expect(holdsSelf(pkg, files)).toBe(true)
    expect(holdsSelf(join(pkg, 'bin'), files)).toBe(true)
    expect(holdsSelf(root, files)).toBe(true)
    expect(holdsSelf(dir(root, 'beside'), files)).toBe(false)
    // the real program's package folder, through addFolder
    const real = selfFiles().find((f) => statSync(f).isDirectory())
    expect(real).toBeDefined()
    await expect(addFolder(home, real as string)).rejects.toThrow(
      'Stellarator itself is in this folder, so a session there could change the program that serves it.',
    )
    expect((await addFolder(home, dir(root, 'beside'))).folder).toBe(join(root, 'beside'))
  })

  it('a wide folder approves what is below it and is itself a place to start', async () => {
    const { root, home } = fresh()
    const person = dir(root, 'person')
    const x = dir(person, 'code', 'x')
    process.env.HOME = person
    await addFolder(home, person)
    const config = readConfig(home)
    expect(approvedBy(x, config.folders)).toBe(person)
    expect(liveFolders(config).map((f) => f.path)).toEqual([person])
  })

  it('an approved folder swapped for a link to another folder is no longer live', async () => {
    const { root, home } = fresh()
    const shop = dir(root, 'shop')
    const priv = dir(root, 'private')
    await addFolder(home, shop)
    renameSync(shop, `${shop}.bak`)
    symlinkSync(priv, shop)
    expect(liveFolders(readConfig(home))).toEqual([])
    expect(approvedBy(priv, readConfig(home).folders)).toBeUndefined()
  })

  it('a folder deleted after approval stays in the file and is not live', async () => {
    const { root, home } = fresh()
    const a = dir(root, 'a')
    const b = dir(root, 'b')
    await addFolder(home, a)
    await addFolder(home, b)
    rmSync(a, { recursive: true })
    const config = readConfig(home)
    expect(config.folders).toEqual([a, b])
    expect(liveFolders(config)).toEqual([{ path: b, name: 'b' }])
  })

  it("a folder on a Windows drive is approved, stored and removed at the drive's own spelling", async () => {
    // This filesystem minds case, so the other spelling is not there: on a drive it is the same folder.
    const { root, home } = fresh()
    const drive = dir(root, 'drive')
    const shop = dir(drive, 'Code', 'Shop')
    fake.drives = [drive]
    expect(await addFolder(home, join(drive, 'code', 'SHOP'))).toEqual({
      folder: shop,
      wide: false,
    })
    expect(readConfig(home).folders).toEqual([shop])
    expect(approvedBy(join(drive, 'CODE', 'shop', 'api'), [shop])).toBe(shop)
    expect(await removeFolder(home, join(drive, 'code', 'shop'))).toBe(true)
    expect(readConfig(home).folders).toEqual([])
  })

  it('removes by the stored path or the real path of what was typed', async () => {
    const { root, home } = fresh()
    const a = dir(root, 'a')
    symlinkSync(a, join(root, 'ln'))
    await addFolder(home, a)
    expect(await removeFolder(home, join(root, 'ln'))).toBe(true)
    expect(await removeFolder(home, a)).toBe(false)
    expect(readConfig(home).folders).toEqual([])
    await addFolder(home, a)
    rmSync(a, { recursive: true })
    expect(await removeFolder(home, a)).toBe(true)
  })

  it('the file is 0600 in a 0700 folder, and a file that does not parse is an error, not an empty list', async () => {
    const { root, home } = fresh()
    chmodSync(home, 0o755)
    await addFolder(home, dir(root, 'a'))
    expect(statSync(machineDir(home)).mode & 0o777).toBe(0o700)
    expect(statSync(home).mode & 0o777).toBe(0o700)
    const file = join(machineDir(home), 'config.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    writeFileSync(file, '{ nope')
    expect(() => readConfig(home)).toThrow(file)
    writeFileSync(file, '{"folders":[1]}')
    expect(() => readConfig(home)).toThrow(file)
  })
})
