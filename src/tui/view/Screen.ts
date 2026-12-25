// The screens that take the whole window: the rewind, the gates, the models and the jobs. Each is a picker of the
// store's with columns (`Picker.screen`), drawn between the same header, prompt box and band as the session, so the
// line and the wall go on through them. Pure rows; App draws them in the terminal's alternate screen, and leaving one
// gives the scrollback back as it was.

import type { Match } from '../fuzzy.js'
import type { Picker, ScreenKind, State } from '../store.js'
import { inert, wrap } from '../text.js'
import {
  bandLine,
  HEADER_COLS,
  headerLines,
  keysLine,
  promptCol,
  promptLines,
  promptWidth,
  saidLine,
  strandOf,
} from './Chrome.js'
import { marked, masked } from './Picker.js'
import { clip, gap, type Line, lineWidth, type Span } from './Spans.js'
import { ends, framed, type Grid, gridOf, type Port, reach, textWidth, wallOf } from './wall.js'

type Row = Picker['rows'][number]

const TITLE: Record<ScreenKind, string> = {
  rewind: 'rewind',
  wall: '/wall',
  model: '/model',
  jobs: '/jobs',
}
const ENTER: Record<ScreenKind, string> = {
  rewind: 'rewind to before it',
  wall: 'every crossing',
  model: 'use it, and next time too',
  jobs: 'its output',
}

/** A row being laid out: its text, what it puts on the line and on the wall. */
interface Drawn {
  line: Line
  mark?: Span
  strand?: Span
  port?: 'open' | 'refused'
  /** The chosen row's ground runs under it. */
  on?: boolean
}

/** The rewind's rows stand oldest first, down the line to now; every other list as the store gives it. */
export const upward = (picker: Picker | null): boolean => picker?.screen === 'rewind'

/** Where each column starts: as wide as its widest cell, the first cut to two fifths of the row. */
function columnsOf(headings: readonly string[], rows: readonly Row[], w: number): number[] {
  const starts: number[] = []
  let at = 0
  headings.forEach((heading, i) => {
    starts.push(at)
    const cells = rows.map((r) => inert(r.cells?.columns[i] ?? ''))
    const widest = Math.max(...[heading, ...cells].map((text) => lineWidth([{ text }])))
    at += Math.min(widest, Math.floor(w * (i === 0 ? 0.4 : 0.3))) + 3
  })
  return starts
}

/** Cells at their columns, each cut before the next one starts. */
function atColumns(cells: Line[], starts: readonly number[], w: number): Line {
  const line: Line = []
  cells.forEach((cell, i) => {
    const start = starts[i] ?? w
    const end = Math.min(w, (starts[i + 1] ?? w + 1) - 1)
    if (start >= w) return
    line.push(gap(start - lineWidth(line)), ...clip(cell, Math.max(0, end - start)))
  })
  return line
}

function tableRows(picker: Picker, matches: Match<Row>[], chosen: number, g: Grid): Drawn[][] {
  const w = textWidth(g)
  const headings = picker.headings ?? []
  const starts = columnsOf(
    headings,
    matches.map((m) => m.item),
    w,
  )
  return matches.map((m, i) => {
    const on = i === chosen
    const { item } = m
    const cells = item.cells
    const shown = cells?.columns ?? [item.label, item.detail]
    const columns = shown.map((text, at): Line => {
      const clean = inert(text)
      const tone: Span['tone'] =
        cells?.live === at
          ? 'ok'
          : at === 0 && !cells?.shut
            ? 'text1'
            : at === shown.length - 1 || cells?.shut
              ? 'text3'
              : 'text2'
      // The letters a filter matched, where the cell is the label the filter read.
      return clean === item.label && m.positions.length > 0
        ? marked(clean, m.positions, { tone })
        : [{ text: clean, tone }]
    })
    // A row with no columns of its own (a way not set up yet) says its words across them.
    const line = cells
      ? atColumns(columns, starts, w)
      : [...(columns[0] ?? []), gap(3), ...(columns[1] ?? [])]
    const live = cells?.live !== undefined
    const dot: Span = { text: '•', tone: live ? 'ok' : 'text3' }
    const jobs = picker.screen === 'jobs'
    const out = cells?.crossed !== undefined || cells?.shut
    const room = w - lineWidth(line) - 2
    return [
      {
        line:
          out && room > 2 && cells
            ? [...line, gap(1), { text: '─'.repeat(room), tone: cells.shut ? 'line' : 'text3' }]
            : clip(line, w),
        ...(jobs && g.strand !== null ? { strand: dot } : jobs || live ? { mark: dot } : {}),
        ...(out && { port: cells?.shut ? ('refused' as const) : ('open' as const) }),
        on,
      },
    ]
  })
}

function rewindRows(matches: Match<Row>[], chosen: number, g: Grid): Drawn[][] {
  const w = textWidth(g)
  const no = Math.max(3, ...matches.map((m) => (m.item.cells?.columns[0]?.length ?? 0) + 2))
  return matches.map((m, i) => {
    const { item } = m
    const cells = item.cells
    const on = i === chosen
    // What the rewind would take back stands dimmer, from the chosen turn's own ring down.
    const at = matches[chosen]?.item.cells?.turn ? chosen : matches.length
    const gone = i > at && cells?.turn
    const tone: Span['tone'] = gone ? 'text3' : 'text1'
    const ring: Span = {
      text: cells?.turn ? '○' : '◎',
      tone: on && cells?.turn ? 'halpha' : gone ? 'text3' : 'text1',
    }
    if (!cells) {
      return [
        {
          line: [
            { text: inert(item.label), tone },
            gap(3),
            { text: inert(item.detail), tone: 'text3' },
          ],
          mark: ring,
          on,
        },
      ]
    }
    const [n = '', prompt = '', stat = '', cost = ''] = cells.columns
    const words =
      m.positions.length > 0 ? marked(prompt, m.positions, { tone }) : [{ text: prompt, tone }]
    const rest: Span = { text: '│', tone: i >= at ? 'line' : 'text3' }
    const first: Drawn = {
      line: ends(
        [{ text: n.padEnd(no), tone: on ? 'halpha' : 'text3' }, ...words],
        [
          { text: stat, tone: gone ? 'text3' : 'text2' },
          { text: cost.padStart(10), tone: 'text3' },
        ],
        w,
      ),
      mark: ring,
      on,
    }
    const under: Line = [gap(no), { text: inert(cells.under ?? ''), tone: 'text3' }]
    const crossed = cells.crossed
    const second: Drawn = crossed
      ? {
          line: reach(under, [{ text: inert(crossed), tone }], 'text3', w),
          mark: rest,
          port: 'open',
        }
      : { line: under, mark: rest }
    return [first, second]
  })
}

/** The rows around the chosen one that fit in `room`, by their own heights. */
function within(blocks: Drawn[][], chosen: number, room: number): { rows: Drawn[]; more: number } {
  let from = chosen
  let to = Math.min(blocks.length, chosen + 1)
  let used = blocks[chosen]?.length ?? 0
  for (let grew = true; grew; ) {
    grew = false
    const down = blocks[to]
    if (down && used + down.length <= room) {
      used += down.length
      to++
      grew = true
    }
    const up = from > 0 ? blocks[from - 1] : undefined
    if (up && used + up.length <= room) {
      used += up.length
      from--
      grew = true
    }
  }
  return { rows: blocks.slice(from, to).flat(), more: blocks.length - (to - from) }
}

/** What each row's wall shows: its own gate, or the posts of the one above and below it. */
function ports(rows: Drawn[]): Port[] {
  const open = (i: number) => rows[i]?.port === 'open'
  return rows.map((row, i): Port => {
    if (row.port) return row.port
    if (open(i - 1) && open(i + 1)) return 'refused'
    return open(i + 1) ? 'above' : open(i - 1) ? 'below' : 'wall'
  })
}

/** The whole window, at most `rows` rows, and where the cursor stands in it. */
export function screenLines(o: {
  picker: Picker
  matches: Match<Row>[]
  chosen: number
  filter: string
  hint: string | null
  state: State
  branch: string | null | undefined
  pushed?: string | undefined
  cols: number
  rows: number
}): { lines: Line[]; row: number; col: number } {
  const { picker, matches, chosen, filter, state, cols } = o
  const kind = picker.screen ?? 'wall'
  const g = gridOf(cols)
  const w = textWidth(g)
  const wall = wallOf(state)
  const { headings } = picker

  const header =
    cols >= HEADER_COLS && o.rows >= 22
      ? headerLines(state, cols, {
          branch: o.branch,
          first: { text: '◎' },
          refused: kind === 'wall' ? picker.rows.filter((r) => r.cells?.shut).length : 0,
        })
      : []
  // The box holds what is typed: a filter, or the one field of a screen that asks for something.
  const shown = picker.input === 'masked' ? masked(filter) : inert(filter)
  const lead = kind === 'model' && !picker.input ? '/model ' : ''
  const typedW = promptWidth(cols) - lead.length - 1
  const typed = [...shown].slice(-typedW).join('')
  const box: Line = [
    { text: lead },
    typed
      ? { text: typed }
      : { text: picker.input ? '' : 'type to filter', tone: 'text3' as const },
  ]
  const prompt = promptLines(state, [box], cols, o.rows)
  const enter = picker.enter ?? ENTER[kind]
  const keys: [string, string][] = picker.input
    ? [
        ['enter', 'go on'],
        ['esc', 'back'],
      ]
    : [
        ['↑↓', 'move'],
        ...(enter ? [['enter', enter] as [string, string]] : []),
        ...(picker.keys ?? []).map((k): [string, string] => [`ctrl+${k.key}`, k.words]),
        ...(kind === 'jobs' ? [['@', 'message an agent'] as [string, string]] : []),
        ['esc', state.card ? 'back to the card' : kind === 'rewind' ? 'keep everything' : 'back'],
      ]
  const foot = [
    ...prompt,
    o.hint ? saidLine(o.hint, state, cols) : keysLine(keys, state, cols),
    bandLine(state, cols, {
      branch: o.branch,
      pushed: o.pushed,
      context: header.length === 0,
    }),
  ]

  const title: Line = [
    { text: TITLE[kind] },
    gap(3),
    {
      text: inert(
        kind === 'rewind'
          ? 'move along the line'
          : kind !== 'model'
            ? picker.title
            : filter
              ? `${matches.length} of ${picker.rows.length} match “${filter}”`
              : '',
      ),
      tone: 'text3',
    },
  ]
  const body: Drawn[] = [
    ...(header.length > 0 ? [{ line: [] }] : []),
    { line: clip(title, w), mark: { text: '○' } },
  ]

  const blocks =
    kind === 'rewind' ? rewindRows(matches, chosen, g) : tableRows(picker, matches, chosen, g)
  const says = matches[chosen]?.item.cells?.says ?? []
  const labelW = Math.max(0, ...says.map((s) => s.label.length)) + 2
  const after: Drawn[] = [
    ...says.flatMap((s): Drawn[] =>
      wrap(inert(s.text), Math.max(8, w - labelW)).map((text, i) => ({
        line: [
          { text: (i === 0 ? s.label : '').padEnd(labelW), tone: 'text3' },
          { text, tone: s.alarm ? 'halpha' : 'text2' },
        ],
      })),
    ),
    // A foot's line that starts in the margin names the ones set in under it.
    ...(picker.foot ?? []).map((text): Drawn => {
      if (!text.startsWith('  ')) return { line: clip([{ text: inert(text), tone: 'text3' }], w) }
      const [first = '', ...rest] = text.trim().split(/ {3}/)
      return {
        line: clip(
          [
            { text: inert(first), tone: rest.length > 0 ? 'text1' : 'text2' },
            gap(3),
            { text: inert(rest.join('   ')), tone: 'text2' },
          ],
          w,
        ),
      }
    }),
  ]

  // The list has what the rest leaves; what is said under it goes first where the list would get under five rows.
  const height = Math.max(8, o.rows - 1)
  const fixed = header.length + body.length + foot.length + (headings ? 2 : 1)
  const wanted = Math.min(5, blocks.flat().length)
  const saying = height - fixed - after.length - 2 >= wanted ? after : []
  const room = Math.max(1, height - fixed - (saying.length > 0 ? saying.length + 1 : 0) - 1)
  if (!picker.input) {
    body.push({ line: [] })
    if (headings) {
      const starts = columnsOf(
        headings,
        matches.map((m) => m.item),
        w,
      )
      body.push({
        line: atColumns(
          headings.map((text): Line => [{ text, tone: 'text3' }]),
          starts,
          w,
        ),
      })
    }
    if (matches.length === 0 && !picker.busy)
      body.push({ line: [{ text: 'Nothing matches.', tone: 'text3' }] })
    const list = within(blocks, chosen, room)
    body.push(...list.rows)
    if (list.more > 0)
      body.push({ line: [{ text: `… ${list.more} more, ↑ and ↓ reach them`, tone: 'text3' }] })
    if (saying.length > 0) body.push({ line: [] }, ...saying)
  }
  const spare = height - header.length - body.length - foot.length
  for (let i = 0; i < spare; i++) body.push({ line: [] })

  const drawn = ports(body)
  const strand = strandOf(state)
  const lines = [
    ...header,
    ...body.map((row, i): Line => {
      const framedRow = framed(
        row.line,
        {
          ...(row.mark && { mark: row.mark }),
          ...(strand && { strand: row.strand ?? strand }),
          wall,
          port: drawn[i] ?? 'wall',
        },
        g,
      )
      return row.on ? grounded(framedRow, g) : framedRow
    }),
    ...foot,
  ].map((line) => clip(line, cols))
  return {
    lines: lines.slice(0, height),
    row: lines.length - foot.length + prompt.length - (prompt.length > 1 ? 2 : 1),
    col: promptCol(cols) + lead.length + lineWidth([{ text: typed }]),
  }
}

/** The chosen row on its ground, from a column before its text to the text's end. */
function grounded(line: Line, g: Grid): Line {
  const out: Line = []
  let at = 0
  const from = g.text - 1
  for (const span of line) {
    // Spans are cut at the ground's two edges, so only what is between them stands on it.
    let text = [...span.text]
    while (text.length > 0) {
      const on = at >= from && at < g.end
      const edge = at < from ? from : at < g.end ? g.end : Number.POSITIVE_INFINITY
      let taken = 0
      let wide = 0
      while (taken < text.length && at + wide < edge) {
        wide += lineWidth([{ text: text[taken] ?? '' }])
        taken++
      }
      out.push({
        ...span,
        text: text.slice(0, taken).join(''),
        ...(on && { ground: 'chosen' as const }),
      })
      text = text.slice(taken)
      at += wide
    }
  }
  if (at < g.end) out.push({ ...gap(g.end - at), ground: 'chosen' })
  return out
}
