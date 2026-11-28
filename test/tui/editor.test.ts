import { describe, expect, test } from 'vitest'
import { type Editor, edit, position } from '../../src/tui/editor.js'

const at = (text: string, cursor = text.length): Editor => ({ text, cursor })

test('insert in the middle', () => {
  expect(edit(at('helo', 3), { type: 'insert', text: 'l' })).toEqual(at('hello', 4))
  expect(edit(at('ab', 1), { type: 'newline' })).toEqual(at('a\nb', 2))
})

test('left and right move by grapheme over wide and combined characters', () => {
  const family = '👨‍👩‍👧'
  const text = `a${family}日é`
  let e = at(text)
  e = edit(e, { type: 'left' })
  expect(e.cursor).toBe(text.length - 2) // over e and its accent at once
  e = edit(e, { type: 'left' })
  expect(e.cursor).toBe(1 + family.length)
  e = edit(e, { type: 'left' })
  expect(e.cursor).toBe(1)
  e = edit(e, { type: 'left' })
  e = edit(e, { type: 'left' })
  expect(e.cursor).toBe(0) // stays at the start
  e = edit(e, { type: 'right' })
  e = edit(e, { type: 'right' })
  expect(e.cursor).toBe(1 + family.length)
  expect(edit(at(text), { type: 'right' }).cursor).toBe(text.length)
})

test('backspace and delete remove a whole grapheme', () => {
  expect(edit(at('a👍🏽'), { type: 'backspace' })).toEqual(at('a'))
  expect(edit(at('a👍🏽b', 1), { type: 'delete' })).toEqual(at('ab', 1))
  expect(edit(at('ab', 0), { type: 'backspace' })).toEqual(at('ab', 0))
  expect(edit(at('ab'), { type: 'delete' })).toEqual(at('ab'))
})

test('position counts columns by width', () => {
  expect(position(at('日本x'))).toEqual({ row: 0, col: 5, first: true, last: true })
  expect(position(at('ab\n👍c', 5))).toEqual({ row: 1, col: 2, first: false, last: true })
  expect(position(at('ab\ncd', 1))).toEqual({ row: 0, col: 1, first: true, last: false })
})

test('up on the first line and down on the last stay', () => {
  expect(edit(at('abc\ndef', 2), { type: 'up' })).toEqual(at('abc\ndef', 2))
  expect(edit(at('abc\ndef', 6), { type: 'down' })).toEqual(at('abc\ndef', 6))
})

test('up and down keep the column, by width, never landing inside a wide character', () => {
  expect(edit(at('abcdef\nxy', 9), { type: 'up' }).cursor).toBe(2)
  expect(edit(at('abcdef\nxy', 5), { type: 'down' }).cursor).toBe(9) // a short line: its end
  // Column 3 falls inside 本 (columns 2 and 3), so the cursor goes before it.
  const e = edit(at('日本語\nabc', 7), { type: 'up' })
  expect(e.cursor).toBe(1)
  expect(position(e).col).toBe(2)
  expect(edit(at('abcd\n日本', 7), { type: 'up' }).cursor).toBe(4)
})

test('home and end are of the line', () => {
  expect(edit(at('ab\ncd\nef', 4), { type: 'home' }).cursor).toBe(3)
  expect(edit(at('ab\ncd\nef', 4), { type: 'end' }).cursor).toBe(5)
})

test('word moves and deleteWord', () => {
  expect(edit(at('git commit  -m'), { type: 'wordLeft' }).cursor).toBe(12)
  expect(edit(at('git commit  -m', 12), { type: 'wordLeft' }).cursor).toBe(4)
  expect(edit(at('git commit  -m', 0), { type: 'wordRight' }).cursor).toBe(3)
  expect(edit(at('git commit  -m', 3), { type: 'wordRight' }).cursor).toBe(10)
  expect(edit(at('git commit  -m', 12), { type: 'deleteWord' })).toEqual({
    ...at('git -m', 4),
    cut: 'commit  ',
  })
  expect(edit(at('日本 語'), { type: 'deleteWord' })).toEqual({ ...at('日本 '), cut: '語' })
})

test('kill to the end or start of the line, and clear', () => {
  expect(edit(at('ab\ncdef\ng', 4), { type: 'killToEnd' })).toEqual({
    ...at('ab\nc\ng', 4),
    cut: 'def',
  })
  expect(edit(at('ab\ncdef\ng', 5), { type: 'killToStart' })).toEqual({
    ...at('ab\nef\ng', 3),
    cut: 'cd',
  })
  expect(edit(at('abc', 1), { type: 'clear' })).toEqual(at('', 0))
})

test('word moves step by grapheme, never landing inside one', () => {
  // A space followed by a combining accent is one grapheme.
  const text = 'a ́b'
  expect(edit(at(text, 4), { type: 'wordLeft' }).cursor).toBe(3)
  expect(edit(at(text, 0), { type: 'wordRight' }).cursor).toBe(1)
  expect(edit(at('ab 👍🏽x', 0), { type: 'wordRight' }).cursor).toBe(2)
  expect(edit(at('ab 👍🏽x'), { type: 'wordLeft' }).cursor).toBe(3)
})

test('a backspace that joins its neighbours leaves the cursor on a boundary', () => {
  // Deleting x joins two regional indicators into one flag.
  expect(edit(at('🇯x🇵', 3), { type: 'backspace' })).toEqual(at('🇯🇵', 0))
  expect(edit(at('🇯x🇵', 2), { type: 'delete' })).toEqual(at('🇯🇵', 0))
})

describe('a stand-in is one unit', () => {
  const stand = '[pasted 30 lines]'
  const atoms = [stand, '[image 1: a.png]']
  const text = `fix ${stand} now`
  const startOf = 4
  const endOf = 4 + stand.length

  test('backspace at its end removes it whole, and says what it cut', () => {
    expect(edit(at(text, endOf), { type: 'backspace' }, atoms)).toEqual({
      ...at('fix  now', 4),
      cut: stand,
    })
    // Delete at its start too.
    expect(edit(at(text, startOf), { type: 'delete' }, atoms)).toEqual({
      ...at('fix  now', 4),
      cut: stand,
    })
    // An ordinary backspace cuts nothing for yank.
    expect(edit(at(text), { type: 'backspace' }, atoms)).toEqual(at(`fix ${stand} no`))
  })

  test('ctrl+w, ctrl+k and ctrl+u across one take all of it, and say what they cut', () => {
    expect(edit(at(text, endOf), { type: 'deleteWord' }, atoms)).toEqual({
      ...at('fix  now', 4),
      cut: stand,
    })
    expect(edit(at(text, 6), { type: 'killToEnd' }, atoms)).toEqual({
      ...at('fix ', 4),
      cut: `${stand} now`,
    })
    expect(edit(at(text, endOf - 2), { type: 'killToStart' }, atoms)).toEqual({
      ...at(' now', 0),
      cut: `fix ${stand}`,
    })
    // Without stand-ins they still say what they cut.
    expect(edit(at('one two'), { type: 'deleteWord' })).toEqual({ ...at('one '), cut: 'two' })
  })

  test('the arrows step over it, and typing inside it lands after it', () => {
    expect(edit(at(text, startOf), { type: 'right' }, atoms).cursor).toBe(endOf)
    expect(edit(at(text, endOf), { type: 'left' }, atoms).cursor).toBe(startOf)
    expect(edit(at(text, endOf + 1), { type: 'wordLeft' }, atoms).cursor).toBe(startOf)
    expect(edit(at(text, startOf + 3), { type: 'insert', text: 'x' }, atoms)).toEqual(
      at(`fix ${stand}x now`, endOf + 1),
    )
  })

  test('it can never be sent broken: no edit leaves part of it', () => {
    const keys = ['backspace', 'delete', 'deleteWord', 'killToEnd', 'killToStart'] as const
    for (let cursor = 0; cursor <= text.length; cursor++) {
      for (const type of keys) {
        const out = edit(at(text, cursor), { type }, atoms).text
        expect(out.includes(stand) || !out.includes('[pasted')).toBe(true)
        expect(out.includes(stand) || !out.includes('lines]')).toBe(true)
      }
    }
  })
})
