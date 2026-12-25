// The live region above the input: the block of the reply still being written, the running step,
// the card and the queue. It is kept small, so a redraw is a few lines however long the session.

import { useEffect, useState } from 'react'
import { continuesTable, FENCE, isClose, renderMarkdown, separates } from '../markdown.js'
import { type Item, type State, waitLine } from '../store.js'
import { inert, truncate } from '../text.js'
import type { Theme } from '../theme.js'
import { raster } from './braille.js'
import { type CardNote, type CardScene, cardLines } from './Card.js'
import { clip, gap, type Line, Rows } from './Spans.js'
import { crossingOf, opensGate, stepLine } from './Transcript.js'
import { ends, framed, gridOf, textWidth, type Wall } from './wall.js'

const TICK_MS = 120
/** The rows the screen must have to spare before a running step's last lines are shown. */
const TAIL_ROOM = 8
/** The twist runs on past the step's rows by this many where the screen has them. */
const TWIST_MORE = 2

export interface LiveParts {
  /** The streaming block, its tail when it is taller than the screen allows. */
  stream: Line[]
  /** What runs, its twist and its last lines, drawn by their own component; null when nothing runs. */
  spinner: null | {
    gap: boolean
    working: boolean
    name: string
    summary: string
    startedAt?: number
    /** Why it waits, in place of `working`. */
    waiting?: State['waiting']
    /** The model is reasoning: `thinking` in place of `working`. */
    thinking?: boolean
    /** Where the step has left the project so far. */
    crossings?: NonNullable<State['running']>['crossings']
    /** The last lines the running step printed, under its line. */
    tail: string[]
    /** Rows of twist after those. */
    more: number
    wall?: Wall | undefined
  }
  /** The card and the queue. */
  after: Line[]
  /** Where the cursor goes in `after` while a note is written on the card. */
  noteAt?: { row: number; col: number }
}

/** Where each line of the block last seen starts, and the fence open before each line read so far. */
let seen: {
  block: number | undefined
  source: string
  starts: number[]
  open: ({ line: string; mark: string } | null)[]
  /**
   * Per line, the header and separator of the table the lines above it are in: the line is a row
   * of it only if it goes on a table (see `continuesTable`), which is read where the tail is cut.
   */
  table: (string | null)[]
} = { block: undefined, source: '', starts: [0], open: [null], table: [null] }

/**
 * The last `keep` lines of a streaming block, with the fence still open above them put back in
 * front, and so are the header and separator of a table the tail is inside (without them its rows
 * would turn from columns to raw text), so the tail renders as it would inside the whole. A block
 * grows a delta at a time, so what was worked out for it before is kept: each call reads only the
 * new text and the lines newly above the tail, and rendering only the tail keeps each delta's
 * rendering the size of the screen.
 */
export function tailOf(
  source: string,
  keep: number,
  /** The store's number for this block; without one nothing is kept from the call before. */
  block?: number,
): { text: string; skipped: number } {
  // A block only grows until the store numbers the next one, so the number says when to start over.
  if (block === undefined || block !== seen.block || source.length < seen.source.length) {
    seen = { block, source: '', starts: [0], open: [null], table: [null] }
  }
  const { starts, open, table } = seen
  for (
    let nl = source.indexOf('\n', seen.source.length);
    nl >= 0;
    nl = source.indexOf('\n', nl + 1)
  ) {
    starts.push(nl + 1)
  }
  seen.source = source
  const cut = starts.length - keep
  if (cut <= 0) return { text: source, skipped: 0 }
  const lineAt = (i: number) => source.slice(starts[i], (starts[i + 1] ?? source.length + 1) - 1)
  // The fences and tables are read by markdown.ts's own rules, so the tail is code or a table
  // exactly where the whole is.
  for (let i = open.length - 1; i < cut; i++) {
    const line = lineAt(i)
    const was = open[i] ?? null
    const mark = was ? undefined : FENCE.exec(line)?.[1]
    open.push(was ? (isClose(line, was.mark) ? null : was) : mark ? { line, mark } : null)
    const row = table[i] ?? null
    const prev = i > 0 && !open[i - 1] && !table[i - 1] ? lineAt(i - 1) : null
    table.push(
      was || mark
        ? null
        : row
          ? continuesTable(line)
            ? row
            : null
          : prev !== null && separates(prev, line)
            ? `${prev}\n${line}`
            : null,
    )
  }
  const above = open[cut] ?? null
  const tail = source.slice(starts[cut])
  if (above) return { text: `${above.line}\n${tail}`, skipped: cut }
  const row = table[cut] ?? null
  if (row && continuesTable(lineAt(cut))) return { text: `${row}\n${tail}`, skipped: cut }
  // A cut on the separator row itself carries the header above it.
  const header = cut > 0 && !open[cut - 1] && !table[cut - 1] ? lineAt(cut - 1) : null
  const first = lineAt(cut)
  if (header !== null && separates(header, first))
    return { text: `${header}\n${tail}`, skipped: cut }
  return { text: tail, skipped: cut }
}

/**
 * What the live region shows for this state, as rows (the spinner's one line apart). `below` is
 * the rows the composer takes under it (any list open over the input, the input, the status line),
 * so the two together never outgrow the screen.
 */
export function liveParts(
  state: Pick<State, 'streaming' | 'streamBlock' | 'running' | 'busy' | 'card' | 'queue'> & {
    waiting?: State['waiting']
    thinking?: State['thinking']
    /** The running step's last lines (store.tail()), masked. */
    tail?: string[]
  },
  cols: number,
  rows: number,
  last: Item | undefined,
  below = 2,
  /** The note being written on the card, masked, or null. */
  note: CardNote | null = null,
  scene: CardScene = {},
): LiveParts {
  const g = gridOf(cols)
  const w = textWidth(g)
  const { wall } = scene
  const queued: Line[] = []
  if (state.queue.length > 0) {
    // While a card shows it takes every key, ↑ included, so the hint would promise what cannot be; nor is the word of
    // a yes to what Auto refused given back to edit.
    const hint = state.card || state.queue.every((q) => q.permit) ? '' : '  ↑ edits'
    state.queue.forEach((q, i) => {
      const label = q.steer ? 'steer   ' : 'queued  '
      const text = inert(q.text.split('\n')[0] ?? '')
      // The first row says how to take the queue back; the text gives way to it when narrow.
      const end = i === 0 ? hint : ''
      queued.push(
        framed(
          [{ text: label + truncate(text, Math.max(1, w - 8 - end.length)) + end, tone: 'text3' }],
          { mark: { text: '┊', tone: 'text3' }, wall },
          g,
        ),
      )
    })
  }
  const spinnerRows = !state.card && (state.running || state.busy) ? 2 : 0
  // The card gets what the composer, the spinner and the queue leave, less a row to spare.
  const noteAt = { row: -1, col: 0 }
  const allowing =
    state.card !== null && state.card.kind !== 'confirm' && state.card.permit !== undefined
  const card = state.card
    ? cardLines(state.card, cols, rows - below - spinnerRows - queued.length - 1, note, noteAt, {
        // No step waits on a card /allow opened.
        ...(allowing ? { ...scene, held: undefined } : { ...scene, running: state.running }),
      })
    : []
  const after = [...card, ...queued]
  // The running step's last lines, only when they leave the screen room to spare: a card takes
  // the room instead, and the step line says enough on a short terminal.
  const spare = rows - below - spinnerRows - after.length - 1
  const roomy = !state.card && spare >= TAIL_ROOM
  const tail = state.running && roomy ? (state.tail ?? []) : []
  const more = roomy ? TWIST_MORE : 0

  // The card draws the step it holds itself.
  const running = state.card ? null : state.running
  const working = state.busy && !running && !state.card && (!state.streaming || !!state.waiting)
  const spinner =
    running || working
      ? {
          gap:
            state.streaming !== '' ||
            !(last?.kind === 'step' || last?.kind === 'card' || last?.kind === 'user'),
          working: !running,
          name: running?.name ?? 'working',
          summary: running?.summary ?? '',
          ...(running && { startedAt: running.startedAt }),
          ...(!running && state.waiting && { waiting: state.waiting }),
          ...(!running && state.thinking != null && { thinking: true }),
          ...(running?.crossings && { crossings: running.crossings }),
          tail,
          more,
          wall,
        }
      : null

  let stream: Line[] = []
  if (state.streaming) {
    // The blank row above the block, and one spare for the terminal's own last line.
    const taken = spinner ? 2 + tail.length + more : 0
    const room = Math.max(3, rows - below - after.length - taken - 2)
    const { text, skipped } = tailOf(state.streaming, room, state.streamBlock)
    const lines = renderMarkdown(text, w, { open: true })
    const shown = lines.length > room || skipped > 0 ? lines.slice(-(room - 1)) : lines
    stream = [framed([], { wall }, g)]
    if (shown !== lines) {
      const above = skipped + lines.length - shown.length
      stream.push(framed([{ text: `… ${above} lines above`, tone: 'text3' }], { wall }, g))
    }
    for (const line of shown) stream.push(framed(line, { wall }, g))
    // A gate the last printed step went through still wants its lower post.
    if (opensGate(last)) stream[0] = framed([], { wall, port: 'below' }, g)
  }
  return { stream, spinner, after, ...(noteAt.row >= 0 && { noteAt }) }
}

/**
 * The running twist: two strands of dots crossing down the field line, `rows` tall, a step further round each frame.
 * Three cells wide about the line, or one where the window has no room beside it.
 */
export function twist(rows: number, frame: number, cells = 3): Line[] {
  const r = raster(cells, rows)
  const middle = cells - 0.5
  const wide = cells > 1 ? 1.5 : 0.5
  for (let y = 0; y < r.height; y++) {
    const turn = Math.sin((Math.PI * (y - frame)) / 7) * wide
    r.dot(Math.round(middle - turn), y, { tone: 'halpha', dim: true })
    r.dot(Math.round(middle + turn), y, { tone: 'halpha', rank: 1 })
  }
  return r.lines()
}

/**
 * What runs: its row, the seconds, the twist beside it and its last lines. It keeps its own clock, so its tick
 * re-renders these rows and nothing else.
 */
function Spinner(p: {
  /** Reduced motion: the twist stands, and a render a second for the seconds. */
  still: boolean
  spinner: NonNullable<LiveParts['spinner']>
  cols: number
  theme: Theme
}) {
  const [started] = useState(() => p.spinner.startedAt ?? Date.now())
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), p.still ? 1000 : TICK_MS)
    return () => clearInterval(timer)
  }, [p.still])
  const lines = spinnerLines(
    p.spinner,
    p.still ? 0 : Math.floor(now / TICK_MS),
    Math.floor((now - started) / 1000),
    p.cols,
    now,
  )
  return <Rows lines={lines} theme={p.theme} />
}

/** The spinner's rows at a frame of the twist and a number of seconds. */
export function spinnerLines(
  p: NonNullable<LiveParts['spinner']>,
  frame: number,
  secs: number,
  cols: number,
  /** The clock, for the seconds left of a wait. */
  now = Date.now(),
): Line[] {
  const g = gridOf(cols)
  const w = textWidth(g)
  const time = `${Math.max(0, secs)} s`
  const to = crossingOf(p.crossings, p.wall)
  const first: Line = p.working
    ? ends([{ text: labelOf(p, now), tone: 'text2' }, gap(2), { text: time, tone: 'text3' }], [], w)
    : stepLine({
        name: p.name,
        summary: p.summary,
        tone: 'halpha',
        live: true,
        right: [{ text: `running · ${time}`, tone: 'halpha' }],
        ...(to && { to }),
        w,
      })
  const rows: Line[] = [
    first,
    ...p.tail.map((text): Line => [gap(6), { text: inert(text), tone: 'text3' }]),
    ...Array.from({ length: p.more }, (): Line => []),
  ]
  // The model at work has the twist too, but nothing of it leaves the wall.
  const strands = twist(rows.length, frame, g.line === 0 ? 1 : 3)
  return rows.map((line, i) =>
    clip(
      framed(
        line,
        { twist: strands[i] ?? [], wall: p.wall, port: i === 0 && to ? to.port : 'wall' },
        g,
      ),
      cols,
    ),
  )
}

/** `working`, `thinking`, or why it waits. */
const labelOf = (p: { waiting?: State['waiting']; thinking?: boolean }, now: number) =>
  p.waiting ? inert(waitLine(p.waiting, now)) : p.thinking ? 'thinking' : 'working'

export function Live({
  parts,
  cols,
  theme,
  still = false,
}: {
  parts: LiveParts
  cols: number
  theme: Theme
  /** Reduced motion (State.reducedMotion). */
  still?: boolean
}) {
  const { spinner } = parts
  return (
    <>
      {parts.stream.length > 0 && <Rows lines={parts.stream} theme={theme} />}
      {spinner?.gap && (
        <Rows lines={[framed([], { wall: spinner.wall }, gridOf(cols))]} theme={theme} />
      )}
      {spinner && (
        <Spinner
          key={`${spinner.name}${spinner.startedAt ?? ''}`}
          still={still}
          spinner={spinner}
          cols={cols}
          theme={theme}
        />
      )}
      {parts.after.length > 0 && <Rows lines={parts.after} theme={theme} />}
    </>
  )
}
