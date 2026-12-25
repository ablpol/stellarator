// The run looked at along its axis: the wall, the surfaces the laps left behind, the laps on them and the repository's
// directories round the rim. Pure: a drawing in, rows of cells out. The curves are dots (braille.ts), everything a
// person reads is a character laid over them, and a dot never touches a cell that holds one.

import { width } from '../text.js'
import type { Tone } from '../theme.js'
import { type Ink, raster } from './braille.js'
import type { Line, Span } from './Spans.js'

export interface Mark {
  /** 0 at the axis, 1 at the wall. */
  rho: number
  /** Counterclockwise from the right. */
  deg: number
  text: string
  tone?: Tone
  /** Beside it. */
  label?: string
  /** The one chosen: reversed. */
  on?: boolean
  /** How many others stand on its spot: it stands beside them. */
  aside?: number
}

export interface Drawing {
  /** The surfaces left behind. */
  rings: number[]
  /** The surface now; null when there is none to draw. */
  now: number | null
  /** What stands beside the surface now. */
  nowLabel?: string
  marks: Mark[]
  /** Closed lobes on a surface: what goes round and never through. `half` is half their arc, in degrees. */
  islands: { rho: number; deg: number; half: number; held: boolean }[]
  /** From a lap out to the wall: through it, or stopped at it. */
  reaches: { rho: number; deg: number; open: boolean }[]
  ports: { deg: number; half: number; held: boolean }[]
  /** Where one sector ends and the next begins. */
  ticks: number[]
  rim: {
    deg: number
    name: string
    open: number
    closed: number
    on?: boolean
    /** A place outside, where a reach goes through or stops. */
    tone?: Tone
  }[]
  /** The wall as it is: `none` leaves the rim of the repository only, in loose dots. */
  wall: 'up' | 'plan' | 'none'
  /** Nothing is open: the axis is a closed ring. */
  closed?: boolean
  axisLabel?: string
}

/** The bend of the D: the points right of the middle stand steeper than a circle's. */
const TRI = 0.22
/** The size the drawing was made at, in cells, and its half axes there. */
const COLS = 84
const ROWS = 30
const HALF_W = 196 / 8.4
const HALF_H = 276 / 24
const RIM = 1.19

const RANK = { ring: 0, tick: 1, wall: 2, now: 3, axis: 4, island: 5, reach: 6, port: 7 } as const

/** Where a point of the cross-section lies in a drawing of that size, in cells. */
export function placeIn(cols: number, rows: number) {
  const s = Math.min(cols / COLS, rows / ROWS)
  const cx = cols * 0.47
  const cy = rows / 2 + 0.25
  return (rho: number, deg: number): [x: number, y: number] => {
    const t = (deg * Math.PI) / 180
    return [
      cx + HALF_W * s * rho * Math.cos(t + TRI * rho * Math.sin(t)),
      cy - HALF_H * s * rho * Math.sin(t),
    ]
  }
}

const apart = (a: number, b: number) => Math.abs(((((a - b + 540) % 360) + 360) % 360) - 180)

/** `··×`: what is closed and open there; numbers once there are too many to count at a glance. */
export function tally(open: number, closed: number, most = 9): Line {
  if (open + closed === 0) return []
  const spans: Line =
    open + closed <= most
      ? [
          { text: '·'.repeat(closed), tone: 'text3' },
          { text: '×'.repeat(open), tone: 'text1' },
        ]
      : [
          { text: closed > 0 ? `· ${closed}` : '', tone: 'text3' },
          { text: `${closed > 0 && open > 0 ? '  ' : ''}${open > 0 ? `× ${open}` : ''}` },
        ]
  return spans.filter((s) => s.text !== '')
}

export function sectionLines(d: Drawing, cols: number, rows: number): Line[] {
  const pt = placeIn(cols, rows)
  const over = new Map<number, Span>()
  /** Lays words down where they fit and nothing else stands; false when they do not. */
  const lay = (x: number, y: number, line: Line, force = false): boolean => {
    const cells = line.flatMap((span) => [...span.text].map((text): Span => ({ ...span, text })))
    if (y < 0 || y >= rows || x < 0 || x + cells.length > cols) return false
    if (!force)
      for (let i = -1; i <= cells.length; i++) if (over.has(y * cols + x + i)) return false
    cells.forEach((span, i) => {
      over.set(y * cols + x + i, span)
    })
    return true
  }

  // The marks first: nothing may stand on them.
  const spots = d.marks.map((m) => {
    const [x, y] = pt(m.rho, m.deg)
    return { m, x: Math.round(x - 0.5) + 2 * (m.aside ?? 0), y: Math.round(y - 0.5) }
  })
  for (const { m, x, y } of spots)
    lay(
      x,
      y,
      [{ text: m.text, tone: m.tone ?? 'text1', ...(m.on && { ground: 'reverse' as const }) }],
      true,
    )
  for (const { m, x, y } of spots) {
    if (!m.label) continue
    const label: Line = [
      m.on
        ? { text: m.label, tone: m.tone ?? 'text1', ground: 'reverse' }
        : { text: m.label, tone: m.tone === 'halpha' ? 'halpha' : 'text3' },
    ]
    // Beside it, where the label touches nothing but its own mark.
    const at = [x + 2, x - 1 - width(m.label)].find((from) => lay(from, y, label))
    // The cell between them stays free of dots.
    if (at !== undefined)
      over.set(y * cols + (at > x ? x + 1 : x - 1), {
        text: ' ',
        ...(m.on && { tone: m.tone ?? 'text1', ground: 'reverse' as const }),
      })
    else lay(x, y - 1, label)
  }

  // Each directory's name outside the wall, its tally under it.
  for (const r of d.rim) {
    const [x, y] = pt(RIM, r.deg)
    const side = Math.cos((r.deg * Math.PI) / 180)
    const from = (w: number) =>
      Math.max(
        0,
        Math.min(cols - w, Math.round(side > 0.35 ? x : side < -0.35 ? x - w : x - w / 2)),
      )
    const name: Line = [
      {
        text: r.name,
        tone: r.tone ?? (r.on || r.open > 0 ? 'text1' : r.closed > 0 ? 'text2' : 'text3'),
        ...(r.on && { ground: 'reverse' as const }),
      },
    ]
    const count = tally(r.open, r.closed)
    const w = width(r.name)
    const wide = count.reduce((n, s) => n + width(s.text), 0)
    // Above the middle the tally stands over the wall and the name over it; below, the other way up.
    const top = Math.round(y - 0.5) - (r.deg > 30 && r.deg < 150 ? 1 : 0)
    // A neighbour may already stand there: a row further out, then further in.
    const dy = [0, 1, -1, 2, -2, 3, -3].find((by) => {
      const row = Math.max(0, Math.min(rows - 1, top + by))
      return lay(from(w), row, name)
    })
    if (dy === undefined) continue
    const row = Math.max(0, Math.min(rows - 1, top + dy))
    if (count.length > 0) {
      const start = side > 0.35 ? from(w) : side < -0.35 ? from(w) + w - wide : from(wide)
      if (!lay(start, row + 1, count)) lay(from(w) + w + 1, row, count)
    }
  }
  if (d.axisLabel) {
    const [x, y] = pt(0, 0)
    lay(Math.round(x - width(d.axisLabel) / 2), Math.round(y + 0.5), [
      { text: d.axisLabel, tone: 'text3' },
    ])
  }
  if (d.nowLabel && d.now !== null) {
    // Inside the surface where nothing stands yet, going round from the lower right.
    for (const deg of [325, 215, 35, 145, 290, 250]) {
      const [x, y] = pt(d.now, deg)
      const w = width(d.nowLabel)
      const from = Math.round(Math.cos((deg * Math.PI) / 180) > 0 ? x - w - 2 : x + 2)
      if (lay(from, Math.round(y - 0.5), [{ text: d.nowLabel, tone: 'text2' }])) break
    }
  }

  const dots = raster(cols, rows)
  const used = new Set<number>()
  const put = ([x, y]: [number, number], ink: Ink) => {
    const i = Math.round((x - 0.25) * 2)
    const j = Math.round((y - 0.125) * 4)
    if (i < 0 || j < 0 || i >= dots.width || j >= dots.height) return
    const at = j * dots.width + i
    if (used.has(at) || over.has((j >> 2) * cols + (i >> 1))) return
    used.add(at)
    dots.dot(i, j, ink)
  }
  /** Walks a curve, a dot at a time; `every` second one, or fewer, leaves it dotted. */
  const walk = (
    at: (u: number) => [number, number],
    ink: Ink,
    steps: number,
    every = 1,
    skip?: (u: number) => boolean,
  ) => {
    let last = -1
    let n = 0
    for (let s = 0; s <= steps; s++) {
      const u = s / steps
      const p = at(u)
      const key = Math.round((p[1] - 0.125) * 4) * dots.width * 4 + Math.round((p[0] - 0.25) * 2)
      if (key === last) continue
      last = key
      if (n++ % every !== 0 || skip?.(u)) continue
      put(p, ink)
    }
  }
  const round = (rho: number) => (u: number) => pt(rho, u * 360)

  for (const r of d.reaches) {
    const end = r.open ? 1.15 : 0.955
    walk(
      (u) => pt(r.rho + 0.05 + u * (end - r.rho - 0.05), r.deg),
      {
        tone: r.open ? 'text1' : 'halpha',
        rank: RANK.reach,
      },
      200,
    )
  }
  for (const p of d.ports)
    if (p.held)
      for (const rho of [0.976, 1, 1.024, 1.048])
        walk(
          (u) => pt(rho, p.deg - p.half + 2 * p.half * u),
          { tone: 'halpha', rank: RANK.port },
          120,
        )
  for (const i of d.islands)
    walk(
      (u) =>
        pt(i.rho + 0.085 * Math.cos(u * 2 * Math.PI), i.deg + i.half * Math.sin(u * 2 * Math.PI)),
      { tone: i.held ? 'halpha' : 'text1', rank: RANK.island },
      600,
    )
  const gate = (u: number) => d.ports.some((p) => apart(u * 360, p.deg) <= p.half)
  if (d.wall === 'none') walk(round(1), { tone: 'text3', dim: true, rank: RANK.wall }, 2400, 4)
  else
    for (const rho of [1, 1.024])
      walk(
        round(rho),
        { tone: d.wall === 'plan' ? 'warn' : 'text3', rank: RANK.wall },
        2400,
        1,
        gate,
      )
  for (const deg of d.ticks)
    walk((u) => pt(1.085 + 0.06 * u, deg), { tone: 'text3', rank: RANK.tick }, 50)
  /** A surface opens where an island sits on it. */
  const onIsland = (rho: number) => (u: number) =>
    d.islands.some((i) => Math.abs(i.rho - rho) < 0.01 && apart(u * 360, i.deg) < i.half)
  if (d.now !== null && d.now > 0)
    walk(round(d.now), { tone: 'text1', rank: RANK.now }, 1800, 1, onIsland(d.now))
  for (const rho of d.rings)
    if (rho > 0 && Math.abs(rho - (d.now ?? -1)) >= 0.004)
      walk(round(rho), { tone: 'text3', dim: true, rank: RANK.ring }, 1800, 2, onIsland(rho))
  const [ax, ay] = pt(0, 0)
  for (const [x, y] of [
    [0, 0],
    [0.5, 0],
    [-0.5, 0],
    [0, 0.25],
    [0, -0.25],
  ] as const)
    put([ax + x, ay + y], { tone: 'text1', rank: RANK.axis })
  if (d.closed) walk(round(0.07), { tone: 'text1', rank: RANK.axis }, 400)

  return dots.lines().map((line, y) => {
    const cells = line.flatMap((span) => [...span.text].map((text): Span => ({ ...span, text })))
    const out: Line = []
    for (let x = 0; x < cols; x++) {
      const cell = over.get(y * cols + x) ?? cells[x] ?? { text: ' ' }
      const last = out.at(-1)
      const same =
        last &&
        last.ground === cell.ground &&
        ((cell.text === ' ' && !cell.ground) || (last.tone === cell.tone && last.dim === cell.dim))
      if (same) last.text += cell.text
      else out.push({ ...cell })
    }
    return out
  })
}
