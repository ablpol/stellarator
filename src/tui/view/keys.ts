// What each key does, as a pure function of the key and what is on screen, so the whole table can be
// tested without a terminal (Ink's input hooks cannot be driven by a render test). The composer
// carries out the action it returns.

import type { Key } from 'ink'
import type { AskAnswer } from '../../safety/ask.js'
import type { EditorKey } from '../editor.js'
import type { SectionAction } from '../section.js'

/** A key as Ink reports it; a test gives only the fields it needs. */
export type KeyPress = Partial<Key>

export interface KeyContext {
  /** The input's text. */
  text: string
  /** The cursor is on the input's first or last line (Up and Down walk the history there). */
  first: boolean
  last: boolean
  /** The character before the cursor is a backslash: Enter goes on to a new line. */
  backslash: boolean
  busy: boolean
  /** A queued message can still become a steer. */
  queued: boolean
  /** Anything is queued, steers too: ↑ on the empty input takes it back. */
  queuedAny: boolean
  /** The options of the card showing, or null. */
  card: readonly AskAnswer[] | null
  /** The jobs are open with nothing typed: @ goes to the input. */
  mention?: boolean
  /** When the card showing appeared. */
  cardSince: number
  /** The card was behind `/wall` until then (`cardAside`): a second esc is still the wall's. */
  cardBack?: boolean
  /** The card is a hosted agent's: no note (tab), and esc stops following, deciding nothing. */
  hosted?: boolean
  /** The card is the store's own yes or no: no note (tab). */
  confirm?: boolean
  /** The note being written on the card (tab), or null when the card's own keys act. */
  note: string | null
  /** The list open over the input. */
  open: 'palette' | 'files' | 'picker' | 'keys' | 'history' | null
  /** The picker open takes one typed field in place of rows. */
  field?: boolean
  /** The picker's handler is running: every key but ctrl+c is dropped. */
  pickerBusy?: boolean
  /** The letters that act on the picker's chosen row with ctrl: typing there filters. */
  keys?: readonly string[]
  /** A plan waits to be approved. */
  plan?: boolean
  now: number
  /** When esc and ctrl+c were last pressed; 0 for never. */
  lastEscape: number
  lastCtrlC: number
  /** When esc or ctrl+c last interrupted a turn; 0 for never. */
  lastInterrupt: number
  /** A `/btw` is being answered: esc stops it even while no turn runs. */
  asking: boolean
  /** The letters of a card with keys of its own. */
  choices?: readonly string[]
  /** The card holds a command, which e offers to change. */
  command?: boolean
  /** What the Section shows, while it is on the window. */
  section?: SectionKeys
}

/** What the Section's own keys depend on. They act on an empty input with nothing open over it. */
export interface SectionKeys {
  /** There are laps to walk. */
  laps: boolean
  /** One is chosen, and unfolded. */
  chosen: boolean
  unfolded: boolean
  /** Sectors to aim at, and one aimed at. */
  sectors: boolean
  aimed: boolean
  /** Checks are open, as they last ran. */
  open: boolean
  race: null | { diff: boolean; lines: number }
}

export type Action =
  | { type: 'none' }
  | { type: 'answer'; answer: AskAnswer }
  /** tab on a card: write what to do instead; enter refuses with it, esc goes back to the card. */
  | { type: 'note' }
  | { type: 'noteEdit'; key: EditorKey }
  | { type: 'answerNote' }
  | { type: 'unnote' }
  | { type: 'edit'; key: EditorKey }
  | { type: 'newline' }
  /** Enter after a backslash: the backslash becomes the line break. */
  | { type: 'continue' }
  | { type: 'submit' }
  | { type: 'steer' }
  /** `kill`: again while the turn is stopping, it kills the commands the turn started. */
  | { type: 'interrupt'; kill: boolean }
  | { type: 'clear' }
  /** Closes the list open over the input. */
  | { type: 'close' }
  | { type: 'rewind' }
  /** shift+tab: between Ask and Auto. */
  | { type: 'mode' }
  /** A command run over the input, which stays as it is: alt+p, /model; ctrl+t, /allow. */
  | { type: 'command'; name: string }
  /** The first ctrl+c with nothing to stop or clear: say how to leave. */
  | { type: 'quitHint' }
  | { type: 'quit' }
  | { type: 'expand' }
  | { type: 'redraw' }
  | { type: 'pasteImage' }
  /** ctrl+y: puts back what the last kill key, ctrl+w or a deleted stand-in took. */
  | { type: 'yank' }
  /** ctrl+_: takes back the last edit. */
  | { type: 'undo' }
  /** ? on an empty input: every key, over the input. */
  | { type: 'keys' }
  /** ctrl+g: the draft in $VISUAL or $EDITOR, its pastes whole; what is saved becomes the input. */
  | { type: 'editor' }
  /** ctrl+z: the terminal back to the shell and this process stopped, until fg (Unix only). */
  | { type: 'suspend' }
  | { type: 'history'; by: -1 | 1 }
  /** ↑ on the empty input while something is queued: the queue back in the input, to edit. */
  | { type: 'unqueue' }
  /** ctrl+r: what was sent before that matches the input, newest first, over the input. */
  | { type: 'search' }
  | { type: 'move'; by: -1 | 1 }
  /** Tab in the palette or a list; Enter in the file list or the history search. */
  | { type: 'complete' }
  /** Enter in the palette: run the chosen command. */
  | { type: 'run' }
  /** Enter or Tab in a picker. */
  | { type: 'pick' }
  /** ctrl and one of the picker's letters. */
  | { type: 'key'; key: string }
  /** Enter on the empty input while a plan waits: leave plan mode and go on with it. */
  | { type: 'approve' }
  | { type: 'filter'; text: string }
  /** @ in the jobs, nothing typed there yet: a message to a hosted agent, begun in the input. */
  | { type: 'mention' }
  | { type: 'unfilter' }
  /** One of a card's own keys. */
  | { type: 'choose'; key: string }
  /** e on a card: the note, begun with the command to change. */
  | { type: 'rewrite' }
  /** ctrl+w on a card: `/wall` over it, which answers nothing. */
  | { type: 'wall' }
  | { type: 'section'; action: SectionAction }
  /** o on a lap: its file in the editor, where it changed. */
  | { type: 'openFile' }

const NONE: Action = { type: 'none' }
const SEARCH: Action = { type: 'search' }
const ESCAPE_TWICE_MS = 600
const CTRL_C_TWICE_MS = 2000
/** A key pressed this soon after a card appeared was meant for the input, not the card. */
export const CARD_WAIT_MS = 400
const ANSWERS: Record<string, AskAnswer> = { y: 'once', a: 'always', n: 'no' }

const edit = (key: EditorKey): Action => ({ type: 'edit', key })

/**
 * Text that may go into the input: carriage returns from an unbracketed paste become line breaks,
 * and a terminal's late answer to the background question (`]11;rgb:…`) is dropped.
 */
export function typed(input: string): string {
  if (/rgb:[0-9a-f]+\//i.test(input)) return ''
  return [...input.replace(/\r\n?/g, '\n')]
    .filter((c) => c === '\n' || c === '\t' || (c >= ' ' && c !== '\x7f'))
    .join('')
}

/**
 * A chunk of input as the keys in it. Ink hands over typed text whole and splits out only
 * backspace and ctrl+c, so text typed fast, or written by a test, can carry its Enter (`hello\r`)
 * or a ctrl key with it. A line break at the end is Enter; one inside is text (a paste the
 * terminal did not bracket); any other control character is that ctrl key. Two ESC bytes read
 * together reach us as one escape with meta set; they are two presses, so two escapes.
 */
export function keysOf(input: string, key: KeyPress): { input: string; key: KeyPress }[] {
  if (key.escape && key.meta) {
    const one = { input, key: { escape: true } }
    return [one, one]
  }
  const chars = [...input]
  if (chars.length < 2 || key.ctrl || key.meta || key.return || !chars.some((c) => c < ' ')) {
    return [{ input, key }]
  }
  const out: { input: string; key: KeyPress }[] = []
  let text = ''
  const flush = () => {
    if (text) out.push({ input: text, key: {} })
    text = ''
  }
  chars.forEach((c, i) => {
    if (c === '\r' || c === '\n') {
      if (i < chars.length - 1) text += '\n'
      else {
        flush()
        out.push({ input: '\r', key: { return: true } })
      }
    } else if (c === '\t' || c >= ' ') text += c
    else {
      flush()
      // As Ink names them: 0x01-0x1a are ctrl and a letter, the rest ctrl and punctuation (0x1f is _).
      const code = c.charCodeAt(0)
      out.push({ input: String.fromCharCode(code + (code <= 26 ? 96 : 64)), key: { ctrl: true } })
    }
  })
  flush()
  return out
}

const LETTERS: Record<string, SectionAction> = { r: { type: 'rewind' }, c: { type: 'copy' } }

/** What a key does in the Section, on an empty input with nothing open over it; null leaves it to the input. */
function inSection(input: string, key: KeyPress, c: KeyContext, s: SectionKeys): Action | null {
  const go = (action: SectionAction): Action => ({ type: 'section', action })
  if (key.meta || key.ctrl) return null
  if (key.leftArrow || key.rightArrow)
    return s.laps ? go({ type: 'walk', by: key.leftArrow ? -1 : 1 }) : NONE
  if (s.unfolded || s.race?.diff) {
    if (key.upArrow || key.downArrow) return go({ type: 'scroll', by: key.upArrow ? -1 : 1 })
    if (key.pageUp || key.pageDown) return go({ type: 'scroll', by: key.pageUp ? -10 : 10 })
  }
  if (s.race) {
    if (key.escape) return go({ type: s.race.diff || s.chosen ? 'back' : 'stopRace' })
    if (key.return && !key.shift) return go({ type: s.race.diff ? 'back' : 'keep' })
    if (input === 'd') return go({ type: 'diff' })
    if (input === 'w') return go({ type: 'wait' })
    const n = Number(input)
    return n >= 1 && n <= s.race.lines ? go({ type: 'pick', n }) : null
  }
  // esc steps out first; with nothing to step out of, it stops the turn or counts to the rewind, as everywhere.
  if (key.escape) return s.chosen || (s.aimed && !c.busy) ? go({ type: 'back' }) : null
  if (key.tab) return s.sectors ? go({ type: 'aim' }) : NONE
  if (key.return && !key.shift) {
    if (s.chosen) return s.unfolded ? NONE : go({ type: 'unfold' })
    if (c.busy) return s.aimed && !c.queued ? go({ type: 'closeAll' }) : null
    return s.open && !c.plan ? go({ type: 'closeAll' }) : null
  }
  if (s.chosen && input === 'o') return { type: 'openFile' }
  const letter = s.chosen ? LETTERS[input] : undefined
  return letter ? go(letter) : null
}

export function decide(input: string, key: KeyPress, c: KeyContext): Action {
  // The Section and back, whatever waits in either: a card is in both.
  if (key.ctrl && input === 's')
    return c.open === 'picker' ? NONE : { type: 'section', action: { type: 'toggle' } }
  // shift+tab: never while a card or a list is open; a plain tab keeps its own meaning.
  if (key.tab && key.shift) return c.card || c.open ? NONE : { type: 'mode' }
  // While a card shows, every key goes to it: nothing typed can land in the input by mistake.
  if (c.card) {
    if (key.escape && c.cardBack && c.now - c.cardSince < CARD_WAIT_MS) return NONE
    if (key.escape && c.hosted) return { type: 'interrupt', kill: false }
    if (key.escape) return c.note === null ? { type: 'answer', answer: 'no' } : { type: 'unnote' }
    if (key.ctrl && input === 'c') return { type: 'interrupt', kill: true }
    // ctrl+o prints the whole command above, when the card had to cut it.
    if (key.ctrl && input === 'o') return { type: 'expand' }
    if (c.note !== null) {
      // The note is the card's own: only its editing keys act, and enter refuses with it.
      if (key.return && !key.shift && !key.meta) {
        // A note carried over from a withdrawn card must not refuse the next one unread.
        return c.now - c.cardSince < CARD_WAIT_MS ? NONE : { type: 'answerNote' }
      }
      const inner = decide(input, key, {
        ...c,
        card: null,
        note: null,
        text: c.note,
        first: true,
        last: true,
        backslash: false,
        busy: false,
        open: null,
      })
      return inner.type === 'edit' && inner.key.type !== 'up' && inner.key.type !== 'down'
        ? { type: 'noteEdit', key: inner.key }
        : NONE
    }
    // Someone typing as the card appears has not read it: their next letters must not answer it.
    if (c.now - c.cardSince < CARD_WAIT_MS) return NONE
    if (key.ctrl && input === 'w') return { type: 'wall' }
    if (c.section?.laps && (key.leftArrow || key.rightArrow))
      return { type: 'section', action: { type: 'walk', by: key.leftArrow ? -1 : 1 } }
    if (key.tab && c.card.includes('no') && !c.hosted && (!c.confirm || c.choices))
      return { type: 'note' }
    if (c.choices)
      return c.choices.includes(input.toLowerCase()) && !key.ctrl && !key.meta
        ? { type: 'choose', key: input.toLowerCase() }
        : NONE
    if (
      c.section &&
      c.command &&
      input === 'e' &&
      !key.ctrl &&
      !key.meta &&
      !c.hosted &&
      !c.confirm
    )
      return { type: 'rewrite' }
    const answer = key.ctrl || key.meta ? undefined : ANSWERS[input.toLowerCase()]
    return answer && c.card.includes(answer) ? { type: 'answer', answer } : NONE
  }
  if (key.ctrl && input === 'c') {
    if (c.busy) return { type: 'interrupt', kill: true }
    // The turn may stop within ms and put the queue back in the input: the second press of a
    // double press must not wipe it, pictures and all.
    if (c.text) return c.now - c.lastInterrupt <= CTRL_C_TWICE_MS ? NONE : { type: 'clear' }
    return c.now - c.lastCtrlC <= CTRL_C_TWICE_MS ? { type: 'quit' } : { type: 'quitHint' }
  }
  // The rest of a paste that came unbracketed must reach neither the field nor the chat input.
  if (c.open === 'picker' && c.pickerBusy) return NONE
  if (c.section && !c.text && !c.open) {
    const own = inSection(input, key, c, c.section)
    if (own) return own
  }
  if (key.escape) {
    if (c.open) return { type: 'close' }
    // A second esc while the turn stops may be the start of esc esc: it must not kill commands.
    if (c.busy || c.asking) return { type: 'interrupt', kill: false }
    if (c.text) return c.now - c.lastInterrupt <= ESCAPE_TWICE_MS ? NONE : { type: 'clear' }
    return c.now - c.lastEscape <= ESCAPE_TWICE_MS ? { type: 'rewind' } : NONE
  }

  if (input === '?' && !key.ctrl && !key.meta) {
    if (c.open === 'keys') return { type: 'close' }
    if (!c.text && !c.open) return { type: 'keys' }
  }

  if (c.open === 'picker') {
    if (key.upArrow) return { type: 'move', by: -1 }
    if (key.downArrow) return { type: 'move', by: 1 }
    if (key.return || (key.tab && !c.field)) return { type: 'pick' }
    if (key.backspace || key.delete) return { type: 'unfilter' }
    if (key.ctrl && c.keys?.includes(input)) return { type: 'key', key: input }
    if (key.ctrl || key.meta || key.tab) return NONE
    if (c.mention && input === '@') return { type: 'mention' }
    // A field takes one line: a paste is cut at its first break.
    const text = c.field ? (typed(input).split('\n')[0] ?? '') : typed(input).replace(/\n/g, '')
    return text ? { type: 'filter', text } : NONE
  }
  // ctrl+r again goes on to the next older match, as in a shell.
  if (key.ctrl && input === 'r') return c.open === 'history' ? { type: 'move', by: 1 } : SEARCH
  if (c.open && c.open !== 'keys') {
    if (key.upArrow) return { type: 'move', by: -1 }
    if (key.downArrow) return { type: 'move', by: 1 }
    if (key.tab) return { type: 'complete' }
    if (key.return && !key.shift && !key.meta) {
      return c.open === 'palette' ? { type: 'run' } : { type: 'complete' }
    }
  }

  // Ctrl+J arrives as a bare line feed; with the kitty protocol, as ctrl and j.
  if (input === '\n' && !key.return) return { type: 'newline' }
  if (key.return) {
    if (key.shift || key.meta) return { type: 'newline' }
    if (c.backslash) return { type: 'continue' }
    if (c.text.trim()) return { type: 'submit' }
    if (c.plan && !c.busy && !c.text) return { type: 'approve' }
    return c.busy && c.queued ? { type: 'steer' } : NONE
  }

  if (input === '\x1f') return { type: 'undo' }
  if (key.ctrl) {
    switch (input) {
      case 'y':
        return { type: 'yank' }
      case 'g':
        return { type: 'editor' }
      case 'z':
        return process.platform === 'win32' ? NONE : { type: 'suspend' }
      case '_':
      case '-':
        return { type: 'undo' }
      case 'd':
        return c.text ? edit({ type: 'delete' }) : { type: 'quit' }
      case 'o':
        return { type: 'expand' }
      case 'l':
        return { type: 'redraw' }
      // Only opens the card: its answer is a key of its own, once it has been on screen a moment.
      case 't':
        return { type: 'command', name: '/allow' }
      case 'v':
        return { type: 'pasteImage' }
      case 'j':
        return { type: 'newline' }
      case 'a':
        return edit({ type: 'home' })
      case 'e':
        return edit({ type: 'end' })
      case 'k':
        return edit({ type: 'killToEnd' })
      case 'u':
        return edit({ type: 'killToStart' })
      case 'w':
        return edit({ type: 'deleteWord' })
      case 'b':
        return edit({ type: 'left' })
      case 'f':
        return edit({ type: 'right' })
    }
  }
  if (key.meta) {
    if (input === 'p') return { type: 'command', name: '/model' }
    if (input === 'b' || key.leftArrow) return edit({ type: 'wordLeft' })
    if (input === 'f' || key.rightArrow) return edit({ type: 'wordRight' })
    if (key.backspace) return edit({ type: 'deleteWord' })
  }

  if (key.upArrow && !c.text && c.queuedAny) return { type: 'unqueue' }
  if (key.upArrow) return c.first ? { type: 'history', by: -1 } : edit({ type: 'up' })
  if (key.downArrow) return c.last ? { type: 'history', by: 1 } : edit({ type: 'down' })
  if (key.leftArrow) return edit({ type: 'left' })
  if (key.rightArrow) return edit({ type: 'right' })
  if (key.home) return edit({ type: 'home' })
  if (key.end) return edit({ type: 'end' })
  if (key.backspace) return edit({ type: 'backspace' })
  if (key.delete) return edit({ type: 'delete' })
  if (key.ctrl || key.meta || key.tab || key.pageUp || key.pageDown) return NONE

  const text = typed(input)
  return text ? edit({ type: 'insert', text }) : NONE
}
