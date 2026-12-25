import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { branchOf, pushKey, pushOf } from '../../src/tui/git.js'

let dir: string
beforeEach(async () => {
  // Outside the temporary folder, which every project's commands may write: the guard reads no repo there.
  const base = (await realpath(tmpdir())).startsWith('/var/tmp') ? homedir() : '/var/tmp'
  dir = await realpath(await mkdtemp(join(base, 'stellarator-git-')))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

test('a repository: the branch, from a folder below its root too, and a new one once HEAD changes', async () => {
  await mkdir(join(dir, '.git'))
  await mkdir(join(dir, 'src', 'deep'), { recursive: true })
  await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  expect(branchOf(dir)).toBe('main')
  expect(branchOf(join(dir, 'src', 'deep'))).toBe('main')
  // A checkout in another terminal rewrites HEAD; its new time is what the cache keys on.
  await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n')
  const later = new Date(Date.now() + 5000)
  await utimes(join(dir, '.git', 'HEAD'), later, later)
  expect(branchOf(dir)).toBe('feature/x')
})

test('a detached HEAD shows as @ and 7 characters of its commit', async () => {
  await mkdir(join(dir, '.git'))
  await writeFile(join(dir, '.git', 'HEAD'), `${SHA}\n`)
  expect(branchOf(dir)).toBe('@a1b2c3d')
})

test('a worktree: the .git file names the folder that holds its HEAD', async () => {
  const gitdir = join(dir, 'main-repo', '.git', 'worktrees', 'wt')
  await mkdir(gitdir, { recursive: true })
  await writeFile(join(gitdir, 'HEAD'), 'ref: refs/heads/wt-branch\n')
  await mkdir(join(dir, 'wt'))
  // Relative, as git writes it for a relative worktree, and absolute.
  await writeFile(join(dir, 'wt', '.git'), 'gitdir: ../main-repo/.git/worktrees/wt\n')
  expect(branchOf(join(dir, 'wt'))).toBe('wt-branch')
  await writeFile(join(dir, 'wt', '.git'), `gitdir: ${gitdir}\n`)
  expect(branchOf(join(dir, 'wt'))).toBe('wt-branch')
})

test('no repository, or a HEAD that reads as neither, gives null', async () => {
  expect(branchOf(dir)).toBeNull()
  await mkdir(join(dir, '.git'))
  expect(branchOf(dir)).toBeNull()
  await writeFile(join(dir, '.git', 'HEAD'), 'nonsense\n')
  expect(branchOf(dir)).toBeNull()
})

// HEAD and the .git file are read in the first render and every 2 s, synchronously: a file that
// never ends, never opens or is huge must give no branch at once, not hang or abort the process.
const hasMkfifo = spawnSync('mkfifo', ['--version']).status === 0

test.skipIf(!hasMkfifo)('a .git that is a FIFO gives no branch and does not block', async () => {
  expect(spawnSync('mkfifo', [join(dir, '.git')]).status).toBe(0)
  expect(branchOf(dir)).toBeNull()
})

test.skipIf(process.platform !== 'linux')(
  'a HEAD linked to /dev/zero gives no branch',
  async () => {
    await mkdir(join(dir, '.git'))
    await symlink('/dev/zero', join(dir, '.git', 'HEAD'))
    expect(branchOf(dir)).toBeNull()
  },
)

test('a .git file of 1 MB gives no branch', async () => {
  await writeFile(join(dir, '.git'), `gitdir: ${dir}/x\n${'a'.repeat(1 << 20)}`)
  await mkdir(join(dir, 'x'))
  await writeFile(join(dir, 'x', 'HEAD'), 'ref: refs/heads/main\n')
  expect(branchOf(dir)).toBeNull()
})

test('what is pushed, from local git alone: nothing without an upstream, then pushed, then how many to push', async () => {
  const work = join(dir, 'work')
  await mkdir(work)
  const git = (...args: string[]) => {
    const run = spawnSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
    expect(run.status, String(run.stderr)).toBe(0)
  }
  const commit = () => git('commit', '-q', '--allow-empty', '-m', 'x')
  const push = () => pushOf(work, join(dir, 'shell'), join(dir, 'home'), 'main')
  git('init', '-q', '-b', 'main')
  commit()
  spawnSync('git', ['init', '-q', '--bare', join(dir, 'remote.git')])
  git('remote', 'add', 'origin', join(dir, 'remote.git'))
  expect(await push()).toBeNull()
  const upstream = 'refs/remotes/origin/main'
  // What was just done changes the key, so the band asks again; nothing done, nothing asked.
  let key = pushKey(work, 'main')
  const changed = (ref?: string) => {
    const now = pushKey(work, 'main', ref)
    expect(now).not.toBe(key)
    expect(pushKey(work, 'main', ref)).toBe(now)
    key = now
  }
  git('push', '-q', '-u', 'origin', 'main')
  changed()
  expect(await push()).toEqual({ branch: 'main', upstream, words: 'pushed' })
  key = pushKey(work, 'main', upstream)
  commit()
  changed(upstream)
  commit()
  changed(upstream)
  expect((await push())?.words).toBe('2 to push')
  git('push', '-q')
  changed(upstream)
  expect((await push())?.words).toBe('pushed')
  commit()
  // The remote is not there any more: what was last known still stands, since nobody is asked.
  await rm(join(dir, 'remote.git'), { recursive: true })
  expect((await push())?.words).toBe('1 to push')
  // A worktree shares its branches with the others; a detached HEAD has none.
  git('worktree', 'add', '-q', '-b', 'side', join(dir, 'side'))
  const side = pushKey(join(dir, 'side'), 'side')
  spawnSync('git', [
    '-C',
    join(dir, 'side'),
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'x',
  ])
  expect(pushKey(join(dir, 'side'), 'side')).not.toBe(side)
  expect(pushKey(work, '@a1b2c3d')).toBeNull()
  // A branch that follows another one here was sent nowhere, so nothing is said of it.
  git('branch', '-q', '--track', 'local', 'main')
  expect(await pushOf(work, join(dir, 'shell'), join(dir, 'home'), 'local')).toBeNull()
  git('update-ref', '-d', upstream)
  expect(await push()).toBeNull()
})

test('a repository the guard does not trust is not asked what is pushed', async () => {
  const work = join(dir, 'work')
  await mkdir(work)
  const run = (...args: string[]) => spawnSync('git', ['-C', work, ...args])
  const of = (n: number) => pushOf(work, join(dir, `shell${n}`), join(dir, `home${n}`), 'main')
  // The first look finds no repository, so one that appears later may be a command's.
  expect(await of(1)).toBeNull()
  run('init', '-q', '-b', 'main')
  run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x')
  run('update-ref', 'refs/remotes/origin/main', 'HEAD')
  run('config', 'branch.main.remote', 'origin')
  run('config', 'branch.main.merge', 'refs/heads/main')
  run('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  expect(await of(1)).toBeNull()
  expect((await of(2))?.words).toBe('pushed')
})
