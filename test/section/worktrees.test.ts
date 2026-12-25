import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { repoOf } from '../../src/safety/hands.js'
import {
  bring,
  changesIn,
  forgetWorktree,
  leftWorktrees,
  openWorktrees,
  patchOf,
  removeWorktree,
} from '../../src/section/worktrees.js'
import { projectDir, takeLock } from '../../src/session/session.js'

let base: string
let top: string
let o: { cwd: string; shellDir: string; home: string }
const git = (...args: string[]) =>
  execFileSync('git', ['-C', top, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    encoding: 'utf8',
  })
const put = (path: string, text: string) => writeFileSync(join(top, path), text)
const read = (path: string) => readFileSync(path, 'utf8')

beforeEach(() => {
  // Outside the temporary folder, which every project's commands may write: a repository there is not read.
  base = realpathSync(mkdtempSync(join('/var/tmp', 'stellarator-race-')))
  if (base.startsWith(tmpdir())) throw new Error('the temporary folder is /var/tmp here')
  top = join(base, 'shop')
  for (const dir of ['shop/src', 'shop/node_modules/left', 'home/sessions/p/s/shell'])
    mkdirSync(join(base, dir), { recursive: true })
  put('package.json', '{}')
  put('.gitignore', 'node_modules/\n')
  put('src/a.js', 'one\ntwo\nthree\n')
  put('src/b.js', 'b\n')
  put('src/gone.js', 'gone\n')
  put('node_modules/left/index.js', 'installed')
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-q', '-m', 'x')
  o = { cwd: top, shellDir: join(base, 'home/sessions/p/s/shell'), home: join(base, 'home') }
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('worktrees for a race', () => {
  it('hold the project as it is now, uncommitted work too, and leave the project alone', async () => {
    put('src/a.js', 'one\ntwo\nthree, mine\n')
    put('src/new.js', 'untracked\n')
    put('src/b.js', 'staged\n')
    git('add', 'src/b.js')
    rmSync(join(top, 'src/gone.js'))
    const before = git('status', '--porcelain')
    const [first, second] = await openWorktrees({ ...o, count: 2 })
    if (!first || !second) throw new Error('no worktrees')
    expect(first.dir).toBe(join(base, 'shop.race-1'))
    expect(second.dir).toBe(join(base, 'shop.race-2'))
    expect(read(join(first.dir, 'src/a.js'))).toBe('one\ntwo\nthree, mine\n')
    expect(read(join(first.dir, 'src/b.js'))).toBe('staged\n')
    expect(read(join(first.dir, 'src/new.js'))).toBe('untracked\n')
    expect(existsSync(join(first.dir, 'src/gone.js'))).toBe(false)
    // The installed packages are shared, and never part of the work.
    expect(lstatSync(join(first.dir, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(await changesIn(o, first)).toEqual([])
    expect(git('status', '--porcelain')).toBe(before)
    expect(git('branch', '--list').trim()).toBe('* main')
  })

  it('never write or delete through a link, where a folder and a link changed places', async () => {
    mkdirSync(join(base, 'shared'))
    writeFileSync(join(base, 'shared/x'), 'the shared one')
    symlinkSync('../shared', join(top, 'was-link'))
    mkdirSync(join(top, 'was-folder'))
    put('was-folder/x', 'in the folder')
    git('add', '.')
    git('commit', '-q', '-m', 'y')
    rmSync(join(top, 'was-link'))
    mkdirSync(join(top, 'was-link'))
    put('was-link/x', 'a folder now')
    rmSync(join(top, 'was-folder'), { recursive: true })
    symlinkSync('../shared', join(top, 'was-folder'))
    git('add', 'was-folder')
    const [line] = await openWorktrees({ ...o, count: 1 })
    if (!line) throw new Error('no worktree')
    expect(read(join(base, 'shared/x'))).toBe('the shared one')
    expect(read(join(line.dir, 'was-link/x'))).toBe('a folder now')
    expect(lstatSync(join(line.dir, 'was-folder')).isSymbolicLink()).toBe(true)
  })

  it('bring in what a line changed, and nothing else', async () => {
    put('src/a.js', 'mine\ntwo\nthree\n')
    const [line] = await openWorktrees({ ...o, count: 1 })
    if (!line) throw new Error('no worktree')
    writeFileSync(join(line.dir, 'src/a.js'), 'mine\ntwo\nthree, theirs\n')
    writeFileSync(join(line.dir, 'src/added.js'), 'added\n')
    rmSync(join(line.dir, 'src/gone.js'))
    const files = ['src/a.js', 'src/added.js', 'src/gone.js']
    expect(await changesIn(o, line)).toEqual(files)
    // The person goes on meanwhile, elsewhere.
    put('src/b.js', 'later\n')
    const told: string[] = []
    const got = await bring(o, line, join(base, 'home/x.patch'), async (paths) => {
      told.push(...paths)
      expect(read(join(top, 'src/a.js'))).toBe('mine\ntwo\nthree\n')
    })
    expect(got).toEqual([
      { path: 'src/a.js', added: 1, removed: 1 },
      { path: 'src/added.js', added: 1, removed: 0 },
      { path: 'src/gone.js', added: 0, removed: 1 },
    ])
    expect(told).toEqual(files.map((f) => join(top, f)))
    expect(read(join(top, 'src/a.js'))).toBe('mine\ntwo\nthree, theirs\n')
    expect(read(join(top, 'src/added.js'))).toBe('added\n')
    expect(existsSync(join(top, 'src/gone.js'))).toBe(false)
    expect(read(join(top, 'src/b.js'))).toBe('later\n')
    // Nothing staged, nothing committed.
    expect(git('diff', '--cached', '--name-only')).toBe('')
  })

  it('are named from the folder the session is in, not from the top of the repository', async () => {
    const [line] = await openWorktrees({ ...o, cwd: join(top, 'src'), count: 1 })
    if (!line) throw new Error('no worktree')
    writeFileSync(join(line.cwd, 'b.js'), 'theirs\n')
    writeFileSync(join(line.dir, 'top.js'), 'theirs\n')
    const got = await bring(
      { ...o, cwd: join(top, 'src') },
      line,
      join(base, 'home/x.patch'),
      async () => {},
    )
    expect(got.map((f) => f.path)).toEqual(['b.js', '../top.js'])
  })

  it('bring in nothing when the person changed the same place meanwhile', async () => {
    const [line] = await openWorktrees({ ...o, count: 1 })
    if (!line) throw new Error('no worktree')
    writeFileSync(join(line.dir, 'src/a.js'), 'one\ntheirs\nthree\n')
    writeFileSync(join(line.dir, 'src/b.js'), 'theirs\n')
    put('src/a.js', 'one\nmine\nthree\n')
    await expect(
      bring(o, line, join(base, 'home/x.patch'), async () => {
        throw new Error('nothing may be written')
      }),
    ).rejects.toThrow(/Nothing was brought in; its work is in .*shop\.race-1/)
    expect(read(join(top, 'src/a.js'))).toBe('one\nmine\nthree\n')
    expect(read(join(top, 'src/b.js'))).toBe('b\n')
    expect(read(join(line.dir, 'src/a.js'))).toBe('one\ntheirs\nthree\n')
  })

  it('tell two lines apart, and go without touching the packages they share', async () => {
    const [first, second] = await openWorktrees({ ...o, count: 2 })
    if (!first || !second) throw new Error('no worktrees')
    writeFileSync(join(first.dir, 'src/b.js'), 'first\n')
    writeFileSync(join(second.dir, 'src/b.js'), 'second\n')
    expect((await patchOf(o, first, second)).toString()).toContain('-second\n+first')
    await removeWorktree(o, first)
    expect(existsSync(first.dir)).toBe(false)
    expect(existsSync(second.dir)).toBe(true)
    expect(read(join(top, 'node_modules/left/index.js'))).toBe('installed')
    await removeWorktree(o, second)
    expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1)
  })

  it('never take a folder that was there, and leave none behind when it fails', async () => {
    mkdirSync(join(base, 'shop.race-1'))
    writeFileSync(join(base, 'shop.race-1/keep'), 'mine')
    const [line] = await openWorktrees({ ...o, count: 1 })
    expect(line?.dir).toBe(join(base, 'shop.race-2'))
    expect(read(join(base, 'shop.race-1/keep'))).toBe('mine')
  })

  it("are trusted each time, whatever an earlier one's folder of that name was, removed by hand too", async () => {
    const trusts = async (n: number) => {
      const [one] = await openWorktrees({ ...o, count: 1 })
      if (!one) throw new Error('no worktree')
      expect(one.dir).toBe(join(base, 'shop.race-1'))
      const repo = await repoOf(one.cwd, join(o.home, `line-${n}`), o.home)
      return { one, top: repo.top, untrusted: repo.untrusted }
    }
    const first = await trusts(1)
    expect(first).toMatchObject({ top: first.one.dir, untrusted: undefined })
    await removeWorktree(o, first.one)
    const second = await trusts(2)
    expect(second).toMatchObject({ top: second.one.dir, untrusted: undefined })
    rmSync(second.one.dir, { recursive: true })
    const third = await trusts(3)
    expect(third).toMatchObject({ top: third.one.dir, untrusted: undefined })
  })

  it('run no hook of the repository', async () => {
    const hook = join(top, '.git/hooks/post-checkout')
    writeFileSync(hook, `#!/bin/sh\ntouch ${join(base, 'ran')}\n`, { mode: 0o755 })
    await openWorktrees({ ...o, count: 1 })
    expect(existsSync(join(base, 'ran'))).toBe(false)
  })

  it('say why where there is no repository or no commit', async () => {
    rmSync(join(top, '.git'), { recursive: true })
    await expect(openWorktrees({ ...o, count: 1 })).rejects.toThrow(/needs a git repository/)
  })
})

describe('what a race left behind', () => {
  const at = (id: string) => {
    const shellDir = join(projectDir(o.home, top), id, 'shell')
    mkdirSync(shellDir, { recursive: true })
    return { ...o, shellDir }
  }
  const left = async (session = 'now') =>
    (await leftWorktrees({ home: o.home, cwd: top, session })).map(({ tree }) => tree.dir)

  it('is known by its record, not by its name, until it is removed or said to stay', async () => {
    git('worktree', 'add', '-q', '--detach', join(base, 'shop.race-1'))
    const [first, second] = await openWorktrees({ ...at('killed'), count: 2 })
    if (!first || !second) throw new Error('no worktrees')
    expect(first.dir).toBe(join(base, 'shop.race-2'))
    expect(await left()).toEqual([first.dir, second.dir])
    await removeWorktree(at('killed'), first)
    expect(await left()).toEqual([second.dir])
    await forgetWorktree(at('killed'), second)
    expect(await left()).toEqual([])
    expect(existsSync(second.dir)).toBe(true)
  })

  it('leaves no record of one git could not make: a folder of that name is not the race’s', async () => {
    put('.git/worktrees', 'in the way')
    await expect(openWorktrees({ ...at('killed'), count: 1 })).rejects.toThrow(/worktree/)
    mkdirSync(join(base, 'shop.race-1'))
    expect(await left()).toEqual([])
  })

  it('is not offered while its session is in use, but is to that session itself', async () => {
    const [one] = await openWorktrees({ ...at('busy'), count: 1 })
    await takeLock(join(projectDir(o.home, top), 'busy.lock'), 'busy', top)
    expect(await left()).toEqual([])
    expect(await left('busy')).toEqual([one?.dir])
  })

  it('counts one git was still making, which can go too; one removed by hand is forgotten', async () => {
    const where = at('killed')
    const [one] = await openWorktrees({ ...where, count: 1 })
    if (!one) throw new Error('no worktree')
    // As a kill in the middle of `git worktree add` leaves it: locked by git, and only named in the record.
    git('worktree', 'lock', '--reason', 'initializing', one.dir)
    writeFileSync(
      join(where.shellDir, '../race.json'),
      JSON.stringify([
        { ...one, gitDir: '', base: '', links: [] },
        { ...one, dir: join(base, 'shop.race-7') },
      ]),
    )
    const [found, ...more] = await leftWorktrees({ home: o.home, cwd: top, session: 'now' })
    if (!found) throw new Error('nothing left')
    expect(more).toEqual([])
    await removeWorktree(found.where, found.tree)
    expect(existsSync(one.dir)).toBe(false)
    expect(existsSync(join(where.shellDir, '../race.json'))).toBe(false)
  })
})
