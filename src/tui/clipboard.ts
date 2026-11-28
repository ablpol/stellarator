// A picture from the system clipboard, for ctrl+v. Terminals paste only text, so the picture is asked
// of the platform's own clipboard tool; when none is installed, the person is told which to install.

import { execFile, spawn } from 'node:child_process'
import { outsideRun } from '../safety/programs.js'

const LIMIT = 5 * 1024 * 1024
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

interface Tool {
  command: string
  args: string[]
  /** What to install, for the notice when no tool is found. */
  install: string
  /** The tool's output to PNG bytes. */
  read?(out: Buffer): Buffer
}

const TOOLS: Record<string, Tool[]> = {
  darwin: [
    { command: 'pngpaste', args: ['-'], install: 'pngpaste (brew install pngpaste)' },
    {
      command: 'osascript',
      args: ['-e', 'the clipboard as «class PNGf»'],
      install: 'pngpaste (brew install pngpaste)',
      // It answers «data PNGf89504E47…», the bytes in hex.
      read: (out) =>
        Buffer.from(/«data PNGf([0-9A-Fa-f]*)»/.exec(out.toString())?.[1] ?? '', 'hex'),
    },
  ],
  wayland: [
    { command: 'wl-paste', args: ['-t', 'image/png'], install: 'wl-clipboard (wl-paste)' },
    {
      command: 'xclip',
      args: ['-selection', 'clipboard', '-t', 'image/png', '-o'],
      install: 'wl-clipboard (wl-paste)',
    },
  ],
  x11: [
    {
      command: 'xclip',
      args: ['-selection', 'clipboard', '-t', 'image/png', '-o'],
      install: 'xclip',
    },
    { command: 'wl-paste', args: ['-t', 'image/png'], install: 'xclip' },
  ],
}

function run(
  tool: Tool,
  env: NodeJS.ProcessEnv,
  project: string,
): Promise<Buffer | 'missing' | null> {
  return new Promise((done) => {
    // From the system's folders only, never one a command planted in a project folder on PATH, with no key or
    // token in its environment (`outsideRun`).
    const found = outsideRun(tool.command, project, { env })
    if (!found) {
      done('missing')
      return
    }
    execFile(
      found.file,
      tool.args,
      { env: found.env, encoding: 'buffer', maxBuffer: LIMIT * 3, timeout: 3000 },
      (error, stdout) => {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') done('missing')
        else if (error) done(null)
        else done(tool.read ? tool.read(stdout) : stdout)
      },
    )
  })
}

/**
 * The clipboard's picture as base64 PNG; `missing` names the tool to install; null when the
 * clipboard holds no picture (or one over 5 MB).
 */
export async function clipboardImage(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  /** The session's project (--cwd): a load path into it, which commands can write, is not passed on. */
  project: string = process.cwd(),
): Promise<{ base64: string } | { missing: string } | null> {
  const tools =
    platform === 'darwin'
      ? TOOLS.darwin
      : platform === 'linux'
        ? env.WAYLAND_DISPLAY
          ? TOOLS.wayland
          : TOOLS.x11
        : undefined
  if (!tools) return { missing: 'a clipboard tool: pictures can be pasted on macOS and Linux' }
  let found = false
  for (const tool of tools) {
    const out = await run(tool, env, project)
    if (out === 'missing') continue
    found = true
    if (out && out.length <= LIMIT && out.subarray(0, 4).equals(PNG)) {
      return { base64: out.toString('base64') }
    }
  }
  return found ? null : { missing: tools[0]?.install ?? 'a clipboard tool' }
}

// ---- copying text, for /copy ----

/** The most OSC 52 carries: terminals cut or drop a longer one. */
export const OSC52_MAX = 100 * 1024

/** The local tools that set the clipboard, in the order tried; each reads the text on stdin. */
const SETTERS: { command: string; args: string[] }[] = [
  { command: 'pbcopy', args: [] },
  { command: 'wl-copy', args: [] },
  { command: 'xclip', args: ['-selection', 'clipboard'] },
  { command: 'xsel', args: ['-ib'] },
]

/**
 * The terminal's own clipboard, set by an OSC 52 sequence: only base64 between its start and its
 * end, so nothing in the text can act on the terminal. Under tmux it is passed through to the
 * terminal outside, its escapes doubled as tmux asks (tmux since 3.3 drops it unless
 * allow-passthrough is on). Under GNU screen it is passed through in DCS pieces of 76 bytes, since
 * screen drops a longer one.
 */
export function osc52(text: string, env: { TMUX?: string; STY?: string }): string {
  const raw = `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`
  if (env.TMUX) return `\x1bPtmux;${raw.replaceAll('\x1b', '\x1b\x1b')}\x1b\\`
  if (!env.STY) return raw
  let out = ''
  for (let i = 0; i < raw.length; i += 76) out += `\x1bP${raw.slice(i, i + 76)}\x1b\\`
  return out
}

/** False for a terminal known to ignore OSC 52: the Linux console, Apple's Terminal, VTE's. */
export function canOsc52(env: NodeJS.ProcessEnv): boolean {
  const term = env.TERM ?? ''
  return (
    term !== '' &&
    term !== 'dumb' &&
    term !== 'linux' &&
    env.TERM_PROGRAM !== 'Apple_Terminal' &&
    !env.VTE_VERSION
  )
}

/** Runs a setter with `text` on its stdin: true when it took it, `missing` when not installed. */
function set(
  tool: (typeof SETTERS)[number],
  text: string,
  env: NodeJS.ProcessEnv,
  project: string,
): Promise<boolean | 'missing'> {
  return new Promise((done) => {
    const found = outsideRun(tool.command, project, { env })
    if (!found) {
      done('missing')
      return
    }
    // The tools stay behind to own the selection, holding any pipe given them: only stdin is one,
    // and their exit, not the pipes' close, is the answer.
    const child = spawn(found.file, tool.args, {
      env: found.env,
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done(false)
    }, 3000)
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      done(error.code === 'ENOENT' ? 'missing' : false)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      done(code === 0)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(text)
  })
}

/**
 * Puts `text` on the clipboard and says how: a local tool's name, or `OSC 52` through the terminal.
 * Off ssh a local tool goes first; over ssh it would fill the far machine's clipboard, so only the
 * terminal's is used. `write` sends raw bytes to the terminal: the Ink view only, since plain mode
 * writes no escape. Null when no way reached the clipboard.
 */
export async function copyText(
  text: string,
  o: {
    env?: NodeJS.ProcessEnv
    write?: (raw: string) => void
    /** The session's project (--cwd): a load path into it, which commands can write, is not passed on. */
    project?: string
  } = {},
): Promise<string | null> {
  const env = o.env ?? process.env
  if (!env.SSH_CONNECTION && !env.SSH_TTY) {
    for (const tool of SETTERS) {
      if ((await set(tool, text, env, o.project ?? process.cwd())) === true) {
        return tool.command
      }
    }
  }
  if (!o.write || !canOsc52(env) || Buffer.byteLength(text) > OSC52_MAX) return null
  o.write(osc52(text, env))
  return 'OSC 52'
}
