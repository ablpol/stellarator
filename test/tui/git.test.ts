import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { branchOf } from '../../src/tui/git.js'

let dir: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-git-')))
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
