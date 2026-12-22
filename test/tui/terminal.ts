import { spawn } from 'node:child_process'
import type { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import xterm from '@xterm/headless'

// A real terminal for the end-to-end tests: the command runs on a pseudo-terminal (pty.py) and its
// bytes are read by xterm's own parser, so a test asserts on what a person would see, not on the
// bytes a view meant to write.

const PTY = fileURLToPath(new URL('pty.py', import.meta.url))

export interface Cell {
  char: string
  /** `#rrggbb` for a truecolor cell, `p<n>` for a palette colour, `default` for none. */
  fg: string
  bold: boolean
  dim: boolean
  underline: boolean
  inverse: boolean
}

export interface Terminal {
  /** The visible rows, trailing spaces trimmed. */
  screen(): string[]
  /** Every row the terminal holds, scrolled-off ones first. */
  scrollback(): string[]
  cell(row: number, col: number): Cell
  type(text: string): void
  resize(cols: number, rows: number): Promise<void>
  /** Writes to pty.py's resize channel as it is, for a test of a line it must ignore. */
  control(text: string): void
  /** Resolves once the screen or the scrollback holds the text; rejects with the screen. */
  waitFor(what: string | RegExp | (() => boolean), ms?: number): Promise<void>
  /** Every byte the command wrote, as text. */
  raw(): string
  /** The bells the terminal has rung (BEL bytes it parsed as a bell). */
  bells(): number
  /** The command's exit code, once it has left. */
  exit(): Promise<number>
  /** Closes the terminal, as closing its window does; `exit` then waits for the command to leave. */
  kill(): void
  /** The emulator itself, for the recording script that draws its cells. */
  emulator: xterm.Terminal
}

export function openTerminal(
  command: string[],
  o: {
    cols?: number
    rows?: number
    /** Added to this process's environment; an undefined value takes a variable out. */
    env?: Record<string, string | undefined>
    cwd?: string
    /** Each chunk of output as it arrives: the recording script times them. */
    onOutput?(text: string): void
    /**
     * Answers the kitty keyboard protocol's query (`CSI ? u`) as a terminal that speaks it does, which
     * xterm does not; the keys a test types are still the bytes it writes. `'first'` answers only a
     * query that is the first thing the command writes; one made later gets no answer, which is what
     * a program sees when the answer comes after it stopped waiting.
     */
    kitty?: boolean | 'first'
  } = {},
): Terminal {
  const cols = o.cols ?? 100
  const rows = o.rows ?? 30
  const term = new xterm.Terminal({ cols, rows, allowProposedApi: true, scrollback: 5000 })
  const child = spawn('python3', [PTY, String(cols), String(rows), '--', ...command], {
    cwd: o.cwd,
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', ...o.env },
    stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
  })
  const control = child.stdio[3] as Writable
  // pty.py gone first resets its pipes; a key or a resize after that has nobody left to tell.
  control.on('error', () => {})
  child.stdin.on('error', () => {})
  let bytes = ''
  // Bytes are counted as written and as parsed: a check waits until xterm has read everything.
  let written = 0
  let parsed = 0
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (text: string) => {
    bytes += text
    o.onOutput?.(text)
    // A query can come in two chunks: the three bytes before this chunk are read with it.
    const asked = o.kitty ? bytes.indexOf('\x1b[?u', bytes.length - text.length - 3) : -1
    if (asked === 0 || (asked > 0 && o.kitty === true)) child.stdin.write('\x1b[?0u')
    written += 1
    term.write(text, () => {
      parsed += 1
    })
  })
  let bells = 0
  term.onBell(() => {
    bells += 1
  })
  // The terminal answers what a program asks it (the cursor's place, its attributes), as a real one does.
  term.onData((data) => child.stdin.write(data))
  const exited = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? 1)))

  const lines = (from: number, to: number) => {
    const buffer = term.buffer.active
    const out: string[] = []
    for (let y = from; y < to; y++) out.push(buffer.getLine(y)?.translateToString(true) ?? '')
    return out
  }
  const screen = () => {
    const y = term.buffer.active.viewportY
    return lines(y, y + term.rows)
  }
  const scrollback = () => lines(0, term.buffer.active.length)
  const matches = (what: string | RegExp | (() => boolean)) => {
    if (typeof what === 'function') return what()
    const text = scrollback().join('\n')
    return typeof what === 'string' ? text.includes(what) : what.test(text)
  }

  return {
    screen,
    scrollback,
    cell(row, col) {
      const cell = term.buffer.active.getLine(term.buffer.active.viewportY + row)?.getCell(col)
      if (!cell) {
        return {
          char: '',
          fg: 'default',
          bold: false,
          dim: false,
          underline: false,
          inverse: false,
        }
      }
      const fg = cell.getFgColor()
      return {
        char: cell.getChars(),
        fg: cell.isFgRGB()
          ? `#${fg.toString(16).padStart(6, '0').toUpperCase()}`
          : cell.isFgPalette()
            ? `p${fg}`
            : 'default',
        bold: cell.isBold() !== 0,
        dim: cell.isDim() !== 0,
        underline: cell.isUnderline() !== 0,
        inverse: cell.isInverse() !== 0,
      }
    },
    type(text) {
      child.stdin.write(text)
    },
    async resize(c, r) {
      // The emulator first, as a terminal window does, then the program is told.
      term.resize(c, r)
      control.write(`${c} ${r}\n`)
    },
    control(text) {
      control.write(text)
    },
    waitFor(what, ms = 10_000) {
      return new Promise((resolve, reject) => {
        const end = Date.now() + ms
        const check = () => {
          if (parsed === written && matches(what)) return resolve()
          if (Date.now() > end) {
            const shown = screen()
              .map((row) => `|${row}`)
              .join('\n')
            return reject(new Error(`waited ${ms} ms for ${String(what)}; the screen:\n${shown}`))
          }
          setTimeout(check, 20)
        }
        check()
      })
    },
    raw: () => bytes,
    bells: () => bells,
    emulator: term,
    exit: () => exited,
    kill() {
      // pty.py closes the terminal: the command gets SIGHUP, and pty.py exits after it.
      child.kill()
    },
  }
}
