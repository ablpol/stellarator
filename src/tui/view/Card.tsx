// The permission card: the only box in the interface, and the one place besides a failure only the
// person can fix where H-alpha red appears, always with the dot and the words (the design's first law).

import type { AskAnswer } from '../../safety/ask.js'
import { KIND_LABEL } from '../plain.js'
import { type CardRequest, cardRows } from '../store.js'
import { graphemes, hardWrap, inert, truncate, width, wrap } from '../text.js'
import { clip, contentWidth, gap, type Line, lineWidth, plural, type Span } from './Spans.js'

const MARGIN: Span = { text: '  ' }
const WIDEST = 80
const TITLE_ROWS = 3
const SOURCE_ROWS = 2
const WORDS: Record<AskAnswer, [key: string, words: string]> = {
  once: ['y', 'once'],
  always: ['a', 'always for this project'],
  no: ['n', 'no'],
}
/** A hosted agent's card: approved or denied in Polytrope, with no note (its route takes none). */
const AGENT_WORDS: Record<AskAnswer, [key: string, words: string]> = {
  ...WORDS,
  once: ['y', 'approve'],
  no: ['n', 'deny'],
}

/** The note being written on a card, already masked, with the cursor's place in it. */
export interface CardNote {
  text: string
  cursor: number
}

/**
 * The card as rows: a border in halpha around the need, its target, what the answer depends on
 * (`details`, each on rows of its own, never cut into the title), the command, the sources and the
 * keys, within `rows` of screen. Rows too many for it, the title's too, are cut with a line saying so:
 * ctrl+o prints the whole card above, since a person must be able to read all of what they allow. With a `note` (tab), the
 * keys give way to the `instead ›` field; `at` is then set to where its cursor is in the rows.
 */
export function cardLines(
  request: CardRequest,
  cols: number,
  rows = 40,
  note: CardNote | null = null,
  at?: { row: number; col: number },
): Line[] {
  const w = Math.max(6, Math.min(contentWidth(cols), WIDEST))
  const inner = w - 4
  const red = (text: string): Span => ({ text, tone: 'halpha' })
  const body: Line[] = []

  const label = KIND_LABEL[request.kind]
  const title = inert(request.title).replace(/\n/g, ' ')
  const labelCol = Math.max(10, label.length + 1)
  const wide = inner >= 30
  const titleRows = wrap(title, wide ? inner - 2 - labelCol : inner - 2)

  const more = (n: number) => `… ${plural(n, 'more line')} · ctrl+o prints it all`
  const after: Line[] = []
  if (request.sources.length > 0) {
    // What the session read before it asked, in SOURCE_ROWS rows: the last says so when some are cut.
    const all = wrap(`after reading: ${request.sources.map((s) => inert(s)).join(', ')}`, inner - 2)
    const kept = all.length > SOURCE_ROWS ? all.slice(0, SOURCE_ROWS - 1) : all
    for (const row of kept) after.push([gap(2), { text: row, tone: 'text2' }])
    if (kept !== all) after.push([gap(2), { text: more(all.length - kept.length), tone: 'text3' }])
  }
  // The answers on one row when they fit, else one a row: none may be cut off. The store's own question words its
  // keys itself (`y turn it on · n stay in ask`), and takes no note.
  const agent = request.kind === 'agent'
  const keyed: [key: string, words: string][] =
    request.kind === 'confirm'
      ? request.keys.split(' · ').map((part) => {
          const at = part.indexOf(' ')
          return at < 0 ? [part, ''] : [part.slice(0, at), part.slice(at + 1)]
        })
      : request.options.map((option) => (agent ? AGENT_WORDS : WORDS)[option])
  if (agent) keyed.push(['esc', 'stop following'])
  else if (request.kind !== 'confirm' && request.options.includes('no'))
    keyed.push(['tab', 'no, say instead'])
  const answers = keyed.map(
    ([key, words]): Line => [
      { text: key, bold: true },
      { text: words ? ` ${words}` : '', tone: 'text2' },
    ],
  )
  const together: Line = [gap(2)]
  answers.forEach((answer, i) => {
    if (i > 0) together.push({ text: ' · ', tone: 'text3' })
    together.push(...answer)
  })
  let noteRow: number | null = null
  let noteCol = 0
  if (note) {
    // One row: the end near the cursor shown when the note is longer than the card is wide.
    const lead = 'instead › '
    const room = Math.max(4, inner - 2 - lead.length - 1)
    let before = inert(note.text.slice(0, note.cursor))
    if (width(before) > room) {
      // Kept by columns, not characters: a wide character takes two, and the cursor must stay inside.
      const kept = graphemes(before)
      let start = kept.length
      let used = 0
      while (start > 0 && used + width(kept[start - 1] ?? '') <= room - 1) {
        used += width(kept[--start] ?? '')
      }
      before = `…${kept.slice(start).join('')}`
    }
    const rest = truncate(inert(note.text.slice(note.cursor)), Math.max(1, room - width(before)))
    noteRow = after.length
    noteCol = 2 + lead.length + width(before)
    after.push([gap(2), { text: lead, bold: true }, { text: before + rest }])
    after.push([gap(2), { text: 'enter refuses and says this · esc goes back', tone: 'text3' }])
  } else if (lineWidth(together) <= inner) after.push(together)
  else for (const answer of answers) after.push([gap(2), ...answer])

  // The details wrap at spaces; the target (a path) and the command break by width alone, as code does.
  const under = cardRows(request)
  const hard = (i: number) =>
    (!!request.target && i === 0) || (!!request.command && i === under.length - 1)
  const lines = under.flatMap((row, i) =>
    inert(row)
      .split('\n')
      .flatMap((line) => (hard(i) ? hardWrap(line, inner - 2) : wrap(line, inner - 2))),
  )

  // The title whole, since it says what the answer depends on (the person's files a command gets, a host on this
  // machine): cut only where the screen is too short for it and two of the rows under it, with a line saying so.
  const titleRoom = Math.max(TITLE_ROWS, rows - 5 - after.length - Math.min(lines.length, 2))
  const titled = titleRows.length > titleRoom ? titleRows.slice(0, titleRoom - 1) : titleRows
  if (!wide) body.push([red('●'), gap(1), { text: label, tone: 'text2' }])
  titled.forEach((row, i) => {
    body.push(
      !wide
        ? [gap(2), { text: row }]
        : i === 0
          ? [red('●'), gap(1), { text: label.padEnd(labelCol), tone: 'text2' }, { text: row }]
          : [gap(2 + labelCol), { text: row }],
    )
  })
  if (titled !== titleRows) {
    body.push([
      gap(wide ? 2 + labelCol : 2),
      { text: more(titleRows.length - titled.length), tone: 'text3' },
    ])
  }

  if (lines.length > 0) {
    // The blank row, the two borders, the rest of the card and the line saying what is cut.
    const room = Math.max(2, rows - 4 - body.length - after.length)
    const shown = lines.length > room ? lines.slice(0, room) : lines
    for (const row of shown) body.push([gap(2), { text: row }])
    if (shown !== lines) body.push([gap(2), { text: more(lines.length - room), tone: 'text3' }])
  }
  const afterAt = body.length
  body.push(...after)

  const heading = ' needs you '
  const top: Line = [
    MARGIN,
    red('┌'),
    { text: heading, bold: true },
    red(`${'─'.repeat(Math.max(0, w - 2 - heading.length))}┐`),
  ]
  const out: Line[] = [[], clip(top, 2 + w)]
  for (const line of body) {
    const content = clip(line, inner)
    const used = lineWidth(content)
    out.push([MARGIN, red('│ '), ...content, gap(inner - used), red(' │')])
  }
  out.push([MARGIN, red(`└${'─'.repeat(w - 2)}┘`)])
  // The blank row, the top border, then the body; inside the margin and the left border.
  if (at && noteRow !== null) {
    at.row = 2 + afterAt + noteRow
    at.col = 2 + 2 + noteCol
  }
  return out.map((row) => clip(row, cols))
}
