import { expect, test } from 'vitest'
import { diffLines, diffStat, hunks, marked } from '../../src/tui/diff.js'

test('the design sketch edit is one del and one add', () => {
  const before = 'return items.reduce((s, i) => s + i.price, 0)'
  const after = 'return items.reduce((s, i) => s + i.price * i.qty, 0)'
  const d = diffLines(before, after)
  expect(d).toEqual([
    { kind: 'del', text: before },
    { kind: 'add', text: after },
  ])
  expect(diffStat(d)).toEqual({ added: 1, removed: 1 })
})

test('unchanged lines around a change stay same', () => {
  expect(diffLines('a\nb\nc\nd', 'a\nB\nc\nd\ne')).toEqual([
    { kind: 'same', text: 'a' },
    { kind: 'del', text: 'b' },
    { kind: 'add', text: 'B' },
    { kind: 'same', text: 'c' },
    { kind: 'same', text: 'd' },
    { kind: 'add', text: 'e' },
  ])
})

test('a new file is all adds, and a final newline is not a line', () => {
  const d = diffLines('', 'one\ntwo\n')
  expect(d).toEqual([
    { kind: 'add', text: 'one' },
    { kind: 'add', text: 'two' },
  ])
  expect(diffStat(d)).toEqual({ added: 2, removed: 0 })
  expect(diffLines('x\n', 'x\n')).toEqual([{ kind: 'same', text: 'x' }])
})

test('over 2,000 changed lines: all dels, then all adds', () => {
  const before = Array.from({ length: 1200 }, (_, i) => `a${i}`).join('\n')
  const after = Array.from({ length: 1200 }, (_, i) =>
    i % 2 === 0 || i === 1199 ? `b${i}` : `a${i}`,
  ).join('\n')
  const d = diffLines(before, after)
  expect(d).toHaveLength(2400)
  expect(d.slice(0, 1200).every((l) => l.kind === 'del')).toBe(true)
  expect(d.slice(1200).every((l) => l.kind === 'add')).toBe(true)
})

test('a small change in a long file still gives a real diff', () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`)
  const changed = [...lines]
  changed[1500] = 'changed'
  const d = diffLines(lines.join('\n'), changed.join('\n'))
  expect(diffStat(d)).toEqual({ added: 1, removed: 1 })
})

test('hunks keep each changed run with 3 lines around it and a gap row between them', () => {
  const before = Array.from({ length: 30 }, (_, i) => `l${i + 1}`)
  const after = before.map((l) => (l === 'l2' ? 'L2' : l === 'l20' ? 'L20' : l))
  after.splice(23, 0, 'new')
  const same = (n: number) => ({ kind: 'same', text: `l${n}` })
  expect(hunks(diffLines(before.join('\n'), after.join('\n')))).toEqual({
    startLine: 1,
    lines: [
      same(1),
      { kind: 'del', text: 'l2' },
      { kind: 'add', text: 'L2' },
      same(3),
      same(4),
      same(5),
      { kind: 'gap', skip: 11 },
      same(17),
      same(18),
      same(19),
      { kind: 'del', text: 'l20' },
      { kind: 'add', text: 'L20' },
      // Two runs this close share their context rather than a gap of one line.
      same(21),
      same(22),
      same(23),
      { kind: 'add', text: 'new' },
      same(24),
      same(25),
      same(26),
    ],
  })
  expect(hunks(diffLines('a\n', 'a\n'))).toEqual({ lines: [] })
})

test('any diff gives back both texts: before from same and del, after from same and add', () => {
  let seed = 7
  const pick = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return 'abcd'[seed % 4] as string
  }
  for (let n = 0; n < 300; n++) {
    const before = Array.from({ length: n % 13 }, pick)
    const after = Array.from({ length: (n * 7) % 11 }, pick)
    const d = diffLines(before.join('\n'), after.join('\n'))
    const text = (keep: string) =>
      d.flatMap((l) => ((l.kind === 'same' || l.kind === keep) && 'text' in l ? [l.text] : []))
    expect(text('del')).toEqual(before)
    expect(text('add')).toEqual(after)
  }
  // The changes are what count, not the file: two far apart in 20,000 lines are found exactly.
  const long = Array.from({ length: 20_000 }, (_, i) => `l${i}`)
  const changed = long.map((l) => (l === 'l3' ? 'x' : l === 'l19990' ? 'y' : l))
  expect(diffStat(diffLines(long.join('\n'), changed.join('\n')))).toEqual({ added: 2, removed: 2 })
})

test('past 1,000 scattered changes the search gives up: every removed line, then every added one', () => {
  const before = Array.from({ length: 3000 }, (_, i) => `line ${i}`)
  const after = before.map((line, i) => (i % 2 === 0 ? `${line} changed` : line))
  const d = diffLines(`${before.join('\n')}\n`, `${after.join('\n')}\n`)
  const kinds = d.map((l) => l.kind)
  expect(kinds.lastIndexOf('del')).toBeLessThan(kinds.indexOf('add'))
  // The unchanged last line stays outside the change.
  expect(d.filter((l) => l.kind === 'del')).toHaveLength(2999)
  expect(d.filter((l) => l.kind === 'add')).toHaveLength(2999)
  expect(d.at(-1)).toEqual({ kind: 'same', text: 'line 2999' })
})

test('a change at line 150 of 200 is one hunk after a gap, numbered from its first line', () => {
  const before = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`)
  const after = before.map((l, i) => (i === 149 ? 'changed' : l))
  const { startLine, lines } = hunks(diffLines(before.join('\n'), after.join('\n')))
  expect(startLine).toBe(147)
  expect(lines.map((l) => l.kind)).toEqual([
    'same',
    'same',
    'same',
    'del',
    'add',
    'same',
    'same',
    'same',
  ])
})

test('a changed line marks only the words that changed', () => {
  expect(marked(diffLines('const a = 1', 'const a = 2'))).toEqual([
    { kind: 'del', text: 'const a = 1', marks: [[10, 11]] },
    { kind: 'add', text: 'const a = 2', marks: [[10, 11]] },
  ])
  // Words put in mark only themselves on the added line, without the spaces at either end.
  const before = '  return items.reduce((sum, item) => sum + item.price, 0)'
  const after = '  return items.reduce((sum, item) => sum + item.price * item.qty, 0)'
  const [del, add] = marked(diffLines(before, after))
  expect(del).toEqual({ kind: 'del', text: before })
  expect(add).toEqual({ kind: 'add', text: after, marks: [[54, 64]] })
  expect(after.slice(54, 64)).toBe('* item.qty')
  // Paired in order within a block: the second removed line with the second added one.
  expect(marked(diffLines('a = 1\nb = 2\n', 'a = 1;\nb = 3\n'))).toEqual([
    { kind: 'del', text: 'a = 1' },
    { kind: 'del', text: 'b = 2', marks: [[4, 5]] },
    { kind: 'add', text: 'a = 1;', marks: [[5, 6]] },
    { kind: 'add', text: 'b = 3', marks: [[4, 5]] },
  ])
})

test('words in any script are compared whole, so a long Russian line still gets its marks', () => {
  expect(marked(diffLines('Привет мир, как дело', 'Привет мир, как тело'))).toEqual([
    { kind: 'del', text: 'Привет мир, как дело', marks: [[16, 20]] },
    { kind: 'add', text: 'Привет мир, как тело', marks: [[16, 20]] },
  ])
  const line = Array.from({ length: 30 }, () => 'заголовок').join(' ')
  const [, add] = marked(diffLines(line, `${line} конец`))
  expect(add).toEqual({
    kind: 'add',
    text: `${line} конец`,
    marks: [[line.length + 1, line.length + 6]],
  })
})

test('no marks where they would not help: nothing in common, or a block of more than 3 lines', () => {
  expect(marked(diffLines('alpha beta', 'gamma delta'))).toEqual([
    { kind: 'del', text: 'alpha beta' },
    { kind: 'add', text: 'gamma delta' },
  ])
  const four = (n: number) => Array.from({ length: 4 }, (_, i) => `x = ${i + n}`).join('\n')
  expect(marked(diffLines(four(0), four(10))).some((l) => 'marks' in l)).toBe(false)
  // A very long line is shown without marks rather than held up.
  const long = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(' ')
  expect(marked(diffLines(long, `${long} end`)).some((l) => 'marks' in l)).toBe(false)
})
