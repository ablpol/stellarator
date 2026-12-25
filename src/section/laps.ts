// A run, seen along its axis. A lap is one edit-then-run-the-checks cycle; it lands on a cross-section where the angle
// is the directory it worked in and the distance from the centre is what is still open. This file is the arithmetic of
// that, pure: the sectors of a repository, where a lap lands, what shape the laps make, and when they only go round.

import type { DiffLine } from '../tui/diff.js'
import type { Check, OpenCheck } from './checks.js'

export interface LapStep {
  name: string
  summary: string
  ms: number
  ok: boolean
  result: string
  diff?: { startLine?: number; lines: DiffLine[] }
  /** The end of what it printed. */
  output?: string
}

export interface Lap {
  n: number
  /** The session's place after it: a rewind to the lap goes there. None where it could not be marked. */
  point?: number
  /** The turn it was in. */
  turn?: number
  /** When it began and ended, ms since the epoch. */
  at: number
  end: number
  /** What it changed, most lines first. */
  files: { path: string; added: number; removed: number }[]
  /** How many checks were open before it, and what is open after it. */
  was: number
  open: OpenCheck[]
  /** null: a call reported no cost. */
  usd: number | null
  tokensIn: number
  tokensOut: number
  steps: LapStep[]
  /** What the agent said during it. */
  said: string
  /** The last place outside it reached. */
  crossed?: string
}

/** The checks as they ran before the first lap. */
export interface Rest {
  open: OpenCheck[]
  ms: number
}

export interface Sector {
  /** `src/tax`, `config` for the files at the top, `other` for what is too small to stand alone. */
  name: string
  files: number
  /** Its arc, in degrees counterclockwise from the right. */
  from: number
  to: number
}

const CONFIG = 'config'
const OTHER = 'other'
const SECTORS = 9
/** The least arc one is drawn with, so its name has a place. */
const LEAST = 16

interface Dir {
  name: string
  own: number
  all: number
  subs: Map<string, Dir>
}

/**
 * The repository's directories round the rim, each with an arc as long as its share of the files. The big ones are
 * split into theirs until nine stand there; what is left over shares one arc.
 */
export function sectorsOf(files: readonly string[]): Sector[] {
  const root: Dir = { name: '', own: 0, all: 0, subs: new Map() }
  for (const file of files) {
    const parts = file.split('/').slice(0, -1)
    let dir = root
    dir.all++
    for (const part of parts) {
      let sub = dir.subs.get(part)
      if (!sub) {
        sub = { name: dir.name ? `${dir.name}/${part}` : part, own: 0, all: 0, subs: new Map() }
        dir.subs.set(part, sub)
      }
      dir = sub
      dir.all++
    }
    dir.own++
  }
  if (root.all === 0) return []
  // Where a sector was split, its own files stay under its name.
  let parts: { name: string; files: number; dir?: Dir }[] = [
    ...[...root.subs.values()].map((dir) => ({ name: dir.name, files: dir.all, dir })),
    ...(root.own > 0 ? [{ name: CONFIG, files: root.own }] : []),
  ]
  for (;;) {
    const next = parts
      .filter(({ dir }) => dir && dir.subs.size > 0)
      .sort((a, b) => b.files - a.files)
      .find(({ dir, files: n }) => {
        const more = (dir?.subs.size ?? 0) + (dir?.own ? 1 : 0)
        return parts.length - 1 + more <= SECTORS && (n >= root.all / 5 || parts.length < 3)
      })
    if (!next?.dir) break
    const { dir } = next
    parts = parts.flatMap((p) =>
      p !== next
        ? [p]
        : [
            ...(dir.own > 0 ? [{ name: dir.name, files: dir.own }] : []),
            ...[...dir.subs.values()].map((d) => ({ name: d.name, files: d.all, dir: d })),
          ],
    )
  }
  if (parts.length > SECTORS) {
    const kept = new Set([...parts].sort((a, b) => b.files - a.files).slice(0, SECTORS - 1))
    const rest = parts.filter((p) => !kept.has(p)).reduce((n, p) => n + p.files, 0)
    parts = [...parts.filter((p) => kept.has(p)), { name: OTHER, files: rest }]
  }
  // Every arc has its least, and the files share the rest.
  const share = Math.max(0, 360 - LEAST * parts.length)
  let from = 0
  return parts.map(({ name, files: n }) => {
    const to = from + LEAST + (share * n) / root.all
    const sector = { name, files: n, from, to }
    from = to
    return sector
  })
}

/** The sector a file lies in, by the longest name that holds it; -1 when there are none. */
export function sectorOf(sectors: readonly Sector[], file: string | undefined): number {
  if (file === undefined) return -1
  let best = -1
  sectors.forEach(({ name }, i) => {
    if (file.startsWith(`${name}/`) && name.length > (sectors[best]?.name.length ?? -1)) best = i
  })
  if (best >= 0) return best
  const spare = file.includes('/') ? [OTHER, CONFIG] : [CONFIG, OTHER]
  for (const name of spare) {
    const at = sectors.findIndex((s) => s.name === name)
    if (at >= 0) return at
  }
  return -1
}

export const middle = (s: Sector): number => (s.from + s.to) / 2

/** The directory a lap worked in most, by changed lines. */
export function sectorOfLap(sectors: readonly Sector[], lap: Pick<Lap, 'files'>): number {
  const lines = new Map<number, number>()
  for (const { path, added, removed } of lap.files) {
    const at = sectorOf(sectors, path)
    lines.set(at, (lines.get(at) ?? 0) + added + removed)
  }
  return [...lines].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1
}

/** The angle a lap lands at: in its directory's arc, laps of one directory side by side. */
export function angleOf(sectors: readonly Sector[], lap: Pick<Lap, 'files' | 'n'>): number {
  const s = sectors[sectorOfLap(sectors, lap)]
  if (!s) return 90
  // The golden ratio spreads any number of laps over the arc without two falling together.
  const within = ((lap.n * 0.618034) % 1) - 0.5
  return Math.round(middle(s) + within * (s.to - s.from) * 0.6)
}

/** The most open at one time: what the rim stands for. */
export const mostOpen = (rest: Rest | null, laps: readonly Lap[]): number =>
  Math.max(rest?.open.length ?? 0, ...laps.map((l) => l.open.length), ...laps.map((l) => l.was))

/** How far from the centre: 0 when nothing is open, 0.9 when all of `most` is. */
export const radiusOf = (open: number, most: number): number =>
  most <= 0 ? 0 : 0.9 * Math.sqrt(Math.min(1, open / most))

export interface Island {
  /** How many laps one round takes. */
  period: number
  /** The laps that go round, oldest first. */
  laps: Lap[]
}

/** The longest round looked for. */
const PERIOD_MAX = 6
/** One lap a round is only a loop after this many: a second try at one file is how work goes. */
const LAPS_MIN = 4

const surface = (lap: Lap) =>
  lap.files
    .map((f) => f.path)
    .sort()
    .join('\0')

/**
 * The newest laps when they only go round: the same files in the same order at least twice, and not one check fewer or
 * more open all the while. `after`: laps up to that one are not looked at (the person let it go on).
 */
export function islandOf(all: readonly Lap[], after = 0): Island | null {
  const laps = all.filter((l) => l.n > after)
  for (let period = 1; period <= PERIOD_MAX; period++) {
    const need = Math.max(LAPS_MIN, period * 2)
    if (laps.length < need) continue
    const last = laps.slice(-need)
    const open = last[0]?.was
    if (last.some((l) => l.open.length !== open || l.files.length === 0)) continue
    if (last.every((l, i) => i < period || surface(l) === surface(last[i - period] as Lap))) {
      return { period, laps: last }
    }
  }
  return null
}

export type Shape = 'at rest' | 'closing' | 'stalling' | 'island' | 'on axis'

/** What the laps look like as a whole. */
export function shapeOf(rest: Rest | null, laps: readonly Lap[], island: Island | null): Shape {
  if (island) return 'island'
  const last = laps.at(-1)
  if (last ? last.open.length === 0 : rest?.open.length === 0) return 'on axis'
  if (!last) return 'at rest'
  const three = laps.slice(-3)
  return three.length === 3 && last.open.length >= (three[0]?.was ?? 0) ? 'stalling' : 'closing'
}

/** What the last three laps say of the way left: laps and money to nothing open. None while they close nothing. */
export function estimate(laps: readonly Lap[]): { laps: number; usd: number | null } | null {
  const last = laps.slice(-3)
  const open = last.at(-1)?.open.length ?? 0
  const closed = (last[0]?.was ?? 0) - open
  if (open === 0 || closed <= 0) return null
  const left = Math.ceil(open / (closed / last.length))
  const spent = last.reduce<number | null>(
    (sum, l) => (sum === null || l.usd === null ? null : sum + l.usd),
    0,
  )
  return { laps: left, usd: spent === null ? null : (spent / last.length) * left }
}

/** How many open checks lie in each sector; one without a file lies in none. */
export function openBySector(sectors: readonly Sector[], open: readonly OpenCheck[]): number[] {
  const count = sectors.map(() => 0)
  for (const { file } of open) {
    const at = sectorOf(sectors, file)
    if (at >= 0) count[at] = (count[at] ?? 0) + 1
  }
  return count
}

/** `node --test 20 · tsc 2 · eslint 1`. */
export const byCheck = (checks: readonly Check[], open: readonly OpenCheck[]): string =>
  checks.map((c) => `${c.name} ${open.filter((o) => o.check === c.name).length}`).join(' · ')

const listed = (names: readonly string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** What laps changed: the files, each once, and the lines added and removed. */
export function changedBy(laps: readonly Lap[]): {
  files: string[]
  added: number
  removed: number
} {
  const all = laps.flatMap((lap) => lap.files)
  return {
    files: [...new Set(all.map((f) => f.path))],
    added: all.reduce((sum, f) => sum + f.added, 0),
    removed: all.reduce((sum, f) => sum + f.removed, 0),
  }
}

/** The files an island goes round on, each once, in the order it first came to them. */
export const surfaceOf = (island: Island): string[] => [
  ...new Set(island.laps.flatMap((l) => l.files.map((f) => f.path))),
]

/** What only the person can say about an island, from its files and what stays open. */
export function questionOf(island: Island): string {
  const files = surfaceOf(island)
  const open = island.laps.at(-1)?.open ?? []
  const first = open[0]
  const stays =
    open.length === 1 && first ? `"${first.name}" stays open` : `the same ${open.length} stay open`
  return files.length === 1
    ? `${files[0]} was changed ${island.laps.length} times and ${stays}. Is what the check asks for right, or is the file?`
    : `Changes to ${listed(files)} undo each other: ${stays}. Which of them is right as it stands and should not change?`
}

/** What the agent is told once an island is cut: what was tried, so it is not tried again. */
export function triedOf(island: Island): string {
  const tried = island.laps.map(
    (l) =>
      `- lap ${l.n}: ${l.files.map((f) => `${f.path} (+${f.added} -${f.removed})`).join(', ')}${l.said ? `: ${firstWords(l.said)}` : ''}`,
  )
  return [
    `The last ${island.laps.length} laps went round without closing a check, so they were undone. These were tried and did not work:`,
    ...tried,
    'Do not try them again in that form. Take another way.',
  ].join('\n')
}

const firstWords = (text: string) => {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

/** What enter sends at rest: every open check by name, and how to look. */
export function closeAll(
  checks: readonly Check[],
  open: readonly OpenCheck[],
  aim?: string,
): string {
  const shown = open.slice(0, 40).map((o) => {
    const where = o.file ? ` (${o.file}${o.line ? `:${o.line}` : ''})` : ''
    return `- ${o.check}: ${o.name}${where}${o.message ? `: ${o.message}` : ''}`
  })
  return [
    `Close all ${open.length} open ${open.length === 1 ? 'check' : 'checks'} of this project.`,
    ...(aim ? [`Start in ${aim}.`] : []),
    '',
    ...shown,
    ...(open.length > shown.length ? [`- and ${open.length - shown.length} more`] : []),
    '',
    `Fix the cause, not the check. After each change run: ${checks.map((c) => c.command).join(', ')}.`,
  ].join('\n')
}
