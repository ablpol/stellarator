// The Section on the whole window: the run's cross-section (section.ts) at the left, what it says at the right, the
// prompt, the keys and the band below. Pure rows from the store's state, as the other whole-window screens are
// (Screen.ts). Every number here is counted from the laps and the checks; what is not known is said to be unknown.

import { costText, tokens } from '../../run.js'
import { gateOf } from '../../safety/containment.js'
import { tilde } from '../../safety/sandbox.js'
import type { OpenCheck } from '../../section/checks.js'
import {
  angleOf,
  byCheck,
  changedBy,
  estimate,
  type Island,
  type Lap,
  middle,
  mostOpen,
  openBySector,
  questionOf,
  radiusOf,
  type Sector,
  sectorOfLap,
  shapeOf,
} from '../../section/laps.js'
import type { RaceLine } from '../../section/race.js'
import { KIND_LABEL } from '../plain.js'
import { placeOfLap, type RaceView, type SectionState } from '../section.js'
import { type CardRequest, cardRows, openGates, planNow, type State } from '../store.js'
import { hardWrap, inert, width, wrap } from '../text.js'
import { AGENT_WORDS, clock, NOT_YET, placeOf, WORDS } from './Card.js'
import { bandLine, branchWord, headerLines, keysIn, modelOf } from './Chrome.js'
import { clip, gap, type Line, lineWidth, plural, type Span, seconds, shortModel } from './Spans.js'
import { type Drawing, type Mark, sectionLines } from './section.js'
import { diffRows, stepLine, stepRight } from './Transcript.js'
import { ends, wallOf } from './wall.js'

/** From this width the unfolded lap has the section beside it; under it, the header's map stands for it. */
const DOCKED_FROM = 120
const LABELS = 12

const t1 = (text: string): Span => ({ text, tone: 'text1' })
const t2 = (text: string): Span => ({ text, tone: 'text2' })
const t3 = (text: string): Span => ({ text, tone: 'text3' })
const red = (text: string): Span => ({ text, tone: 'halpha' })
const cost = (usd: number | null) => costText(usd)
const hour = (at: number) => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const lasted = (ms: number) =>
  ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`
const sectorName = (sectors: readonly Sector[], i: number) =>
  inert(sectors[i]?.name ?? 'the project')
const total = (values: (number | null)[]): number | null =>
  values.reduce<number | null>((sum, v) => (sum === null || v === null ? null : sum + v), 0)

// ---- the drawing ----

interface Seen {
  sectors: Sector[]
  rest: SectionState['rest']
  open: OpenCheck[]
  laps: Lap[]
  now: SectionState['now']
}

const rimOf = (s: Seen, aim: number | null): Drawing['rim'] => {
  const open = openBySector(s.sectors, s.open)
  const first = openBySector(s.sectors, s.rest?.open ?? [])
  return s.sectors.map((sector, i) => ({
    deg: middle(sector),
    name: inert(sector.name),
    open: open[i] ?? 0,
    closed: Math.max(0, (first[i] ?? 0) - (open[i] ?? 0)),
    ...(aim === i && { on: true }),
  }))
}

const lobes = (sectors: Sector[], island: Island, most: number, held: boolean) => {
  const rho = radiusOf(island.laps.at(-1)?.open.length ?? 0, most)
  const at = new Map<number, number[]>()
  for (const lap of island.laps) {
    const i = sectorOfLap(sectors, lap)
    at.set(i, [...(at.get(i) ?? []), angleOf(sectors, lap)])
  }
  return [...at.values()].map((degs) => {
    const from = Math.min(...degs)
    const to = Math.max(...degs)
    return { rho, deg: (from + to) / 2, half: (to - from) / 2 + 12, held }
  })
}

/** The session as a cross-section. `small`: beside an unfolded lap, with no names round it. */
export function drawingOf(state: State, small = false): Drawing {
  const s = state.section as SectionState
  const { card } = state
  const most = Math.max(mostOpen(s.rest, s.laps), s.open.length)
  const now = s.rest || s.laps.length > 0 ? radiusOf(s.open.length, most) : null
  const lit = new Set(s.island?.laps.map((l) => l.n))
  const labelled = new Set(s.laps.slice(-LABELS).map((l) => l.n))
  const marks: Mark[] = s.laps.map((lap) => {
    const on = lap.n === s.at
    return {
      rho: radiusOf(lap.open.length, most),
      deg: angleOf(s.sectors, lap),
      text: '●',
      ...(lit.has(lap.n) && { tone: 'halpha' as const }),
      ...((on || (!small && labelled.has(lap.n))) && { label: String(lap.n) }),
      ...(on && { on: true }),
    }
  })
  const host = card?.kind === 'network_host' ? inert(gateOf(card.target ?? '')) : null
  const goingAt = s.now
    ? angleOf(s.sectors, s.now)
    : ((s.laps.at(-1) && angleOf(s.sectors, s.laps.at(-1) as Lap)) ?? 45)
  if (s.now)
    marks.push({
      rho: now ?? 0.9,
      deg: goingAt,
      text: host ? '●' : '○',
      tone: 'halpha',
      ...(!small && { label: String(s.now.n) }),
    })
  const reaches: Drawing['reaches'] = []
  const ports: Drawing['ports'] = []
  const rim = small ? [] : rimOf(s, s.aim)
  for (const lap of s.laps) {
    if (!lap.crossed) continue
    const deg = angleOf(s.sectors, lap)
    reaches.push({ rho: radiusOf(lap.open.length, most), deg, open: true })
    ports.push({ deg, half: 4, held: false })
    if (!small) rim.push({ deg, name: inert(lap.crossed), open: 0, closed: 0, tone: 'text2' })
  }
  if (host) {
    reaches.push({ rho: now ?? 0, deg: goingAt, open: false })
    ports.push({ deg: goingAt, half: 6, held: true })
    if (!small) rim.unshift({ deg: goingAt, name: host, open: 0, closed: 0, tone: 'halpha' })
  }
  const wall = wallOf(state)
  const rested = s.laps.length === 0 && !s.now && s.rest !== null
  return {
    rings: [...new Set([s.rest?.open.length ?? 0, ...s.laps.map((l) => l.open.length)])].map((n) =>
      radiusOf(n, most),
    ),
    now,
    ...(rested && !small && s.open.length > 0 && { nowLabel: `${s.open.length} open` }),
    marks,
    islands: s.island ? lobes(s.sectors, s.island, most, true) : [],
    reaches,
    ports,
    ticks: small ? [] : s.sectors.map((sector) => sector.from),
    rim,
    wall: wall?.is !== 'up' ? 'none' : wall.sealed ? 'plan' : 'up',
    ...(now === 0 && { closed: true }),
    ...(rested && !small && s.open.length > 0 && { axisLabel: 'axis · 0 open' }),
  }
}

/** Every line of a race on one section: its own marks each, the picked one's surface whole. */
export function raceDrawing(state: State): Drawing {
  const race = state.race as RaceView
  const sectors = state.section?.sectors ?? []
  const most = Math.max(...race.lines.map((l) => mostOpen(l.rest, l.laps)))
  const picked = race.lines[race.picked - 1] as RaceLine
  const wall = wallOf(state)
  const marks = race.lines.flatMap((line): Mark[] => [
    ...line.laps.map((lap): Mark => {
      const on = line === picked && lap.n === race.at
      return {
        rho: radiusOf(lap.open.length, most),
        deg: angleOf(sectors, lap),
        text: line.mark,
        tone: line === picked ? 'text1' : 'text2',
        ...(on && { on: true, label: String(lap.n) }),
      }
    }),
    ...(line.now
      ? [
          {
            rho: radiusOf(line.open.length, most),
            deg: angleOf(sectors, line.now),
            text: line.mark,
            tone: 'halpha' as const,
          },
        ]
      : []),
  ])
  // Lines that did the same stand side by side, not one over the other.
  const at = new Map<string, number>()
  for (const mark of marks) {
    const spot = `${mark.rho.toFixed(2)} ${Math.round(mark.deg / 4)}`
    const n = at.get(spot) ?? 0
    at.set(spot, n + 1)
    if (n > 0) mark.aside = n
  }
  const rest = race.rest.open.length
  const seen = { sectors, rest: race.rest, open: picked.open, laps: picked.laps, now: picked.now }
  return {
    rings: [
      ...new Set([rest, ...race.lines.flatMap((l) => l.laps.map((lap) => lap.open.length))]),
    ].map((n) => radiusOf(n, most)),
    now: radiusOf(picked.open.length, most),
    marks,
    islands: race.lines.flatMap((l) => (l.island ? lobes(sectors, l.island, most, false) : [])),
    reaches: [],
    ports: [],
    ticks: sectors.map((sector) => sector.from),
    rim: rimOf(seen, null),
    wall: wall?.is !== 'up' ? 'none' : wall.sealed ? 'plan' : 'up',
    ...(race.lines.some((l) => l.open.length === 0) && { closed: true }),
  }
}

// ---- the panel at the right ----

/** Some rows of the panel, a rule under them. The higher `drop`, the sooner they go where there is no room; 0 never. */
interface Part {
  rows: Line[]
  drop?: number
  /** No rule before it. */
  close?: boolean
}

function fitted(parts: Part[], w: number, h: number): Line[] {
  let shown = parts.filter((p) => p.rows.length > 0)
  const lay = () =>
    shown.flatMap((p, i): Line[] => [
      ...(i === 0 ? [] : p.close ? [[]] : [[{ text: '─'.repeat(w), tone: 'line' as const }]]),
      ...p.rows,
    ])
  while (lay().length > h && shown.some((p) => p.drop)) {
    const most = Math.max(...shown.map((p) => p.drop ?? 0))
    shown = shown.filter((p) => p.drop !== most)
  }
  return lay()
    .slice(0, h)
    .map((line) => clip(line, w))
}

const said = (text: string, w: number, tone: Span['tone'] = 'text2', most = 4): Line[] => {
  const rows = wrap(inert(text), w)
  const kept = rows.length > most ? rows.slice(0, most) : rows
  return kept.map((row, i) => [
    { text: i === most - 1 && rows.length > most ? `${row.slice(0, w - 1)}…` : row, tone },
  ])
}

/** A key and what it does: `x  cut the island`. */
const keyRow = (
  key: string,
  words: string,
  w: number,
  o: { hot?: boolean; more?: string } = {},
) => {
  const at = Math.max(4, key.length + 3)
  return [
    ...wrap(words, w - at).map(
      (row, i): Line => [
        ...(i > 0
          ? [gap(at)]
          : o.hot
            ? [
                { text: ` ${key} `, tone: 'onHalpha' as const, ground: 'alarm' as const },
                gap(at - key.length - 2),
              ]
            : [t1(` ${key}`), gap(at - key.length - 1)]),
        o.hot ? t1(row) : t2(row),
      ],
    ),
    ...(o.more ? wrap(o.more, w - at).map((row): Line => [gap(at), t3(row)]) : []),
  ]
}

const HOW: [string, string][] = [
  ['angle', 'where in the repo a lap worked'],
  ['inward', 'checks closed by that lap'],
  ['wall', 'the sandbox; nothing leaves unasked'],
  ['axis', 'nothing left open'],
]
const howRows = (state: State): Line[] =>
  HOW.map(([word, says]) => [
    t3(word.padEnd(8)),
    t2(
      word !== 'wall' || wallOf(state)?.is === 'up'
        ? state.status.mode === 'auto' && word === 'wall'
          ? 'the sandbox; auto answers what asks'
          : says
        : 'not drawn whole: no sandbox holds it',
    ),
  ])

/** What the drawing shows and what its shapes mean, each with its key: ? in the Section. */
function anatomy(state: State, w: number, h: number): Line[] {
  const head = (text: string): Line => [{ text, tone: 'text1', bold: true }]
  const of = (title: string, text: string): Line[] => [head(title), ...said(text, w, 'text2', 5)]
  const shapes: [string, string, string][] = [
    ['closing', 'each lap lands further in', '← → walk'],
    ['stalling', 'laps are paid for and close little', 'tab aim'],
    ['island', 'same files round and round; it holds', 'x cut'],
    ['at the wall', 'it wants something outside; it waits', 'y n'],
  ]
  return fitted(
    [
      { rows: [ends([t3('HOW TO READ IT')], [t3('? closes')], w)] },
      {
        rows: [
          ...of(
            'The rim is your repo',
            'Folders round the wall, arc by share of files. · is a closed check, × open.',
          ),
          ...of(
            'A mark is one lap',
            'Edits, then checks. Angle is the folder, distance from the centre what is open.',
          ),
          ...of('A ring is a surface', 'Same number open. Inward is progress.'),
        ],
        close: true,
      },
      {
        rows: [
          ...of(
            'A reach and a port',
            'What leaves the sandbox goes out from the lap that asked. A shut port waits for your answer; an open one stays a gap.',
          ),
          ...(wallOf(state)?.is === 'up'
            ? of('The wall', 'The sandbox.')
            : of('No wall', 'No sandbox holds the commands now, so only loose dots stand there.')),
        ],
        close: true,
        drop: 1,
      },
      {
        rows: [
          [t3('FOUR SHAPES')],
          ...shapes.flatMap(([name, says, key]): Line[] => [
            ends([{ text: name, bold: true }], [t3(key)], w),
            [t2(says)],
          ]),
        ],
      },
    ],
    w,
    h,
  )
}

const openRows = (open: readonly OpenCheck[], w: number, room: number): Line[] => {
  const rows: Line[] = [[t3('STILL OPEN  '), t1(String(open.length))]]
  const each = room >= 2 * open.length + 1 ? 2 : 1
  const most = Math.max(1, Math.floor((room - 1) / each))
  const shown = open.length > most ? open.slice(0, Math.max(1, most - 1)) : open
  for (const c of shown) {
    const where = c.file ? `${c.file}${c.line ? `:${c.line}` : ''}` : c.name
    rows.push([t1('×  '), t1(clip([t1(inert(where))], w - 3)[0]?.text ?? '')])
    if (each === 2) {
      const why = c.file ? (c.message ? `${c.name}: ${c.message}` : c.name) : (c.message ?? c.check)
      rows.push([gap(3), ...clip([t3(inert(why))], w - 3)])
    }
  }
  if (shown.length < open.length) rows.push([t3(`   and ${open.length - shown.length} more`)])
  return rows
}

const moved = (lap: Lap): string => {
  const by = lap.was - lap.open.length
  return by > 0 ? `inward ${by}` : by < 0 ? `outward ${-by}` : 'same surface'
}
const stepWord = (name: string) => (name === 'bash' ? 'run' : name)
const costRow = (lap: Lap) =>
  `${cost(lap.usd)} · ${tokens(lap.tokensIn)} in · ${tokens(lap.tokensOut)} out`

/** One lap: where, what it did, what moved, what it cost and what was said. */
function lapRows(
  lap: Lap,
  sectors: Sector[],
  last: number,
  w: number,
  chosen: boolean,
  steps = 6,
): Line[] {
  const label = (text: string) => t3(text.padEnd(7))
  const inner = w - 7
  const did = lap.steps.length > steps ? lap.steps.slice(-(steps - 1)) : lap.steps
  const cut = lap.steps.length - did.length
  const rows: Line[] = [
    ends(
      [
        chosen
          ? { text: ` LAP ${lap.n} `, bold: true, ground: 'reverse' }
          : { text: `LAP ${lap.n}`, bold: true },
        t3(` of ${last}`),
      ],
      [t3(`${hour(lap.at)} → ${hour(lap.end)}`)],
      w,
    ),
    [
      label('at'),
      t1(`${sectorName(sectors, sectorOfLap(sectors, lap))} · ${angleOf(sectors, lap)}°`),
    ],
    ...(cut > 0 ? [[label('did'), t3(`… ${plural(cut, 'step')} before`)]] : []),
    ...did.map((step, i): Line => {
      const right = step.name === 'bash' || !step.result ? seconds(step.ms) : step.result
      return [
        label(i === 0 && cut === 0 ? 'did' : ''),
        ...ends(
          [t2(`${stepWord(step.name).padEnd(5)} `), t2(inert(step.summary).split('\n')[0] ?? '')],
          [step.ok ? t3(right) : red(right || 'failed')],
          inner,
        ),
      ]
    }),
    [
      label('moved'),
      ...ends([t1(`${lap.was} → ${lap.open.length} open`)], [t3(moved(lap))], inner),
    ],
    [label('cost'), t2(costRow(lap))],
    ...(lap.said
      ? said(lap.said, inner, 'text2', 3).map(
          (row, i): Line => [label(i === 0 ? 'note' : ''), ...row],
        )
      : []),
  ]
  return rows
}

const NOW: Span = { text: 'NOW  ', tone: 'halpha', bold: true }
const nowRows = (state: State, s: SectionState, at: number): Line[] => {
  if (s.checking)
    return [
      [NOW, t1('the checks run')],
      [gap(5), t2(`${s.checking.name} · ${lasted(at - s.checking.since)}`)],
    ]
  if (s.now)
    return [
      [
        NOW,
        t1(
          `lap ${s.now.n} at ${sectorName(s.sectors, sectorOfLap(s.sectors, s.now))} · ${angleOf(s.sectors, s.now)}°`,
        ),
      ],
      [
        gap(5),
        t2(
          inert(
            state.running
              ? `${stepWord(state.running.name)} ${state.running.summary}`
              : (s.now.step ?? ''),
          ).split('\n')[0] ?? '',
        ),
      ],
    ]
  if (!state.busy) return []
  return [
    [NOW, t1(s.laps.length > 0 ? 'reading, before the next lap' : 'reading, before the first lap')],
    [
      gap(5),
      t2(
        inert(
          state.running ? `${stepWord(state.running.name)} ${state.running.summary}` : 'thinking',
        ).split('\n')[0] ?? '',
      ),
    ],
  ]
}

function restPanel(state: State, s: SectionState, w: number, h: number, at: number): Line[] {
  const n = s.open.length
  if (!s.rest)
    return fitted(
      [
        {
          rows: [
            [t3('SHAPE')],
            [{ text: s.checking ? 'the checks run' : 'not measured yet', bold: true }],
            ...(s.checking
              ? [[t2(`${s.checking.name} · ${lasted(at - s.checking.since)}`)]]
              : state.busy
                ? said('They run once the agent stops, so nothing is read half done.', w)
                : said('They were stopped. ctrl+s twice runs them again.', w)),
          ],
        },
        { rows: [[t3('CHECKS HERE')], ...state.checks.map((c): Line => [t2(inert(c.command))])] },
        { rows: [[t3('HOW TO READ IT')], ...howRows(state)], drop: 1 },
      ],
      w,
      h,
    )
  const open = openBySector(s.sectors, s.open)
  const table = s.sectors
    .map((sector, i) => ({ sector, open: open[i] ?? 0, i }))
    .sort((a, b) => b.open - a.open || b.sector.files - a.sector.files)
  const row = (name: Span, files: Span, many: Span, arc: Span): Line => [
    ...clip([name], w - 18),
    gap(w - 18 - Math.min(w - 18, lineWidth([name]))),
    gap(6 - files.text.length),
    files,
    gap(6 - many.text.length),
    many,
    gap(6 - arc.text.length),
    arc,
  ]
  const nowhere = n - open.reduce((sum, x) => sum + x, 0)
  return fitted(
    [
      {
        rows: [
          [t3('SHAPE')],
          [{ text: n === 0 ? 'on axis' : state.busy ? 'reading' : 'at rest', bold: true }],
          [
            t2(
              n === 0
                ? 'every check is closed'
                : `${plural(n, 'check')} open before ${state.busy || state.turns.length > 0 ? 'the first lap' : 'you say anything'}`,
            ),
          ],
          ...said(byCheck(state.checks, s.open), w, 'text2', 2),
        ],
      },
      {
        rows: [
          row(t3('SECTOR'), t3('FILES'), t3('OPEN'), t3('ARC')),
          ...table.map(({ sector, open: many, i }) =>
            row(
              {
                text: inert(sector.name),
                tone: many > 0 ? 'text1' : 'text3',
                ...(s.aim === i && { ground: 'reverse' as const }),
              },
              t3(String(sector.files)),
              many > 0 ? t1(String(many)) : t3('0'),
              t3(`${Math.round(sector.to - sector.from)}°`),
            ),
          ),
          ...(nowhere > 0 ? [[t3(`${nowhere} name no file`)]] : []),
        ],
        drop: 1,
      },
      { rows: [[t3('HOW TO READ IT')], ...howRows(state)], drop: 2 },
      {
        // At work, enter does nothing here: what it does now stands in its place.
        rows: state.busy
          ? nowRows(state, s, at)
          : [
              [t2('Say what should be true at the end.')],
              ...(n > 0
                ? [
                    [
                      t2(
                        s.aim === null
                          ? `Press enter alone to close ${n === 1 ? 'it' : `all ${n}`}.`
                          : `Enter alone starts in ${sectorName(s.sectors, s.aim)}.`,
                      ),
                    ],
                  ]
                : []),
            ],
      },
    ],
    w,
    h,
  )
}

function shapeRows(s: SectionState, w: number): Line[] {
  const { laps } = s
  const shape = shapeOf(s.rest, laps, null)
  const most = Math.max(mostOpen(s.rest, laps), s.open.length)
  const three = laps.slice(-3)
  const way = [three[0]?.was, ...three.map((l) => l.open.length)].slice(-3).join(' → ')
  const left = estimate(laps)
  // The first lap is not in yet: nothing has a shape.
  if (laps.length === 0)
    return [
      [t3('SHAPE')],
      [{ text: 'the first lap runs', bold: true }],
      [t2(`${plural(s.open.length, 'check')} open as it began`)],
    ]
  return [
    [t3('SHAPE')],
    [{ text: shape, bold: true }],
    [
      t2(
        `${most - s.open.length} of ${plural(most, 'check')} closed in ${plural(laps.length, 'lap')}`,
      ),
    ],
    [t2(laps.length < 3 ? 'open, lap by lap  ' : 'last three laps  '), t1(way)],
    ...(shape === 'on axis'
      ? [[t2('nothing is left open')]]
      : shape === 'stalling'
        ? [[t2('they closed nothing: tab aims the next')]]
        : left
          ? clipped(
              `axis in about ${plural(left.laps, 'lap')}`,
              left.usd === null ? '' : ` · est. ${cost(left.usd)}`,
              w,
            )
          : []),
  ]
}
const clipped = (a: string, b: string, w: number): Line[] => [clip(b ? [t2(a), t3(b)] : [t2(a)], w)]

function closingPanel(state: State, s: SectionState, w: number, h: number, at: number): Line[] {
  const lap = s.laps.find((l) => l.n === s.at) ?? s.laps.at(-1)
  const last = s.now?.n ?? s.laps.at(-1)?.n ?? 0
  const now = nowRows(state, s, at)
  const shape = shapeRows(s, w)
  const rows = lap ? lapRows(lap, s.sectors, last, w, s.at !== null, h >= 27 ? 6 : 4) : []
  const room = h - shape.length - rows.length - (now.length > 0 ? now.length + 1 : 0) - 2
  return fitted(
    [
      { rows: shape, drop: s.at === null ? 0 : 1 },
      { rows },
      { rows: s.open.length > 0 ? openRows(s.open, w, Math.max(2, room)) : [], drop: 2 },
      { rows: now },
    ],
    w,
    h,
  )
}

function islandPanel(s: SectionState, island: Island, w: number, h: number): Line[] {
  const { laps, period } = island
  const first = laps[0]?.n ?? 0
  const open = laps.at(-1)?.open.length ?? 0
  const spent = total(laps.map((l) => l.usd))
  const turns = new Set(laps.map((l) => l.turn)).size
  const before = first > 1 ? `rewind to lap ${first - 1}` : 'rewind to before its first lap'
  const aimed = s.aim === null ? null : sectorName(s.sectors, s.aim)
  const round = laps.slice(-2 * period, -period).flatMap((lap, i): Line[] => {
    const again = laps.at(-period + i)
    const which = `${String(lap.n).padStart(2)} → ${String(again?.n ?? '').padEnd(3)}`
    const [file, ...more] = lap.files
    const what = again?.said || lap.said
    return [
      [
        red(which),
        gap(2),
        t1(inert(file?.path ?? '')),
        ...(more.length > 0 ? [t3(` +${more.length}`)] : []),
      ],
      [
        gap(which.length + 2),
        t3(
          what ? (inert(what).split('\n')[0] ?? '') : `+${file?.added ?? 0} −${file?.removed ?? 0}`,
        ),
      ],
    ]
  })
  return fitted(
    [
      {
        rows: [
          [t3('SHAPE')],
          [{ text: `island · period ${period}`, tone: 'halpha', bold: true }],
          [t1(`${plural(laps.length, 'lap')} on one surface, 0 checks closed`)],
          [
            t2(
              spent === null
                ? `since lap ${first}, cost unknown`
                : `${cost(spent)} spent going round since lap ${first}`,
            ),
          ],
          [t2(`held itself, ${turns === 1 ? 'in one turn' : `over ${turns} turns`}`)],
        ],
      },
      {
        rows: [
          [t3('ROUND AND ROUND')],
          ...round,
          [t2('open after each lap  '), t1(Array(Math.min(3, laps.length)).fill(open).join(' → '))],
        ],
        drop: 1,
      },
      {
        rows: [
          ...keyRow('x', 'cut the island', w, {
            hot: true,
            more: `${before}, tell it what did not hold, ask you one question`,
          }),
          ...keyRow('k', aimed ? `kick: aim it at ${aimed}` : 'kick: aim it elsewhere', w),
          ...keyRow('m', 'swap the model', w),
          ...keyRow('l', 'let it go round 2 more laps', w),
        ],
      },
      { rows: [[t3('THE QUESTION IT WOULD ASK')], ...said(questionOf(island), w, 'text1', 6)] },
    ],
    w,
    h,
  )
}

/** A card in the panel: what is asked, whole or with a line saying that ctrl+o prints the rest, and its keys. */
function cardPanel(state: State, card: CardRequest, w: number, h: number, held: number): Line[] {
  const s = state.section
  const port = card.kind === 'network_host'
  const place = placeOf(card)
  const from = s?.now ?? s?.laps.at(-1)
  const words = card.kind === 'agent' ? AGENT_WORDS : WORDS
  const shut: Record<string, string> = {
    once: 'open once',
    always: 'always open for this project',
    no: 'keep shut',
  }
  const keys: Line[] =
    card.kind === 'confirm'
      ? card.keys.split(' · ').flatMap((part, i) => {
          const at = part.indexOf(' ')
          return keyRow(part.slice(0, at), part.slice(at + 1), w, { hot: i === 0 })
        })
      : [
          ...card.options.flatMap((option, i) =>
            keyRow(words[option][0], port ? (shut[option] ?? '') : words[option][1], w, {
              hot: i === 0,
            }),
          ),
          ...(card.kind === 'agent'
            ? keyRow('esc', 'stop following', w)
            : card.options.includes('no')
              ? [
                  ...(card.command ? keyRow('e', 'edit the command', w) : []),
                  ...keyRow('tab', 'no, say what instead', w),
                ]
              : []),
        ]
  const title: Line[] = [
    ends(
      [
        {
          text: port ? 'PORT SHUT' : KIND_LABEL[card.kind].toUpperCase(),
          tone: 'halpha',
          bold: true,
        },
      ],
      [t3([NOT_YET[card.kind], clock(held)].filter(Boolean).join(' · '))],
      w,
    ),
  ]
  const asks = wrap(inert(card.title).replace(/\n/g, ' '), w).map((text): Line => [t1(text)])
  if (port && s?.now && from)
    asks.unshift([
      t2(`lap ${from.n} wants out at ${sectorName(s.sectors, sectorOfLap(s.sectors, from))}`),
    ])
  // The command that wants out, which the line view has on the step's own row over its card.
  if (port && !card.command && state.running?.name === 'bash')
    asks.push([], [t3('$ '), t1(inert(state.running.summary).split('\n')[0] ?? '')])
  // As the card in the line view has them: the target, the details, then the command, whole.
  const under = cardRows(card).flatMap((text, i, all): Line[] => {
    const command = !!card.command && i === all.length - 1
    const target = !!card.target && i === 0
    return inert(text)
      .split('\n')
      .flatMap((line) => (command || target ? hardWrap(line, w - 2) : wrap(line, w - 2)))
      .map(
        (row, n): Line => [
          command ? t3(n === 0 ? '$ ' : '  ') : gap(2),
          command ? t1(row) : port && target ? red(row) : t2(row),
        ],
      )
  })
  const read: Line[] =
    card.sources.length > 0
      ? wrap(`after reading: ${card.sources.map((x) => inert(x)).join(', ')}`, w).map((text) => [
          t3(text),
        ])
      : []
  const body = [...asks, [], ...under, ...read]
  const room = Math.max(3, h - title.length - keys.length - 1)
  const whole =
    body.length <= room
      ? body
      : [
          ...body.slice(0, room - 1),
          [t3(`… ${plural(body.length - room + 1, 'more row')} · ctrl+o prints it all`)],
        ]
  const gates = openGates(state).gates.map(inert)
  return fitted(
    [
      { rows: [...title, ...whole] },
      { rows: keys },
      {
        rows: port
          ? [
              [t3('PORTS IN THIS WALL')],
              ...gates.slice(0, 4).map((gate): Line => [t3('open  '), t1(gate)]),
              ...(gates.length > 4 ? [[t3(`      and ${gates.length - 4} more`)]] : []),
              [red('shut  '), ...ends([t1(place ?? '')], [t3('asked now')], w - 6)],
              [t3('shut  '), t2('everything else')],
            ]
          : [],
        drop: 1,
      },
      {
        rows: port
          ? [
              [t3('IF IT STAYS SHUT')],
              ...said('The connection is refused. The agent is told so and goes on without it.', w),
            ]
          : [],
        drop: 2,
      },
    ],
    w,
    h,
  )
}

function racePanel(state: State, race: RaceView, w: number, h: number): Line[] {
  const picked = race.lines[race.picked - 1] as RaceLine
  const row = (mark: Span, name: Span, open: Span, laps: Span, usd: Span): Line => [
    mark,
    gap(2),
    ...clip([name], w - 25),
    gap(w - 25 - Math.min(w - 25, lineWidth([name]))),
    gap(6 - open.text.length),
    open,
    gap(6 - laps.text.length),
    laps,
    gap(10 - usd.text.length),
    usd,
  ]
  const over = race.lines.every((l) => l.is !== 'running')
  const status = race.lines.map((l): Line[] => {
    const left = estimate(l.laps)
    const word =
      l.is === 'running'
        ? l.laps.length === 0
          ? 'starting'
          : shapeOf(l.rest, l.laps, null)
        : l.is === 'island'
          ? `island · ${l.why}`
          : l.is
    const changed = changedBy(l.laps)
    const line =
      l.is === 'running'
        ? l.checking
          ? `the checks run: ${l.checking.name}`
          : `${l.open.length} open${left ? `, about ${plural(left.laps, 'lap')} out${left.usd === null ? '' : ` · est. ${cost(left.usd)}`}` : ''}`
        : l.is === 'island' && l.island
          ? `round and round since lap ${l.island.laps[0]?.n}. ${plural(l.open.length, 'check')} still open.`
          : l.is === 'failed' || l.is === 'stopped' || (l.why && l.is === 'done')
            ? `${l.open.length} open${l.why ? ` · ${l.why}` : ''}`
            : `closed all ${race.rest.open.length} · ${plural(changed.files.length, 'file')} · +${changed.added} −${changed.removed}`
    return [
      ends(
        [t1(l.mark), gap(2), { text: word, bold: true }],
        [
          l.is === 'running'
            ? red(l.now ? `lap ${l.now.n} running` : 'running')
            : t3(l.end === undefined ? '' : hour(l.end)),
        ],
        w,
      ),
      ...said(line, w - 3, l.is === 'failed' ? 'halpha' : 'text2', 2).map(
        (x): Line => [gap(3), ...x],
      ),
    ]
  })
  const other = race.lines
    .filter((l) => l.n !== picked.n)
    .sort((a, b) => a.open.length - b.open.length)[0]
  const waited = race.waits === null ? undefined : race.lines[race.waits - 1]
  const running = race.lines.find((l) => l.n !== picked.n && l.is === 'running')
  const dropped = race.lines.filter((l) => l.n !== picked.n)
  const key = (name: string, words: string, hot = false): Line => [
    ...(hot
      ? [{ text: ` ${name} `, ground: 'reverse' as const }, gap(1)]
      : [t1(` ${name}`), gap(7 - name.length)]),
    t2(words),
  ]
  const lap = picked.laps.find((l) => l.n === race.at)
  const count = ['no', 'one', 'two', 'three'][race.lines.length] ?? race.lines.length
  const spent = total(race.lines.map((l) => l.usd))
  const drops = total(dropped.map((l) => l.usd))
  return fitted(
    [
      {
        rows: [
          ends([t3('RACE')], [t3(`${race.lines.length} lines · one section`)], w),
          [t2('each line in its own git worktree')],
        ],
      },
      {
        rows: [
          row(gap(1), t3('MODEL'), t3('OPEN'), t3('LAPS'), t3('COST')),
          ...race.lines.map((l) => {
            const cells = row(
              t1(l.mark),
              t1(inert(shortModel(l.model))),
              t1(String(l.open.length)),
              t3(String(l.laps.length)),
              t1(l.usd === null ? 'unknown' : cost(l.usd)),
            )
            return l.n === picked.n
              ? cells.map((span) => ({ ...span, ground: 'chosen' as const }))
              : cells
          }),
        ],
      },
      ...(lap
        ? [{ rows: lapRows(lap, state.section?.sectors ?? [], picked.laps.length, w, true, 4) }]
        : [{ rows: status.flatMap((x, i) => (i > 0 && h >= 27 ? [[], ...x] : x)) }]),
      {
        rows: [
          key(
            'enter',
            `keep ${picked.mark} and drop the other${dropped.length > 1 ? ' two' : ''}`,
            true,
          ),
          ...(other ? [key('d', `diff ${picked.mark} against ${other.mark}`)] : []),
          ...(waited
            ? [key('w', `waiting for ${waited.mark} to land`)]
            : running
              ? [key('w', `wait for ${running.mark} to land`)]
              : []),
          key(race.lines.map((l) => l.n).join(' '), 'choose a line'),
          key('esc', over ? 'drop them all' : 'stop them all'),
        ],
      },
      {
        rows: [
          [t3('WHAT THE RACE COST')],
          spent === null
            ? [t2('A model here reports no cost, so it is unknown.')]
            : [t1(cost(spent)), t2(` for ${count} lines${over ? '' : ' so far'}.`)],
          ...(drops === null
            ? []
            : [[t2(`The ${dropped.length > 1 ? 'two' : 'one'} you drop cost ${cost(drops)}.`)]]),
        ],
        drop: 1,
      },
    ],
    w,
    h,
  )
}

// ---- a lap unfolded ----

/** The lap as the line view would show it: its steps with their changes, how each check stood, what was said. */
export function unfoldedRows(state: State, lap: Lap, w: number): Line[] {
  const s = state.section as SectionState
  const inner = w - 4
  const at = (mark: Span, line: Line): Line => [mark, gap(3), ...clip(line, inner)]
  const line = t3('│')
  const before = s.laps.find((l) => l.n === lap.n - 1)?.open ?? s.rest?.open ?? []
  const head = `${sectorName(s.sectors, sectorOfLap(s.sectors, lap))} · ${hour(lap.at)} → ${hour(lap.end)}`
  const rows: Line[] = [at(t1('○'), [{ text: `lap ${lap.n}`, bold: true }, gap(3), t2(head)])]
  for (const step of lap.steps) {
    const right = stepRight({ ...step, durationMs: step.ms })
    rows.push(at(t2('•'), stepLine({ name: step.name, summary: step.summary, right, w: inner })))
    if (step.diff) for (const row of diffRows(step.diff, inner, 60)) rows.push(at(line, row))
    else if (!step.ok && step.output)
      for (const text of inert(step.output).trimEnd().split('\n').slice(-4))
        rows.push(at(line, [gap(6), t3(text)]))
  }
  for (const [i, check] of state.checks.entries()) {
    const now = lap.open.filter((c) => c.check === check.name)
    const was = before.filter((c) => c.check === check.name).length
    rows.push(
      at(line, [
        i === 0 ? t3('checks  ') : gap(8),
        t2(`${check.name}  `),
        t1(`${now.length} open`),
        ...(was !== now.length ? [t3(`  was ${was}`)] : []),
        ...(now.length === 1 && now[0]?.file ? [t3(`  ${inert(now[0].file)}`)] : []),
      ]),
    )
  }
  rows.push(at(line, []))
  rows.push(
    at(t3('╰'), [
      t3('receipt  '),
      t1(`${lap.was} → ${lap.open.length} open`),
      t2(` · ${costRow(lap)} · ${lasted(lap.end - lap.at)}`),
    ]),
  )
  if (lap.said) {
    rows.push([])
    for (const text of wrap(inert(lap.said), inner)) rows.push([gap(4), t1(text)])
  }
  return rows
}

/** The laps round the one unfolded, as many as there is room for. */
function neighbours(s: SectionState, w: number, room: number): Line[] {
  const at = s.laps.findIndex((l) => l.n === s.at)
  const many = Math.max(1, room)
  const from = Math.max(0, Math.min(at - Math.floor((many - 1) / 2), s.laps.length - many))
  const row = (n: Span, name: Span, open: Span, usd: Span): Line => [
    gap(3 - n.text.length),
    n,
    gap(2),
    ...clip([name], w - 24),
    gap(w - 24 - Math.min(w - 24, lineWidth([name]))),
    gap(9 - open.text.length),
    open,
    gap(10 - usd.text.length),
    usd,
  ]
  return [
    row(t3('LAP'), t3('AT'), t3('OPEN'), t3('COST')),
    ...s.laps.slice(from, from + many).map((lap) => {
      const on = lap.n === s.at
      const cells = row(
        t2(String(lap.n)),
        t2(sectorName(s.sectors, sectorOfLap(s.sectors, lap))),
        t2(`${lap.was} → ${lap.open.length}`),
        t3(lap.usd === null ? 'unknown' : cost(lap.usd)),
      )
      return on
        ? cells
            .filter((x) => x.text)
            .map((span) => ({ ...span, tone: 'text1' as const, ground: 'reverse' as const }))
        : cells
    }),
  ]
}

// ---- the window ----

export interface SectionScene {
  state: State
  cols: number
  rows: number
  branch: string | null | undefined
  pushed?: string | undefined
  /** The input's rows, wrapped to `sectionInput`, and the cursor in them. */
  input: { lines: Line[]; row: number; col: number }
  empty: boolean
  /** What is written on the card in place of an answer, masked, and the cursor in it. */
  note: { lines: Line[]; row: number; col: number } | null
  /** A list open over the input (the palette, the @ finder, the history), or the keys (`?`). */
  listed: Line[]
  how: boolean
  /** Said in a row of its own over the prompt. */
  said: Line | null
  /** How long the card has waited, ms. */
  held: number
  now: number
}

const marginOf = (cols: number) => (cols >= 110 ? 3 : 1)
/** The columns the input has in the Section's box. */
export const sectionInput = (cols: number): number => cols - 2 * (marginOf(cols) - 1) - 6

/** The figures at the right of the header: the shape in one line. */
function figures(state: State, at: number): Line {
  const s = state.section as SectionState
  const { race, card } = state
  const dot = t3(' · ')
  const join = (spans: Span[]): Line => spans.flatMap((span, i) => (i > 0 ? [dot, span] : [span]))
  if (race) {
    const spent = total(race.lines.map((l) => l.usd))
    const end = race.lines.every((l) => l.end !== undefined)
      ? Math.max(...race.lines.map((l) => l.end ?? 0))
      : at
    return join([
      ...race.lines.map((l) => {
        const first = (model: string) => inert(shortModel(model)).split('-')[0] ?? ''
        // Two of one family are told apart by their marks, as on the section.
        const twice = race.lines.filter((o) => first(o.model) === first(l.model)).length > 1
        const name = twice ? l.mark : first(l.model)
        const how = l.is === 'on axis' || l.is === 'island' ? l.is : `${l.open.length} open`
        return l.n === race.picked ? t1(`${name} ${how}`) : t2(`${name} ${how}`)
      }),
      ...(card ? [red('needs you')] : []),
      t2(lasted(end - race.startedAt)),
      t1(cost(spent)),
    ])
  }
  const spent = t1(cost(state.status.costUsd))
  const lap = s.laps.find((l) => l.n === s.at)
  const last = s.now?.n ?? s.laps.at(-1)?.n ?? 0
  if (lap)
    return join([
      t2(`lap ${lap.n} of ${last}`),
      t2(sectorName(s.sectors, sectorOfLap(s.sectors, lap))),
      t1(`${lap.was} → ${lap.open.length} open`),
      ...(card ? [red(s.island ? 'held · island' : 'needs you')] : []),
      t1(cost(lap.usd)),
    ])
  if (!s.rest) return join([t2(s.checking ? 'the checks run' : 'not measured'), spent])
  if (last === 0)
    return join([
      t2(state.busy ? 'reading' : 'at rest'),
      t2(`${s.open.length} open`),
      ...(card ? [red('needs you')] : [t2(`checks ran in ${seconds(s.rest.ms)}`)]),
      spent,
    ])
  const most = Math.max(mostOpen(s.rest, s.laps), s.open.length)
  const from = s.laps[0]?.at ?? s.now?.at ?? at
  const to = state.busy ? at : (s.laps.at(-1)?.end ?? at)
  return join([
    t2(`lap ${last}`),
    t2(`${most - s.open.length} of ${most} closed`),
    ...(card ? [red(s.island ? 'held · island' : 'needs you')] : [t2(lasted(to - from))]),
    spent,
  ])
}

/** The keys that act now, the most useful first. */
export function sectionKeys(state: State, note: boolean, typed: boolean): [string, string][] {
  const s = state.section as SectionState
  const { card, race } = state
  const line: [string, string] = ['ctrl+s', 'line view']
  if (card) {
    if (note)
      return [
        ['enter', card.kind === 'confirm' ? 'sends this' : 'refuses with it'],
        ['esc', 'back to the card'],
      ]
    if (s.island)
      return [
        ['x', 'cut'],
        ['k', 'kick'],
        ['m', 'model'],
        ['l', 'let it run'],
        ['tab', 'answer it'],
        ['← →', 'walk laps'],
        ['esc', 'stop'],
      ]
    return [
      ...(card.kind === 'agent'
        ? []
        : card.kind === 'confirm'
          ? ([
              ['y', 'yes'],
              ['n', 'no'],
            ] as [string, string][])
          : card.options.map((o): [string, string] => [
              WORDS[o][0],
              card.kind === 'network_host'
                ? { once: 'open once', always: 'always', no: 'keep shut' }[o]
                : WORDS[o][1],
            ])),
      ...(card.command &&
      card.options.includes('no') &&
      card.kind !== 'confirm' &&
      card.kind !== 'agent'
        ? ([['e', 'edit']] as [string, string][])
        : []),
      ['← →', 'walk laps'],
      ['ctrl+o', 'shows it all'],
      ['esc', card.kind === 'agent' ? 'stops following' : 'no'],
      line,
    ]
  }
  // The other keys act on an empty input.
  if (typed)
    return [
      [
        'enter',
        race
          ? `tells ${race.lines[race.picked - 1]?.mark}`
          : state.busy
            ? 'adds the note'
            : 'sends it',
      ],
      line,
    ]
  if (race) {
    if (race.diff)
      return [
        ['↑ ↓', 'read on'],
        ['esc', 'back to the race'],
      ]
    const running = race.lines.some((l) => l.is === 'running')
    return [
      ['enter', 'keep'],
      ['d', 'diff'],
      ...(running ? ([['w', 'wait']] as [string, string][]) : []),
      [race.lines.map((l) => l.n).join(' '), 'pick a line'],
      ['← →', 'walk its laps'],
      ['esc', race.at !== null ? 'back' : running ? 'stop all' : 'drop all'],
      line,
    ]
  }
  const lap = s.laps.find((l) => l.n === s.at)
  if (lap && s.unfolded) {
    const place = placeOfLap(state)
    const i = s.laps.indexOf(lap)
    const beside = (n: number, key: string): [string, string][] =>
      s.laps[i + n] ? [[key, `lap ${s.laps[i + n]?.n}`]] : []
    return [
      ...beside(-1, '←'),
      ...beside(1, '→'),
      ['↑ ↓', 'read on'],
      ['esc', 'fold back'],
      ['r', 'rewind to here'],
      ['c', 'copy the diff'],
      ...(place
        ? ([['o', `open ${inert(place.path.split('/').at(-1) ?? '')} at line ${place.line}`]] as [
            string,
            string,
          ][])
        : []),
    ]
  }
  if (lap)
    return [
      ['← →', 'walk laps'],
      ['enter', `unfold lap ${lap.n}`],
      ['r', 'rewind to here'],
      ['c', 'copy the diff'],
      ['tab', 'aim at a sector'],
      ['esc', 'back'],
      line,
    ]
  if (state.planAt !== null)
    return [
      ['enter', 'approve and run'],
      ['ctrl+g', 'edit the plan'],
      ['/plan', 'leave plan mode'],
      line,
    ]
  const n = s.open.length
  return [
    ...(!state.busy && n > 0
      ? ([
          [
            'enter',
            s.aim !== null
              ? `start in ${sectorName(s.sectors, s.aim)}`
              : `close ${n === 1 ? 'it' : `all ${n}`}`,
          ],
        ] as [string, string][])
      : []),
    ...(state.busy && s.aim !== null
      ? ([['enter', `work on ${sectorName(s.sectors, s.aim)} next`]] as [string, string][])
      : []),
    ...(s.laps.length > 0 ? ([['← →', 'walk laps']] as [string, string][]) : []),
    ['tab', 'aim at a sector'],
    ...(state.busy
      ? ([['esc', 'stop']] as [string, string][])
      : // Plan mode writes nothing, so nothing races there.
        state.status.plan
        ? []
        : ([['/race 3', 'three models, one section']] as [string, string][])),
    ['/wall', 'ports'],
    ['?', 'how to read it'],
    line,
  ]
}

function placeholder(state: State): string {
  const s = state.section as SectionState
  const { card, race } = state
  if (card) {
    if (card.kind === 'confirm')
      return s.island ? 'tab answers the question, or press a key' : 'waiting for y or n, or esc'
    if (card.kind === 'agent') return 'waiting for y or n, or esc'
    const keys = card.options.map((o) => WORDS[o][0])
    return `${keys.join(' · ')}${card.options.includes('no') ? ', or tab to say something else' : ''}`
  }
  if (race?.diff) return 'esc goes back to the race'
  if (race)
    return race.lines[race.picked - 1]?.is === 'running'
      ? `tell ${race.lines[race.picked - 1]?.mark} something, or enter keeps it`
      : 'enter keeps the line chosen'
  if (s.unfolded) return 'ask about this lap, or tell it what to redo'
  if (state.busy) return s.checking ? 'the checks run' : 'add a note while it works'
  return 'what should be true when this is done?'
}

/** The whole window; `row` and `col` are where the cursor is. */
export function sectionScreen(o: SectionScene & { drawing: Line[] | null }): {
  lines: Line[]
  row: number
  col: number
} {
  const { state, cols, rows } = o
  const s = state.section as SectionState
  const { race, card } = state
  const m = marginOf(cols)
  const lap = s.unfolded && !card && !race ? s.laps.find((l) => l.n === s.at) : undefined
  const { body, split, panel, w } = sectionSize(o)

  // The header: one row, or, over an unfolded lap with no room for the section beside it, the four with the map.
  const cwd = tilde(state.header.cwd)
  const where = o.branch ? `${cwd} · ${branchWord(o.branch)}` : cwd
  const right = figures(state, o.now)
  const first: Line = [t1('◎  '), t1('stellarator '), t3(state.header.version), gap(3)]
  const model = t3(race ? `race of ${race.lines.length}` : modelOf(state))
  // A long path gives way: its end says more than its start.
  const room = w - lineWidth(first) - lineWidth(right) - width(model.text) - 6
  const path = inert(where)
  const left: Line = [
    ...first,
    ...(room >= 12 ? [t2(width(path) > room ? `…${path.slice(-(room - 1))}` : path), gap(3)] : []),
    model,
  ]
  const header: Line[] =
    lap && cols < DOCKED_FROM
      ? headerLines(state, cols, { branch: o.branch, first: { text: '◎' } })
      : [[gap(m - 1), ...ends(left, right, w)]]

  let main: Line[]
  if (race?.diff) {
    const room = body - 2
    main = [
      [{ text: inert(race.diff.title), bold: true }],
      [],
      ...race.diff.lines.slice(race.diff.scroll, race.diff.scroll + room).map(patchRow),
    ]
  } else if (lap) {
    const all = unfoldedRows(state, lap, split - 2)
    const from = Math.min(s.scroll, Math.max(0, all.length - body))
    main = all.slice(from, from + body)
    if (all.length > from + body)
      main[body - 1] = [
        gap(4),
        t3(`… ${plural(all.length - from - body + 1, 'more row')} · ↓ reads on`),
      ]
  } else main = o.drawing ?? []

  let side: Line[] = []
  if (panel > 0) {
    if (o.how && !card) side = anatomy(state, panel, body)
    else if (card && s.island) side = islandPanel(s, s.island, panel, body)
    else if (card) side = cardPanel(state, card, panel, body, o.held)
    else if (race) side = racePanel(state, race, panel, body)
    else if (lap) {
      const h = dockRows(body)
      const now = nowRows(state, s, o.now).slice(0, 1)
      side = [
        ...(o.drawing ?? []),
        [{ text: '─'.repeat(panel), tone: 'line' }],
        ...neighbours(s, panel, body - h - 2 - (now.length > 0 ? 2 : 0)),
        ...(now.length > 0 ? [[{ text: '─'.repeat(panel), tone: 'line' as const }], ...now] : []),
      ]
    } else if (s.laps.length === 0 && !(s.now && s.rest))
      side = restPanel(state, s, panel, body, o.now)
    else side = closingPanel(state, s, panel, body, o.now)
  }
  const bodyRows: Line[] = Array.from({ length: body }, (_, y) => {
    const line = clip(main[y] ?? [], split)
    if (panel === 0) return [gap(m - 1), ...line]
    return [
      gap(m - 1),
      ...line,
      gap(split - lineWidth(line)),
      { text: '│', tone: 'line' },
      gap(2),
      ...clip(side[y] ?? [], panel),
    ]
  })
  // A list opens up from the input, over what is under it.
  const list = o.listed.slice(-body)
  if (list.length > 0)
    bodyRows.splice(
      body - list.length,
      list.length,
      ...list.map((line): Line => [gap(m + 1), ...clip(line, w - 2)]),
    )

  // The prompt.
  const alarm = card !== null
  const tone: Span['tone'] = alarm ? 'halpha' : 'line'
  const wide = sectionInput(cols)
  const typed = o.note ?? (o.empty ? null : o.input)
  const shown: Line[] = typed ? typed.lines : [[t3(placeholder(state))]]
  const box: Line[] = [
    [gap(m - 1), { text: `╭${'─'.repeat(wide + 4)}╮`, tone }],
    ...shown.map((line, i): Line => {
      const text = clip(line, wide)
      return [
        gap(m - 1),
        { text: '│ ', tone },
        i === 0
          ? { text: '› ', tone: alarm ? 'halpha' : planNow(state) ? 'warn' : 'text1' }
          : gap(2),
        ...text,
        gap(wide - lineWidth(text)),
        { text: ' │', tone },
      ]
    }),
    [gap(m - 1), { text: `╰${'─'.repeat(wide + 4)}╯`, tone }],
  ]
  const keys: Line = [
    gap(m + 1),
    ...keysIn(sectionKeys(state, o.note !== null, !o.empty), cols - m - 3),
  ]
  const host = card?.kind === 'network_host' ? placeOf(card) : undefined
  const held = s.island?.laps.at(-1)?.n
  const band = bandLine(state, cols, {
    branch: o.branch,
    pushed: o.pushed,
    ...(card &&
      (s.island
        ? { first: red(`■ island · held at lap ${held}`) }
        : host
          ? { first: red(`■ port shut · ${host}`) }
          : {})),
    ...(race && { model: treesOf(state, race) }),
  })
  const top: Line[] = rows >= 34 && header.length === 1 ? [[]] : []
  const over = [
    ...top,
    ...header,
    [],
    ...bodyRows,
    o.said ? [gap(m + 1), ...clip(o.said, w - 2)] : [],
  ]
  const lines = [...over, ...box, keys, band].map((line) => clip(line, cols))
  return {
    lines,
    row: over.length + 1 + (typed?.row ?? 0),
    col: m + 3 + (typed?.col ?? 0),
  }
}

/** `3 worktrees · ../shop.race-1 -2 -3`. */
function treesOf(state: State, race: RaceView): string {
  const names = race.lines.map((l) => l.dir.split('/').at(-1) ?? '')
  const base = /^(.*)-(\d+)$/.exec(names[0] ?? '')
  const same = base && names.every((name) => name.startsWith(`${base[1]}-`))
  const near = race.lines[0]?.dir.startsWith(
    `${state.header.cwd.split('/').slice(0, -1).join('/')}/`,
  )
  return `${race.lines.length} worktrees · ${near ? '../' : ''}${inert(
    same
      ? `${base[1]}${names.map((name, i) => `${i > 0 ? ' ' : ''}-${name.split('-').at(-1)}`).join('')}`
      : names.join(' '),
  )}`
}

const patchRow = (text: string): Line => {
  const line = inert(text)
  const file = /^diff --git a\/.* b\/(.*)$/.exec(line)?.[1]
  if (file) return [t1(file)]
  if (/^(new file|deleted file|@@|Binary files)/.test(line)) return [t3(line)]
  if (line.startsWith('+')) return [{ text: line, tone: 'ok' }]
  if (line.startsWith('-')) return [{ text: line, tone: 'halpha' }]
  return [t2(line)]
}

const dockRows = (body: number) => Math.max(8, Math.round(body * 0.62))

/** How the window is shared out, in cells: the body's rows, the left part's columns and the panel's. */
export function sectionSize(o: Pick<SectionScene, 'state' | 'cols' | 'rows' | 'input' | 'note'>) {
  const { state, cols, rows } = o
  const m = marginOf(cols)
  const w = cols - 2 * (m - 1)
  const s = state.section as SectionState
  const lap = s.unfolded && !state.card && !state.race
  const alone = (lap && cols < DOCKED_FROM) || !!state.race?.diff
  const panel = alone ? 0 : Math.max(38, Math.min(44, Math.round(cols / 3)))
  const split = alone ? w : w - panel - 3
  const input = Math.max(1, (o.note ?? o.input).lines.length)
  const header = lap && cols < DOCKED_FROM ? 4 : 1
  const body = rows - (rows >= 34 && header === 1 ? 1 : 0) - header - 2 - (input + 2) - 2
  /** What the drawing has: the left part, or the top of the panel beside an unfolded lap; none where neither is. */
  const draw = alone
    ? null
    : lap
      ? { cols: panel, rows: dockRows(body), small: true }
      : { cols: split - 1, rows: body, small: false }
  return { body, split, panel, w, draw }
}

/** The drawing for that place: worked out apart, so it is made again only when a lap, a card or the window changes. */
export function sectionDrawing(
  state: State,
  draw: { cols: number; rows: number; small: boolean },
): Line[] {
  return sectionLines(
    state.race ? raceDrawing(state) : drawingOf(state, draw.small),
    draw.cols,
    draw.rows,
  )
}
