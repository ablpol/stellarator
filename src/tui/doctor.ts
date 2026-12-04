// /doctor and `stellarator doctor`: one line per thing the first run needs, each ✓ or ▲ with its fix.
// Plain text only. No key's value is ever part of a line: a key is named by its variable and said to be
// set or not, and an address is shown as its origin and path only, without a user, a password, a query
// or a fragment, where a key may ride. A key in the path is masked by the caller, with every line.

import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { GATEWAY_MODEL } from '../providers/prices.js'
import { systemProgram } from '../safety/sandbox.js'
import { inert } from './text.js'
import { type Depth, depthOf } from './theme.js'

export interface Check {
  ok: boolean
  /** What was found. */
  line: string
  /** What to do about it, when not ok. */
  fix?: string
  /** Not ok, and nothing works until it is (the sandbox, the model's key or sign-in): `stellarator doctor` exits 1. */
  needed?: true
}

export interface Facts {
  version: string
  /** `bun 1.2.3` or `node v22.1.0`, with the program's path. */
  runtime: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  /** `provider/model` in use. */
  model: string
  /** The address the model is sent to, when one is given. */
  baseUrl: string | undefined
  sandbox: { platform: string } | { unavailable: string } | 'off'
  /** The Polytrope sign-in: its server when signed in. */
  polytrope: { server: string } | { signedOut: string } | 'unreadable' | 'not here'
  /** The folder this project's sessions are kept in, and its mode; null before the first session. */
  sessions: { path: string; mode: number } | null
  /** Whether a program of that name is on PATH. */
  onPath(name: string): boolean
  /** Whether a program of that name is in the system's folders, the only place git and the clipboard tools run from. */
  system(name: string): boolean
  /** Whether the folder is in a git work tree; null when the system has no git. */
  inRepo: boolean | null
  depth: Depth
  /** Whether the terminal answered the background question; null when it was not asked. */
  background: boolean | null
}

/** The address's origin and path, saying when a query was left out; `(not a URL)` when it is none. */
function shownUrl(url: string): string {
  try {
    const u = new URL(url)
    return inert(`${u.origin}${u.pathname}${u.search ? ' (query left out)' : ''}`)
  } catch {
    return '(not a URL)'
  }
}

const KEY_OF: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  'openai-chat': 'OPENAI_API_KEY',
}

/** The terminals known to speak the kitty keyboard protocol, by what they put in the environment. */
function kittyKeys(env: NodeJS.ProcessEnv): boolean {
  return (
    Boolean(env.KITTY_WINDOW_ID) ||
    (env.TERM ?? '').includes('kitty') ||
    ['WezTerm', 'ghostty'].includes(env.TERM_PROGRAM ?? '') ||
    ['foot', 'alacritty'].includes(env.TERM ?? '')
  )
}

/** What only the interface knows, for /doctor: what is in use now. */
export interface DoctorLive {
  model: string
  baseUrl: string | undefined
  sandbox: Facts['sandbox']
  /** The folder this project's sessions are kept in. */
  sessions: string
  /** Whether the terminal answered the background question; null when it was not asked. */
  background?: boolean | null
}

/** The checks, in the order shown. Pure: everything it needs is in `f`. */
export function checks(f: Facts): Check[] {
  const out: Check[] = [{ ok: true, line: `stellarator ${f.version} · ${inert(f.runtime)}` }]
  const linux = f.platform === 'linux'

  // The sandbox.
  if (f.sandbox === 'off') {
    out.push({
      ok: false,
      line: 'Sandbox off (--no-sandbox): commands run unprotected',
      fix: 'start without --no-sandbox, except in a throwaway container or CI',
    })
  } else if ('platform' in f.sandbox) {
    out.push({ ok: true, line: `Sandbox on (${f.sandbox.platform})` })
  } else {
    out.push({
      ok: false,
      needed: true,
      line: `Sandbox unavailable: ${inert(f.sandbox.unavailable)}; every command asks first`,
      fix: linux
        ? 'install bubblewrap (apt install bubblewrap, dnf install bubblewrap); where AppArmor restricts user namespaces (Ubuntu 24.04 and later), allow them for bwrap (an AppArmor profile, or sysctl kernel.apparmor_restrict_unprivileged_userns=0)'
        : f.platform === 'darwin'
          ? 'sandbox-exec should be in /usr/bin; see SECURITY.md'
          : 'the sandbox runs on Linux and macOS only',
    })
  }

  // The model's credential and address.
  const provider = f.model.split('/')[0] ?? ''
  const key = KEY_OF[provider]
  if (key) {
    out.push(
      f.env[key]
        ? { ok: true, line: `${inert(f.model)}: ${key} is set` }
        : {
            ok: false,
            needed: true,
            line: `${inert(f.model)}: ${key} is not set`,
            fix: `set ${key}, or sign in with stellarator login to use ${GATEWAY_MODEL}`,
          },
    )
  } else if (provider === 'polytrope') {
    const signed = typeof f.polytrope === 'object' && 'server' in f.polytrope
    out.push(
      signed
        ? { ok: true, line: `${inert(f.model)}: runs on the Polytrope sign-in` }
        : {
            ok: false,
            needed: true,
            line: `${inert(f.model)}: needs the Polytrope sign-in`,
            fix: 'stellarator login, or /login',
          },
    )
  }
  if (provider === 'openai-chat') {
    out.push(
      f.baseUrl
        ? { ok: true, line: `Address: ${shownUrl(f.baseUrl)}` }
        : { ok: false, line: 'openai-chat has no address', fix: 'start with --base-url <address>' },
    )
  } else if (provider === 'anthropic') {
    const url = f.baseUrl || f.env.ANTHROPIC_BASE_URL
    out.push({
      ok: true,
      line: url
        ? `Address: ${shownUrl(url)}${f.baseUrl ? '' : ' (ANTHROPIC_BASE_URL)'}`
        : "Address: Anthropic's own",
    })
  }

  // Polytrope.
  if (f.polytrope === 'not here') {
    out.push({ ok: true, line: "Polytrope: not checked here (the demo, or an agent's command)" })
  } else if (f.polytrope === 'unreadable') {
    out.push({
      ok: false,
      line: 'Polytrope: the keychain could not be read',
      fix: 'unlock the keychain, then stellarator whoami',
    })
  } else if ('server' in f.polytrope) {
    out.push({ ok: true, line: `Polytrope: signed in at ${shownUrl(f.polytrope.server)}` })
  } else {
    out.push({
      ok: false,
      line: `Polytrope: not signed in at ${shownUrl(f.polytrope.signedOut)}`,
      fix: 'stellarator login, or /login, to use polytrope/ models',
    })
  }

  // The sessions folder.
  if (f.sessions === null) {
    out.push({ ok: true, line: 'Sessions folder: none yet for this project' })
  } else {
    const open = (f.sessions.mode & 0o077) !== 0
    const path = inert(f.sessions.path)
    out.push(
      open
        ? {
            ok: false,
            line: `Sessions folder ${path} can be read by others (mode ${(f.sessions.mode & 0o777).toString(8)})`,
            fix: `chmod -R go-rwx ${path}`,
          }
        : { ok: true, line: `Sessions folder ${path} is private` },
    )
  }

  // git.
  out.push(
    f.inRepo === null
      ? {
          ok: false,
          line: 'git is not installed',
          fix: 'install git: /review, the branch on the status line and keeping your uncommitted work read-only need it',
        }
      : {
          ok: true,
          line: f.inRepo
            ? 'git: this folder is a repository'
            : 'git: installed; this folder is no repository',
        },
  )

  // The clipboard: copying (/copy) and pictures (ctrl+v).
  const tools =
    f.platform === 'darwin'
      ? ['pbcopy', 'pngpaste']
      : f.env.WAYLAND_DISPLAY
        ? ['wl-copy', 'wl-paste', 'xclip']
        : ['xclip', 'xsel', 'wl-copy']
  const found = tools.filter((t) => f.system(t))
  const remote = Boolean(f.env.SSH_CONNECTION || f.env.SSH_TTY)
  out.push(
    found.length > 0 || remote
      ? {
          ok: true,
          line: remote
            ? 'Clipboard: over ssh, /copy goes through the terminal (OSC 52)'
            : `Clipboard: ${found.join(', ')}`,
        }
      : {
          ok: false,
          line: `Clipboard: none of ${tools.join(', ')} is installed`,
          fix:
            f.platform === 'darwin'
              ? 'brew install pngpaste, for pictures with ctrl+v'
              : f.env.WAYLAND_DISPLAY
                ? 'install wl-clipboard'
                : 'install xclip',
        },
  )

  // The terminal.
  out.push(
    f.depth === 'truecolor' || f.depth === '256'
      ? { ok: true, line: `Colours: ${f.depth}` }
      : {
          ok: false,
          line: `Colours: ${f.depth === 'none' ? 'none (NO_COLOR, or not a terminal)' : '16'}`,
          fix:
            f.depth === 'none'
              ? 'unset NO_COLOR for colours'
              : 'set COLORTERM=truecolor if the terminal has more colours',
        },
  )
  out.push(
    f.background === null
      ? { ok: true, line: 'Background: not asked (COLORFGBG or the saved theme decides)' }
      : f.background
        ? { ok: true, line: 'Background: the terminal said its colour' }
        : {
            ok: false,
            line: 'Background: the terminal did not say its colour; night colours are used',
            fix: '/theme day or /theme night',
          },
  )
  out.push(
    kittyKeys(f.env)
      ? { ok: true, line: 'Keys: this terminal speaks the kitty keyboard protocol (shift+enter)' }
      : {
          ok: false,
          line: 'Keys: shift+enter may not start a line in this terminal',
          fix: 'alt+enter, ctrl+j or \\ then enter always do',
        },
  )

  // The editor for ctrl+g.
  const editor = (f.env.VISUAL?.trim() || f.env.EDITOR?.trim() || 'vi').split(/\s+/)[0] ?? 'vi'
  const editorFound = isAbsolute(editor) ? exists(editor) : f.onPath(editor)
  out.push(
    editorFound
      ? { ok: true, line: `Editor for ctrl+g: ${inert(editor)}` }
      : {
          ok: false,
          line: `Editor for ctrl+g: ${inert(editor)} is not found`,
          fix: 'set $VISUAL or $EDITOR to an editor that is installed',
        },
  )
  return out
}

/** The checks as text: `✓ line` or `▲ line · fix: …`, one per line. */
export function doctorText(list: Check[]): string {
  return list
    .map((c) => (c.ok ? `✓ ${c.line}` : `▲ ${c.line}${c.fix ? ` · fix: ${c.fix}` : ''}`))
    .join('\n')
}

function exists(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Whether `name` is an executable file in one of PATH's folders. */
export function onPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PATH ?? '').split(delimiter).some((dir) => dir !== '' && exists(join(dir, name)))
}

/** The folder's mode, or null when it does not exist. */
export function modeOf(path: string): number | null {
  try {
    return statSync(path).mode
  } catch {
    return null
  }
}

/** The facts this process can find on its own; the caller adds the sandbox, Polytrope and the terminal. */
export function localFacts(o: { env: NodeJS.ProcessEnv; isTTY: boolean }) {
  const bun = (process.versions as { bun?: string }).bun
  return {
    runtime: `${bun ? `bun ${bun}` : `node ${process.version}`} at ${process.execPath}`,
    platform: process.platform,
    depth: depthOf(o.env, o.isTTY),
    onPath: (name: string) => onPath(name, o.env),
    system: (name: string) => systemProgram(name) !== undefined,
  }
}
