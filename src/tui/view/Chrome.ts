// What stands round the session: the header's figures and flux map, the prompt box on the next ring of the line, the
// row of keys and the status band. Pure rows from the store's state, shared by the line view and the screens that
// take the whole window.

import { costText, tokens } from '../../run.js'
import { tilde } from '../../safety/sandbox.js'
import { fullNow, openGates, planNow, type State } from '../store.js'
import { inert, width } from '../text.js'
import { fluxMap } from './flux.js'
import { clip, gap, type Line, lineWidth, type Span, shortModel } from './Spans.js'
import {
  DOTTED,
  ends,
  framed,
  gridOf,
  LINE,
  PLANNED,
  textWidth,
  type Wall,
  wallOf,
} from './wall.js'

/** The narrowest window that has the header: its words, its figures and the map side by side. */
export const HEADER_COLS = 72

const money = (usd: number) => `$${usd.toFixed(usd >= 1 ? 2 : 3)}`
export const modelOf = (state: State) =>
  inert([shortModel(state.status.model), state.status.effort].filter(Boolean).join(' '))

/** The jobs' strand beside the line, while any runs. */
export const strandOf = (state: State): Span | undefined =>
  state.status.jobs ? { text: '│', tone: 'ok' } : undefined

/** A branch's name as shown. It holds no plain space; another kind could pass off `main · pushed` as said of it. */
export const branchWord = (branch: string) => inert(branch).replace(/\p{Zs}/gu, '_')

/**
 * The header: where and with what, four figures, and the context as a cross-section. With `first`, the mark a
 * screen's line begins with, the version stands over them; in the session the first line of the scrollback has it.
 */
export function headerLines(
  state: State,
  cols: number,
  o: { branch?: string | null | undefined; refused?: number; first?: Span } = {},
): Line[] {
  const g = gridOf(cols)
  const wall = wallOf(state)
  const { status, header } = state
  const full = fullNow(state)
  const { context } = status
  const pct = status.contextPct
  const where = tilde(header.cwd)
  const words: Line[] = [
    ...(o.first
      ? [[{ text: 'stellarator ' }, { text: header.version, tone: 'text3' as const }]]
      : []),
    [{ text: inert(o.branch ? `${where} · ${branchWord(o.branch)}` : where), tone: 'text2' }],
    [{ text: modelOf(state), tone: 'text2' }],
  ]
  const { gates, any } = openGates(state)
  // The fourth figure is what matters most now; what it cost otherwise.
  const last: [string, Span] = state.card
    ? ['knocking', { text: '1', tone: 'halpha' }]
    : full
      ? ['since', { text: sinceOf(status.fullSince), tone: 'halpha' }]
      : planNow(state)
        ? ['writes', { text: 'sealed', tone: 'warn' }]
        : o.refused
          ? ['refused', { text: String(o.refused), tone: 'text2' }]
          : status.jobs
            ? ['jobs', { text: `${status.jobs} running`, tone: 'ok' }]
            : [
                'spent',
                {
                  text: status.costUsd === null ? 'unknown' : costText(status.costUsd),
                  tone: 'text2',
                },
              ]
  const figures: [string, Span][] = [
    [
      'context',
      {
        text: context
          ? context.window
            ? `${tokens(context.used)} / ${tokens(context.window).replace('.0k', 'k').replace('.0M', 'M')}`
            : pct === null
              ? tokens(context.used)
              : `${tokens(context.used)} · ${pct}%`
          : pct === null
            ? 'unknown'
            : pct === 0
              ? 'empty'
              : `${pct}%`,
        tone: 'text2',
      },
    ],
    ['cached', { text: context ? `${Math.round(context.cached * 100)}%` : '–', tone: 'text2' }],
    [
      'wall',
      full
        ? { text: 'down', tone: 'halpha' }
        : wall
          ? {
              text: any
                ? 'any site'
                : gates.length === 1
                  ? '1 gate open'
                  : `${gates.length} gates open`,
              tone: 'text2',
            }
          : { text: NO_WALL[header.sandbox], tone: 'text2' },
    ],
    last,
  ]
  const map = fluxMap({
    fill: context?.window ? context.used / context.window : (pct ?? 0) / 100,
    cached: context?.cached ?? 0,
    wall:
      state.card && wall ? 'held' : full ? 'down' : !wall ? 'none' : wall.sealed ? 'plan' : 'up',
  })
  const w = textWidth(g)
  // The label column ends 13 before the values do, as drawn.
  const value = 13
  const strand = strandOf(state)
  return figures.map(([label, figure], i) => {
    const right: Line = [
      { text: label.padStart(9), tone: 'text3' },
      gap(2),
      figure,
      gap(value - width(figure.text)),
      ...(map[i] ?? []),
    ]
    const mark = i === 0 && o.first ? o.first : LINE
    return framed(ends(words[i] ?? [], right, w), { mark, ...(strand && { strand }), wall }, g)
  })
}

const NO_WALL: Record<State['header']['sandbox'], string> = {
  on: '',
  starting: 'starting',
  off: 'none',
  unavailable: 'none here',
}

/** `08:52`, on this machine's clock. */
function sinceOf(at: number | undefined): string {
  if (at === undefined) return 'the start'
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * The prompt: the next ring on the line and a box beside it, its border red only while a card waits for a key or the
 * wall is down. `rows` are the input's own; where the window is too narrow for a box they stand bare.
 */
export function promptLines(state: State, rows: Line[], cols: number, screen: number): Line[] {
  const g = gridOf(cols)
  const wall = wallOf(state)
  const alarm = state.card !== null || fullNow(state)
  const tone: Span['tone'] = alarm ? 'halpha' : 'line'
  const ring: Span = {
    text: '○',
    tone: alarm ? 'halpha' : planNow(state) ? 'warn' : 'text3',
  }
  const strand = strandOf(state)
  if (!boxed(cols, screen))
    return rows.map((line, i) => framed(line, { mark: i === 0 ? ring : gap(1), wall }, g))
  const from = g.text - 2
  const inner = (g.wall ?? g.end) - from - 4
  const edge = (l: string, r: string): Line => [{ text: `${l}${'─'.repeat(inner + 2)}${r}`, tone }]
  const above = lead(state)
  return [
    framed(edge('╭', '╮'), { mark: above, ...(strand && { strand }), wall, from }, g),
    ...rows.map((line, i) => {
      const text = clip(line, inner)
      return framed(
        [{ text: '│ ', tone }, ...text, gap(inner - lineWidth(text)), { text: ' │', tone }],
        { mark: i === 0 ? ring : gap(1), wall, from },
        g,
      )
    }),
    framed(edge('╰', '╯'), { mark: gap(1), wall, from }, g),
  ]
}

/** Whether the prompt has its box: not in a window too narrow or too short to spare its edges. */
export const boxed = (cols: number, screen: number): boolean =>
  gridOf(cols).text >= 4 && screen >= 14
/** The columns the input's text has, boxed or not, and the first of them. */
export const promptWidth = (cols: number): number => {
  const g = gridOf(cols)
  return Math.max(1, (g.wall ?? g.end) - g.text - (g.text >= 4 ? 2 : 0))
}
export const promptCol = (cols: number): number => gridOf(cols).text

/** The line down to the prompt: whole at rest, dotted while something runs before it, amber when a plan waits. */
export function lead(state: State): Span {
  if (state.card) return gap(1)
  if (planNow(state)) return PLANNED
  return state.busy ? DOTTED : LINE
}

/**
 * Keys in a row: `esc stop   /wall gates`, the key brighter than what it does. Where they do not all fit in `w`, the
 * arrows go first, then those before the last: the last is the way out, or the one that lists every key.
 */
export function keysIn(keys: readonly (readonly [key: string, words: string])[], w: number): Line {
  const parts = keys.map(
    ([key, words]): Line => [
      { text: key, tone: 'text1' },
      { text: ` ${words}`, tone: 'text3' },
    ],
  )
  const lay = () => parts.flatMap((part, i) => (i > 0 ? [gap(3), ...part] : part))
  while (parts.length > 1 && lineWidth(lay()) > w)
    parts.splice(parts[0]?.[0]?.text === '↑↓' ? 0 : -2, 1)
  return clip(lay(), w)
}

/** The keys' row beside the wall. */
export const keysLine = (
  keys: readonly (readonly [key: string, words: string])[],
  state: State,
  cols: number,
): Line => {
  const g = gridOf(cols)
  return framed(keysIn(keys, textWidth(g)), { mark: gap(1), wall: wallOf(state) }, g)
}

/** A line said in the keys' place for a moment (`Press ctrl+c again to leave`). */
export const saidLine = (text: string, state: State, cols: number): Line =>
  framed([{ text, tone: 'text2' }], { mark: gap(1), wall: wallOf(state) }, gridOf(cols))

/** What stands over the prompt for as long as Full access lasts. */
export function wallDownLines(cols: number): Line[] {
  const g = gridOf(cols)
  const from = g.text - 1
  const inner = g.end - from - 4
  const red = (text: string): Span => ({ text, tone: 'halpha' })
  const said: Line[] = [
    ends(
      [{ text: 'the wall is down for this session' }],
      [{ text: '--mode full', tone: 'text3' }],
      inner,
    ),
    [
      {
        text: 'It can reach what this account can reach: ~/.ssh, the network, every folder.',
        tone: 'text2',
      },
    ],
    [{ text: 'Ends when you quit. Not remembered next time.', tone: 'text2' }],
    [{ text: '/wall up' }, { text: '  puts it back now, without restarting', tone: 'text3' }],
  ]
  const row = (line: Line) => framed(line, { wall: { is: 'down' }, from }, g)
  return [
    row([red(`╭${'─'.repeat(inner + 2)}╮`)]),
    ...said.map((line) => {
      const text = clip(line, inner)
      return row([red('│ '), ...text, gap(inner - lineWidth(text)), red(' │')])
    }),
    row([red(`╰${'─'.repeat(inner + 2)}╯`)]),
  ]
}

/** What the band says first: the wall as it is, never up when no sandbox holds the commands. */
function wallWords(state: State, wall: Wall | undefined): Span {
  const { status, header } = state
  if (fullNow(state))
    return {
      text:
        status.turnFull === true && !status.full
          ? '■ WALL DOWN · full access until this turn ends'
          : '■ WALL DOWN · full access this session',
    }
  if (state.card) return { text: '● waiting for you', tone: 'halpha' }
  if (planNow(state))
    return {
      text: wall ? '◇ plan · writes sealed' : '◇ plan · read-only, no sandbox',
      tone: 'warn',
    }
  if (wall) return { text: '● wall up', tone: 'ok' }
  if (header.sandbox === 'starting') return { text: '○ sandbox starting', tone: 'text3' }
  return { text: `▲ no wall · sandbox ${header.sandbox}`, tone: 'text1' }
}

/**
 * The band at the foot of the window: the wall, who answers (ask or auto), the model, the branch and what changed;
 * at the right the cost and what is left. Filled red while the wall is down. Parts go when the window is too narrow,
 * the least needed first; the wall, the mode, plan mode and `remote on` stay.
 */
export function bandLine(
  state: State,
  cols: number,
  o: {
    branch?: string | null | undefined
    /** `pushed`, or `2 to push`: of the branch. */
    pushed?: string | undefined
    context?: boolean
    /** Said in the wall's place while something waits: a port shut, an island. */
    first?: Span
    /** In the model's place: a race's worktrees. */
    model?: string
  } = {},
): Line {
  const { status, header } = state
  const full = fullNow(state)
  const pct = status.contextPct === null ? null : Math.min(100, Math.max(0, status.contextPct))
  const cost =
    status.costUsd === null
      ? status.budgetUsd === null
        ? null
        : `cost unknown of ${money(status.budgetUsd)}`
      : status.budgetUsd === null
        ? costText(status.costUsd)
        : `${money(status.costUsd)} of ${money(status.budgetUsd)}`
  // A plan's meter, its credits beside it when they are its fallback, but never `$0.00 left`.
  const plan = status.balance?.planPct !== undefined ? `plan ${status.balance.planPct}% used` : null
  const left = status.balance?.leftUsd
  const credits = left != null && (plan === null || left > 0) ? `${money(left)} left` : null
  const balance = [plan, credits].filter(Boolean).join(' · ') || null
  const files = status.files
    ? `${status.files} ${status.files === 1 ? 'file' : 'files'} changed`
    : ''
  const branch = o.branch ? branchWord(o.branch) : ''
  /** `drop`: the order parts go in when there is no room, 0 never. */
  type Part = { span: Span; drop: number; end?: true }
  const part = (text: string | null, drop: number, more: Partial<Span> = {}, end?: true) =>
    text ? [{ span: { text, tone: 'text3', ...more } as Span, drop, ...(end && { end }) }] : []
  const partsWith = (pushed?: string): Part[] => [
    { span: (!full && o.first) || wallWords(state, wallOf(state)), drop: 0 },
    // The demo has no modes: it says what it is in their place.
    ...part(header.demo ? 'demo' : full ? null : status.mode, 0),
    ...part(status.plan && (full || state.card) ? 'plan · read-only' : null, 0),
    ...part(status.remote ? 'remote on' : null, 0),
    ...part(o.model ?? modelOf(state), 7),
    ...part([branch, branch && pushed, files].filter(Boolean).join(' · '), 3),
    ...part(o.context && pct !== null ? `context ${Math.round(pct)}%` : null, 4),
    ...part(o.context && pct === null ? 'context unknown' : null, 1),
    ...part(status.jobs ? `${status.jobs} ${status.jobs === 1 ? 'job' : 'jobs'}` : null, 6, {
      tone: 'ok',
    }),
    ...part(cost, 5, {}, true),
    ...part(balance, 2, status.balance?.low ? { tone: 'warn' } : {}, true),
  ]
  const inset = cols >= 40 ? 2 : 0
  const room = cols - inset * 2
  const lay = (of: Part[]) => {
    const words = of.filter((p) => !p.end).map((p) => p.span)
    const last = of.filter((p) => p.end).map((p) => p.span)
    return {
      left: words.flatMap((span, i): Line => (i > 0 ? [gap(3), span] : [span])),
      right: last.flatMap(
        (span, i): Line => (i > 0 ? [{ text: ' · ', tone: 'text3' as const }, span] : [span]),
      ),
    }
  }
  let shown = partsWith(o.pushed)
  const wide = () => {
    const { left, right } = lay(shown)
    return lineWidth(left) + lineWidth(right) + (right.length > 0 ? 3 : 0)
  }
  // What is pushed goes before any part of its own: the branch stays without it.
  if (wide() > room) shown = partsWith()
  while (wide() > room && shown.some((p) => p.drop > 0)) {
    const least = Math.min(...shown.filter((p) => p.drop > 0).map((p) => p.drop))
    shown = shown.filter((p) => p.drop !== least)
  }
  const { left: words, right } = lay(shown)
  const first = clip(words, room - (right.length > 0 ? lineWidth(right) + 1 : 0))
  const line: Line = [
    gap(inset),
    ...first,
    gap(room - lineWidth(first) - lineWidth(right)),
    ...right,
    gap(inset),
  ]
  return line
    .filter((span) => span.text !== '')
    .map((span) =>
      full
        ? { ...span, tone: 'onHalpha' as const, ground: 'alarm' as const }
        : { ...span, ground: 'band' as const },
    )
}

/** The placeholder of an empty box. */
export function placeholderOf(state: State): string {
  const { card } = state
  if (!card) return state.busy ? 'add a note while it works' : ''
  if (card.kind === 'agent') return 'waiting for y or n, or esc'
  if (card.kind === 'confirm')
    return card.choices ? `waiting for ${card.choices.join(', ')} or tab` : 'waiting for y or n'
  const keys = card.options.map((o) => ({ once: 'y', always: 'a', no: 'n' })[o])
  if (card.options.includes('no')) keys.push('tab')
  return `waiting for ${keys.slice(0, -1).join(', ')} or ${keys.at(-1)}`
}
