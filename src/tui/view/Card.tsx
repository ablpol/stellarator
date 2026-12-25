// The permission card: the step it holds, drawn to the wall and stopped there at a shut gate, then the box with what
// is asked and its keys. Everything that waits is H-alpha red, always with words that say so (the design's first law).

import type { AskAnswer } from '../../safety/ask.js'
import { gateOf } from '../../safety/containment.js'
import { KIND_LABEL } from '../plain.js'
import { type CardRequest, cardRows, type State } from '../store.js'
import { graphemes, hardWrap, inert, truncate, width, wrap } from '../text.js'
import { clip, gap, type Line, lineWidth, plural, type Span } from './Spans.js'
import { stepLine } from './Transcript.js'
import { ends, framed, gridOf, textWidth, type Wall } from './wall.js'

const TITLE_ROWS = 3
const SOURCE_ROWS = 2
export const WORDS: Record<AskAnswer, [key: string, words: string]> = {
  once: ['y', 'once'],
  always: ['a', 'always for this project'],
  no: ['n', 'no'],
}
/** A hosted agent's card: approved or denied in Polytrope, with no note (its route takes none). */
export const AGENT_WORDS: Record<AskAnswer, [key: string, words: string]> = {
  ...WORDS,
  once: ['y', 'approve'],
  no: ['n', 'deny'],
}

/** What has not happened while a card waits, beside how long it has. */
export const NOT_YET: Record<CardRequest['kind'], string> = {
  network_host: 'nothing sent',
  unsandboxed: 'not run',
  person_files: 'not run',
  write_outside: 'not written',
  read_secret: 'not read',
  mcp_server: 'not started',
  git_repo: '',
  agent: 'not sent',
  confirm: '',
}
/** Where a card's step would go, for the end of its row; none for a card about the project itself. */
export function placeOf(request: CardRequest): string | undefined {
  if (request.kind === 'network_host') return inert(gateOf(request.target ?? ''))
  if (request.kind === 'unsandboxed') return 'outside the sandbox'
  if (request.kind === 'write_outside') return 'outside the project'
  if (request.kind === 'read_secret' && request.secret === 'outside') return 'outside the project'
  return undefined
}

/** `0:12`, `4:05`, `1:02:09`. */
export const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}:${two(s % 60)}` : `${Math.floor(m / 60)}:${two(m % 60)}:${two(s % 60)}`
}

/** What a card is drawn with besides the request. */
export interface CardScene {
  /** The step it holds. */
  running?: State['running']
  /** How long it has waited, ms. */
  held?: number
  /** The hosts already open in this project. */
  gates?: readonly string[]
  wall?: Wall | undefined
}

/** The note being written on a card, already masked, with the cursor's place in it. */
export interface CardNote {
  text: string
  cursor: number
}

/**
 * The card as rows: the step it holds, then a border in halpha around the need, its target, what the answer depends on
 * (`details`, each on rows of its own, never cut into the title), the command, the sources and the
 * keys, within `rows` of screen. Rows too many for it, the title's too, are cut with a line saying so:
 * ctrl+o prints the whole card above, since a person must be able to read all of what they allow. With a `note` (tab), the
 * keys give way to the `instead ›` field; `at` is then set to where its cursor is in the rows.
 */
export function cardLines(
  request: CardRequest,
  cols: number,
  screen = 40,
  note: CardNote | null = null,
  at?: { row: number; col: number },
  scene: CardScene = {},
): Line[] {
  const g = gridOf(cols)
  const { wall } = scene
  // The box stands a column out of the text on the left, where there is room for the line beside it.
  const left = g.text > 2 ? g.text - 1 : g.text
  const w = Math.max(6, g.end - left)
  const inner = w - 4
  const red = (text: string): Span => ({ text, tone: 'halpha' })
  const KNOT = red('●')
  const place = placeOf(request)
  const step: Line[] = []
  if (scene.running) {
    const { name, summary } = scene.running
    const line = stepLine({
      name,
      summary,
      tone: 'halpha',
      live: true,
      right: [],
      ...(place && { to: { spans: [red(place)], tone: 'halpha' as const } }),
      w: textWidth(g),
    })
    step.push(framed(line, { mark: KNOT, wall, port: place && wall ? 'held' : 'wall' }, g))
    step.push(framed([], { mark: red('│'), wall }, g))
  }
  // Under the box, only where a new gate is asked for: what is open already.
  const open = scene.gates ?? []
  const foot: Line[] =
    request.kind === 'network_host' && open.length > 0
      ? [
          framed(
            [
              { text: 'open gates  ', tone: 'text3' },
              { text: open.map((o) => inert(gateOf(o))).join(' · '), tone: 'text2' },
            ],
            { mark: gap(1), wall },
            g,
          ),
        ]
      : []
  const rows = screen - Math.max(0, step.length - 1) - foot.length
  const body: Line[] = []

  const label = KIND_LABEL[request.kind]
  const title = inert(request.title).replace(/\n/g, ' ')
  const labelCol = label.length + 2
  const wide = inner >= 30
  const titleRows = wrap(title, wide ? inner - labelCol : inner)

  const more = (n: number) => `… ${plural(n, 'more line')} · ctrl+o prints it all`
  const after: Line[] = []
  if (request.sources.length > 0) {
    // What the session read before it asked, in SOURCE_ROWS rows: the last says so when some are cut.
    const all = wrap(`after reading: ${request.sources.map((s) => inert(s)).join(', ')}`, inner)
    const kept = all.length > SOURCE_ROWS ? all.slice(0, SOURCE_ROWS - 1) : all
    for (const row of kept) after.push([{ text: row, tone: 'text2' }])
    if (kept !== all) after.push([{ text: more(all.length - kept.length), tone: 'text3' }])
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
      { text: ` ${key} `, bold: true, ground: 'chosen' },
      { text: words ? ` ${words}` : '', tone: 'text2' },
    ],
  )
  // The keys on one row when they fit, close together where they do not quite.
  const joined = (space: number): Line =>
    answers.flatMap((answer, i) => (i > 0 ? [gap(space), ...answer] : answer))
  const together = lineWidth(joined(3)) <= inner ? joined(3) : joined(1)
  let noteRow: number | null = null
  let noteCol = 0
  if (note) {
    // One row: the end near the cursor shown when the note is longer than the card is wide.
    const lead = 'instead › '
    const room = Math.max(4, inner - lead.length - 1)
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
    noteCol = lead.length + width(before)
    after.push([{ text: lead, bold: true }, { text: before + rest }])
    after.push([
      {
        text: `enter ${request.kind === 'confirm' ? 'sends this' : 'refuses and says this'} · esc goes back`,
        tone: 'text3',
      },
    ])
  } else if (lineWidth(together) <= inner) after.push(together)
  else
    for (const [key, words] of keyed)
      wrap(words, Math.max(1, inner - key.length - 3)).forEach((text, i) => {
        after.push([
          i === 0 ? { text: ` ${key} `, bold: true, ground: 'chosen' } : gap(key.length + 2),
          { text: ` ${text}`, tone: 'text2' },
        ])
      })

  // The details wrap at spaces; the target (a path) and the command break by width alone, as code does.
  const under = cardRows(request)
  const lines = under.flatMap((row, i): Line[] => {
    const command = !!request.command && i === under.length - 1
    const hard = command || (!!request.target && i === 0)
    return inert(row)
      .split('\n')
      .flatMap((line) => (hard ? hardWrap(line, command ? inner - 2 : inner) : wrap(line, inner)))
      .map((text, at): Line => {
        if (!command) return [{ text, tone: 'text2' }]
        return [at === 0 ? { text: '$ ', tone: 'text3' } : gap(2), { text }]
      })
  })

  // The title whole, since it says what the answer depends on (the person's files a command gets, a host on this
  // machine): cut only where the screen is too short for it and two of the rows under it, with a line saying so.
  // Besides it: the blank row, the two borders, the heading, and a row to spare.
  const titleRoom = Math.max(TITLE_ROWS, rows - 5 - after.length - Math.min(lines.length, 2))
  const titled = titleRows.length > titleRoom ? titleRows.slice(0, titleRoom - 1) : titleRows
  const waited = [
    scene.held === undefined ? '' : `held ${clock(scene.held)}`,
    NOT_YET[request.kind],
  ]
    .filter(Boolean)
    .join(' · ')
  body.push(
    ends(
      [{ text: 'needs you', bold: true }],
      lineWidth([{ text: waited }]) + 12 <= inner ? [{ text: waited, tone: 'text3' }] : [],
      inner,
    ),
  )
  if (!wide) body.push([red(label)])
  titled.forEach((text, i) => {
    body.push(
      !wide
        ? [{ text }]
        : i === 0
          ? [red(label.padEnd(labelCol)), { text }]
          : [gap(labelCol), { text }],
    )
  })
  if (titled !== titleRows) {
    // Under the title, or from the border where it would not fit there: it says how to read the rest.
    const cut = more(titleRows.length - titled.length)
    body.push([
      gap(Math.min(wide ? labelCol : 0, Math.max(0, inner - width(cut)))),
      { text: cut, tone: 'text3' },
    ])
  }
  // Air around what is asked for, where the screen has the rows for it.
  const airy = rows - 4 - body.length - after.length - lines.length >= 2
  if (lines.length > 0) {
    if (airy) body.push([])
    // The blank row, the two borders, the rest of the card and the line saying what is cut.
    const room = Math.max(2, rows - 4 - body.length - after.length)
    body.push(...(lines.length > room ? lines.slice(0, room) : lines))
    if (lines.length > room) body.push([{ text: more(lines.length - room), tone: 'text3' }])
  }
  if (airy) body.push([])
  const afterAt = body.length
  body.push(...after)

  // The line runs red into the box from the step it holds, or into its first row where there is none.
  const none = gap(1)
  const side = (line: Line, mark: Span): Line => framed(line, { mark, wall, from: left }, g)
  const out: Line[] = [
    ...(step.length > 0 ? step : [framed([], { wall }, g)]),
    side([red(`╭${'─'.repeat(w - 2)}╮`)], step.length > 0 ? none : KNOT),
  ]
  for (const line of body) {
    const content = clip(line, inner)
    out.push(side([red('│ '), ...content, gap(inner - lineWidth(content)), red(' │')], none))
  }
  out.push(side([red(`╰${'─'.repeat(w - 2)}╯`)], none))
  // The rows above the box, the top border, then the body; inside the left border.
  if (at && noteRow !== null) {
    at.row = Math.max(1, step.length) + 1 + afterAt + noteRow
    at.col = left + 2 + noteCol
  }
  return [...out, ...foot].map((row) => clip(row, cols))
}
