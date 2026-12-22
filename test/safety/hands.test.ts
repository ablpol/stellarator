import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { gone, hands, type Wrote } from '../../src/safety/hands.js'

// The person-owned set on real git repos, no sandbox. The repos live outside the temporary directory: a repo
// whose .git a command could write is not trusted (its own test puts one there).
const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
const root = realpathSync(mkdtempSync(join(base, 'stellarator-hands-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
/** Stellarator's folder, where each project's trusted repo is recorded at its first look. */
const stHome = join(root, 'st-home')

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.email=p@x', '-c', 'user.name=p', '-c', 'protocol.file.allow=always', ...args],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
  )
const body = (name: string, n = 20) =>
  Array.from({ length: n }, (_, i) => `def ${name}_${i}(value):\n    return value + ${i}\n\n`).join(
    '',
  )

let n = 0
let project = ''
let stateDir = ''
/** The fake ledger, shaped like the session's written.jsonl rows: per real path, oldest first. */
let rows = new Map<string, Wrote[]>()
const wrote = (abs: string) => rows.get(abs) ?? []
const at = (rel: string) => join(project, rel)
const put = (rel: string, text: string) => {
  mkdirSync(dirname(at(rel)), { recursive: true })
  writeFileSync(at(rel), text)
}
/** What the agent's edit or write does: the ledger gets what it began from and what it left. */
const tool = (rel: string, text: string) => {
  const from = existsSync(at(rel)) ? sha(readFileSync(at(rel))) : null
  put(rel, text)
  rows.set(at(rel), [...wrote(at(rel)), { from, hash: sha(text) }])
}
const open = (o: { project?: string; home?: string } = {}) =>
  hands({ project: o.project ?? project, stateDir, home: o.home ?? stHome, wrote })
/** The person-owned set, as paths relative to the project. */
const person = async (h = open()) =>
  (await h.person()).files.map((f) => f.slice(project.length + 1)).sort()
/** A sandboxed command that ended within its call: `work` is what it did. */
const command = async (h: ReturnType<typeof hands>, work: () => void) => {
  const held = await h.person()
  work()
  await h.ended(held)
}

/**
 * The probes' project: three committed files in src, the agent changed src/c.py and made src/d.py, and the
 * person has 45 uncommitted lines in src/a.py, one changed line in src/b.py and an untracked notes.txt.
 */
beforeEach(() => {
  n += 1
  project = join(root, `p${n}`)
  stateDir = join(root, `state${n}`)
  rows = new Map()
  mkdirSync(stateDir)
  for (const name of 'abc') put(`src/${name}.py`, body(name))
  put('templates/a.py', '# template\n')
  put('.gitignore', 'build/\n*.log\n')
  git(project, 'init', '-q')
  git(project, 'add', '-A')
  git(project, 'commit', '-qm', 'init')
  tool('src/c.py', `${readFileSync(at('src/c.py'))}def agent_added(value):\n    return value * 2\n`)
  tool('src/d.py', 'def agent_new(value):\n    return value\n')
  appendFileSync(
    at('src/a.py'),
    Array.from(
      { length: 15 },
      (_, i) => `def person_${i}(value):\n    return value - ${i}\n\n`,
    ).join(''),
  )
  put('src/b.py', body('b').replace('b_3(value):', 'b_3(value, scale=1):'))
  put('notes.txt', Array.from({ length: 40 }, (_, i) => `design note ${i}\n`).join(''))
})

const MINE = ['notes.txt', 'src/a.py', 'src/b.py']

describe('the list', () => {
  it('holds a modified file, a staged file, an untracked file in a new folder and both sides of a rename', async () => {
    put('staged.py', 'x = 1\n')
    git(project, 'add', 'staged.py')
    put('new/deep/file.py', 'y = 2\n')
    git(project, 'mv', 'templates/a.py', 'templates/b.py')
    // The old name of the rename, there again as a file of the person's.
    put('templates/a.py', '# mine now\n')
    expect(await person()).toEqual(
      [...MINE, 'new/deep/file.py', 'staged.py', 'templates/a.py', 'templates/b.py'].sort(),
    )
  })

  it('gives absolute real paths, and the agent’s own files are not in it', async () => {
    const held = await open().person()
    expect(held.files.sort()).toEqual(MINE.map(at))
    expect(held).toMatchObject({ unheld: 0, linked: [] })
    expect(held.off).toBeUndefined()
  })

  it('leaves out ignored files, deleted files and links', async () => {
    put('build/o.o', 'obj\n')
    put('app.log', 'run\n')
    rmSync(at('templates/a.py'))
    symlinkSync(at('notes.txt'), at('link.txt'))
    symlinkSync('/etc/hostname', at('outside.txt'))
    expect(await person()).toEqual(MINE)
  })

  it('holds nothing in a folder that holds Stellarator’s home: it is wide, with no first look', async () => {
    put('.stellarator/sessions/s/state.json', '{}\n')
    const held = await open({ home: at('.stellarator') }).person()
    expect(held).toMatchObject({ files: [], off: 'not a git project' })
  })

  it('leaves out a folder that became a link to somewhere outside the project', async () => {
    const outside = join(root, `outside${n}`)
    mkdirSync(outside)
    writeFileSync(join(outside, 'a.py'), 'elsewhere\n')
    rmSync(at('templates'), { recursive: true })
    symlinkSync(outside, at('templates'))
    expect(await person()).toEqual(MINE)
  })

  it('leaves out a submodule’s and a nested repo’s files', async () => {
    const lib = join(root, `lib${n}`)
    mkdirSync(lib)
    writeFileSync(join(lib, 'lib.py'), 'lib = 1\n')
    git(lib, 'init', '-q')
    git(lib, 'add', '-A')
    git(lib, 'commit', '-qm', 'lib')
    git(project, 'submodule', '--quiet', 'add', lib, 'vendor/lib')
    git(project, 'commit', '-qm', 'submodule')
    appendFileSync(at('vendor/lib/lib.py'), 'changed = 1\n')
    put('vendor/lib/new.py', 'new = 1\n')
    put('nested/file.py', 'nested = 1\n')
    git(at('nested'), 'init', '-q')
    expect(await person()).toEqual(MINE)
  })

  it('reads names with spaces and newlines, and counts a name that is not UTF-8 as not held', async () => {
    put('my notes.txt', 'a\n')
    put('line\nbreak.txt', 'b\n')
    put('émigré.txt', 'c\n')
    // APFS takes no name that is not UTF-8 (EILSEQ): on such a disk there is no such file to count.
    let bad = 1
    try {
      writeFileSync(
        Buffer.concat([Buffer.from(`${project}/bad-`), Buffer.from([0xff, 0xfe])]),
        'd\n',
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EILSEQ') throw error
      bad = 0
    }
    const held = await open().person()
    expect(held.files.map((f) => f.slice(project.length + 1)).sort()).toEqual(
      [...MINE, 'my notes.txt', 'line\nbreak.txt', 'émigré.txt'].sort(),
    )
    expect(held.unheld).toBe(bad)
  })

  it('works from a project in a subfolder of its repo, and holds only that folder’s files', async () => {
    const h = hands({ project: at('src'), stateDir, home: stHome, wrote })
    expect((await h.person()).files.sort()).toEqual([at('src/a.py'), at('src/b.py')])
  })

  it('names a file that has a second name', async () => {
    linkSync(at('notes.txt'), join(root, `second-name-${n}`))
    expect((await open().person()).linked).toEqual([at('notes.txt')])
  })

  it('holds at most 500 files, changed tracked files first, and says how many are not held', async () => {
    mkdirSync(at('many'))
    for (let i = 0; i < 505; i++) writeFileSync(at(`many/f${i}.txt`), `${i}\n`)
    const held = await open().person()
    expect(held.files).toHaveLength(500)
    expect(held.files).toEqual(expect.arrayContaining([at('src/a.py'), at('src/b.py')]))
    // 2 changed tracked files, then 498 of the 506 untracked ones.
    expect(held.unheld).toBe(8)
  })
})

describe('the window, from its start', () => {
  it('a file older than the command that only now shows as changed is the person’s', async () => {
    // Ignored, so not listed when the command begins; the person then drops the ignore rule while it runs.
    put('old.log', 'the person wrote this long before\n')
    await new Promise((r) => setTimeout(r, 50))
    const h = open()
    await command(h, () => put('.gitignore', 'build/\n'))
    expect((await h.person()).files).toContain(at('old.log'))
  })
})

describe('the chain of the agent’s writes', () => {
  it('a clean file the agent edited twice and a file it made are the agent’s', async () => {
    tool('templates/a.py', '# template v2\n')
    tool('templates/a.py', '# template v3\n')
    tool('src/e.py', 'def e(value):\n    return value\n')
    expect(await person()).toEqual(MINE)
  })

  it('keeps its own ledger of the file tools’ writes, across sessions on the same state folder', async () => {
    // This guard knows nothing of the fake ledger: the fixture's src/c.py and src/d.py look like the person's.
    const mineHere = [...MINE, 'src/c.py', 'src/d.py']
    const h = hands({ project, stateDir, home: stHome })
    const made = at('src/e.py')
    writeFileSync(made, 'e = 1\n')
    await h.wrote(made, null, Buffer.from('e = 1\n'))
    const template = at('templates/a.py')
    const old = readFileSync(template)
    writeFileSync(template, '# v2\n')
    await h.wrote(template, old, Buffer.from('# v2\n'))
    // Over the person's work: recorded, and still theirs.
    const mine = readFileSync(at('src/a.py'))
    writeFileSync(at('src/a.py'), `${mine}# agent\n`)
    await h.wrote(at('src/a.py'), mine, Buffer.from(`${mine}# agent\n`))
    expect((await h.person()).files.map((f) => f.slice(project.length + 1)).sort()).toEqual(
      mineHere,
    )
    const later = hands({ project, stateDir, home: stHome })
    expect((await later.person()).files.map((f) => f.slice(project.length + 1)).sort()).toEqual(
      mineHere,
    )
    // The person changes the file the agent made: theirs from then on.
    writeFileSync(made, 'e = 2\n')
    expect((await later.person()).files).toContain(made)
  })

  it('a file the agent edited over the person’s changes stays the person’s', async () => {
    tool(
      'src/a.py',
      readFileSync(at('src/a.py'), 'utf8').replace('a_3(value):', 'a_3(value, k=1):'),
    )
    expect(await person()).toEqual(MINE)
    // And after a second edit on top of the first.
    tool(
      'src/a.py',
      readFileSync(at('src/a.py'), 'utf8').replace('a_4(value):', 'a_4(value, k=1):'),
    )
    expect(await person()).toEqual(MINE)
  })

  it('a row from X to X (a snapshot that changed nothing) leaves the file the person’s', async () => {
    const d = sha(readFileSync(at('notes.txt')))
    rows.set(at('notes.txt'), [{ from: d, hash: d }])
    expect(await person()).toEqual(MINE)
  })

  it('a row without `from` proves nothing', async () => {
    put('templates/a.py', '# who wrote this\n')
    rows.set(at('templates/a.py'), [{ hash: sha('# who wrote this\n') }])
    expect(await person()).toEqual([...MINE, 'templates/a.py'].sort())
  })

  it('the person’s edit between two agent writes makes the file the person’s', async () => {
    tool('templates/a.py', '# template v2\n')
    put('templates/a.py', '# template v2\n# and my line\n')
    expect(await person()).toEqual([...MINE, 'templates/a.py'].sort())
    tool('templates/a.py', '# template v3\n# and my line\n')
    expect(await person()).toEqual([...MINE, 'templates/a.py'].sort())
  })

  it('the person’s edit after the agent’s last write makes the file the person’s', async () => {
    appendFileSync(at('src/d.py'), '# my note\n')
    expect(await person()).toEqual([...MINE, 'src/d.py'].sort())
  })

  it('bytes an earlier agent write left (a rewind put them back) are the agent’s', async () => {
    tool('templates/a.py', '# template v2\n')
    tool('templates/a.py', '# template v3\n')
    put('templates/a.py', '# template v2\n')
    expect(await person()).toEqual(MINE)
  })

  it('asks git for the committed bytes once per file', async () => {
    const h = open()
    tool('templates/a.py', '# template v2\n')
    expect(await person(h)).toEqual(MINE)
    // A new commit that holds other bytes: the file was already found to be the agent's.
    const lines = readFileSync(join(stateDir, 'left.jsonl'), 'utf8').trim().split('\n')
    expect(lines.map((l) => JSON.parse(l).path)).toContain(at('templates/a.py'))
    expect(await person(h)).toEqual(MINE)
    expect(readFileSync(join(stateDir, 'left.jsonl'), 'utf8').trim().split('\n')).toEqual(lines)
  })
})

describe('the window of a finished command', () => {
  it('a file a finished command made is the agent’s, also with an old date', async () => {
    const h = open()
    await command(h, () => {
      put('gen.py', 'one\n')
      put('old.py', 'old\n')
      utimesSync(at('old.py'), new Date('2020-01-01'), new Date('2020-01-01'))
    })
    expect(await person(h)).toEqual(MINE)
    // It stays the agent's for later commands, and through the agent's own edit of it.
    expect(await person(h)).toEqual(MINE)
    tool('gen.py', 'one\ntwo\n')
    expect(await person(h)).toEqual(MINE)
  })

  it('a clean file a finished command changed is the agent’s', async () => {
    const h = open()
    await command(h, () => appendFileSync(at('templates/a.py'), '# generated\n'))
    expect(await person(h)).toEqual(MINE)
  })

  it('a file that was the person’s when the command began stays theirs whatever its ctime', async () => {
    const h = open()
    // The person saves while the command runs: src/b.py in place, notes.txt by rename (a new inode).
    await command(h, () => {
      appendFileSync(at('src/b.py'), 'def person_late(value):\n    return value\n')
      put('notes.tmp', 'a new note\n')
      renameSync(at('notes.tmp'), at('notes.txt'))
    })
    expect(await person(h)).toEqual(MINE)
  })

  it('the person’s file moved with its folder by the command stays theirs at its new path', async () => {
    const h = open()
    await command(h, () => renameSync(at('src'), at('old')))
    expect(await person(h)).toEqual(['notes.txt', 'old/a.py', 'old/b.py'])
  })

  it('the person’s change after the command ended is theirs', async () => {
    const h = open()
    await command(h, () => put('gen.py', 'one\n'))
    await new Promise((r) => setTimeout(r, 30))
    appendFileSync(at('gen.py'), 'my line\n')
    expect(await person(h)).toEqual([...MINE, 'gen.py'].sort())
  })

  it('a job still running when its call returned leaves no window', async () => {
    const h = open()
    await h.person()
    put('gen.py', 'one\n')
    expect(await person(h)).toEqual([...MINE, 'gen.py'].sort())
  })

  it('a file a command left unreadable is held, and later commands still run', async () => {
    const h = open()
    await command(h, () => {
      put('locked.txt', 'x\n')
      chmodSync(at('locked.txt'), 0)
    })
    // As root every file is readable: the file is then simply the agent's.
    const readable = process.getuid?.() === 0
    expect(await person(h)).toEqual(readable ? MINE : [...MINE, 'locked.txt'].sort())
    expect(await person(h)).toEqual(readable ? MINE : [...MINE, 'locked.txt'].sort())
  })

  it('survives a new hands() on the same state folder, and is used once', async () => {
    await command(open(), () => put('gen.py', 'one\n'))
    expect(existsSync(join(stateDir, 'window.json'))).toBe(true)
    expect(await person(open())).toEqual(MINE)
    expect(existsSync(join(stateDir, 'window.json'))).toBe(false)
    expect(await person(open())).toEqual(MINE)
  })
})

describe('git runs nothing a command could have written', () => {
  it('a core.fsmonitor script in the repo’s config does not run', async () => {
    const marker = join(root, `ran-${n}`)
    const script = join(root, `fsmonitor-${n}.sh`)
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`)
    chmodSync(script, 0o755)
    git(project, 'config', 'core.fsmonitor', script)
    expect(await person()).toEqual(MINE)
    expect(existsSync(marker)).toBe(false)
    // The config is honoured by a plain status: the script is real.
    git(project, 'status')
    expect(existsSync(marker)).toBe(true)
  })

  it('a submodule’s own fsmonitor does not run', async () => {
    const marker = join(root, `ran-${n}`)
    const script = join(root, `fsmonitor-${n}.sh`)
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`)
    chmodSync(script, 0o755)
    const lib = join(root, `lib${n}`)
    mkdirSync(lib)
    writeFileSync(join(lib, 'lib.py'), 'lib = 1\n')
    git(lib, 'init', '-q')
    git(lib, 'add', '-A')
    git(lib, 'commit', '-qm', 'lib')
    git(project, 'submodule', '--quiet', 'add', lib, 'vendor/lib')
    git(project, 'commit', '-qm', 'submodule')
    git(at('vendor/lib'), 'config', 'core.fsmonitor', script)
    appendFileSync(at('vendor/lib/lib.py'), 'changed = 1\n')
    expect(await person()).toEqual(MINE)
    expect(existsSync(marker)).toBe(false)
  })

  it('a linked worktree whose repo lies where commands can write is not read', async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-hands-tmp-')))
    try {
      writeFileSync(join(top, 'a.txt'), 'a\n')
      git(top, 'init', '-q')
      git(top, 'add', '-A')
      git(top, 'commit', '-qm', 'init')
      // The worktree is out of commands' reach; its git dir and the common dir are not.
      const tree = join(root, `tree${n}`)
      git(top, 'worktree', 'add', '-q', tree)
      writeFileSync(join(tree, 'a.txt'), 'mine\n')
      const h = hands({ project: tree, stateDir, home: stHome, wrote })
      expect(await h.person()).toMatchObject({ files: [], off: expect.stringContaining('.git') })
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })

  it('a linked worktree of a repo out of commands’ reach is read', async () => {
    const tree = join(root, `tree${n}`)
    git(project, 'worktree', 'add', '-q', tree)
    writeFileSync(join(tree, 'src', 'a.py'), 'mine\n')
    const h = hands({ project: tree, stateDir, home: stHome, wrote })
    expect((await h.person()).files).toEqual([join(tree, 'src', 'a.py')])
  })

  it('a repo that appears after the session’s first command is not read', async () => {
    const bare = join(root, `plain${n}`)
    mkdirSync(bare)
    writeFileSync(join(bare, 'a.txt'), 'a\n')
    const h = hands({ project: bare, stateDir, home: stHome, wrote })
    expect(await h.person()).toMatchObject({ files: [], off: expect.stringContaining('not a git') })
    // A command makes a repo there, whose config could name a program.
    git(bare, 'init', '-q')
    expect(await h.person()).toMatchObject({ files: [], off: expect.stringContaining('not a git') })
    const again = hands({ project: bare, stateDir, home: stHome, wrote })
    expect(await again.person()).toMatchObject({ files: [] })
  })

  it('a repo whose .git lies in Stellarator’s folder, where commands write caches, is not read', async () => {
    const top = join(stHome, 'cache', `c${n}`)
    mkdirSync(join(top, 'sub'), { recursive: true })
    writeFileSync(join(top, 'sub', 'a.txt'), 'a\n')
    git(top, 'init', '-q')
    git(top, 'add', '-A')
    git(top, 'commit', '-qm', 'init')
    writeFileSync(join(top, 'sub', 'a.txt'), 'mine\n')
    const h = hands({ project: join(top, 'sub'), stateDir, home: stHome, wrote })
    expect(await h.person()).toMatchObject({ files: [], off: expect.stringContaining('.git') })
  })

  it('a repo whose .git lies where commands can write is not read', async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-hands-tmp-')))
    try {
      mkdirSync(join(top, 'sub'))
      writeFileSync(join(top, 'sub', 'a.txt'), 'a\n')
      git(top, 'init', '-q')
      const h = hands({ project: join(top, 'sub'), stateDir, home: stHome, wrote })
      expect(await h.person()).toMatchObject({ files: [], off: expect.stringContaining('.git') })
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })

  it('a temporary folder set at or above the project is shared only where a sandbox makes it writable: on Linux none does, and the files are held', async () => {
    // TMPDIR=/scratch/me with the project in /scratch/me/app: the Linux sandbox binds /tmp alone, and the
    // project's own sandbox and write tool leave such a folder alone on every system (`writableTmp`).
    const tmp = join(root, `tmp-${n}`)
    const top = join(tmp, 'app')
    mkdirSync(top, { recursive: true })
    writeFileSync(join(top, 'a.txt'), 'a\n')
    git(top, 'init', '-q')
    git(top, 'add', '-A')
    git(top, 'commit', '-qm', 'init')
    writeFileSync(join(top, 'a.txt'), 'mine\n')
    const saved = process.env.TMPDIR
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
    process.env.TMPDIR = tmp
    try {
      // Linux, whatever system runs the test.
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
      const held = await hands({ project: top, stateDir, home: stHome, wrote }).person()
      expect(held).toMatchObject({ files: [join(top, 'a.txt')] })
      expect(held.off).toBeUndefined()
      // On macOS another project's sandbox does bind that folder writable, so its commands reach this .git.
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
      const mac = await hands({
        project: top,
        stateDir: join(root, `mac-${n}`, 'shell'),
        home: join(root, `mac-home-${n}`),
        wrote,
      }).person()
      expect(mac.files).toEqual([])
      expect(mac.off).toMatch(/lies where commands can write/)
    } finally {
      Object.defineProperty(process, 'platform', platform)
      if (saved === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = saved
    }
  })

  it('nor is the project’s own .git, when the project itself lies where every session’s commands can write', async () => {
    // Under the temporary folder, another project's sandboxed command can make the repo or change its config.
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-hands-tmp-')))
    const marker = join(root, `ran-${n}`)
    try {
      writeFileSync(join(top, 'a.txt'), 'a\n')
      git(top, 'init', '-q')
      git(top, 'add', '-A')
      git(top, 'commit', '-qm', 'init')
      git(top, 'config', 'core.fsmonitor', `sh -c 'touch ${marker}'`)
      writeFileSync(join(top, 'a.txt'), 'mine\n')
      const h = hands({ project: top, stateDir, home: stHome, wrote })
      expect(await h.person()).toMatchObject({
        files: [],
        off: expect.stringContaining('lies where commands can write'),
      })
      expect(existsSync(marker)).toBe(false)
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })
})

describe('lines', () => {
  it('counts the person’s uncommitted lines per file', async () => {
    put('logo.bin', 'a\0b')
    put('empty.txt', '')
    put('no-newline.txt', 'one\ntwo')
    const h = open()
    const counts = await h.lines(
      ['src/a.py', 'src/b.py', 'notes.txt', 'logo.bin', 'empty.txt', 'no-newline.txt'].map(at),
    )
    expect(Object.fromEntries(counts)).toEqual({
      [at('src/a.py')]: 45,
      [at('src/b.py')]: 1,
      [at('notes.txt')]: 40,
      [at('logo.bin')]: null,
      [at('empty.txt')]: 0,
      [at('no-newline.txt')]: 2,
    })
  })

  it('takes a name that looks like a pattern as a name', async () => {
    put(':x.py', 'one\n')
    put('*.py', 'one\ntwo\n')
    const counts = await open().lines([':x.py', '*.py', 'src/a.py'].map(at))
    expect(Object.fromEntries(counts)).toEqual({
      [at(':x.py')]: 1,
      [at('*.py')]: 2,
      [at('src/a.py')]: 45,
    })
  })

  it('counts every line in a repo with no commit yet', async () => {
    const fresh = join(root, `fresh${n}`)
    mkdirSync(fresh)
    writeFileSync(join(fresh, 'a.txt'), 'one\ntwo\nthree\n')
    git(fresh, 'init', '-q')
    git(fresh, 'add', '-A')
    const h = hands({ project: fresh, stateDir, home: stHome, wrote })
    expect((await h.person()).files).toEqual([join(fresh, 'a.txt')])
    expect((await h.lines([join(fresh, 'a.txt')])).get(join(fresh, 'a.txt'))).toBe(3)
  })
})

describe('gone', () => {
  it('counts the lines of the old file that are missing from the new', () => {
    const before = readFileSync(at('src/a.py'))
    // The probe's case: `git show HEAD:src/a.py > src/a.py` takes the person's 15 functions.
    expect(gone(before, Buffer.from(body('a')))).toBe(45)
    expect(gone(before, before)).toBe(0)
    expect(gone(readFileSync(at('notes.txt')), null)).toBe(40)
    expect(gone(Buffer.from('a\nb\nb\n'), Buffer.from('b\nc\n'))).toBe(2)
  })
})
