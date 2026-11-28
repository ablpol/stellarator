import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { hands } from '../../src/safety/hands.js'
import { forkSession, openSession } from '../../src/session/session.js'

// The hands-off guard's state is the session's (<session>/shell): a fork carries it, so the fork trusts no repo
// the parent did not, and keeps holding what the parent held. A sandboxed command is stood in for by running
// what it would run directly: the guard's own git runs out here either way.
let root: string
let home: string
let project: string
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

beforeEach(async () => {
  // Outside the temporary folder, which every project's commands may write: a repo there is not read.
  const base = (await realpath(tmpdir())).startsWith('/var/tmp') ? homedir() : '/var/tmp'
  root = await realpath(await mkdtemp(join(base, 'stellarator-fork-guard-')))
  home = join(root, 'home')
  project = join(root, 'project')
  await mkdir(project, { recursive: true })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const guardOf = (dir: string) => hands({ project, stateDir: join(dir, 'shell'), home })

test('a fork does not run git on a repo a command of the parent made after the first look', async () => {
  const parent = await openSession({ home, cwd: project })
  await writeFile(join(project, 'a.txt'), 'one\n')
  // The first look: not a git project.
  expect((await guardOf(parent.dir).person()).off).toBe('not a git project')
  // A sandboxed command then makes a repo whose clean filter would run whatever it names.
  const marker = join(root, 'marker')
  git('init', '-q')
  git('add', 'a.txt')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one')
  git('config', 'filter.x.clean', `sh -c 'touch ${marker}; cat'`)
  await writeFile(join(project, '.gitattributes'), '* filter=x\n')
  await writeFile(join(project, 'a.txt'), 'two\n')
  // The parent still trusts no repo.
  expect((await guardOf(parent.dir).person()).off).toBe('not a git project')
  expect(existsSync(marker)).toBe(false)

  const fork = await forkSession({ home, cwd: project, from: parent })
  const held = await guardOf(fork.dir).person()
  expect(existsSync(marker)).toBe(false)
  expect(held.off).toBe('not a git project')
})

test('a fork keeps holding a file the parent held after a command made git ignore it', async () => {
  await writeFile(join(project, 'a.txt'), 'one\n')
  git('init', '-q')
  git('add', 'a.txt')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one')
  const parent = await openSession({ home, cwd: project })
  const notes = join(project, 'notes.txt')
  await writeFile(notes, 'the person’s notes\n')
  expect((await guardOf(parent.dir).person()).files).toEqual([notes])
  // A command makes git ignore it: the parent keeps holding it.
  await writeFile(join(project, '.gitignore'), 'notes.txt\n')
  expect((await guardOf(parent.dir).person()).files).toContain(notes)

  const fork = await forkSession({ home, cwd: project, from: parent })
  expect((await guardOf(fork.dir).person()).files).toContain(notes)
  expect(JSON.parse(await readFile(join(fork.dir, 'shell', 'repo.json'), 'utf8'))).toMatchObject({
    top: project,
  })
})
