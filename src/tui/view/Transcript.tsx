// The transcript: each finished item as rows, printed once into the terminal's scrollback through
// <Static> and never drawn again. Every row carries its own piece of the field line and of the wall, as the wall
// stood when the item was made, so the scrollback stays a record of what left the project. Everything a model, a tool
// or a file wrote passes through `inert`; every row is cut to the terminal's width.

import { Static } from 'ink'
import { memo, useMemo } from 'react'
import type { AskAnswer } from '../../safety/ask.js'
import type { Crossing } from '../../safety/containment.js'
import { renderMarkdown } from '../markdown.js'
import { agentAnswer, confirmAnswer, KIND_LABEL } from '../plain.js'
import { type CardRequest, type Item, PLAN_STEP, POLYTROPE_HOST, type StepView } from '../store.js'
import { hardWrap, inert, truncate, width, wrap } from '../text.js'
import type { Theme, Tone } from '../theme.js'
import { clip, gap, type Line, lineWidth, plural, Rows, type Span, seconds } from './Spans.js'
import {
  ends,
  framed,
  type Grid,
  gridOf,
  PLANNED,
  type Port,
  reach,
  textWidth,
  type Wall,
} from './wall.js'

/** A step's name takes four columns at least, then two of space: `bash  node --test`. */
const NAME = 4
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
 * A step's text: `bash  node --test                      exit 1 · 0.4 s`, or, where it went out, a line from it to
 * the place: `bash  npm install zod ─────────── registry.npmjs.org`. The summary is cut so the right-hand side stays
 * on the line; where even that leaves it under eight columns the time goes, then the rest, a failure's word last.
 */
export function stepLine(o: {
  name: string
  summary: string
  /** The tone of the name; the summary is brighter while the step runs. */
  tone?: Tone
  live?: boolean
  right: Span[]
  to?: { spans: Line; tone: Tone }
  w: number
}): Line {
  const name = truncate(oneLine(o.name), 12)
  const nameCol = Math.max(NAME, width(name)) + 2
  const head: Line = [
    { text: name, tone: o.tone ?? 'text3' },
    gap(nameCol - width(name)),
    { text: oneLine(o.summary), tone: o.live ? 'text1' : 'text2' },
  ]
  if (o.to && o.w - nameCol - lineWidth(o.to.spans) >= 12)
    return reach(head, o.to.spans, o.to.tone, o.w)
  let right = o.to ? [...o.to.spans] : o.right
  const fits = () => right.length === 0 || o.w - nameCol - lineWidth(right) - 2 >= 8
  if (!fits() && right.length > 1) right = right.slice(0, 1)
  if (!fits()) {
    // Too narrow for both: a failure's word takes the summary's place, so it is never told by colour alone.
    const failed = right[0]?.tone === 'halpha' ? right[0] : undefined
    if (failed) return clip([...head.slice(0, 2), failed], o.w)
    right = []
  }
  return ends(head, right, o.w)
}

/** The right-hand side of a finished step: its result, then its time when a second or more, or a command's. */
export function stepRight(step: Pick<StepView, 'name' | 'ok' | 'result' | 'durationMs'>): Span[] {
  const result = step.result || (step.ok ? '' : 'failed')
  const failed = !step.ok || /^exit [1-9]/.test(result)
  const tone: Tone = failed ? 'halpha' : result === 'exit 0' ? 'ok' : 'text3'
  const timed = step.durationMs >= 1000 || (step.name === 'bash' && step.durationMs > 0)
  const time = timed ? seconds(step.durationMs) : ''
  const parts: Span[] = []
  if (result) parts.push({ text: inert(result), tone })
  if (time) parts.push({ text: result ? ` · ${time}` : time, tone: failed ? 'halpha' : 'text3' })
  return parts
}

/** The place a step's row names at its end: an open crossing before a refused one, then how many more. */
export function crossingOf(
  crossings: readonly Crossing[] | undefined,
  wall: Wall | undefined,
): { spans: Line; tone: Tone; port: Port } | undefined {
  const first = crossings?.find((c) => c.open) ?? crossings?.[0]
  if (!crossings || !first) return undefined
  const more = crossings.length > 1 ? ` +${crossings.length - 1}` : ''
  const to = inert(first.to)
  if (first.open) {
    const down = wall?.is === 'down'
    const tone: Tone = down ? 'halpha' : 'text1'
    return {
      spans: [{ text: to + more, tone }],
      tone: down ? 'halpha' : 'text3',
      port: 'open',
    }
  }
  const who =
    first.how === 'auto'
      ? 'Auto said no'
      : first.how === 'plan'
        ? 'held by the plan'
        : 'you said no'
  return {
    spans: [{ text: `${to}${more} · ${who}`, tone: 'text3' }],
    tone: 'line',
    port: 'refused',
  }
}

/** What a crossing step says under its row: how it ended, and what stays open after it. */
function crossedLine(step: StepView): Line {
  const parts: Line[] = []
  const right = stepRight(step)
  if (right.length > 0) parts.push(right)
  const say = (text: string) => parts.push([{ text, tone: 'text3' }])
  const kept = step.crossings?.filter((c) => c.open && c.how === 'always') ?? []
  if (kept.some((c) => c.kind === 'host')) say('this gate stays open for this project')
  else if (kept.length > 0) say('allowed from now on in this project')
  if ((step.crossings?.length ?? 0) > 1)
    say((step.crossings ?? []).map((c) => `${inert(c.to)}${c.open ? '' : ' refused'}`).join(', '))
  return parts.flatMap((part, i) => (i > 0 ? [{ text: ' · ', tone: 'text3' }, ...part] : part))
}

/** Where output and diffs start, from the text's first column: under a four-letter step's summary. */
const UNDER = NAME + 2

/**
 * An edit's change as numbered lines: removed with −, added with +, each on its own ground, the changed words of
 * each marked.
 */
export function diffRows(diff: NonNullable<StepView['diff']>, w: number, limit: number): Line[] {
  const { startLine, lines } = diff
  let oldNo = startLine ?? 0
  let newNo = startLine ?? 0
  const skipped = lines.reduce((n, l) => n + (l.kind === 'gap' ? l.skip : 0), 0)
  const numW =
    startLine === undefined ? 0 : Math.max(2, String(startLine + lines.length + skipped).length)
  const inset = w < 40 ? 2 : UNDER
  const wide = Math.max(1, Math.min(w - inset, 71))
  const rows: Line[] = []
  for (const line of lines.slice(0, limit)) {
    // Unchanged lines left out: one row, and both sides' numbers move on past them.
    if (line.kind === 'gap') {
      oldNo += line.skip
      newNo += line.skip
      const text = `… ${line.skip.toLocaleString('en-US')} unchanged lines`
      rows.push([gap(inset + (numW ? numW + 1 : 0)), { text, tone: 'text3' }])
      continue
    }
    const no = line.kind === 'del' ? oldNo++ : newNo++
    if (line.kind === 'same') oldNo++
    const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '
    const tone: Tone = line.kind === 'add' ? 'ok' : line.kind === 'del' ? 'halpha' : 'text2'
    const row: Line = []
    if (numW)
      row.push({
        text: `${String(no).padStart(numW)} `,
        tone: line.kind === 'same' ? 'text3' : tone,
      })
    row.push({ text: `${sign} `, tone })
    // The changed words are bold and underlined, so they still read without colour.
    let at = 0
    for (const [start, end] of line.marks ?? []) {
      if (start > at) row.push({ text: inert(line.text.slice(at, start)), tone })
      row.push({ text: inert(line.text.slice(start, end)), tone, bold: true, underline: true })
      at = end
    }
    row.push({ text: inert(line.text.slice(at)), tone })
    if (line.kind === 'same') {
      rows.push([gap(inset), ...clip(row, w - inset)])
      continue
    }
    // Longer than the ground drawn, a line still shows as far as the row goes.
    const cut = clip(row, w - inset)
    const ground = line.kind === 'add' ? 'added' : 'removed'
    rows.push([
      gap(inset),
      ...[...cut, gap(wide - lineWidth(cut))]
        .filter((span) => span.text !== '')
        .map((span) => ({ ...span, ground }) as Span),
    ])
  }
  const more = lines.length - limit
  if (more > 0) {
    const tail = limit === DIFF_LINES ? ' · ctrl+o shows all' : ''
    rows.push([gap(inset), { text: `… ${plural(more, 'more line')}${tail}`, tone: 'text3' }])
  }
  return rows
}

/**
 * Lines of output under a step, wrapped by width: at most `limit` rows, or with `{ head, tail }`
 * that many rows from each end and how many lines were left out between them.
 */
function outputRows(
  text: string,
  w: number,
  limit: number | { head: number; tail: number },
): Line[] {
  const source = inert(text.replace(/\n+$/, '')).split('\n')
  const inset = gap(w < 40 ? 2 : UNDER)
  const inner = Math.max(1, w - inset.text.length)
  const line = (row: string): Line => [inset, { text: row, tone: 'text2' }]
  const note = (row: string): Line => [inset, { text: row, tone: 'text3' }]
  if (typeof limit !== 'number') {
    const all = source.flatMap((one, at) => hardWrap(one, inner).map((row) => ({ row, at })))
    if (all.length <= limit.head + limit.tail) return all.map((r) => line(r.row))
    const left = new Set(all.slice(limit.head, all.length - limit.tail).map((r) => r.at)).size
    return [
      ...all.slice(0, limit.head).map((r) => line(r.row)),
      note(`… ${plural(left, 'line')} left out`),
      ...all.slice(-limit.tail).map((r) => line(r.row)),
    ]
  }
  const rows: Line[] = []
  let shown = 0
  for (const one of source) {
    if (rows.length >= limit) break
    for (const row of hardWrap(one, inner)) {
      if (rows.length >= limit) break
      rows.push(line(row))
    }
    shown++
  }
  if (shown < source.length) rows.push(note(`… ${plural(source.length - shown, 'more line')}`))
  return rows
}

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

/** What a notice puts on the field line; the plain ones put nothing there. */
const NOTICE_MARK: Record<Extract<Item, { kind: 'notice' }>['tone'], Span | undefined> = {
  info: undefined,
  ok: { text: '✓', tone: 'ok' },
  warn: { text: '▲', tone: 'text1' },
  needsYou: { text: '●', tone: 'halpha' },
}

/** The answered card, for the record: one line, its dot no longer red; two when too narrow. */
function answeredRows(request: CardRequest, answer: AskAnswer, w: number, note?: string): Line[] {
  const label = KIND_LABEL[request.kind]
  const labelCol = Math.max(NAME, label.length) + 2
  const target = oneLine(request.target ?? request.title)
  const head: Line = [{ text: label.padEnd(labelCol), tone: 'text3' }]
  // Refused with a note: the target, then what the person said instead under it, whole.
  if (note !== undefined) {
    const rows = wrap(`${ANSWERED[answer]} · said: ${inert(note)}`, w)
    return [
      [...head, { text: truncate(target, Math.max(1, w - labelCol)), tone: 'text2' }],
      ...rows.map((row): Line => [{ text: row, tone: 'text2' }]),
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
  const room = w - labelCol - width(said)
  if (room >= 8)
    return [
      [...head, { text: truncate(target, room), tone: 'text2' }, { text: said, tone: 'text3' }],
    ]
  return [
    [...head, { text: truncate(target, Math.max(1, w - labelCol)), tone: 'text2' }],
    [{ text: truncate(shown, w), tone: 'text3' }],
  ]
}

/** The two lines a plan is asked to end with (run.ts). */
const PLAN_WORDS = /^\s*(would reach outside|not in this plan):\s+(.*)$/i

/**
 * A plan's block: each numbered step on an amber ring, its number apart and the files it names at the right, and the
 * plan's last lines with their label apart. Null for a block with neither, or with code in it, which reads as written.
 */
function planRows(markdown: string, w: number): { mark?: Span; line: Line }[] | null {
  const source = markdown.split('\n').filter((line) => line.trim())
  if (
    markdown.includes('```') ||
    !(PLAN_STEP.test(markdown) || source.some((l) => PLAN_WORDS.test(l)))
  )
    return null
  const rows: { mark?: Span; line: Line }[] = []
  for (const raw of source) {
    const step = /^\s{0,3}(\d+)[.)]\s+(.*)$/.exec(raw)
    const word = step ? null : PLAN_WORDS.exec(raw)
    if (step) {
      const files = /\s*\(((?:`[^`()]+`(?:, | and )?)+)\)\.?$/.exec(step[2] ?? '')
      const said = renderInline((step[2] ?? '').slice(0, files?.index), w - 4)
      const at = inert((files?.[1] ?? '').replaceAll('`', ''))
      const right: Line = at && width(at) <= w / 2 ? [{ text: at, tone: 'text3' }] : []
      const no: Span = { text: `${step[1]}`.padEnd(3), tone: 'warn' }
      const one = said.length === 1 && lineWidth(said[0] ?? []) + 3 + width(at) + 2 <= w
      said.forEach((line, i) => {
        rows.push({
          mark: i === 0 ? { text: '○', tone: 'warn' } : PLANNED,
          line: i === 0 ? ends([no, ...line], one ? right : [], w) : [gap(3), ...line],
        })
      })
      if (at && !one) rows.push({ mark: PLANNED, line: [gap(3), { text: at, tone: 'text3' }] })
    } else if (word) {
      const label = `${word[1]?.toLowerCase()}`.padEnd(21)
      renderInline(word[2] ?? '', Math.max(8, w - 21)).forEach((line, i) => {
        rows.push({
          mark: PLANNED,
          line: [
            i === 0 ? { text: label, tone: 'text3' } : gap(21),
            ...line.map((span) => ({ ...span, tone: 'text2' as const })),
          ],
        })
      })
    } else {
      // What a step says under itself, or words before the first one.
      const under = rows.length > 0
      for (const line of renderInline(raw.trim(), under ? w - 3 : w))
        rows.push(under ? { mark: PLANNED, line: [gap(3), ...line] } : { line })
    }
  }
  return rows
}

const renderInline = (text: string, w: number): Line[] => renderMarkdown(text, Math.max(8, w))

const stepLike = (item: Item | undefined) =>
  item?.kind === 'step' ||
  item?.kind === 'card' ||
  item?.kind === 'thought' ||
  item?.kind === 'auto'

/** Whether a blank row goes before `item`: always, except between steps (and answered cards), and under the prompt. */
export const spaced = (prev: Item | undefined, item: Item) =>
  !(stepLike(item) && (stepLike(prev) || prev?.kind === 'user')) &&
  !(item.kind === 'receipt' && prev?.kind === 'text')

/** Whether a gate's lower post is still to be drawn, by the row after this item's last. */
export function opensGate(item: Item | undefined): boolean {
  if (item?.wall?.is !== 'up') return false
  if (item.kind === 'step')
    return (
      crossingOf(item.step.crossings, item.wall)?.port === 'open' &&
      crossedLine(item.step).length === 0
    )
  return false
}

const RING: Span = { text: '○' }
const TICK: Span = { text: '├╴', tone: 'text3' }
const dot = (tone: Tone): Span => ({ text: '•', tone })

/** An item as the rows it prints, a blank one first where it is spaced from the one before. */
export function itemLines(item: Item, prev: Item | undefined, cols: number): Line[] {
  const g: Grid = gridOf(cols)
  const w = textWidth(g)
  const wall = item.wall
  const rows: Line[] = []
  // The row after a gate carries its lower post, whatever it is.
  let post = opensGate(prev)
  const row = (line: Line, o: { mark?: Span; port?: Port } = {}) => {
    const port = o.port ?? (post && wall ? 'below' : 'wall')
    post = false
    rows.push(framed(line, { ...o, port, wall }, g))
  }
  /** A row that leaves through an open gate, with its upper post above it. */
  const crossing = (line: Line, mark: Span, port: Port) => {
    if (port === 'open' && wall?.is === 'up' && g.wall !== null) {
      // Two gates in a row share the post between them.
      const shared = opensGate(prev) ? 'refused' : 'above'
      if (rows.length > 0) rows[rows.length - 1] = framed([], { wall, port: shared }, g)
      else row([], { port: shared })
    }
    row(line, { mark, port })
    post = port === 'open' && wall?.is === 'up'
  }
  if (item.kind === 'card' && item.folded) return []
  if (spaced(prev, item)) row([])
  switch (item.kind) {
    case 'user': {
      // A steer's first row carries `steer · ` too, so its rows are wrapped that much narrower.
      const lines = inert(item.text)
        .split('\n')
        .flatMap((line) => wrap(line, item.steered ? Math.max(1, w - 8) : w))
      const mark: Span = item.steered ? { text: '○', tone: 'text3' } : RING
      const first: Line = item.steered ? [{ text: 'steer · ', tone: 'text3' }] : []
      lines.slice(0, USER_LINES).forEach((text, i) => {
        if (i > 0 || item.agent === undefined) {
          row(i > 0 ? [{ text }] : [...first, { text }], i > 0 ? {} : { mark })
          return
        }
        // A hosted agent runs outside: the message itself is the crossing.
        const host: Line = [
          { text: POLYTROPE_HOST, tone: wall?.is === 'down' ? 'halpha' : 'text1' },
        ]
        const tone = wall?.is === 'down' ? 'halpha' : 'text3'
        const roomy = w - width(POLYTROPE_HOST) >= 24
        crossing(roomy ? reach([{ text }], host, tone, w) : [{ text }], mark, 'open')
      })
      if (item.agent !== undefined)
        row([
          { text: inert(item.agent) },
          { text: '  hosted agent, answering from outside the sandbox', tone: 'text3' },
        ])
      if (lines.length > USER_LINES)
        row([{ text: `… ${plural(lines.length - USER_LINES, 'more line')}`, tone: 'text3' }])
      if (item.images > 0 && !item.text.includes('[image '))
        row([{ text: plural(item.images, 'image'), tone: 'text3' }])
      // Sent from another device: which one.
      if (item.from !== undefined)
        row([{ text: truncate(`from ${inert(item.from)}`, w), tone: 'text3' }])
      break
    }
    case 'text': {
      const plan = item.plan ? planRows(item.markdown, w) : null
      if (!plan) {
        for (const line of renderMarkdown(item.markdown, w)) row(line)
        break
      }
      const n = plan.filter((r) => r.mark && r.mark !== PLANNED).length
      const said = `${n > 1 ? `${n} steps · ` : ''}nothing written yet`
      plan.forEach((r, i) => {
        // The heading stands over the first step, which a reply cut at its blank lines has on its own.
        if (r.mark && !plan[i - 1]?.mark && /^\s*1[.)]\s/m.test(item.markdown)) {
          if (i > 0) row([])
          row(ends([{ text: 'plan' }], [{ text: said, tone: 'warn' }], w), { mark: PLANNED })
        }
        row(r.line, r.mark ? { mark: r.mark } : {})
      })
      break
    }
    case 'step': {
      const { step } = item
      const to = crossingOf(step.crossings, wall)
      const line = stepLine({
        name: step.name,
        summary: step.summary,
        right: stepRight(step),
        ...(to && { to }),
        w,
      })
      const failed = !step.ok || /^exit [1-9]/.test(step.result)
      const mark = dot(failed ? 'halpha' : 'text2')
      if (to) {
        crossing(line, mark, to.port)
        const under = crossedLine(step)
        if (under.length > 0) row([gap(w < 40 ? 2 : UNDER), ...under])
      } else row(line, { mark })
      if (step.diff) for (const r of diffRows(step.diff, w, DIFF_LINES)) row(r)
      break
    }
    case 'expanded': {
      const { step } = item
      row(stepLine({ name: step.name, summary: step.summary, right: [], w }), {
        mark: { text: '▾', tone: 'text3' },
      })
      const body = step.diff
        ? diffRows(step.diff, w, EXPANDED_LINES)
        : step.output.trim()
          ? outputRows(step.output, w, { head: EXPANDED_END, tail: EXPANDED_END })
          : [[gap(UNDER), { text: 'No output.', tone: 'text3' as const }]]
      for (const r of body) row(r)
      break
    }
    case 'thought':
      row([{ text: `thought for ${seconds(item.ms)}`, tone: 'text3' }], {
        mark: { text: '∴', tone: 'text3' },
      })
      break
    case 'receipt':
      wrap(inert(item.line), w).forEach((text, i) => {
        row([{ text, tone: 'text3' }], i === 0 ? { mark: TICK } : {})
      })
      break
    case 'notice': {
      const mark = NOTICE_MARK[item.tone]
      wrapIndented(item.text, w).forEach((text, i) => {
        row(
          [{ text, ...(mark ? {} : { tone: 'text2' as const }) }],
          mark && i === 0 ? { mark } : {},
        )
      })
      break
    }
    case 'shell': {
      const code = item.code === null ? 'stopped' : `exit ${item.code}`
      const right: Line = [
        ...(item.kept ? [{ text: 'kept from the agent · ', tone: 'text3' as const }] : []),
        { text: code, tone: item.code === 0 ? 'text3' : 'halpha' },
      ]
      row(ends([{ text: oneLine(item.command) }], right, w), { mark: { text: '$', tone: 'text3' } })
      if (item.output.trim()) for (const r of outputRows(item.output, w, SHELL_LINES)) row(r)
      break
    }
    case 'card':
      answeredRows(item.request, item.answer, w, item.note).forEach((r, i) => {
        row(r, i === 0 ? { mark: { text: '●', tone: 'text3' } } : {})
      })
      break
    case 'auto': {
      // The entry's lines: ✓ in the ok tone for what Auto allowed, ▲ for what it refused, marked `auto` so the
      // scrollback tells them from the person's answers.
      const mark: Span = item.ok ? { text: '✓', tone: 'ok' } : { text: '▲' }
      const title = `${item.ok ? 'auto' : 'auto refused'} · ${inert(item.title)}`
      wrapIndented(title, w).forEach((text, i) => {
        row([{ text }], i === 0 ? { mark } : {})
      })
      for (const line of item.lines)
        for (const text of wrapIndented(inert(line), w)) row([{ text, tone: 'text2' }])
      break
    }
    case 'aside':
      // Dim throughout: an aside, not part of the conversation.
      for (const text of wrapIndented(`btw · ${item.question}`, w)) row([{ text, tone: 'text3' }])
      for (const line of renderMarkdown(item.text, w))
        row(line.map((span) => ({ ...span, tone: 'text3' as const })))
      break
  }
  return rows.map((line) => clip(line, cols))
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

/** Everything finished, printed once: the first `upTo` items, the rest held while another screen shows. */
export function Transcript(p: { items: Item[]; upTo: number; cols: number; theme: Theme }) {
  const { items, upTo, cols, theme } = p
  // The store appends to one array; <Static> notices new items only when it gets a new array.
  const list = useMemo(() => items.slice(0, upTo), [items, upTo])
  // The last item printed before this one: a folded card printed nothing.
  const before = (i: number): Item | undefined => {
    const prev = list[i - 1]
    return prev?.kind === 'card' && prev.folded ? before(i - 1) : prev
  }
  return (
    <Static items={list}>
      {(item, i) => <ItemRows key={i} item={item} prev={before(i)} cols={cols} theme={theme} />}
    </Static>
  )
}
