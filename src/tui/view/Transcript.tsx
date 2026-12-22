// The transcript: each finished item as rows, printed once into the terminal's scrollback through
// <Static> and never drawn again. Everything a model, a tool or a file wrote passes through `inert`;
// every row is cut to the terminal's width.

import { Static } from 'ink'
import { memo, useMemo } from 'react'
import type { AskAnswer } from '../../safety/ask.js'
import { renderMarkdown } from '../markdown.js'
import { agentAnswer, confirmAnswer, KIND_LABEL } from '../plain.js'
import type { CardRequest, Item, StepView } from '../store.js'
import { hardWrap, inert, truncate, width, wrap } from '../text.js'
import type { Theme, Tone } from '../theme.js'
import {
  clip,
  contentWidth,
  gap,
  type Line,
  lineWidth,
  plural,
  Rows,
  type Span,
  seconds,
} from './Spans.js'

const MARGIN: Span = { text: '  ' }
const NAME = 6
/** At this content width and up, the right-hand column of step lines starts at one place. */
const COLUMN_FROM = 60
const RIGHT = 18
const DIFF_LINES = 20
const EXPANDED_LINES = 200
/** A long output printed whole shows this many rows from each end: a failure is usually last. */
const EXPANDED_END = 100
const USER_LINES = 12
const SHELL_LINES = 20

const ANSWERED: Record<AskAnswer, string> = {
  once: 'allowed once',
  always: 'allowed for this project',
  no: 'refused',
}

/** The first line of a text, made inert. */
const oneLine = (s: string): string => inert(s.split('\n')[0] ?? '')

/**
 * A step's line: `▸ bash   pnpm test checkout          4.2 s · exit 1`. The summary is cut so the
 * right-hand side stays on the line; on a narrow terminal the right side gives up its time, then
 * itself, before the summary goes below eight columns.
 */
export function stepLine(o: {
  glyph: Span
  name: string
  summary: string
  right: Span[]
  w: number
}): Line {
  const name = truncate(oneLine(o.name), 12)
  const head: Line = [MARGIN, o.glyph, gap(1), { text: name, tone: 'text2' }]
  const nameCol = Math.max(NAME, width(name)) + 1
  head.push(gap(nameCol - width(name)))
  const used = 4 + nameCol
  const total = 2 + o.w
  let right = o.right
  const roomFor = (r: Span[]) => {
    if (r.length === 0) return total - used
    const rw = lineWidth(r)
    const col = o.w >= COLUMN_FROM ? Math.max(RIGHT, rw) : rw
    return total - used - col - 2
  }
  if (roomFor(right) < 8 && right.length > 1) right = right.slice(-1)
  if (roomFor(right) < 8) {
    // Too narrow for both: a failure's word takes the summary's place, so it is never told by the
    // glyph's colour alone (the design's first law).
    const failed = right.at(-1)?.tone === 'warn' ? right.at(-1) : undefined
    if (failed) {
      return [...head, { text: truncate(failed.text, Math.max(1, total - used)), tone: 'warn' }]
    }
    right = []
  }
  const room = Math.max(0, roomFor(right))
  const summary = truncate(oneLine(o.summary), room)
  const line: Line = [...head, { text: summary }]
  if (right.length) line.push(gap(room - width(summary) + 2), ...right)
  return line
}

/** The right-hand side of a finished step: its time when a second or more, then its result. */
function stepRight(step: StepView): Span[] {
  const result = step.result || (step.ok ? '' : 'failed')
  const time = step.durationMs >= 1000 ? seconds(step.durationMs) : ''
  // Two spans at most, the result last, so a narrow line that drops one keeps the result.
  const parts: Span[] = []
  if (time) parts.push({ text: result ? `${time} · ` : time, tone: 'text3' })
  if (result) parts.push({ text: inert(result), tone: step.ok ? 'text3' : 'warn' })
  return parts
}

/**
 * An edit's change as numbered lines: removed in text3 with −, added in ok with +, the changed
 * words of each marked.
 */
export function diffRows(diff: NonNullable<StepView['diff']>, w: number, limit: number): Line[] {
  const { startLine, lines } = diff
  let oldNo = startLine ?? 0
  let newNo = startLine ?? 0
  const skipped = lines.reduce((n, l) => n + (l.kind === 'gap' ? l.skip : 0), 0)
  const numW =
    startLine === undefined ? 0 : Math.max(3, String(startLine + lines.length + skipped).length)
  const rows: Line[] = []
  for (const line of lines.slice(0, limit)) {
    // Unchanged lines left out: one row, and both sides' numbers move on past them.
    if (line.kind === 'gap') {
      oldNo += line.skip
      newNo += line.skip
      const text = `… ${line.skip.toLocaleString('en-US')} unchanged lines`
      rows.push([MARGIN, gap(4 + (numW ? numW + 1 : 0)), { text, tone: 'text3' }])
      continue
    }
    const no = line.kind === 'del' ? oldNo++ : newNo++
    if (line.kind === 'same') oldNo++
    const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '
    const tone: Tone = line.kind === 'add' ? 'ok' : line.kind === 'del' ? 'text3' : 'text2'
    const prefix: Line = [MARGIN, gap(4)]
    if (numW) prefix.push({ text: `${String(no).padStart(numW)} `, tone: 'text3' })
    prefix.push({ text: `${sign} `, tone })
    // The changed words are bold and underlined, so they still read without colour.
    const body: Span[] = []
    let at = 0
    for (const [start, end] of line.marks ?? []) {
      if (start > at) body.push({ text: inert(line.text.slice(at, start)), tone })
      body.push({ text: inert(line.text.slice(start, end)), tone, bold: true, underline: true })
      at = end
    }
    body.push({ text: inert(line.text.slice(at)), tone })
    rows.push(clip([...prefix, ...body], 2 + w))
  }
  const more = lines.length - limit
  if (more > 0) {
    const tail = limit === DIFF_LINES ? ' · ctrl+o shows all' : ''
    rows.push([MARGIN, gap(4), { text: `… ${plural(more, 'more line')}${tail}`, tone: 'text3' }])
  }
  return rows
}

/**
 * Lines of output indented four, wrapped by width: at most `limit` rows, or with `{ head, tail }`
 * that many rows from each end and how many lines were left out between them.
 */
function outputRows(
  text: string,
  w: number,
  limit: number | { head: number; tail: number },
  tone: Tone = 'text2',
): Line[] {
  const source = inert(text.replace(/\n+$/, '')).split('\n')
  if (typeof limit !== 'number') {
    const all = source.flatMap((line, at) =>
      hardWrap(line, Math.max(1, w - 4)).map((row) => ({ row, at })),
    )
    const line = (r: { row: string }): Line => [MARGIN, gap(4), { text: r.row, tone }]
    if (all.length <= limit.head + limit.tail) return all.map(line)
    const head = all.slice(0, limit.head)
    const tail = all.slice(-limit.tail)
    const left = new Set(all.slice(limit.head, all.length - limit.tail).map((r) => r.at)).size
    return [
      ...head.map(line),
      [MARGIN, gap(4), { text: `… ${plural(left, 'line')} left out`, tone: 'text3' }],
      ...tail.map(line),
    ]
  }
  const rows: Line[] = []
  let shown = 0
  for (const line of source) {
    if (rows.length >= limit) break
    for (const row of hardWrap(line, Math.max(1, w - 4))) {
      if (rows.length >= limit) break
      rows.push([MARGIN, gap(4), { text: row, tone }])
    }
    shown++
  }
  if (shown < source.length) {
    rows.push([
      MARGIN,
      gap(4),
      { text: `… ${plural(source.length - shown, 'more line')}`, tone: 'text3' },
    ])
  }
  return rows
}

/** A notice: info in text2; the others with their glyph, the words in text1. */
/**
 * Text wrapped to `w`, each line keeping its own indent and its continuation rows two further in,
 * so a list such as /help's stays a list on a narrow terminal.
 */
function wrapIndented(text: string, w: number): string[] {
  return inert(text)
    .split('\n')
    .flatMap((line) => {
      const indent = Math.min(/^ */.exec(line)?.[0].length ?? 0, Math.floor(w / 3))
      // A list item's wrapped rows hang under its text; anything else's under its first letter.
      const hang = /^ *(?:[-*·]|\d+\.) /.test(line) ? 2 : 0
      const rows = wrap(line.slice(indent), Math.max(1, w - indent - hang))
      if (rows.length === 1) return wrap(line, w)
      return rows.map((row, i) => ' '.repeat(indent + (i === 0 ? 0 : hang)) + row)
    })
}

function noticeRows(tone: Extract<Item, { kind: 'notice' }>['tone'], text: string, w: number) {
  if (tone === 'info') {
    return wrapIndented(text, w).map((row): Line => [MARGIN, { text: row, tone: 'text2' }])
  }
  const glyph: Span =
    tone === 'ok'
      ? { text: '✓', tone: 'ok' }
      : tone === 'warn'
        ? { text: '▲', tone: 'warn' }
        : { text: '●', tone: 'halpha' }
  return wrapIndented(text, Math.max(1, w - 2)).map(
    (row, i): Line => [MARGIN, i === 0 ? glyph : gap(1), gap(1), { text: row }],
  )
}

/** The answered card, for the record: one line, its dot no longer red; two when too narrow. */
function answeredRows(request: CardRequest, answer: AskAnswer, w: number, note?: string): Line[] {
  const label = KIND_LABEL[request.kind]
  const labelCol = Math.max(10, label.length + 1)
  const target = oneLine(request.target ?? request.title)
  const head: Line = [
    MARGIN,
    { text: '●', tone: 'text3' },
    gap(1),
    { text: label.padEnd(labelCol), tone: 'text2' },
  ]
  // Refused with a note: the target, then what the person said instead under it, whole.
  if (note !== undefined) {
    const rows = wrap(`${ANSWERED[answer]} · said: ${inert(note)}`, Math.max(1, w - 2))
    return [
      [...head, { text: truncate(target, Math.max(1, w - 2 - labelCol)) }],
      ...rows.map((row): Line => [MARGIN, gap(2), { text: row, tone: 'text2' }]),
    ]
  }
  // The answer is what the record is for: the target gives way to it, then moves it to a row of
  // its own when the line cannot hold both.
  // A hosted agent's card is approved or denied in Polytrope, not allowed here; the store's own question is yes or no.
  const shown =
    request.kind === 'agent'
      ? agentAnswer(answer)
      : request.kind === 'confirm'
        ? confirmAnswer(answer)
        : ANSWERED[answer]
  const said = ` · ${shown}`
  const room = w - 2 - labelCol - width(said)
  if (room >= 8) {
    return [[...head, { text: truncate(target, room) }, { text: said, tone: 'text3' }]]
  }
  return [
    [...head, { text: truncate(target, Math.max(1, w - 2 - labelCol)) }],
    [MARGIN, gap(2), { text: truncate(shown, Math.max(1, w - 2)), tone: 'text3' }],
  ]
}

const stepLike = (item: Item | undefined) =>
  item?.kind === 'step' ||
  item?.kind === 'card' ||
  item?.kind === 'thought' ||
  item?.kind === 'auto'

/** Whether a blank row goes before `item`: always, except between steps (and answered cards). */
export const spaced = (prev: Item | undefined, item: Item) => !(stepLike(prev) && stepLike(item))

/** An item as the rows it prints, a blank one first where it is spaced from the one before. */
export function itemLines(item: Item, prev: Item | undefined, cols: number): Line[] {
  const w = contentWidth(cols)
  const rows: Line[] = spaced(prev, item) ? [[]] : []
  switch (item.kind) {
    case 'user': {
      // A steer's first row carries `steer · ` too, so its rows are wrapped that much narrower.
      const lines = inert(item.text)
        .split('\n')
        .flatMap((line) => wrap(line, item.steered ? Math.max(1, w - 8) : w))
      lines.slice(0, USER_LINES).forEach((row, i) => {
        const head: Line = i === 0 ? [{ text: '›', tone: 'text3' }, gap(1)] : [MARGIN]
        if (i === 0 && item.steered) head.push({ text: 'steer · ', tone: 'text3' })
        rows.push([...head, { text: row, bold: true }])
      })
      if (lines.length > USER_LINES) {
        rows.push([
          MARGIN,
          { text: `… ${plural(lines.length - USER_LINES, 'more line')}`, tone: 'text3' },
        ])
      }
      if (item.images > 0 && !item.text.includes('[image ')) {
        rows.push([MARGIN, { text: plural(item.images, 'image'), tone: 'text3' }])
      }
      // Sent from another device: which one.
      if (item.from !== undefined) {
        rows.push([MARGIN, { text: truncate(`from ${inert(item.from)}`, w), tone: 'text3' }])
      }
      break
    }
    case 'text':
      for (const line of renderMarkdown(item.markdown, w)) rows.push([MARGIN, ...line])
      break
    case 'step':
      rows.push(
        stepLine({
          glyph: { text: '▸', tone: item.step.ok ? 'text3' : 'warn' },
          name: item.step.name,
          summary: item.step.summary,
          right: stepRight(item.step),
          w,
        }),
      )
      if (item.step.diff) rows.push(...diffRows(item.step.diff, w, DIFF_LINES))
      break
    case 'expanded':
      rows.push(
        stepLine({
          glyph: { text: '▾', tone: 'text3' },
          name: item.step.name,
          summary: item.step.summary,
          right: [],
          w,
        }),
      )
      if (item.step.diff) rows.push(...diffRows(item.step.diff, w, EXPANDED_LINES))
      else if (item.step.output.trim())
        rows.push(...outputRows(item.step.output, w, { head: EXPANDED_END, tail: EXPANDED_END }))
      else rows.push([MARGIN, gap(4), { text: 'No output.', tone: 'text3' }])
      break
    case 'thought':
      rows.push([MARGIN, { text: `∴ thought for ${seconds(item.ms)}`, tone: 'text3' }])
      break
    case 'receipt':
      for (const row of wrap(inert(item.line), w)) rows.push([MARGIN, { text: row, tone: 'text3' }])
      break
    case 'notice':
      rows.push(...noticeRows(item.tone, item.text, w))
      break
    case 'shell': {
      const code = item.code === null ? 'stopped' : `exit ${item.code}`
      const kept = item.kept ? 'kept from the agent · ' : ''
      // The code sits in the right-hand column steps use, so the two read as one list.
      const right = kept.length + code.length
      const col = w >= COLUMN_FROM ? Math.max(RIGHT, right) : right
      const room = Math.max(0, w - 2 - col - 2)
      const command = truncate(oneLine(item.command), room)
      rows.push([
        MARGIN,
        { text: '$', tone: 'text3' },
        gap(1),
        { text: command },
        gap(room - width(command) + 2),
        ...(kept ? [{ text: kept, tone: 'text3' as const }] : []),
        { text: code, tone: item.code === 0 ? 'text3' : 'warn' },
      ])
      if (item.output.trim()) rows.push(...outputRows(item.output, w, SHELL_LINES))
      break
    }
    case 'card':
      rows.push(...answeredRows(item.request, item.answer, w, item.note))
      break
    case 'auto': {
      // The entry's lines: ✓ in the ok tone for what Auto allowed, ▲ in the warning tone for what it refused,
      // marked `auto` so the scrollback tells them from the person's answers.
      const glyph: Span = item.ok ? { text: '✓', tone: 'ok' } : { text: '▲', tone: 'warn' }
      const title = `${item.ok ? 'auto' : 'auto refused'} · ${inert(item.title)}`
      wrapIndented(title, Math.max(1, w - 2)).forEach((row, i) => {
        rows.push([MARGIN, i === 0 ? glyph : gap(1), gap(1), { text: row }])
      })
      for (const line of item.lines)
        for (const row of wrapIndented(inert(line), Math.max(1, w - 2)))
          rows.push([MARGIN, gap(2), { text: row, tone: 'text2' }])
      break
    }
    case 'aside':
      // Dim throughout: an aside, not part of the conversation.
      for (const row of wrapIndented(`btw · ${item.question}`, w))
        rows.push([MARGIN, { text: row, tone: 'text3' }])
      for (const line of renderMarkdown(item.text, w))
        rows.push([MARGIN, ...line.map((span) => ({ ...span, tone: 'text3' as const }))])
      break
  }
  return rows.map((row) => clip(row, cols))
}

const ItemRows = memo(function ItemRows(p: {
  item: Item
  prev: Item | undefined
  cols: number
  theme: Theme
}) {
  const lines = useMemo(() => itemLines(p.item, p.prev, p.cols), [p.item, p.prev, p.cols])
  return <Rows lines={lines} theme={p.theme} />
})

/** Everything finished, printed once. */
export function Transcript({ items, cols, theme }: { items: Item[]; cols: number; theme: Theme }) {
  // The store appends to one array; <Static> notices new items only when it gets a new array.
  const length = items.length
  // biome-ignore lint/correctness/useExhaustiveDependencies: the length is what changes
  const list = useMemo(() => items.slice(), [items, length])
  return (
    <Static items={list}>
      {(item, i) => <ItemRows key={i} item={item} prev={list[i - 1]} cols={cols} theme={theme} />}
    </Static>
  )
}
