// The live region above the input: the block of the reply still being written, the running step,
// the card and the queue. It is kept small, so a redraw is a few lines however long the session.

import { useEffect, useState } from 'react'
import { continuesTable, FENCE, isClose, renderMarkdown, separates } from '../markdown.js'
import { type Item, type State, waitLine } from '../store.js'
import { inert, truncate } from '../text.js'
import type { Theme } from '../theme.js'
import { type CardNote, cardLines } from './Card.js'
import { clip, contentWidth, gap, type Line, Row, Rows, type Span } from './Spans.js'
import { stepLine } from './Transcript.js'

const MARGIN: Span = { text: '  ' }
const FRAMES = ['◜', '◝', '◞', '◟']
const TICK_MS = 120
/** The rows the screen must have to spare before a running step's last lines are shown. */
const TAIL_ROOM = 8

export interface LiveParts {
  /** The streaming block, its tail when it is taller than the screen allows. */
  stream: Line[]
  /** The spinner's line, drawn by its own component; null when nothing runs. */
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
  }
  /** The last lines the running step printed, under its line. */
  tail: Line[]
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
): LiveParts {
  const w = contentWidth(cols)
  const queued: Line[] = []
  if (state.queue.length > 0) {
    queued.push([])
    // While a card shows it takes every key, ↑ included, so the hint would promise what cannot be.
    const hint = state.card ? '' : '  ↑ edits'
    state.queue.forEach((q, i) => {
      const label = q.steer ? 'steer   ' : 'queued  '
      const text = inert(q.text.split('\n')[0] ?? '')
      // The first row says how to take the queue back; the text gives way to it when narrow.
      const end = i === 0 ? hint : ''
      queued.push(
        clip(
          [MARGIN, { text: label + truncate(text, w - 8 - end.length) + end, tone: 'text3' }],
          cols,
        ),
      )
    })
  }
  const spinnerRows = state.running || state.busy ? 2 : 0
  // The card gets what the composer, the spinner and the queue leave, less a row to spare.
  const noteAt = { row: -1, col: 0 }
  const card = state.card
    ? cardLines(state.card, cols, rows - below - spinnerRows - queued.length - 1, note, noteAt)
    : []
  const after = [...card, ...queued]
  // The running step's last lines, only when they leave the screen room to spare: a card takes
  // the room instead, and the step line says enough on a short terminal.
  const spare = rows - below - spinnerRows - after.length - 1
  const tail =
    state.running && !state.card && spare >= TAIL_ROOM
      ? (state.tail ?? []).map((text) =>
          clip([MARGIN, gap(2), { text: inert(text), tone: 'text3' }], cols),
        )
      : []

  const running = state.running
  const working = state.busy && !running && !state.card && (!state.streaming || !!state.waiting)
  const spinner =
    running || working
      ? {
          gap: state.streaming !== '' || !(last?.kind === 'step' || last?.kind === 'card'),
          working: !running,
          name: running?.name ?? 'working',
          summary: running?.summary ?? '',
          ...(running && { startedAt: running.startedAt }),
          ...(!running && state.waiting && { waiting: state.waiting }),
          ...(!running && state.thinking != null && { thinking: true }),
        }
      : null

  let stream: Line[] = []
  if (state.streaming) {
    // The blank row above the block, and one spare for the terminal's own last line.
    const room = Math.max(3, rows - below - after.length - tail.length - (spinner ? 2 : 0) - 2)
    const { text, skipped } = tailOf(state.streaming, room, state.streamBlock)
    const lines = renderMarkdown(text, w, { open: true })
    const shown = lines.length > room || skipped > 0 ? lines.slice(-(room - 1)) : lines
    stream = [[]]
    if (shown !== lines) {
      const above = skipped + lines.length - shown.length
      stream.push([MARGIN, { text: `… ${above} lines above`, tone: 'text3' }])
    }
    for (const line of shown) stream.push(clip([MARGIN, ...line], cols))
  }
  return { stream, spinner, tail, after, ...(noteAt.row >= 0 && { noteAt }) }
}

/**
 * The orbit glyph and the seconds a step has run. It keeps its own clock, so its tick re-renders
 * this one line and nothing else.
 */
function Spinner(p: {
  /** Reduced motion: one still glyph, and a render a second for the seconds. */
  still: boolean
  working: boolean
  name: string
  summary: string
  startedAt?: number
  waiting?: State['waiting']
  thinking?: boolean
  cols: number
  theme: Theme
}) {
  const [started] = useState(() => p.startedAt ?? Date.now())
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), p.still ? 1000 : TICK_MS)
    return () => clearInterval(timer)
  }, [p.still])
  const line = spinnerLine(
    p,
    p.still ? 0 : Math.floor(now / TICK_MS),
    Math.floor((now - started) / 1000),
    p.cols,
    now,
  )
  return <Row line={line} theme={p.theme} />
}

/** The spinner's line at a frame of the orbit and a number of seconds. */
export function spinnerLine(
  p: {
    working: boolean
    name: string
    summary: string
    waiting?: State['waiting']
    thinking?: boolean
  },
  frame: number,
  secs: number,
  cols: number,
  /** The clock, for the seconds left of a wait. */
  now = Date.now(),
): Line {
  const glyph: Span = { text: FRAMES[frame % FRAMES.length] ?? '◜', tone: 'text2' }
  const time: Span = { text: `${Math.max(0, secs)} s`, tone: 'text3' }
  const line: Line = p.working
    ? [MARGIN, glyph, gap(1), { text: labelOf(p, now), tone: 'text2' }, gap(2), time]
    : stepLine({ glyph, name: p.name, summary: p.summary, right: [time], w: contentWidth(cols) })
  return clip(line, cols)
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
      {spinner?.gap && <Row line={[]} theme={theme} />}
      {spinner && (
        <Spinner
          key={`${spinner.name}${spinner.startedAt ?? ''}`}
          still={still}
          working={spinner.working}
          name={spinner.name}
          summary={spinner.summary}
          startedAt={spinner.startedAt}
          waiting={spinner.waiting}
          thinking={spinner.thinking}
          cols={cols}
          theme={theme}
        />
      )}
      {parts.tail.length > 0 && <Rows lines={parts.tail} theme={theme} />}
      {parts.after.length > 0 && <Rows lines={parts.after} theme={theme} />}
    </>
  )
}
