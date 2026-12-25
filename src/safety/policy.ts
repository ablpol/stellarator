import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { under } from './sandbox.js'

const NAMED: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\\': '\\\\' }

/** The command as the person must see it: nothing a terminal would hide or reinterpret. */
export function escapeCommand(command: string): string {
  return command.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
    /( {3,})|[\\\x00-\x1f\x7f]|[^\x00-\x7f]/gu,
    (match, spaces?: string) => {
      if (spaces) return `\\s{${spaces.length}}`
      const named = NAMED[match]
      if (named) return named
      const code = match.codePointAt(0) as number
      return code < 0x80 ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u{${code.toString(16)}}`
    },
  )
}

/**
 * True when `dir` or a folder above it holds `.git` (a folder, or a file in a worktree) or is a bare repository
 * (HEAD, objects and refs: git finds one there too), or when GIT_DIR names a repository for every git command.
 */
export function inGitTree(dir: string): boolean {
  if (process.env.GIT_DIR) return true
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return true
    if (dirname(current) === current) return bareOnTheWay(dir, current)
  }
}

/** Whether a folder from `dir` up to `top` (the root included) is a bare git repository, which git would find first. */
export function bareOnTheWay(dir: string, top: string): boolean {
  for (let at = dir; under(at, top); at = dirname(at)) {
    if (['HEAD', 'objects', 'refs'].every((name) => existsSync(join(at, name)))) return true
    if (dirname(at) === at) break
  }
  return false
}

const PLAIN_PREFIX = /^[A-Za-z0-9_\-.,/:=@%+]+( [A-Za-z0-9_\-.,/:=@%+]+)*$/
const PLAIN_WORD = /^[A-Za-z0-9_.,=+][A-Za-z0-9_.,=+-]*$/

/** The prefix the person asked to remember when it is a plain word-prefix of the command, else the whole command. */
export function plainPrefix(command: string, prefix?: string): string {
  if (
    prefix !== undefined &&
    (prefix === command || command.startsWith(`${prefix} `)) &&
    PLAIN_PREFIX.test(prefix)
  ) {
    return prefix
  }
  return command
}

/** Whether a remembered prefix covers the command: the rest may only be plain words, no option, path or URL. */
export function prefixCovers(prefix: string, command: string): boolean {
  if (command === prefix) return true
  if (!PLAIN_PREFIX.test(prefix) || !command.startsWith(`${prefix} `)) return false
  return command
    .slice(prefix.length + 1)
    .split(' ')
    .every((word) => PLAIN_WORD.test(word) && !/^\.+$/.test(word))
}

const BROAD = new Set(
  `bash sh zsh fish dash ksh python node bun deno perl ruby php env sudo doas xargs eval exec nohup time timeout nice command builtin source . npx pnpx bunx uvx pipx busybox toybox pwsh lua awk gawk nawk tclsh Rscript osascript java jshell irb ipython sbcl guile pypy pypy3 nodejs expect tcsh csh mksh yash R julia php-cli racket ocaml ghci scala kotlin swift dotnet powershell cmd wine qemu chroot unshare nsenter setsid flock watch strace gdb ltrace sed gsed ed ex vi vim nvim emacs m4 mawk ash tsx ts-node xonsh nu dc ionice taskset fakeroot ssh-agent xvfb-run unbuffer torsocks chrt numactl setarch firejail proot`.split(
    ' ',
  ),
)

/** A prefix whose program runs anything it is given (`python3.12` is `python`), so remembering it would cover everything. */
export function broadProgram(prefix: string): boolean {
  const name = prefix.split(' ')[0] as string
  return BROAD.has(name) || BROAD.has(name.replace(/[\d.]+$/, ''))
}

/** Network clients: a plain word after them may be any host, so remembering one would reach every host. */
const NETWORK = new Set(
  'curl wget nc ncat netcat socat ssh scp sftp telnet ftp dig nslookup host ping traceroute whois getent drill kdig http xh lynx w3m ssh-keyscan'.split(
    ' ',
  ),
)

/** A program named bare, as `PATH` finds it: no path, no variable set before it. */
const BARE_PROGRAM = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/

/** Subcommands that run another program, or set one to run, outside the sandbox (`git bisect run make`). */
const RUNS_PROGRAMS = new Map([
  ['git', new Set('bisect submodule config difftool mergetool filter-branch rebase'.split(' '))],
  ['gh', new Set('extension alias api'.split(' '))],
])

/**
 * Whether a command prefix may be remembered ("always"), and so whether a remembered one applies. `git` and `gh`
 * only by subcommand: bare, with an option first, or with a subcommand that runs another program, never.
 */
export function rememberable(prefix: string): boolean {
  const [name = '', subcommand] = prefix.split(' ')
  const runs = RUNS_PROGRAMS.get(name)
  if (runs && (subcommand === undefined || subcommand.startsWith('-') || runs.has(subcommand))) {
    return false
  }
  return BARE_PROGRAM.test(name) && !broadProgram(prefix) && !NETWORK.has(name)
}

/** Stems of words that destroy or pay: `charges`, `payouts`, `uninstall`, `rmi`, `deletion` all start with one. */
const IRREVERSIBLE =
  `rm unlink shred mkfs delet destr remov purg drop terminat pay purchas buy charg subscri transfer withdraw uninstall prune unpublish flush rb refund cancel erase wipe`.split(
    ' ',
  )

/**
 * Words that make a `git` or `gh` command overwrite or delete: a forced refspec (`+main`), one with a colon
 * (`:old` deletes the remote branch), a force or delete option (`-f`, `-uf`, `-D`, `--force-with-lease`,
 * `--mirror`), and `clear` (`git stash clear`). The table is in SECURITY.md.
 */
const GIT_FORCES = /^(?:\+|(?!-).*:|-[A-Za-z]*[fdD]|--force|--mirror|clear$)/

/** A command with a word that destroys or pays, which is never remembered (a stem list: it errs toward asking). */
export function irreversible(command: string): boolean {
  const words = command.split(' ')
  if (/^(git|gh)$/.test(words[0] ?? '') && words.some((word) => GIT_FORCES.test(word))) return true
  return command
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((word) => IRREVERSIBLE.some((stem) => word.startsWith(stem)))
}

/**
 * A command with a word, split on everything but letters, that is `stellarator` or `stella`: one that could run
 * Stellarator's own commands (approve a folder, pair a device), which always asks. Errs toward asking, as
 * `irreversible` does.
 */
export function namesStellarator(command: string): boolean {
  return command
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((word) => word === 'stellarator' || word === 'stella')
}

/**
 * A stable id for one request, so the same question is the same id. Long enough that nobody can make two commands
 * share one: an answer is kept by it.
 */
export function requestId(kind: string, subject: string): string {
  return `${kind}-${createHash('sha256').update(`${kind}\0${subject}`).digest('hex').slice(0, 32)}`
}
