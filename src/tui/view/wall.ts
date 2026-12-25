// The drawing every view shares: the field line down the left (a ring for a turn, a dot for a step), the wall down
// the right, and between them the row's own text. The wall is the sandbox and nothing else: it is drawn only where
// commands are held by it, so its state is read from the store (`wallOf`) and never set by a view.

import type { Line, Span } from '../markdown.js'
import { fullNow, planNow, type State } from '../store.js'
import { clip, gap, lineWidth } from './Spans.js'

/**
 * What stands at the right of a row: `up`, the sandbox holds commands; `down`, Full access took it away. Absent
 * where there is none to draw: it is still opening, cannot run here, or is off.
 */
export interface Wall {
  is: 'up' | 'down'
  /** Plan mode's second wall, inside the first: the project is read-only. */
  sealed?: true
}

export function wallOf(state: State): Wall | undefined {
  if (fullNow(state)) return { is: 'down' }
  if (state.header.sandbox !== 'on') return undefined
  return { is: 'up', ...(planNow(state) && { sealed: true as const }) }
}

/** Where the parts of a row stand, in columns from 0; `null` where the window is too narrow for a part. */
export interface Grid {
  /** The columns drawn on: the window's, at most WIDEST. */
  width: number
  /** The field line. */
  line: number
  /** The jobs' strand beside it. */
  strand: number | null
  /** The first column of text, and the one after its last: a column free, then the plan's wall, then the wall. */
  text: number
  end: number
  /** The wall's first column (its face, then two of braille). */
  wall: number | null
  /** One past the last column a crossing's line runs to. */
  edge: number
}

/** The drawing is 112 columns; a wider window leaves the rest empty, past a crossing's line. */
const WIDEST = 112
const WALL_FROM = 60
const ROOMY_FROM = 72

export function gridOf(cols: number): Grid {
  const width = Math.min(cols, WIDEST)
  const wall = width >= WALL_FROM
  const roomy = width >= ROOMY_FROM
  return {
    width,
    line: cols >= 40 ? 1 : 0,
    strand: roomy ? 3 : null,
    text: roomy ? 6 : cols >= 40 ? 4 : 2,
    end: Math.max(3, wall ? width - 6 : width - 1),
    wall: wall ? width - 4 : null,
    edge: Math.min(cols, width + 8),
  }
}

/** The columns a row's text may take. */
export const textWidth = (g: Grid): number => Math.max(1, g.end - g.text)

export const LINE: Span = { text: '│', tone: 'text3' }
export const DOTTED: Span = { text: '┊', tone: 'text3' }
export const PLANNED: Span = { text: '┊', tone: 'warn' }

/**
 * What a row's wall shows: the wall; a gate `held` shut, `open` with the line through it, or `refused` with a bar
 * across; or the posts of an open gate, on the rows `above` and `below` it.
 */
export type Port = 'wall' | 'held' | 'open' | 'refused' | 'above' | 'below'

export function wallSpans(wall: Wall | undefined, port: Port, g: Grid): Line {
  const run = (n: number, tone: Span['tone']): Span => ({ text: '─'.repeat(Math.max(0, n)), tone })
  if (g.wall === null) return []
  if (wall?.is === 'down') {
    // No wall to stop at: a reach runs off the edge of the window, across where it was.
    if (port === 'open') return [gap(1), run(g.edge - g.end - 1, 'halpha')]
    return [gap(g.wall - g.end), gap(1), { text: '⣿⣿', tone: 'halpha', dim: true }]
  }
  const inner: Span = wall?.sealed ? { text: ' ┃', tone: 'warn' } : gap(g.wall - g.end)
  if (port === 'held')
    return [gap(1), run(g.wall - g.end - 1, 'halpha'), { text: '███', tone: 'halpha' }]
  if (port === 'open') return [gap(1), run(g.edge - g.end - 1, 'text1')]
  if (!wall) return port === 'refused' ? [gap(1), { text: '━━━' }] : []
  if (port === 'refused') return [inner, { text: '━━━' }]
  if (port === 'above') return [inner, { text: '▁▁▁' }]
  if (port === 'below') return [inner, { text: '▔▔▔' }]
  return [inner, { text: '▕⣿⣿', tone: 'text3' }]
}

/**
 * A row: its mark on the field line, a job strand beside it, its text and the wall. `from`: a box, whose border
 * stands left of the text and may take the column before the wall.
 */
export function framed(
  body: Line,
  o: {
    mark?: Span
    /** Drawn from the first column, over the line: the running twist, wider than it. */
    twist?: Line
    strand?: Span
    wall?: Wall | undefined
    port?: Port
    from?: number
  },
  g: Grid,
): Line {
  const from = o.from ?? g.text
  const line: Line = o.twist ? [...o.twist] : [gap(g.line), o.mark ?? LINE]
  const at = lineWidth(line)
  if (o.strand && g.strand !== null && g.strand < from)
    line.push(gap(g.strand - at), o.strand, gap(from - g.strand - 1))
  else line.push(gap(from - at))
  const text = clip(body, Math.max(1, (o.from === undefined ? g.end : (g.wall ?? g.end)) - from))
  line.push(...text)
  const right = wallSpans(o.wall, o.port ?? 'wall', g)
  const end = from + lineWidth(text)
  // A box runs up to the wall itself: what of the wall's part it stands over is not drawn.
  if (right.length > 0) {
    line.push(gap(g.end - end))
    line.push(...(end > g.end && g.wall !== null ? [gap(g.wall - end), ...right.slice(1)] : right))
  }
  return line.filter((span) => span.text !== '')
}

/** `left` and `right` at the two ends of the text's columns, the left cut where they would meet. */
export function ends(left: Line, right: Line, w: number): Line {
  const rw = lineWidth(right)
  if (rw === 0) return clip(left, w)
  const cut = clip(left, Math.max(0, w - rw - 2))
  return [...cut, gap(w - rw - lineWidth(cut)), ...right]
}

/** A reach drawn from what made it to the place it went: `npm install zod ──────── registry.npmjs.org`. */
export function reach(left: Line, to: Line, tone: Span['tone'], w: number): Line {
  const tw = lineWidth(to)
  const cut = clip(left, Math.max(0, w - tw - 5))
  const run = w - tw - lineWidth(cut) - 2
  return [...cut, gap(1), { text: '─'.repeat(Math.max(1, run)), tone }, gap(1), ...to]
}
