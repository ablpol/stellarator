import { expect, test } from 'vitest'
import { type Line, renderMarkdown } from '../../src/tui/markdown.js'
import { width } from '../../src/tui/text.js'

const plain = (lines: Line[]) => lines.map((l) => l.map((s) => s.text).join(''))

test('paragraphs join soft breaks and are separated by one blank line', () => {
  expect(renderMarkdown('one\ntwo\n\n\nthree', 40)).toEqual([
    [{ text: 'one two' }],
    [],
    [{ text: 'three' }],
  ])
})

test('inline styles', () => {
  expect(renderMarkdown('a **b** *c* _d_ `e`', 40)).toEqual([
    [
      { text: 'a ' },
      { text: 'b', bold: true },
      { text: ' ' },
      { text: 'c', italic: true },
      { text: ' ' },
      { text: 'd', italic: true },
      { text: ' ' },
      { text: 'e', code: true, tone: 'text2' },
    ],
  ])
  // Underscores inside a word are not emphasis.
  expect(plain(renderMarkdown('call snake_case_name now', 40))).toEqual([
    'call snake_case_name now',
  ])
  expect(renderMarkdown('2 * 3 * 4', 40)).toEqual([[{ text: '2 * 3 * 4' }]])
})

test('links: the text underlined, the url dim unless the same', () => {
  expect(renderMarkdown('see [docs](https://x.io) or [https://y.io](https://y.io)', 80)).toEqual([
    [
      { text: 'see ' },
      { text: 'docs', underline: true },
      { text: ' (https://x.io)', dim: true },
      { text: ' or ' },
      { text: 'https://y.io', underline: true },
    ],
  ])
})

test('headings: bold, the first two levels underlined', () => {
  expect(renderMarkdown('# A\n## B\n### C', 40)).toEqual([
    [{ text: 'A', bold: true, underline: true }],
    [],
    [{ text: 'B', bold: true, underline: true }],
    [],
    [{ text: 'C', bold: true }],
  ])
})

test('nested lists with a dot bullet and numbers', () => {
  expect(plain(renderMarkdown('- a\n  - b\n    - c\n- d\n\n1. one\n2. two', 40))).toEqual([
    '· a',
    '  · b',
    '    · c',
    '· d',
    '',
    '1. one',
    '2. two',
  ])
})

test('a list item wraps under its own text', () => {
  expect(plain(renderMarkdown('- alpha beta gamma delta', 13))).toEqual([
    '· alpha beta',
    '  gamma delta',
  ])
})

test('quotes get a dim gutter, rules a dim line', () => {
  const q = renderMarkdown('> said\n> **this**', 20)
  expect(q).toEqual([[{ text: '│ ', dim: true }, { text: 'said ' }, { text: 'this', bold: true }]])
  expect(renderMarkdown('---', 5)).toEqual([[{ text: '─────', dim: true }]])
})

test('fenced code is indented, highlighted, and hard-wrapped, never word-wrapped', () => {
  const lines = renderMarkdown('```ts\nconst abc = 1\n```', 10)
  expect(plain(lines)).toEqual(['  const ab', '  c = 1'])
  expect(lines[0]?.[1]).toEqual({ text: 'const', bold: true })
  expect(lines.every((l) => width(l.map((s) => s.text).join('')) <= 10)).toBe(true)
})

test('a fence still open renders as code', () => {
  const lines = renderMarkdown('text\n\n```py\ndef f():\n    return', 40, { open: true })
  expect(plain(lines)).toEqual(['text', '', '  def f():', '      return'])
  expect(lines[2]?.[1]).toEqual({ text: 'def', bold: true })
})

test('an unclosed ** is bold to the end while streaming, literal once finished', () => {
  expect(renderMarkdown('so **bold', 40, { open: true })).toEqual([
    [{ text: 'so ' }, { text: 'bold', bold: true }],
  ])
  expect(renderMarkdown('so **bold', 40)).toEqual([[{ text: 'so **bold' }]])
})

test('a table: columns padded to fit, the header bold, a dim rule under it', () => {
  const lines = renderMarkdown('| a | bb |\n|---|---|\n| ccc | d |\n| e |', 40)
  expect(plain(lines)).toEqual(['a    bb', '───  ──', 'ccc  d', 'e'])
  expect(lines[0]?.filter((s) => s.text.trim()).every((s) => s.bold)).toBe(true)
  expect(lines[1]).toEqual([{ text: '───  ──', dim: true }])
  expect(lines[2]?.some((s) => s.bold)).toBe(false)
})

test('a table reads its alignment from the separator; inline marks are styled and not counted', () => {
  const lines = renderMarkdown('| l | c | r |\n|:--|:-:|--:|\n| **long** | `long` | long |', 40)
  expect(plain(lines)).toEqual([
    `l   ${'  '} c  ${'  '}   r`,
    '────  ────  ────',
    'long  long  long',
  ])
  expect(lines[2]?.find((s) => s.text === 'long')).toEqual({ text: 'long', bold: true })
  expect(lines[2]?.find((s) => s.code)).toEqual({ text: 'long', code: true, tone: 'text2' })
})

test('a pipe-less table is known by its separator row; an escaped pipe stays in its cell', () => {
  expect(plain(renderMarkdown('key | value\n--- | ---\na \\| b | 2', 40))).toEqual([
    'key    value',
    '─────  ─────',
    'a | b  2',
  ])
})

test('too wide: the widest column shrinks toward its longest word and its cells wrap inside it', () => {
  const source = '| name | what it does |\n|---|---|\n| x | runs the tests and reports |'
  const lines = plain(renderMarkdown(source, 20))
  expect(lines).toEqual([
    'name  what it does',
    '────  ──────────────',
    'x     runs the tests',
    '      and reports',
  ])
  // Wide characters are measured by the columns they take.
  const cjk = plain(
    renderMarkdown('| 名前 | 説明 |\n|---|---|\n| テスト | 全部の テストを 実行する |', 20),
  )
  expect(cjk[0]).toBe('名前    説明')
  for (const l of cjk) expect(width(l)).toBeLessThanOrEqual(20)
  expect(cjk.join('\n')).toContain('テストを')
})

test('a table that cannot fit even at its longest words is shown as its raw rows', () => {
  const source = '| alpha | beta |\n|---|---|\n| gamma | delta |'
  const lines = renderMarkdown(source, 10)
  expect(lines.every((l) => l.every((s) => s.tone === 'text2'))).toBe(true)
  expect(plain(lines)).toEqual(['| alpha | ', 'beta |', '|---|---|', '| gamma | ', 'delta |'])
  for (const l of plain(lines)) expect(width(l)).toBeLessThanOrEqual(10)
})

test('an escape character in a cell is made inert, and the columns still line up', () => {
  const lines = plain(renderMarkdown('| a | b |\n|---|---|\n| \x1b[31mred | x |', 40))
  expect(lines).toEqual([`a${' '.repeat(10)}b`, `${'─'.repeat(9)}  ─`, '^[[31mred  x'])
  expect(JSON.stringify(lines)).not.toContain('\\u001b')
})

test('a table still streaming without its separator stays raw; with it, it is a table', () => {
  expect(renderMarkdown('| a | b |\n', 40, { open: true })).toEqual([
    [{ text: '| a | b |', tone: 'text2' }],
  ])
  expect(plain(renderMarkdown('| a | b |\n|---|---|\n| 1 | 2', 40, { open: true }))).toEqual([
    'a  b',
    '─  ─',
    '1  2',
  ])
})

test('at 20 columns nothing overflows: a long run, CJK, emoji, nesting', () => {
  const source = [
    'x'.repeat(10_000),
    '',
    '日本語の文章はスペースなしで続きます',
    '',
    'emoji 👨‍👩‍👧 and 🇯🇵 in a sentence that wraps',
    '',
    '- a\n  - b\n    - c\n      - d\n        - deep nested item text',
    '',
    '> > quoted twice with words',
    '',
    `\`\`\`\n${'y'.repeat(100)}\n\`\`\``,
  ].join('\n')
  const lines = renderMarkdown(source, 20)
  for (const l of plain(lines)) expect(width(l)).toBeLessThanOrEqual(20)
  expect(plain(lines).filter((l) => l === 'x'.repeat(20))).toHaveLength(500)
})

test('escape sequences come out inert', () => {
  const out = JSON.stringify(
    renderMarkdown('a \x1b[2J **b\x1b]0;t\x07**\n\n```\n\x1b[31m\n```', 40),
  )
  expect(out).not.toContain('\\u001b')
  expect(out).not.toContain('\\u0007')
})

const fits = (lines: Line[], cols: number) => plain(lines).every((l) => width(l) <= cols)

test('thousands of quote marks render without running out of stack', () => {
  const lines = renderMarkdown(`${'>'.repeat(3000)} x`, 80)
  expect(fits(lines, 80)).toBe(true)
  expect(plain(lines).at(-1)?.endsWith('x')).toBe(true)
})

test('nested quotes never exceed the columns', () => {
  const lines = renderMarkdown('> '.repeat(12) + 'quote '.repeat(30), 20)
  expect(fits(lines, 20)).toBe(true)
  expect(plain(lines).join('').replace(/[│ ]/g, '')).toBe('quote'.repeat(30))
  expect(fits(renderMarkdown('> > a\n> b', 2), 2)).toBe(true)
})

test('a link url keeps one level of balanced parentheses', () => {
  expect(renderMarkdown('see [docs](https://x.com/a_(b)) now', 80)).toEqual([
    [
      { text: 'see ' },
      { text: 'docs', underline: true },
      { text: ' (https://x.com/a_(b))', dim: true },
      { text: ' now' },
    ],
  ])
})

test('list prefixes wider than the columns are clamped', () => {
  expect(fits(renderMarkdown('123456789012345678901234567890. item', 20), 20)).toBe(true)
  for (const cols of [1, 2, 3])
    expect(fits(renderMarkdown('- item\n  - two\n10. ten', cols), cols)).toBe(true)
})

const timed = (f: () => void) => {
  const t = performance.now()
  f()
  return performance.now() - t
}

test('long paragraphs render in linear time', () => {
  for (const unit of ['a ` ', '**a ', ' _x', '[a ', '[a](', '](b) '])
    expect(timed(() => renderMarkdown(unit.repeat(200_000 / unit.length), 80))).toBeLessThan(1000)
  for (const unit of ['a ` ', '**a ', ' _x', '[a '])
    expect(
      timed(() => renderMarkdown(unit.repeat(200_000 / unit.length), 80, { open: true })),
    ).toBeLessThan(1000)
})

test('a realistic 200 KB reply renders quickly', () => {
  const section = [
    '## Changes',
    '',
    'The **total** ignored `qty`, so see [the docs](https://example.com/docs) and _this_ note.',
    '',
    '- first item with `code`',
    '  - nested *item*',
    '',
    '> a quote',
    '',
    '```ts',
    'const total = items.reduce((s, i) => s + i.price * i.qty, 0)',
    '```',
    '',
  ].join('\n')
  const doc = section.repeat(Math.ceil(200_000 / section.length))
  renderMarkdown(section, 80) // warm up
  expect(timed(() => renderMarkdown(doc, 80))).toBeLessThan(1000)
})

test('a quote of 200,000 lines renders', () => {
  expect(fits(renderMarkdown('> a\n'.repeat(200_000), 80), 80)).toBe(true)
})

test('a masked key (****) shows as **** wherever it stands, never as an empty bold span', () => {
  expect(plain(renderMarkdown('Here: **** and ghp_x', 80))).toEqual(['Here: **** and ghp_x'])
  expect(plain(renderMarkdown('KEY=****; then ****.', 80))).toEqual(['KEY=****; then ****.'])
  expect(plain(renderMarkdown('two keys: ********', 80))).toEqual(['two keys: ********'])
  // Bold beside it is still bold.
  expect(renderMarkdown('**bold** and ****', 80)).toEqual([
    [{ text: 'bold', bold: true }, { text: ' and ****' }],
  ])
})
