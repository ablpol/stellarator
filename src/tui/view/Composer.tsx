// The input and what opens over it (the palette, the @ finder, a picker), the header above it and the keys and the
// status band below; or, in the alternate screen, a list that takes the whole window.
// It owns the keys: each one goes through `decide` (keys.ts) and the action is carried out here.
// The input's text lives in a ref, not React state, because Ink can deliver several keys in one
// chunk ("hello" then Enter) before React renders again: each must see the one before.

import { readFile, stat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { useApp, useCursor, useInput, usePaste } from 'ink'
import { useEffect, useMemo, useReducer, useRef } from 'react'
import { clipboardImage } from '../clipboard.js'
import { COMMANDS } from '../commands.js'
import { type Edited, type Editor, edit, position } from '../editor.js'
import { editDraft, openAt, stopHere } from '../external.js'
import { projectFiles } from '../files.js'
import { fuzzy, type Match } from '../fuzzy.js'
import { branchOf, type Pushed, pushKey } from '../git.js'
import { placeOfLap, tooSmall } from '../section.js'
import {
  AGENT_PREFIX,
  type CardRequest,
  cardAside,
  fullNow,
  IMAGE_TYPES,
  openGates,
  type Picker,
  type Picture,
  type State,
  type Store,
  steerable,
} from '../store.js'
import { hardWrap, inert, width } from '../text.js'
import type { Theme } from '../theme.js'
import {
  bandLine,
  boxed,
  HEADER_COLS,
  headerLines,
  keysLine,
  lead,
  placeholderOf,
  promptCol,
  promptLines,
  promptWidth,
  saidLine,
  strandOf,
  wallDownLines,
} from './Chrome.js'
import { type Action, decide, type KeyPress, keysOf, type SectionKeys, typed } from './keys.js'
import { Live, type LiveParts, liveParts, spinnerLines } from './Live.js'
import { fileLines, historyLines, keysLines, paletteLines, pickerLines } from './Picker.js'
import { screenLines, upward } from './Screen.js'
import { sectionDrawing, sectionInput, sectionScreen, sectionSize } from './SectionView.js'
import { clip, type Frame, type Line, lineWidth, Rows } from './Spans.js'
import { framed, gridOf, textWidth, wallOf } from './wall.js'

const INPUT_ROWS = 8
const PASTE_LINES = 10
const PASTE_CHARS = 2000
const IMAGE_BYTES = 5 * 1024 * 1024
const HINT_MS = 2000
/** How often the running step's last lines are read: often enough to follow, never per byte. */
const TAIL_MS = 500
/** Edits ctrl+_ can take back. */
const UNDO_LIMIT = 100

/**
 * A picker's rows for a filter: those whose label matches it loosely, best first; then, in their
 * order, those with a `search` text (a session's prompts) holding it, each word as typed.
 */
function pickerMatches(filter: string, rows: Picker['rows']): Match<Picker['rows'][number]>[] {
  const byLabel = fuzzy(filter, rows, (r) => r.label)
  const query = filter.toLowerCase()
  if (!query) return byLabel
  const hit = new Set(byLabel.map((m) => m.item))
  const more = rows.filter(
    (r) => !hit.has(r) && r.search?.some((text) => text.toLowerCase().includes(query)),
  )
  return [...byLabel, ...more.map((item) => ({ item, positions: [] }))]
}

/** The input as rows of its box, wrapped by width, at most INPUT_ROWS around the cursor. */
export function inputLines(e: Editor, cols: number): { lines: Line[]; row: number; col: number } {
  // A column is left for the cursor at a full row's end.
  const inW = Math.max(1, cols - 1)
  const rows: string[] = []
  let row = 0
  let col = 0
  let at = 0
  for (const line of e.text.split('\n')) {
    const wrapped = hardWrap(inert(line), inW)
    if (e.cursor >= at && e.cursor <= at + line.length) {
      const before = hardWrap(inert(line.slice(0, e.cursor - at)), inW)
      row = rows.length + before.length - 1
      col = width(before.at(-1) ?? '')
      // At the very edge with more of the line to come, the cursor sits at the next row's start.
      if (col >= inW && e.cursor - at < line.length) {
        row++
        col = 0
      }
    }
    rows.push(...wrapped)
    at += line.length + 1
  }
  const start =
    rows.length > INPUT_ROWS
      ? Math.min(Math.max(0, row - INPUT_ROWS + 1), rows.length - INPUT_ROWS)
      : 0
  const lines: Line[] = []
  if (start > 0)
    lines.push([{ text: `… ${start} ${start === 1 ? 'line' : 'lines'} above`, tone: 'text3' }])
  for (const text of rows.slice(start, start + INPUT_ROWS)) lines.push([{ text }])
  const below = rows.length - start - INPUT_ROWS
  if (below > 0)
    lines.push([{ text: `… ${below} ${below === 1 ? 'line' : 'lines'} below`, tone: 'text3' }])
  return { lines, row: row - start + (start > 0 ? 1 : 0), col }
}

const BRANCH_MS = 2000
/** The window heights from which the header stands in the session: with a card, only where both fit. */
const HEADER_FROM = 28
const HEADER_FROM_CARD = 38
const WALL_DOWN_FROM = 34
/** A plan has been on screen this long before enter approves it: the enter meant for the turn does not. */
const PLAN_WAIT_MS = 400

/** Whether the Section takes the window now: it is open, there is room, and no list of the line view's is over it. */
export const sectionOn = (state: State, cols: number, rows: number): boolean =>
  !!state.section?.shown &&
  tooSmall(cols, rows) === null &&
  (!state.picker || !!state.picker.screen || state.card !== null)

/** What the Section's keys depend on (keys.ts). */
function sectionKeysOf(state: State): SectionKeys | undefined {
  const { section: s, race } = state
  if (!s) return undefined
  const laps = race ? (race.lines[race.picked - 1]?.laps ?? []) : s.laps
  return {
    laps: laps.length > 0,
    chosen: (race ? race.at : s.at) !== null,
    unfolded: s.unfolded && !race,
    sectors: s.sectors.length > 0,
    aimed: s.aim !== null,
    open: s.rest !== null && s.open.length > 0,
    race: race && { diff: race.diff !== null, lines: race.lines.length },
  }
}

/** The newest thing said since the last key, for a view that does not print it: its first line. */
function newest(state: State, from: number): Line | null {
  const item = state.items
    .slice(from)
    .findLast((i) => i.kind === 'notice' || i.kind === 'text' || i.kind === 'aside')
  if (item?.kind === 'notice')
    return [
      ...(item.tone === 'needsYou' ? [{ text: '● ', tone: 'halpha' as const }] : []),
      { text: inert(item.text).replace(/\n/g, ' '), tone: 'text2' },
    ]
  const text = item?.kind === 'text' ? item.markdown : item?.kind === 'aside' ? item.text : ''
  const first = inert(text).trim().split('\n')[0]
  return first
    ? [
        { text: 'ctrl+s reads it whole  ', tone: 'text3' },
        { text: first, tone: 'text2' },
      ]
    : null
}

/** The keys under the prompt: what can be done now. */
export function keysNow(state: State, note: boolean, empty: boolean): [string, string][] {
  const { card, status } = state
  if (card) {
    if (note)
      return [
        ['enter', 'refuses with it'],
        ['esc', 'back to the card'],
      ]
    if (card.kind === 'agent')
      return [
        ['esc', 'stops following'],
        ['ctrl+o', 'shows it all'],
      ]
    return [
      ['esc', 'answers no'],
      ['ctrl+o', card.rule ? 'the rule that held it' : 'shows it all'],
      ['ctrl+c', 'interrupts'],
      ...(state.header.sandbox === 'on' ? ([['ctrl+w', 'every gate']] as [string, string][]) : []),
    ]
  }
  if (state.busy)
    return [
      ...(state.queue.some(steerable) ? ([['enter', 'again steers']] as [string, string][]) : []),
      ['esc', 'interrupts'],
      // It counts from the next turn: this one keeps what it began with.
      ...(status.full && fullNow(state)
        ? ([['/wall up', 'the wall back after this turn']] as [string, string][])
        : []),
      ['/btw', 'asks aside'],
      ['/wall', 'gates'],
      ...(state.checks.length > 0 ? ([['ctrl+s', 'section']] as [string, string][]) : []),
      ['?', 'keys'],
    ]
  if (state.planAt !== null && empty)
    return [
      ['enter', 'approve and run'],
      ['ctrl+g', 'edit the plan'],
      ['/plan', 'leave plan mode'],
    ]
  return [
    ['/', 'commands'],
    ...(fullNow(state) ? ([['/wall up', 'put the wall back']] as [string, string][]) : []),
    ['esc esc', 'rewind'],
    ...(state.header.demo
      ? []
      : ([['shift+tab', status.full || status.mode === 'auto' ? 'ask' : 'auto']] as [
          string,
          string,
        ][])),
    ['/plan', status.plan ? 'leave plan mode' : 'plan'],
    ['/wall', 'gates'],
    ...(state.checks.length > 0 ? ([['ctrl+s', 'section']] as [string, string][]) : []),
    ['?', 'keys'],
  ]
}

/** The plan waiting to be approved, as it was written. */
const planText = (state: State): string => {
  const from = state.items.findLastIndex((item) => item.kind === 'user')
  return state.items
    .slice(from + 1)
    .flatMap((item) => (item.kind === 'text' ? [item.markdown] : []))
    .join('\n\n')
}

/** The `@` word under the cursor: where it starts and ends, and what follows the @. */
function atToken(e: Editor): { start: number; end: number; query: string } | null {
  const before = /(?:^|\s)@([^\s@]*)$/.exec(e.text.slice(0, e.cursor))
  if (!before) return null
  const after = /^[^\s]*/.exec(e.text.slice(e.cursor))?.[0] ?? ''
  const start = e.cursor - (before[1]?.length ?? 0) - 1
  return { start, end: e.cursor + after.length, query: (before[1] ?? '') + after }
}

/** A pasted or dropped path to a picture: quotes, `file://` and backslash escapes taken off. */
function imagePath(text: string, cwd: string): string | null {
  let path = text.trim()
  if (path.includes('\n')) return null
  path = path
    .replace(/^(['"])(.*)\1$/, '$2')
    .replace(/^file:\/\//, '')
    .replace(/\\(.)/g, '$1')
  if (!IMAGE_TYPES[extname(path).toLowerCase()]) return null
  return resolve(cwd, path.replace(/^~(?=\/)/, process.env.HOME ?? '~'))
}

interface Composing {
  editor: Editor
  /** The overlay row chosen. */
  chosen: number
  /** `?` opened the list of keys; any other key closes it. */
  keys: boolean
  /** The text at which the person closed the palette or the finder with esc. */
  dismissed: string | null
  /** The picker's filter, typed after /. */
  filter: string
  hint: string | null
  lastEscape: number
  lastCtrlC: number
  lastInterrupt: number
  /** The card last seen showing, its showing's number (`State.cardSeq`), and when it was first seen. */
  card: CardRequest | null
  cardSeq: number
  /** When it first showed: how long it is held, `/wall` over it or not. */
  cardFrom: number
  cardSince: number
  /** It is back from behind `/wall` (`cardAside`), not new. */
  cardBack: boolean
  /**
   * What the person writes on the card after tab: what to do instead. In memory only; it moves to
   * the next card, or into the input, when its card is withdrawn.
   */
  note: Editor | null
  /** ctrl+r: what was sent before, newest first and once each, searched by the input; null when closed. */
  searching: string[] | null
  /** The search's last answer, so a render does not search again for the same input. */
  searched?: { query: string; list: string[]; matches: Match<string>[] }
  /** Where Up and Down are in the history; null while editing a new message. */
  historyAt: number | null
  /** The text being written before Up was first pressed. */
  saved: string
  /** Long pastes, by the stand-in shown for each. */
  pastes: Map<string, string>
  /** Pictures, by the stand-in shown for each. */
  images: Map<string, Picture>
  /**
   * The input before each edit, newest last, for ctrl+_; a run of typed characters is one entry.
   * This, the kill buffer and the cleared draft live in memory only: they may hold a key.
   */
  undo: Editor[]
  /** The last edit was one typed character, so the next one joins its undo entry. */
  typing: boolean
  /** What the last kill key, ctrl+w or deleted stand-in took, for ctrl+y. */
  killed: string
  /** The draft esc or ctrl+c last cleared, which up on an empty input brings back. */
  cleared: Editor | null
  files: string[] | null
  /** The hosted agents the @ finder lists above the files, at the start of the input; by how @ names each. */
  agents?: string[] | null
  /** How many items there were at the last key: what came after is news in the Section. */
  seen: number
  /** The running step's last lines as last read, and the step they belong to. */
  tail?: { running: State['running']; lines: string[] }
  /** The git branch for the status line, checked every few seconds; undefined until first read. */
  branch?: string | null
  /** Whether that branch is pushed, for the key (`pushKey`) it was asked with; `asking`, git is running. */
  pushed?: { is: Pushed | null; key: string | null; asking?: true }
  /** The finder's last search: the files it matched, in list order, and the best 50. */
  found?: {
    query: string
    files: string[]
    pool: string[]
    matches: ReturnType<typeof fuzzy<string>>
  }
}

type StandIns = Pick<Composing, 'pastes' | 'images'>

/** A stand-in not already in use: `[pasted 30 lines]`, then `[pasted 30 lines #2]`. */
function standIn(s: StandIns, base: string): string {
  let n = 1
  let stand = `[${base}]`
  while (s.pastes.has(stand) || s.images.has(stand)) stand = `[${base} #${++n}]`
  return stand
}

const imageStand = (s: StandIns, picture: Picture) =>
  standIn(s, `image ${s.images.size + 1}: ${basename(picture.path)}`)

/**
 * A handed-back draft with its pictures registered again, so sending it again sends them too. Each
 * takes the first place of its stand-in that an earlier picture has not: two queued messages may
 * both say `[image 1: a.png]`. One whose stand-in the input already uses is renamed, and one whose
 * stand-in is gone from the text gets a new one at the end, so no picture is sent unseen.
 */
export function placeImages(s: StandIns, draft: string, images: Picture[]): string {
  const places: { at: number; was: string; stand: string }[] = []
  const unplaced: string[] = []
  for (const { stand: was, ...picture } of images) {
    let at = was ? draft.indexOf(was) : -1
    while (was && at >= 0 && places.some((p) => p.at === at)) at = draft.indexOf(was, at + 1)
    const stand = was && !s.images.has(was) && !s.pastes.has(was) ? was : imageStand(s, picture)
    s.images.set(stand, picture)
    if (was && at >= 0) places.push({ at, was, stand })
    else unplaced.push(stand)
  }
  // From the end back, so each place found in the original text is still where it was.
  let text = draft
  for (const p of places.sort((a, b) => b.at - a.at)) {
    text = text.slice(0, p.at) + p.stand + text.slice(p.at + p.was.length)
  }
  return [text, ...unplaced].filter(Boolean).join(' ')
}

/** What is open over the input and its rows, from the input as it is now. */
export function listsOf(s: Composing, state: State) {
  const { text } = s.editor
  const token = state.picker ? null : atToken(s.editor)
  const palette =
    !state.picker && text.startsWith('/') && !/\s/.test(text) && text !== s.dismissed
      ? // A bare / lists the commands in their own order; letters after it rank them.
        fuzzy(text === '/' ? '' : text, COMMANDS, (c) => c.name)
      : []
  let found: ReturnType<typeof fuzzy<string>> = []
  if (token && text !== s.dismissed && s.files) {
    // The finder asks on every render; the same query over the same list is answered once, and a
    // query one letter longer searches only what the shorter one matched, so typing a path in a
    // big project stays quick. A match of the longer query always matches the shorter.
    if (s.found?.query !== token.query || s.found.files !== s.files) {
      const narrower = s.found?.files === s.files && token.query.startsWith(s.found.query)
      const pool = narrower && s.found ? s.found.pool : s.files
      const all = fuzzy(token.query, pool)
      const hit = new Set(all.map((m) => m.item))
      s.found = {
        query: token.query,
        files: s.files,
        pool: pool.filter((file) => hit.has(file)),
        matches: all.slice(0, 50),
      }
    }
    found = s.found.matches
  }
  // An @ that starts the input may name a hosted agent: those that match come first. One named as
  // a file here is offered as @agent:name, which names only the agent.
  let agentRows = 0
  if (token && token.start === 0 && text !== s.dismissed && s.agents?.length) {
    const files = new Set(s.files ?? [])
    const agents = fuzzy(token.query, s.agents).map((m) =>
      files.has(m.item)
        ? {
            ...m,
            item: AGENT_PREFIX + m.item,
            positions: m.positions.map((at) => at + AGENT_PREFIX.length),
          }
        : m,
    )
    agentRows = agents.length
    found = [...agents, ...found].slice(0, 50)
  }
  const matched =
    state.picker && !state.picker.input ? pickerMatches(s.filter, state.picker.rows) : []
  // The rewind reads down the line, oldest first; its first row in the store's order is still the one it opens on.
  const down = upward(state.picker)
  const picked = down ? [...matched].reverse() : matched
  const list = state.picker ? null : s.searching
  if (list && (s.searched?.query !== text || s.searched.list !== list)) {
    // Matches stay newest first: the best-scored old prompt is not what ctrl+r is for.
    const at = fuzzy(
      text,
      list.map((_, i) => i),
      (i) => list[i] ?? '',
    )
    s.searched = {
      query: text,
      list,
      matches: at
        .sort((a, b) => a.item - b.item)
        .slice(0, 50)
        .map((m) => ({ item: list[m.item] ?? '', positions: m.positions })),
    }
  }
  const searched = list ? (s.searched?.matches ?? []) : []
  // A card takes every key, so nothing is open over the input while it shows.
  const open = state.card
    ? null
    : state.picker
      ? 'picker'
      : list
        ? 'history'
        : s.keys && !text
          ? 'keys'
          : palette.length
            ? 'palette'
            : found.length
              ? 'files'
              : null
  const count =
    open === 'picker'
      ? picked.length
      : open === 'palette'
        ? palette.length
        : open === 'history'
          ? searched.length
          : found.length
  const row = Math.min(s.chosen, Math.max(0, count - 1))
  const chosen = open === 'picker' && down ? Math.max(0, count - 1 - row) : row
  return { open, palette, found, agentRows, picked, searched, count, chosen, token } as const
}

export function Composer(p: {
  store: Store
  state: State
  theme: Theme
  cols: number
  /** The terminal's height: the live region above is fitted to what the composer leaves of it. */
  rows: number
  onRedraw?: () => void
  frame?: Frame
  /** The alternate screen is on: a list that takes the window is drawn there, and only there. */
  alt: boolean
  /** Turns it off and on around a program that takes the terminal; given only while it is on. */
  onAlt?: (on: boolean) => void
}) {
  const { store, theme, cols } = p
  const state = cardAside(p.state)
  const [, render] = useReducer((n: number) => n + 1, 0)
  const ref = useRef<Composing>({
    editor: { text: '', cursor: 0 },
    chosen: 0,
    keys: false,
    dismissed: null,
    filter: '',
    hint: null,
    lastEscape: 0,
    lastCtrlC: 0,
    lastInterrupt: 0,
    card: null,
    cardSeq: -1,
    cardFrom: 0,
    cardSince: 0,
    cardBack: false,
    note: null,
    searching: null,
    historyAt: null,
    saved: '',
    pastes: new Map(),
    images: new Map(),
    undo: [],
    typing: false,
    killed: '',
    cleared: null,
    files: null,
    seen: state.items.length,
  })
  const s = ref.current
  if (s.branch === undefined) s.branch = branchOf(state.header.cwd)
  // Never beside another branch than the one it was asked of.
  const pushed = s.pushed?.is?.branch === s.branch ? s.pushed?.is?.words : undefined
  /** Notes when a card appeared: drawn, or met by a key that came before the drawing. */
  const seeCard = (card: CardRequest | null, seq: number, now: number) => {
    if (card === s.card) return
    s.card = card
    s.cardBack = card !== null && seq === s.cardSeq
    if (!s.cardBack && card) s.cardFrom = now
    if (card) s.cardSeq = seq
    s.cardSince = now
    // The note is the person's own words, so a card withdrawn while it is open does not take it:
    // it stays open on the card that follows, or goes into the input when none does.
    if (s.note && !card) {
      const note = s.note.text
      const joined = s.editor.text && note ? `${s.editor.text}\n\n${note}` : s.editor.text || note
      s.editor = { text: joined, cursor: joined.length }
      s.note = null
    }
  }
  seeCard(state.card, state.cardSeq, Date.now())
  const { text } = s.editor

  // What a rewind or an interrupt hands back goes into the input once, its pictures with it.
  useEffect(() => {
    if (state.draft === null && state.draftImages.length === 0) return
    const images = store.get().draftImages
    const draft = placeImages(s, store.takeDraft() ?? '', images)
    const joined = s.editor.text ? `${draft}\n\n${s.editor.text}` : draft
    s.editor = { text: joined, cursor: joined.length }
    render()
  }, [state.draft, state.draftImages, store, s])

  // A new picker starts at its first row with no filter; the models, at the one in use.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the picker changes
  useEffect(() => {
    const { picker } = state
    s.chosen =
      picker?.screen === 'model'
        ? Math.max(
            0,
            picker.rows.findIndex((r) => r.cells?.live !== undefined),
          )
        : 0
    s.filter = ''
    render()
  }, [state.picker, s])

  useEffect(() => {
    if (!s.hint) return
    const timer = setTimeout(() => {
      s.hint = null
      render()
    }, HINT_MS)
    return () => clearTimeout(timer)
  }, [s.hint, s])

  // A checkout, a commit or a push in another terminal shows within BRANCH_MS; a few stats are all a check costs.
  const { cwd } = state.header
  useEffect(() => {
    const askPushed = async () => {
      const { branch } = s
      const was = s.pushed?.is ?? null
      const key = pushKey(cwd, branch ?? null, was?.branch === branch ? was?.upstream : undefined)
      if (s.pushed?.asking || key === (s.pushed?.key ?? null)) return
      s.pushed = { is: was, key, asking: true }
      const is = key && branch ? await store.pushed(branch).catch(() => null) : null
      s.pushed = { is, key }
      if (is?.words !== was?.words || is?.branch !== was?.branch) render()
    }
    void askPushed()
    const timer = setInterval(() => {
      const branch = branchOf(cwd)
      if (branch !== s.branch) {
        s.branch = branch
        render()
      }
      void askPushed()
    }, BRANCH_MS)
    return () => clearInterval(timer)
  }, [cwd, s, store])

  // How long a card has waited, a second at a time.
  const waits = state.card !== null
  useEffect(() => {
    if (!waits) return
    const timer = setInterval(render, 1000)
    return () => clearInterval(timer)
  }, [waits])

  // The Section counts the seconds of what runs, one at a time, and is still while nothing does.
  const inSection = sectionOn(state, cols, p.rows)
  const ticks = inSection && (state.busy || !!state.race?.lines.some((l) => l.is === 'running'))
  useEffect(() => {
    if (!ticks) return
    const timer = setInterval(render, 1000)
    return () => clearInterval(timer)
  }, [ticks])

  // While a step or a !command runs, its last lines are read every TAIL_MS and drawn only when they
  // changed, so a command that prints fast costs one frame a half second.
  useEffect(() => {
    const running = state.running
    if (!running) return
    const timer = setInterval(() => {
      const lines = store.tail()
      const was = s.tail?.running === running ? s.tail.lines : []
      s.tail = { running, lines }
      if (lines.join('\n') !== was.join('\n')) render()
    }, TAIL_MS)
    return () => clearInterval(timer)
  }, [state.running, store, s])

  const token = state.picker ? null : atToken(s.editor)
  const tokenOn = token !== null && text !== s.dismissed
  useEffect(() => {
    if (!tokenOn) {
      // Asked again next time, so a file made meanwhile is found (files.ts keeps it 5 s).
      s.files = null
      s.agents = null
      return
    }
    if (s.agents === null || s.agents === undefined) {
      s.agents = []
      // By the name when it is one word, else by the id: what `@` sends to.
      void store.agents().then((agents) => {
        if (s.agents?.length !== 0) return
        s.agents = agents.map((a) => (/^\S+$/.test(a.name) ? a.name : a.id))
        if (s.agents.length) render()
      })
    }
    if (s.files) return
    // A list that arrives once the @ is closed is dropped: kept, it would stand for the next @.
    let live = true
    projectFiles(state.header.cwd, state.header.shell, state.header.home).then(
      (files) => {
        if (!live) return
        s.files = files
        render()
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [tokenOn, state.header.cwd, state.header.shell, state.header.home, s, store])

  const { open, palette, found, agentRows, picked, searched, chosen } = listsOf(s, state)
  // A picker that previews as the cursor moves is told which row it is on.
  const on = open === 'picker' ? picked[chosen]?.item.id : undefined
  useEffect(() => {
    if (on !== undefined) store.move(on)
  }, [on, store])
  const g = gridOf(cols)
  const wall = wallOf(state)
  // A list that takes the window, once the alternate screen is there for it; until then nothing of it shows.
  const screen = open === 'picker' && state.picker?.screen ? state.picker : null
  const input = inputLines(s.editor, inSection ? sectionInput(cols) : promptWidth(cols))
  const w = textWidth(g)
  const listed: Line[] =
    open === 'picker' && state.picker && !screen
      ? pickerLines(state.picker, picked, chosen, s.filter, w)
      : open === 'keys'
        ? // Room left for the input, the rows under it and a row of the live region above.
          keysLines(w, Math.max(3, p.rows - input.lines.length - 7))
        : open === 'palette'
          ? paletteLines(palette, chosen, w)
          : open === 'files'
            ? fileLines(found, chosen, w, agentRows)
            : open === 'history'
              ? historyLines(searched, chosen, w)
              : []
  const strand = strandOf(state)
  const between = () => framed([], { mark: lead(state), ...(strand && { strand }), wall }, g)
  const box = boxed(cols, p.rows)
  const wide =
    cols >= HEADER_COLS &&
    p.rows >= (state.card ? HEADER_FROM_CARD : HEADER_FROM) &&
    listed.length === 0
  const header = useMemo(
    () => (wide ? headerLines(state, cols, { branch: s.branch }) : []),
    [wide, state, cols, s.branch],
  )
  const empty = !s.editor.text
  // Open in a window too small for it, the Section says so in the keys' place, and is there once it fits.
  const small = state.section?.shown ? tooSmall(cols, p.rows) : null
  const says = s.hint ?? small
  const said = says ? saidLine(says, state, cols) : null
  const band = bandLine(state, cols, { branch: s.branch, pushed, context: header.length === 0 })
  const shown: Line[] = empty ? [[{ text: placeholderOf(state), tone: 'text3' }]] : input.lines
  const prompt = promptLines(state, shown, cols, p.rows)

  const { setCursorPosition } = useCursor()
  const { suspendTerminal } = useApp()
  /** Hands the terminal to another program: on the main screen, as the program expects it, and back to ours after. */
  const lend = (run: () => void | Promise<void>) =>
    suspendTerminal(async () => {
      p.onAlt?.(false)
      try {
        await run()
      } finally {
        p.onAlt?.(true)
      }
    })
  // A list open over the input sits right on it, after its own blank row; else the header, or one blank row.
  const over: Line[] =
    listed.length > 0
      ? [between(), ...listed.map((line) => framed(line, { mark: lead(state), wall }, g))]
      : [
          between(),
          ...header,
          ...(header.length > 0 ? [between()] : []),
          // Full access stays said for as long as it lasts, where the window has the rows for it.
          ...(header.length > 0 && state.status.full && !state.card && p.rows >= WALL_DOWN_FROM
            ? [...wallDownLines(cols), between()]
            : []),
        ]
  const rows = [
    ...over,
    ...prompt,
    ...(box ? [said ?? keysLine(keysNow(state, s.note !== null, empty), state, cols)] : []),
    // Where there is no row for the keys, what is said for a moment takes the band's place.
    box || !said ? band : said,
  ].map((line) => clip(line, cols))
  // The live region above, sized in this same render from the composer's own height, so no frame
  // is drawn taller than the screen.
  const tail = s.tail?.running === state.running ? s.tail?.lines : undefined
  const last = state.items.at(-1)
  const below = rows.length
  // The note as shown: masked, and with a key in it the cursor stays at its end, so no part of
  // the key is drawn on either side of the cursor.
  const noteText = s.note === null ? null : store.mask(s.note.text)
  const noteCursor =
    s.note === null ? 0 : noteText === s.note.text ? s.note.cursor : (noteText?.length ?? 0)
  const held = state.card ? Math.floor((Date.now() - s.cardFrom) / 1000) : 0
  const parts: LiveParts = useMemo(
    () =>
      liveParts(
        { ...state, tail },
        cols,
        p.rows,
        last,
        below,
        noteText === null ? null : { text: noteText, cursor: noteCursor },
        { held: held * 1000, gates: openGates(state).gates, wall: wallOf(state) },
      ),
    [state, tail, cols, p.rows, last, below, noteText, noteCursor, held],
  )
  // The widths of the rows above the input, for the frame record (the spinner at its narrowest).
  const { spinner } = parts
  const spinRows = spinner
    ? [...(spinner.gap ? [[]] : []), ...spinnerLines(spinner, 0, 0, cols)]
    : []
  const above = [...parts.stream, ...spinRows, ...parts.after]
  const cursor = parts.noteAt
    ? {
        x: Math.min(parts.noteAt.col, cols - 1),
        y: parts.stream.length + spinRows.length + parts.noteAt.row,
      }
    : {
        x: Math.min(promptCol(cols) + input.col, cols - 1),
        y: above.length + over.length + (box ? 1 : 0) + input.row,
      }
  const full =
    screen && p.alt
      ? screenLines({
          picker: screen,
          matches: picked,
          chosen,
          filter: s.filter,
          hint: s.hint,
          // The card that waits behind it is still said: in the figures, the band and the red of the prompt.
          state: p.state,
          branch: s.branch,
          pushed,
          cols,
          rows: p.rows,
        })
      : null
  // The Section, in the alternate screen as those are. A lap's drawing is made again only when it changes.
  const note =
    noteText === null
      ? null
      : inputLines({ text: noteText, cursor: noteCursor }, sectionInput(cols))
  const onSection = inSection && !screen && p.alt
  const size = onSection ? sectionSize({ state, cols, rows: p.rows, input, note }) : null
  const draw = size?.draw
  // biome-ignore lint/correctness/useExhaustiveDependencies: what the drawing is made from, not the whole state
  const drawing = useMemo(
    () => (draw ? sectionDrawing(state, draw) : null),
    [
      state.section,
      state.race,
      state.card,
      state.header.sandbox,
      state.status.full,
      state.status.turnFull,
      state.status.plan,
      state.status.turnPlan,
      draw?.cols,
      draw?.rows,
      draw?.small,
    ],
  )
  const section = size
    ? sectionScreen({
        state,
        cols,
        rows: p.rows,
        branch: s.branch,
        pushed,
        input,
        empty,
        note,
        listed: open === 'keys' ? [] : listed,
        how: open === 'keys',
        said: s.hint ? [{ text: s.hint, tone: 'text2' }] : newest(state, s.seen),
        held: held * 1000,
        now: Date.now(),
        drawing,
      })
    : null
  const whole = full ?? section
  if (whole) {
    cursor.x = Math.min(whole.col, cols - 1)
    cursor.y = whole.row
  }
  setCursorPosition(cursor)
  if (p.frame) {
    // The alternate screen is not rewrapped, so there is nothing to make up for there.
    p.frame.widths = whole ? [] : [...above, ...rows].map(lineWidth)
    p.frame.row = cursor.y
    p.frame.col = whole ? 0 : cursor.x
  }

  const setText = (next: string, cursor = next.length) => {
    s.editor = { text: next, cursor }
    s.chosen = 0
  }
  /** The stand-ins in use: each edits as one unit. */
  const atoms = () => [...s.pastes.keys(), ...s.images.keys()]
  /** The input after an edit, the one before kept for undo and what it cut kept for yank. */
  const change = (next: Edited, typed = false) => {
    if (next.text !== s.editor.text) {
      if (!(typed && s.typing)) {
        s.undo.push(s.editor)
        if (s.undo.length > UNDO_LIMIT) s.undo.shift()
      }
      s.chosen = 0
    }
    s.typing = typed
    if (next.cut) s.killed = next.cut
    s.editor = { text: next.text, cursor: next.cursor }
  }
  const insert = (value: string) => change(edit(s.editor, { type: 'insert', text: value }, atoms()))

  const send = (raw: string) => {
    let message = raw
    for (const [stand, pasted] of s.pastes) message = message.split(stand).join(pasted)
    const images = [...s.images]
      .filter(([stand]) => raw.includes(stand))
      .map(([stand, picture]) => ({ ...picture, stand }))
    s.pastes.clear()
    s.images.clear()
    s.historyAt = null
    s.searching = null
    s.undo = []
    s.typing = false
    s.killed = ''
    s.cleared = null
    setText('')
    // Said over an unfolded lap, it is about that lap, and says so.
    const live = store.get()
    const lap = live.section?.laps.find((l) => l.n === live.section?.at)
    if (sectionOn(live, cols, p.rows) && live.section?.unfolded && lap && !/^[/!]/.test(message))
      message = `About lap ${lap.n} (${lap.files.map((f) => f.path).join(', ')}; ${lap.was} → ${lap.open.length} open): ${message}`
    store.submit(message, images)
  }

  const addImage = (picture: Picture) => {
    const stand = imageStand(s, picture)
    s.images.set(stand, picture)
    insert(stand)
    render()
  }

  const act = (action: Action) => {
    const now = Date.now()
    const live = cardAside(store.get())
    // Worked out again from the ref: keys in one chunk arrive before React renders between them.
    const { open, palette, found, picked, searched, count, chosen, token } = listsOf(s, live)
    switch (action.type) {
      case 'none':
        return
      case 'answer':
        // The card drawn, by its showing: one answered from afar meanwhile takes no key meant for it.
        store.answer(action.answer, undefined, s.cardSeq)
        return
      case 'note':
        s.note = { text: '', cursor: 0 }
        break
      case 'rewrite': {
        const text = `Run this instead: ${live.card?.command ?? ''}`
        s.note = { text, cursor: text.length }
        break
      }
      case 'wall':
        store.wallOverCard()
        return
      case 'choose':
        store.choose(action.key, s.cardSeq)
        return
      case 'section': {
        const small = tooSmall(cols, p.rows)
        // Not opened where it could not be drawn: nothing runs for a view nobody sees.
        if (action.action.type === 'toggle' && small && !live.section?.shown) {
          s.hint = small
          render()
          return
        }
        store.section(action.action)
        break
      }
      case 'openFile': {
        const place = placeOfLap(live)
        if (!place) {
          store.notice('info', 'The file this lap changed is gone.')
          break
        }
        // As with ctrl+g: the editor blocks this process, and a turn's timers with it.
        if (live.busy) {
          store.notice('info', 'The file opens in your editor once the agent stops; esc stops it.')
          break
        }
        let wrong: string | undefined
        lend(() => {
          wrong = openAt(place.path, place.line, process.env, live.header.cwd)
        }).then(
          () => {
            if (wrong) store.notice('warn', wrong)
            render()
          },
          (error: unknown) => store.notice('warn', `The editor could not open: ${String(error)}`),
        )
        break
      }
      case 'noteEdit':
        if (s.note) {
          const { text, cursor } = edit(s.note, action.key)
          s.note = { text, cursor }
        }
        break
      case 'unnote':
        s.note = null
        break
      case 'answerNote': {
        const note = s.note?.text ?? ''
        // A blank note says nothing, and the store would take it as a plain no: enter waits instead.
        if (!note.trim()) {
          s.hint = 'Type what to do instead, or esc to go back'
          render()
          return
        }
        s.note = null
        store.answer('no', note, s.cardSeq)
        return
      }
      case 'edit': {
        const { key } = action
        change(
          edit(s.editor, key, atoms()),
          key.type === 'insert' && [...key.text].length === 1 && key.text !== ' ',
        )
        if (key.type !== 'up' && key.type !== 'down') s.chosen = 0
        break
      }
      case 'newline':
        insert('\n')
        break
      case 'continue':
        change(edit(edit(s.editor, { type: 'backspace' }, atoms()), { type: 'newline' }, atoms()))
        break
      case 'submit': {
        // A race is seen and decided in the Section, so it does not begin where that cannot be drawn.
        const small = /^\/race\b/.test(s.editor.text) ? tooSmall(cols, p.rows) : null
        if (small) {
          s.hint = small
          render()
          return
        }
        send(s.editor.text)
        break
      }
      case 'steer':
        store.steerQueued()
        break
      case 'interrupt':
        store.interrupt(action.kill)
        break
      case 'clear':
        // The pastes and pictures stay registered: up brings the draft back with them, and send
        // takes only the stand-ins its text still holds.
        s.cleared = s.editor
        s.historyAt = null
        s.searching = null
        change({ text: '', cursor: 0 })
        break
      case 'yank':
        if (s.killed) insert(s.killed)
        break
      case 'undo': {
        const back = s.undo.pop()
        if (back) s.editor = back
        s.typing = false
        break
      }
      case 'editor': {
        // The editor blocks the event loop until it closes, so while the agent works its timers
        // (the request's idle limit, a command's time limit) would all fire on return and fail
        // the turn. It opens only when the agent is idle.
        if (live.busy) {
          store.notice('info', 'The draft opens in your editor once the agent stops; esc stops it.')
          break
        }
        // The pastes are opened whole, to be edited; a picture stays its stand-in, which send
        // still finds. Ink hands the terminal over and draws again afterwards; the wait blocks,
        // so nothing the agent does meanwhile is drawn under the editor and lost.
        let draft = s.editor.text || (live.planAt === null ? '' : planText(live))
        for (const [stand, pasted] of s.pastes) draft = draft.split(stand).join(pasted)
        let got: ReturnType<typeof editDraft> = { error: '' }
        lend(() => {
          got = editDraft(draft, process.env, undefined, live.header.cwd)
        }).then(
          () => {
            if ('error' in got) store.notice('warn', got.error)
            else if (got.text === draft)
              store.notice('info', 'The editor left the draft unchanged.')
            else change({ text: got.text, cursor: got.text.length })
            render()
          },
          (error: unknown) => store.notice('warn', `The editor could not open: ${String(error)}`),
        )
        break
      }
      case 'suspend': {
        // As with the editor: stopped mid-turn, the turn's timers would all fire on fg and fail it.
        if (live.busy) {
          store.notice('info', 'ctrl+z stops the interface once the agent stops; esc stops it.')
          break
        }
        // Ink hands the terminal back (raw mode, kitty keys and bracketed paste off, the cursor
        // shown) and takes it again on fg, drawing the screen anew.
        let stopped = true
        lend(async () => {
          stopped = await stopHere()
        }).then(
          () => {
            if (!stopped) store.notice('info', 'ctrl+z did nothing: this shell has no job control.')
            render()
          },
          (error: unknown) => store.notice('warn', `ctrl+z could not stop it: ${String(error)}`),
        )
        break
      }
      case 'keys':
        break
      case 'close':
        // The list of keys closes below, as it does on any key but ?.
        if (open === 'keys') break
        if (live.picker) {
          // Emptied first: the next screen opens at once, and would draw what was typed in clear.
          s.filter = ''
          store.pick(null)
        } else if (open === 'history') s.searching = null
        else s.dismissed = s.editor.text
        break
      case 'rewind':
        store.command('/rewind')
        break
      case 'mode':
        store.setMode(live.status.mode === 'ask' && !live.status.full ? 'auto' : 'ask', 'local')
        break
      case 'command':
        store.command(action.name)
        break
      case 'quitHint':
        s.hint = 'Press ctrl+c again to leave'
        break
      case 'quit':
        void store.quit()
        break
      case 'expand':
        // What it prints goes to the session's own lines.
        if (sectionOn(live, cols, p.rows)) store.section({ type: 'toggle' })
        store.expandStep()
        break
      case 'redraw':
        p.onRedraw?.()
        break
      case 'pasteImage':
        clipboardImage(undefined, undefined, state.header.cwd).then(
          (got) => {
            if (got === null) store.notice('info', 'The clipboard holds no picture.')
            else if ('missing' in got) {
              store.notice('warn', `To paste a picture, install ${got.missing}.`)
            } else addImage({ path: 'clipboard.png', mediaType: 'image/png', base64: got.base64 })
          },
          (error: unknown) =>
            store.notice('warn', `The clipboard could not be read: ${String(error)}`),
        )
        break
      case 'unqueue': {
        // In order, as they would have gone; each picture finds its stand-in again.
        const queued = store.takeQueue()
        const text = queued.map((q) => q.text).join('\n\n')
        const back = placeImages(
          s,
          text,
          queued.flatMap((q) => q.images ?? []),
        )
        s.historyAt = null
        change({ text: back, cursor: back.length })
        break
      }
      case 'history': {
        if (action.by === -1 && !s.editor.text && s.historyAt === null && s.cleared) {
          change(s.cleared)
          s.cleared = null
          break
        }
        const list = store.history()
        const from = s.historyAt ?? list.length
        const next = from + action.by
        if (next < 0 || list.length === 0) break
        if (s.historyAt === null) s.saved = s.editor.text
        // A history entry may hold a stand-in a picture or paste the person deleted is still
        // registered under; send would take it along. Only what the input, the draft left for the
        // history or the cleared draft still shows stays, so each keeps its own when it comes back.
        const kept = [s.editor.text, s.saved, s.cleared?.text ?? '']
        for (const map of [s.pastes, s.images]) {
          for (const stand of map.keys()) {
            if (!kept.some((text) => text.includes(stand))) map.delete(stand)
          }
        }
        if (next >= list.length) {
          s.historyAt = null
          setText(s.saved)
        } else {
          s.historyAt = next
          setText(list[next] ?? '')
        }
        break
      }
      case 'search': {
        // A Set keeps each entry's first place: from the newest back, so each shows once, newest.
        const list = [...new Set([...store.history()].reverse())]
        s.searching = list.length > 0 ? list : null
        s.chosen = 0
        break
      }
      case 'move':
        s.chosen =
          count === 0
            ? 0
            : (Math.min(s.chosen, count - 1) +
                (open === 'picker' && upward(live.picker) ? -action.by : action.by) +
                count) %
              count
        break
      case 'complete':
        if (open === 'palette') {
          const command = palette[chosen]?.item
          const next = command && (command.args ? `${command.name} ` : command.name)
          if (next) change({ text: next, cursor: next.length })
        } else if (open === 'history') {
          const chosenText = searched[chosen]?.item
          if (chosenText !== undefined) {
            s.searching = null
            s.historyAt = null
            change({ text: chosenText, cursor: chosenText.length })
          }
        } else if (open === 'files' && token) {
          const path = found[chosen]?.item
          if (path) {
            const before = `${s.editor.text.slice(0, token.start)}@${path} `
            change({
              text: before + s.editor.text.slice(token.end).replace(/^ /, ''),
              cursor: before.length,
            })
          }
        }
        break
      case 'run': {
        const command = palette[chosen]?.item
        if (command) send(command.name)
        break
      }
      case 'pick':
        if (live.picker?.input) {
          // The field is emptied at once; what was typed goes to the handler and nowhere else.
          const text = s.filter.trim()
          s.filter = ''
          if (text) store.pick('input', text)
        } else store.pick(picked[chosen]?.item.id ?? null)
        break
      case 'key': {
        const id = picked[chosen]?.item.id
        if (id !== undefined) store.pick(id, undefined, action.key)
        break
      }
      case 'mention':
        store.pick(null)
        return act({ type: 'edit', key: { type: 'insert', text: '@' } })
      case 'approve':
        store.approvePlan()
        break
      case 'filter':
        s.filter = s.filter + action.text
        if (!live.picker?.input) s.filter = s.filter.replace(/^\//, '')
        s.chosen = 0
        break
      case 'unfilter':
        s.filter = [...s.filter].slice(0, -1).join('')
        s.chosen = 0
        break
    }
    s.keys = action.type === 'keys'
    if (action.type === 'clear') s.hint = 'Cleared · ↑ brings it back'
    else if (action.type === 'search' && !s.searching) s.hint = 'Nothing sent here yet to search'
    // Enter on an empty match list takes nothing; the list stays and says why.
    else if (action.type === 'complete' && open === 'history' && count === 0) {
      s.hint = 'Nothing matches to take: change the search, or esc to leave it'
    } else if (action.type !== 'quitHint' && action.type !== 'quit') s.hint = null
    if (action.type === 'quitHint') s.lastCtrlC = now
    if (action.type === 'interrupt') s.lastInterrupt = now
    render()
  }

  const press = (value: string, key: KeyPress) => {
    const live = cardAside(store.get())
    if (live.exited) return
    const e = s.editor
    const where = position(e)
    const now = Date.now()
    seeCard(live.card, live.cardSeq, now)
    const { open } = listsOf(s, live)
    const action = decide(value, key, {
      text: e.text,
      first: where.first,
      last: where.last,
      backslash: e.text[e.cursor - 1] === '\\',
      busy: live.busy || !!live.race?.lines.some((l) => l.is === 'running'),
      queued: live.queue.some(steerable),
      queuedAny: live.queue.length > 0,
      card: live.card?.options ?? null,
      hosted: live.card?.kind === 'agent',
      confirm: live.card?.kind === 'confirm',
      cardSince: s.cardSince,
      cardBack: s.cardBack,
      note: s.note?.text ?? null,
      open,
      field: !!live.picker?.input,
      pickerBusy: !!live.picker?.busy,
      keys: live.picker?.keys?.map((k) => k.key) ?? [],
      mention: live.picker?.kind === 'jobs' && !s.filter,
      plan: live.planAt !== null && now - live.planAt >= PLAN_WAIT_MS,
      now,
      lastEscape: s.lastEscape,
      lastCtrlC: s.lastCtrlC,
      lastInterrupt: s.lastInterrupt,
      asking: live.asides > 0,
      ...(live.card?.kind === 'confirm' && live.card.choices && { choices: live.card.choices }),
      command: !!live.card?.command,
      ...(sectionOn(live, cols, p.rows) && { section: sectionKeysOf(live) }),
    })
    s.seen = live.items.length
    // Only an escape that did nothing starts the count to a second: the one that stopped a turn or
    // closed a list does not, so stopping the agent with two presses never opens rewind.
    if (key.escape) s.lastEscape = action.type === 'none' ? now : 0
    act(action)
  }
  useInput((value: string, key: KeyPress) => {
    for (const one of keysOf(value, key)) press(one.input, one.key)
  })

  usePaste((pasted: string) => {
    const live = cardAside(store.get())
    if (live.exited) return
    if (live.card) {
      // The note is one line, so a paste into it is too; with no note open, a paste must not answer
      // or reach past the card, and the hint says why nothing happened.
      if (s.note) {
        act({
          type: 'noteEdit',
          key: { type: 'insert', text: typed(pasted.replace(/\r\n?|\n/g, ' ')) },
        })
      } else {
        s.hint = 'A card is waiting: answer it first.'
        render()
      }
      return
    }
    if (live.picker) {
      if (!live.picker.busy) act({ type: 'filter', text: pasted.split(/\r\n?|\n/)[0] ?? '' })
      return
    }
    const path = imagePath(pasted, live.header.cwd)
    if (path) {
      stat(path)
        .then(async (info) => {
          if (!info.isFile() || info.size > IMAGE_BYTES) throw new Error('not a picture to send')
          const base64 = (await readFile(path)).toString('base64')
          addImage({
            path,
            mediaType: IMAGE_TYPES[extname(path).toLowerCase()] ?? 'image/png',
            base64,
          })
        })
        .catch(() => {
          // Not a picture it can send: it was text after all.
          pasteText(pasted)
          render()
        })
      return
    }
    pasteText(pasted)
    render()
  })

  /** Pasted text: in place, or as a stand-in when it is long; the whole of it is sent. */
  function pasteText(pasted: string) {
    const clean = pasted.replace(/\r\n?/g, '\n')
    const lines = clean.split('\n').length
    if (lines > PASTE_LINES || clean.length > PASTE_CHARS) {
      const stand = standIn(
        s,
        lines > 1
          ? `pasted ${lines.toLocaleString('en-US')} lines`
          : `pasted ${clean.length.toLocaleString('en-US')} characters`,
      )
      s.pastes.set(stand, clean)
      insert(stand)
    } else insert(clean)
  }

  if (whole) return <Rows lines={whole.lines} theme={theme} />
  // Between the alternate screen's last frame and the session's next one: nothing is drawn on either.
  if (p.alt) return null
  return (
    <>
      <Live parts={parts} cols={cols} theme={theme} still={state.reducedMotion} />
      <Rows lines={rows} theme={theme} />
    </>
  )
}
