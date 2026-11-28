// The input's text and cursor as a pure reducer, so every key can be tested without a terminal.
// The cursor moves by grapheme, so it never lands inside a wide character or a joined emoji, and
// columns are terminal columns, so up and down keep the cursor where the eye expects it.

import { graphemes, width } from './text.js'

export interface Editor {
  text: string
  cursor: number // an index into text
}
export type EditorKey =
  | { type: 'insert'; text: string }
  | { type: 'newline' }
  | { type: 'left' | 'right' | 'up' | 'down' | 'home' | 'end' | 'wordLeft' | 'wordRight' }
  | { type: 'backspace' | 'delete' | 'deleteWord' | 'killToEnd' | 'killToStart' | 'clear' }

const lineStart = (text: string, at: number) => text.lastIndexOf('\n', at - 1) + 1
function lineEnd(text: string, at: number): number {
  const i = text.indexOf('\n', at)
  return i < 0 ? text.length : i
}

// Segmenting is linear in the text; a key often asks several times of the same text, so keep one.
const segmenter = new Intl.Segmenter()
let segmented = ''
let segments = segmenter.segment('')
function at(text: string, i: number) {
  if (text !== segmented) {
    segmented = text
    segments = segmenter.segment(text)
  }
  return segments.containing(i)
}

/** The grapheme boundary before `i`. */
function before(text: string, i: number): number {
  return i <= 0 ? 0 : (at(text, i - 1)?.index ?? i - 1)
}

/** The grapheme boundary after `i`. */
function after(text: string, i: number): number {
  const g = at(text, i)
  return g ? g.index + g.segment.length : text.length
}

const spaceBefore = (text: string, i: number) => /^\s/.test(at(text, i - 1)?.segment ?? '')
const spaceAt = (text: string, i: number) => /^\s/.test(at(text, i)?.segment ?? '')

/** The index in the line starting at `start` whose column is at most `col`. */
function atColumn(text: string, start: number, col: number): number {
  let pos = start
  let used = 0
  for (const g of graphemes(text.slice(start, lineEnd(text, start)))) {
    used += width(g)
    if (used > col) break
    pos += g.length
  }
  return pos
}

function wordLeft(text: string, from: number): number {
  let i = from
  while (i > 0 && spaceBefore(text, i)) i = before(text, i)
  while (i > 0 && !spaceBefore(text, i)) i = before(text, i)
  return i
}

function wordRight(text: string, from: number): number {
  let i = from
  while (i < text.length && spaceAt(text, i)) i = after(text, i)
  while (i < text.length && !spaceAt(text, i)) i = after(text, i)
  return i
}

/** Where each occurrence of a stand-in sits in the text, as [start, end). */
function spans(text: string, atoms: readonly string[]): [number, number][] {
  const out: [number, number][] = []
  for (const atom of atoms) {
    if (!atom) continue
    for (let i = text.indexOf(atom); i >= 0; i = text.indexOf(atom, i + atom.length)) {
      out.push([i, i + atom.length])
    }
  }
  return out
}

/** A range widened to cover every stand-in it touches, so none is ever cut in part. */
function widen(text: string, atoms: readonly string[], from: number, to: number) {
  let a = from
  let b = to
  for (const [start, end] of spans(text, atoms)) {
    if (start < b && end > a) {
      a = Math.min(a, start)
      b = Math.max(b, end)
    }
  }
  return [a, b] as const
}

/** A cursor inside a stand-in moved to its start or its end. */
function outside(text: string, atoms: readonly string[], i: number, toEnd: boolean): number {
  for (const [start, end] of spans(text, atoms)) {
    if (start < i && i < end) return toEnd ? end : start
  }
  return i
}

export type Edited = Editor & {
  /** What a kill key or ctrl+w took out, or the whole stand-in a deletion took: ctrl+y puts it back. */
  cut?: string
}

/**
 * Removes a range, widened over any stand-in it touches; when that joins its neighbours into one
 * grapheme, the cursor goes to its start. `kill` says the text cut is kept for yank.
 */
function cut(e: Editor, atoms: readonly string[], from: number, to: number, kill: boolean): Edited {
  const [a, b] = widen(e.text, atoms, from, to)
  if (a === b) return e
  const text = e.text.slice(0, a) + e.text.slice(b)
  const out: Edited = { text, cursor: at(text, a)?.index ?? a }
  if (kill || a !== from || b !== to) out.cut = e.text.slice(a, b)
  return out
}

/**
 * One key applied to the input. `atoms` are the stand-ins in use (`[pasted 30 lines]`): each acts
 * as one character, so no key leaves part of one to be sent as a broken label.
 */
export function edit(e: Editor, key: EditorKey, atoms: readonly string[] = []): Edited {
  const { text, cursor } = e
  const move = (to: number, toEnd: boolean): Editor => ({
    text,
    cursor: outside(text, atoms, to, toEnd),
  })
  switch (key.type) {
    case 'insert': {
      const where = outside(text, atoms, cursor, true)
      return {
        text: text.slice(0, where) + key.text + text.slice(where),
        cursor: where + key.text.length,
      }
    }
    case 'newline':
      return edit(e, { type: 'insert', text: '\n' }, atoms)
    case 'left':
      return move(before(text, cursor), false)
    case 'right':
      return move(after(text, cursor), true)
    case 'up':
    case 'down': {
      const p = position(e)
      if (key.type === 'up' ? p.first : p.last) return e
      const start = lineStart(text, cursor)
      const target = key.type === 'up' ? lineStart(text, start - 1) : lineEnd(text, cursor) + 1
      return move(atColumn(text, target, p.col), key.type === 'down')
    }
    case 'home':
      return move(lineStart(text, cursor), false)
    case 'end':
      return move(lineEnd(text, cursor), true)
    case 'wordLeft':
      return move(wordLeft(text, cursor), false)
    case 'wordRight':
      return move(wordRight(text, cursor), true)
    case 'backspace':
      return cut(e, atoms, before(text, cursor), cursor, false)
    case 'delete':
      return cut(e, atoms, cursor, after(text, cursor), false)
    case 'deleteWord':
      return cut(e, atoms, wordLeft(text, cursor), cursor, true)
    case 'killToEnd':
      return cut(e, atoms, cursor, lineEnd(text, cursor), true)
    case 'killToStart':
      return cut(e, atoms, lineStart(text, cursor), cursor, true)
    case 'clear':
      return { text: '', cursor: 0 }
  }
}

/** Row and column of the cursor, and whether it is on the first or last line (history uses these). */
export function position(e: Editor): { row: number; col: number; first: boolean; last: boolean } {
  const start = lineStart(e.text, e.cursor)
  let row = 0
  for (let i = e.text.indexOf('\n'); i >= 0 && i < e.cursor; i = e.text.indexOf('\n', i + 1)) row++
  return {
    row,
    col: width(e.text.slice(start, e.cursor)),
    first: row === 0,
    last: !e.text.includes('\n', e.cursor),
  }
}
