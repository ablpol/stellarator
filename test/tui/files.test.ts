import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { projectFiles } from '../../src/tui/files.js'

// Outside the temporary directory, where a repo's .git is one a command could write and git is not run on it.
const base = (await realpath(tmpdir())).startsWith('/var/tmp') ? homedir() : '/var/tmp'
let dir: string
/** Stellarator's folder, where the project's trusted repo is recorded. */
let home: string
/** The session's shell folder, <home>/sessions/<project>/<id>/shell, where the guard remembers the repo it trusts. */
let shell: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(base, 'stellarator-files-')))
  home = await mkdtemp(join(tmpdir(), 'stellarator-files-home-'))
  shell = join(home, 'sessions', 'p', 'id', 'shell')
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

const put = async (path: string, text = 'x') => {
  await mkdir(join(dir, path, '..'), { recursive: true })
  await writeFile(join(dir, path), text)
}

test('in a git repository: tracked and untracked files, ignored ones left out', async () => {
  execFileSync('git', ['init', '-q'], { cwd: dir })
  await put('.gitignore', 'dist/\n')
  await put('src/a.ts')
  await put('dist/out.js')
  await put('notes.md')
  execFileSync('git', ['add', 'src/a.ts', '.gitignore'], { cwd: dir })
  expect((await projectFiles(dir, shell, home)).sort()).toEqual([
    '.gitignore',
    'notes.md',
    'src/a.ts',
  ])
})

test('outside git: a walk that skips dot-folders and node_modules', async () => {
  await put('src/a.ts')
  await put('.env.example')
  await put('.cache/x.txt')
  await put('node_modules/lib/index.js')
  expect((await projectFiles(dir, shell, home)).sort()).toEqual(['.env.example', 'src/a.ts'])
})

test('the list is kept for 5 seconds', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  await put('a.txt')
  expect(await projectFiles(dir, shell, home)).toEqual(['a.txt'])
  await put('b.txt')
  expect(await projectFiles(dir, shell, home)).toEqual(['a.txt'])
  vi.setSystemTime(Date.now() + 5001)
  expect((await projectFiles(dir, shell, home)).sort()).toEqual(['a.txt', 'b.txt'])
})

test('a list still being made is kept until it is done, however long that takes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  execFileSync('git', ['init', '-q'], { cwd: dir })
  await put('a.txt')
  const first = projectFiles(dir, shell, home)
  vi.setSystemTime(Date.now() + 6000)
  expect(projectFiles(dir, shell, home)).toBe(first)
  expect(await first).toEqual(['a.txt'])
  // The 5 seconds count from when it was done.
  vi.setSystemTime(Date.now() + 4000)
  expect(projectFiles(dir, shell, home)).toBe(first)
})

test('a repository with more files than the cap lists the cap, ignored files still left out', async () => {
  execFileSync('git', ['init', '-q'], { cwd: dir })
  await put('.gitignore', 'secret/\n')
  await put('secret/key.txt')
  await mkdir(join(dir, 'many'))
  const names = Array.from({ length: 20_010 }, (_, i) => `many/file-${i}.txt`)
  for (let i = 0; i < names.length; i += 1000) {
    await Promise.all(names.slice(i, i + 1000).map((name) => writeFile(join(dir, name), '')))
  }
  const files = await projectFiles(dir, shell, home)
  expect(files).toHaveLength(20_000)
  expect(files.some((file) => file.startsWith('secret/'))).toBe(false)
  expect(files.every((file) => file === '.gitignore' || /^many\/file-\d+\.txt$/.test(file))).toBe(
    true,
  )
}, 30_000)

test('a git that hangs is stopped after 5 s, and what it listed by then is the answer', async () => {
  // An index git waits on for ever, as on a slow network mount: it has listed nothing by then.
  execFileSync('git', ['init', '-q'], { cwd: dir })
  await put('a.txt')
  execFileSync('mkfifo', [join(dir, '.git', 'index')])
  const started = Date.now()
  expect(await projectFiles(dir, shell, home)).toEqual([])
  expect(Date.now() - started).toBeGreaterThanOrEqual(4900)
}, 20_000)
