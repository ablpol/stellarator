// The lists that open over the input: the command palette, the @ file finder and the store's pickers
// (resume, rewind, fork, model, theme). One look for all three: the chosen row marked › and bold,
// the letters a filter matched underlined.

import { COMMANDS, KEYS } from '../commands.js'
import type { Match } from '../fuzzy.js'
import type { Picker } from '../store.js'
import { inert, truncate, width, wrap } from '../text.js'
import { clip, contentWidth, gap, type Line, type Span } from './Spans.js'

export const ROWS = 8
const MARGIN: Span = { text: '  ' }
type Command = (typeof COMMANDS)[number]
type PickerRow = Picker['rows'][number]

/** `text` as spans, the characters at `positions` underlined. */
export function marked(text: string, positions: readonly number[], base: Omit<Span, 'text'>): Line {
  const at = new Set(positions)
  const line: Line = []
  for (let i = 0; i < text.length; i++) {
    const underline = at.has(i)
    const last = line.at(-1)
    const char = text[i] ?? ''
    if (last && (last.underline === true) === underline) last.text += char
    else line.push({ text: char, ...base, ...(underline && { underline: true as const }) })
  }
  return line
}

/** The rows of a list around the chosen one, at most ROWS, so the choice is always in view. */
export function windowOf<T>(
  list: readonly T[],
  chosen: number,
): { start: number; rows: readonly T[] } {
  const start = Math.max(0, Math.min(chosen - ROWS + 1, list.length - ROWS))
  return {
    start: Math.max(0, start),
    rows: list.slice(Math.max(0, start), Math.max(0, start) + ROWS),
  }
}

const mark = (on: boolean): Span[] => [on ? { text: '›', bold: true } : gap(1), gap(1)]

/**
 * `?` on an empty input: every key, each wrapped under its own start, in at most `max` rows; when
 * cut, the last row says how much more there is and where to read it.
 */
export function keysLines(cols: number, max: number): Line[] {
  const w = contentWidth(cols)
  const lines: Line[] = [[MARGIN, { text: 'Keys · ? or esc closes this', tone: 'text2' }]]
  for (const key of KEYS) {
    wrap(key, w - 2).forEach((row, i) => {
      lines.push([
        MARGIN,
        { text: i === 0 ? '· ' : '  ', tone: 'text3' },
        { text: row, tone: 'text3' },
      ])
    })
  }
  if (lines.length <= max) return lines
  const more = lines.length - (max - 1)
  return [
    ...lines.slice(0, max - 1),
    [MARGIN, { text: `… ${more} more lines · /help lists every key`, tone: 'text3' }],
  ]
}

/** The palette: `› /model  [provider/model]  Switch the model…`. */
export function paletteLines(matches: Match<Command>[], chosen: number, cols: number): Line[] {
  const w = contentWidth(cols)
  const nameW = Math.max(...COMMANDS.map((c) => c.name.length)) + 2
  const { start, rows } = windowOf(matches, chosen)
  return rows.map((m, i) => {
    const on = start + i === chosen
    const name = marked(m.item.name, m.positions, on ? { bold: true } : {})
    const rest = [m.item.args, m.item.summary].filter(Boolean).join('  ')
    return clip(
      [
        MARGIN,
        ...mark(on),
        ...name,
        gap(nameW - m.item.name.length),
        { text: rest, tone: 'text3' },
      ],
      2 + w,
    )
  })
}

/**
 * The @ finder: hosted agents (the first `agentRows`, marked `agent`), then project paths, matched
 * letters underlined. By place, not by name: a file named as an agent is a file.
 */
export function fileLines(
  matches: Match<string>[],
  chosen: number,
  cols: number,
  agentRows = 0,
): Line[] {
  const w = contentWidth(cols)
  const { start, rows } = windowOf(matches, chosen)
  return rows.map((m, i) => {
    const on = start + i === chosen
    // A name is shown inert; its matched letters are underlined only when that changed nothing.
    const path = inert(m.item)
    const spans =
      path === m.item ? marked(path, m.positions, on ? { bold: true } : {}) : [{ text: path }]
    const agent: Span[] = start + i < agentRows ? [{ text: '  agent', tone: 'text3' }] : []
    return clip([MARGIN, ...mark(on), ...spans, ...agent], 2 + w)
  })
}

/** ctrl+r: past prompts, each as its first line and how many lines it has; matched letters underlined. */
export function historyLines(matches: Match<string>[], chosen: number, cols: number): Line[] {
  const w = contentWidth(cols)
  if (matches.length === 0) {
    return [[MARGIN, gap(2), { text: 'Nothing sent before matches.', tone: 'text3' }]]
  }
  const { start, rows } = windowOf(matches, chosen)
  return rows.map((m, i) => {
    const on = start + i === chosen
    const lines = m.item.split('\n')
    const raw = lines[0] ?? ''
    // As in the finder: inert, and underlined only where that changed nothing.
    const first = inert(raw)
    const spans =
      first === raw ? marked(first, m.positions, on ? { bold: true } : {}) : [{ text: first }]
    const more: Span[] =
      lines.length > 1 ? [gap(2), { text: `${lines.length} lines`, tone: 'text3' }] : []
    return clip([MARGIN, ...mark(on), ...spans, ...more], 2 + w)
  })
}

/** A key as dots and its last four; only dots for four characters or fewer. */
function masked(text: string): string {
  const chars = [...text]
  return chars.length <= 4
    ? '•'.repeat(chars.length)
    : '•'.repeat(chars.length - 4) + chars.slice(-4).join('')
}

/**
 * A picker: its title (every line), its body, then label and detail, the filter typed after / beside the title;
 * or, with `input`, its one field in place of the rows. The foot comes last.
 */
export function pickerLines(
  picker: Picker,
  matches: Match<PickerRow>[],
  chosen: number,
  filter: string,
  cols: number,
): Line[] {
  const w = contentWidth(cols)
  const [first = '', ...more] = picker.title.split('\n')
  const title: Line = [MARGIN, { text: inert(first), bold: true, tone: 'text2' }]
  if (!picker.input && filter) title.push(gap(2), { text: `/${inert(filter)}`, tone: 'text3' })
  else if (!picker.input && picker.rows.length > ROWS) {
    title.push(gap(2), { text: 'type to filter', tone: 'text3' })
  }
  const lines: Line[] = [
    clip(title, 2 + w),
    ...more.map((line) => clip([MARGIN, { text: inert(line), bold: true, tone: 'text2' }], 2 + w)),
  ]
  // The body stands apart from the title and the rows by a blank line each.
  if (picker.body?.length) {
    lines.push([], ...picker.body.map((line) => clip([MARGIN, { text: inert(line) }], 2 + w)), [])
  }
  const foot = () => {
    for (const line of picker.foot ?? []) {
      lines.push(clip([MARGIN, { text: inert(line), tone: 'text3' }], 2 + w))
    }
    return lines
  }
  if (picker.input) {
    // The end is where typing happens: a long field shows its tail.
    const shown = picker.input === 'masked' ? masked(filter) : inert(filter)
    lines.push([
      MARGIN,
      { text: '›', bold: true },
      gap(1),
      { text: [...shown].slice(-(w - 4)).join('') },
    ])
    return foot()
  }
  if (matches.length === 0) {
    lines.push([MARGIN, gap(2), { text: 'Nothing matches.', tone: 'text3' }])
    return foot()
  }
  const { start, rows } = windowOf(matches, chosen)
  const labelW = Math.min(
    Math.max(...rows.map((m) => width(inert(m.item.label)))) + 2,
    Math.max(8, Math.floor(w * 0.6)),
  )
  for (const [i, m] of rows.entries()) {
    const on = start + i === chosen
    const label = inert(m.item.label)
    const shown = truncate(label, labelW - 2)
    const spans =
      shown === m.item.label
        ? marked(shown, m.positions, on ? { bold: true } : {})
        : [{ text: shown, ...(on && { bold: true as const }) }]
    // A detail of more than one line: the lines after the first stand under it.
    const [detail = '', ...rest] = m.item.detail.split('\n')
    lines.push(
      clip(
        [
          MARGIN,
          ...mark(on),
          ...spans,
          gap(labelW - width(shown)),
          { text: inert(detail), tone: 'text3' },
        ],
        2 + w,
      ),
      ...rest.map((line) =>
        clip([MARGIN, gap(2 + labelW), { text: inert(line), tone: 'text3' }], 2 + w),
      ),
    )
  }
  return foot()
}
