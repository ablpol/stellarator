import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { addable, checkedFolders, everBound, tilde, wideOf } from '../../src/safety/sandbox.js'

// Real folders and links under a scratch home, outside the temporary folder (which addable refuses).
const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
const S = realpathSync(mkdtempSync(join(base, 'stellarator-folders-')))
afterAll(() => rmSync(S, { recursive: true, force: true }))
const H = join(S, 'home')
const st = join(H, '.stellarator')
const start = join(H, 'code', 'app')
const lib = join(H, 'work', 'lib')
const big = join(H, 'big')
const program = join(S, 'opt', 'stellarator', 'versions', '1.0.0', 'stellarator')
const tmp = join(S, 'tmp')
for (const dir of [
  st,
  join(start, 'src'),
  join(H, 'code', 'other'),
  lib,
  join(H, '.ssh'),
  join(H, '.aws'),
  join(H, 'dotfiles', 'aws'),
  join(H, '.config', 'systemd', 'user'),
  join(H, '.oh-my-zsh', 'custom'),
  join(H, 'Library', 'LaunchAgents'),
  dirname(program),
  tmp,
])
  mkdirSync(dir, { recursive: true })
writeFileSync(join(H, 'code', 'notes.txt'), 'notes')
writeFileSync(program, '')
// A dotfile manager's link: the key store holds a link to a file kept in ~/dotfiles.
writeFileSync(join(H, 'dotfiles', 'aws', 'credentials'), 'KEY')
symlinkSync(join(H, 'dotfiles', 'aws', 'credentials'), join(H, '.aws', 'credentials'))
// 150 repositories in one start folder, 51 in a folder beside it: 201 together.
for (let i = 0; i < 150; i++) mkdirSync(join(big, `r${i}`, '.git'), { recursive: true })
for (let i = 0; i < 51; i++) mkdirSync(join(H, 'more', `r${i}`, '.git'), { recursive: true })

const o = { start, home: H, stellaratorHome: st, folders: [] as string[], program, tmp }
const darwin = process.platform === 'darwin'

const rows: [string, string, Partial<typeof o>, string][] = [
  ['a file', join(H, 'code', 'notes.txt'), {}, '~/code/notes.txt is not a folder.'],
  ['the home folder', H, {}, '~ cannot be added: it is your home folder.'],
  ['a folder that holds it', S, {}, `${S} cannot be added: it holds your home folder.`],
  ['/', '/', {}, '/ cannot be added: it is a system folder.'],
  ['/etc', '/etc', {}, '/etc cannot be added: it is a system folder.'],
  [
    '/usr/local (above a system folder)',
    '/usr/local',
    {},
    '/usr/local cannot be added: it is a system folder.',
  ],
  ...(darwin
    ? ([
        [
          '/opt (above /opt/homebrew/bin)',
          '/opt',
          {},
          '/opt cannot be added: it is a system folder.',
        ],
      ] as const)
    : []),
  [
    '~/dotfiles, where a key store links to',
    join(H, 'dotfiles'),
    {},
    '~/dotfiles cannot be added: keys and passwords are kept inside it.',
  ],
  [
    '~/.config',
    join(H, '.config'),
    {},
    '~/.config cannot be added: keys and passwords are kept inside it.',
  ],
  [
    'a folder in ~/.ssh',
    join(H, '.ssh', 'keys'),
    {},
    '~/.ssh/keys cannot be added: keys and passwords are kept there.',
  ],
  ['the start folder', start, {}, '~/code/app is already inside this folder.'],
  [
    'a folder in the start folder',
    join(start, 'src'),
    {},
    '~/code/app/src is already inside this folder.',
  ],
  [
    'a folder in an added folder',
    join(lib, 'x'),
    { folders: [lib] },
    '~/work/lib/x is already inside ~/work/lib.',
  ],
  [
    'the parent of the start folder',
    join(H, 'code'),
    {},
    '~/code cannot be added: it holds this folder. Start Stellarator in ~/code to work there.',
  ],
  [
    'the parent of an added folder',
    join(H, 'work'),
    { folders: [lib] },
    '~/work cannot be added: it holds ~/work/lib, which you added. Forget ~/work/lib in /permissions first.',
  ],
  [
    "Stellarator's folder",
    st,
    {},
    "~/.stellarator cannot be added: it is Stellarator's own folder.",
  ],
  [
    "a folder in Stellarator's folder",
    join(st, 'cache'),
    {},
    "~/.stellarator/cache cannot be added: it is Stellarator's own folder.",
  ],
  [
    "the program's folder",
    dirname(program),
    {},
    `${dirname(program)} cannot be added: Stellarator itself is installed there.`,
  ],
  [
    'the install root',
    join(S, 'opt', 'stellarator'),
    {},
    `${S}/opt/stellarator cannot be added: Stellarator itself is installed there.`,
  ],
  [
    'a folder in the install root',
    join(S, 'opt', 'stellarator', 'data'),
    {},
    `${S}/opt/stellarator/data cannot be added: Stellarator itself is installed there.`,
  ],
  [
    'a folder that holds the install',
    join(S, 'opt'),
    {},
    `${S}/opt cannot be added: Stellarator itself is installed there.`,
  ],
  [
    '~/.config/systemd/user',
    join(H, '.config', 'systemd', 'user'),
    {},
    '~/.config/systemd/user cannot be added: it is in a hidden folder of your home folder, where programs keep their settings.',
  ],
  [
    '~/.oh-my-zsh/custom',
    join(H, '.oh-my-zsh', 'custom'),
    {},
    '~/.oh-my-zsh/custom cannot be added: it is in a hidden folder of your home folder, where programs keep their settings.',
  ],
  [
    '~/Library/LaunchAgents',
    join(H, 'Library', 'LaunchAgents'),
    {},
    '~/Library/LaunchAgents cannot be added: it is in ~/Library, where programs keep their settings.',
  ],
  ['/tmp/x', '/tmp/x', {}, '/tmp/x cannot be added: it is a temporary folder.'],
  [
    'a folder in the temporary folder',
    join(tmp, 'x'),
    {},
    `${tmp}/x cannot be added: it is a temporary folder.`,
  ],
  [
    'more than 200 repositories with the start folder',
    join(H, 'more'),
    { start: big },
    '~/more cannot be added: with the folders you have it holds more than 200 git repositories.',
  ],
]

describe('addable', () => {
  it.each(rows)('refuses %s', (_, folder, over, line) => {
    expect(addable(folder, { ...o, ...over })).toBe(line)
  })

  it('passes a plain folder beside the start folder', () => {
    expect(addable(join(H, 'code', 'other'), o)).toBe(true)
  })

  it('passes a folder in a wide start folder', () => {
    expect(addable(start, { ...o, start: H })).toBe(true)
  })

  it('judges a folder not there yet by where it would land', () => {
    symlinkSync(join(H, '.ssh'), join(H, 'lnk'))
    try {
      // What realTarget gives for ~/lnk/new: its nearest folder that exists, the link followed, plus the rest.
      const lands = join(realpathSync(join(H, 'lnk')), 'new')
      expect(lands).toBe(join(H, '.ssh', 'new'))
      expect(addable(lands, o)).toBe(
        '~/.ssh/new cannot be added: keys and passwords are kept there.',
      )
      expect(addable(join(H, 'code', 'new'), o)).toBe(true)
    } finally {
      unlinkSync(join(H, 'lnk'))
    }
  })
})

describe('wideOf', () => {
  const many = join(H, 'many')
  for (let i = 0; i <= 200; i++) mkdirSync(join(many, `r${i}`, '.git'), { recursive: true })
  const folders = { home: H, 'holds-home': S, keys: join(H, 'dotfiles'), repos: many }

  it.each(['home', 'holds-home', 'keys', 'repos'] as const)('says %s', (wide) => {
    expect(wideOf(folders[wide], H, st)).toBe(wide)
  })

  it('says nothing of a plain folder, and keeps its first answer for the life of the process', () => {
    const plain = join(H, 'plain')
    mkdirSync(join(plain, 'secret'), { recursive: true })
    expect(wideOf(plain, H, st)).toBeUndefined()
    symlinkSync(join(plain, 'secret'), join(H, '.ssh', 'kept'))
    try {
      expect(wideOf(plain, H, st)).toBeUndefined()
    } finally {
      unlinkSync(join(H, '.ssh', 'kept'))
    }
  })
})

describe('checkedFolders', () => {
  const b = join(H, 'code', 'b')
  const c = join(H, 'code', 'c')
  mkdirSync(b, { recursive: true })
  symlinkSync(H, c) // Added as a folder, now a link to the home folder.

  it('keeps what still passes and skips the rest', () => {
    expect(
      checkedFolders(['/', b, join(H, '.ssh'), c], { start, home: H, stellaratorHome: st }),
    ).toEqual({
      folders: [b],
      skipped: ['/', join(H, '.ssh'), c],
    })
  })

  it('what it returned once stays in everBound', () => {
    const other = join(H, 'code', 'other')
    expect(checkedFolders([b], { start: other, home: H, stellaratorHome: st }).folders).toEqual([b])
    expect(checkedFolders([], { start: other, home: H, stellaratorHome: st }).folders).toEqual([])
    expect(everBound(other)).toEqual([b])
  })
})

describe('tilde', () => {
  it('shows the home folder and what is under it with ~, by its own name or its real path', () => {
    const real = join(S, 'tilde-real')
    const link = join(S, 'tilde-link')
    mkdirSync(join(real, 'x'), { recursive: true })
    symlinkSync(real, link)
    expect(tilde(link, link)).toBe('~')
    expect(tilde(real, link)).toBe('~')
    expect(tilde(join(link, 'x'), link)).toBe('~/x')
    expect(tilde(join(real, 'x'), link)).toBe('~/x')
    // A $HOME given with a trailing slash.
    expect(tilde(join(real, 'x'), `${real}/`)).toBe('~/x')
    // Only a whole folder name: a sibling that starts the same is not under it.
    expect(tilde(`${real}2/x`, link)).toBe(`${real}2/x`)
    expect(tilde('/etc/hosts', link)).toBe('/etc/hosts')
    // A home of / turns nothing into ~.
    expect(tilde('/etc/hosts', '/')).toBe('/etc/hosts')
    // By default, the person's own home folder.
    expect(tilde(join(homedir(), 'notes'))).toBe('~/notes')
  })
})
