import { expect, test } from 'vitest'
import { highlight } from '../../src/tui/highlight.js'

test('ts: keywords bold, strings text2, comments text3 italic, the rest plain', () => {
  expect(highlight('const a = "x" // note', 'ts')).toEqual([
    [
      { text: 'const', bold: true },
      { text: ' a = ' },
      { text: '"x"', tone: 'text2' },
      { text: ' ' },
      { text: '// note', tone: 'text3', italic: true },
    ],
  ])
})

test('one line a source line, a block comment carried across lines', () => {
  const lines = highlight('/* a\nb */ return 1\n\nx', 'js')
  expect(lines).toHaveLength(4)
  expect(lines[0]).toEqual([{ text: '/* a', tone: 'text3', italic: true }])
  expect(lines[1]).toEqual([
    { text: 'b */', tone: 'text3', italic: true },
    { text: ' ' },
    { text: 'return', bold: true },
    { text: ' 1' },
  ])
  expect(lines[2]).toEqual([])
  expect(lines[3]).toEqual([{ text: 'x' }])
})

test('an identifier holding a keyword is not one', () => {
  expect(highlight('constant', 'ts')).toEqual([[{ text: 'constant' }]])
})

test('py: hash comments and triple-quoted strings', () => {
  expect(highlight('def f(): # hi', 'python')[0]).toEqual([
    { text: 'def', bold: true },
    { text: ' f(): ' },
    { text: '# hi', tone: 'text3', italic: true },
  ])
  expect(highlight('"""a\nb"""', 'py')).toEqual([
    [{ text: '"""a', tone: 'text2' }],
    [{ text: 'b"""', tone: 'text2' }],
  ])
})

test('sh: a hash inside a word is not a comment', () => {
  expect(highlight('echo a#b # n', 'bash')[0]).toEqual([
    { text: 'echo a#b ' },
    { text: '# n', tone: 'text3', italic: true },
  ])
  expect(
    highlight('if true; then x; fi', 'sh')[0]
      ?.filter((s) => s.bold)
      .map((s) => s.text),
  ).toEqual(['if', 'then', 'fi'])
})

test('json, go and rust', () => {
  expect(highlight('{"a": true}', 'json')[0]).toEqual([
    { text: '{' },
    { text: '"a"', tone: 'text2' },
    { text: ': ' },
    { text: 'true', bold: true },
    { text: '}' },
  ])
  expect(highlight('func main() {}', 'go')[0]?.[0]).toEqual({ text: 'func', bold: true })
  // A lifetime is not a character literal.
  expect(highlight("fn f<'a>(x: &'a str) -> char { 'c' }", 'rust')[0]).toEqual([
    { text: 'fn', bold: true },
    { text: " f<'a>(x: &'a str) -> char { " },
    { text: "'c'", tone: 'text2' },
    { text: ' }' },
  ])
})

test('diff: added lines ok, removed lines text3', () => {
  expect(highlight('-a\n+b\n c', 'diff')).toEqual([
    [{ text: '-a', tone: 'text3' }],
    [{ text: '+b', tone: 'ok' }],
    [{ text: ' c' }],
  ])
})

test('an unknown language marks only strings', () => {
  expect(highlight('let x = "s" -- 1', 'haskell')).toEqual([
    [{ text: 'let x = ' }, { text: '"s"', tone: 'text2' }, { text: ' -- 1' }],
  ])
})

test('escape sequences in code come out inert', () => {
  expect(JSON.stringify(highlight('a\x1b[2Jb', 'ts'))).not.toContain('\\u001b')
})

test('the common languages, each by its name or an alias: a keyword bold, a comment italic', () => {
  const cases: [lang: string, code: string, keyword: string, comment: string][] = [
    ['c', 'return 0; /* done */', 'return', '/* done */'],
    ['h', 'static int x; // x', 'static', '// x'],
    ['cpp', 'template <typename T> // t', 'template', '// t'],
    ['hpp', 'namespace a {} // a', 'namespace', '// a'],
    ['cc', 'auto x = nullptr; // n', 'nullptr', '// n'],
    ['c++', 'class A {}; // A', 'class', '// A'],
    ['java', 'public class A {} // A', 'public', '// A'],
    ['kotlin', 'fun main() {} // m', 'fun', '// m'],
    ['kt', 'val x = 1 // x', 'val', '// x'],
    ['csharp', 'using System; // s', 'using', '// s'],
    ['cs', 'namespace A {} /* a */', 'namespace', '/* a */'],
    ['swift', 'guard let x else {} // g', 'guard', '// g'],
    ['ruby', 'def f; end # f', 'def', '# f'],
    ['rb', 'unless x then y end # u', 'unless', '# u'],
    ['php', '<?php function f() {} # f', 'function', '# f'],
    ['sql', "SELECT * FROM t WHERE a = 'x' -- all", 'SELECT', '-- all'],
    ['sql', 'select 1 /* one */', 'select', '/* one */'],
    ['yaml', 'enabled: true # on', 'true', '# on'],
    ['yml', 'a: null # none', 'null', '# none'],
    ['toml', 'debug = false # off', 'false', '# off'],
    ['css', 'a { color: red !important; } /* c */', 'important', '/* c */'],
    ['scss', '@media print { } /* p */', 'media', '/* p */'],
    ['html', '<div class="a"><!-- note --></div>', 'div', '<!-- note -->'],
    ['xml', '<svg><!-- s --></svg>', 'svg', '<!-- s -->'],
    ['svg', '<path d="M0"/><!-- p -->', 'path', '<!-- p -->'],
    ['lua', 'local x = nil -- x', 'local', '-- x'],
  ]
  for (const [lang, code, keyword, comment] of cases) {
    const spans = highlight(code, lang).flat()
    expect(spans, lang).toContainEqual({ text: keyword, bold: true })
    expect(spans, lang).toContainEqual({ text: comment, tone: 'text3', italic: true })
  }
})

test('a minus or a less-than in code is plain where it starts no comment', () => {
  expect(highlight('x = a - b < c', 'lua')).toEqual([[{ text: 'x = a - b < c' }]])
  expect(highlight("a = 'x'", 'sql')[0]).toContainEqual({ text: "'x'", tone: 'text2' })
})

test('a long line of unclosed quotes highlights in linear time, in every language that wants strings closed', () => {
  // Four times the line takes about four times as long, not sixteen; the fastest of three runs, and a
  // floor that keeps short runs out of a loaded machine's noise.
  const fastest = (n: number, lang: string) => {
    // Each quote's close is escaped, so every quote on the line is left open.
    const line = String.raw`a \" b \' `.repeat(n / 10)
    let best = Number.POSITIVE_INFINITY
    for (let i = 0; i < 3; i++) {
      const started = performance.now()
      highlight(line, lang)
      best = Math.min(best, performance.now() - started)
    }
    return best
  }
  for (const lang of ['sql', 'yaml', 'toml', 'css', 'html', 'text']) {
    const one = fastest(10_000, lang)
    const four = fastest(40_000, lang)
    expect(four, lang).toBeLessThan(Math.max(8 * one, 200))
  }
  // An unclosed quote leaves the rest of its line plain; strings before it are still strings.
  expect(highlight(`x = 'a' "open 'b'`, 'sql')).toEqual([
    [{ text: 'x = ' }, { text: `'a'`, tone: 'text2' }, { text: ` "open 'b'` }],
  ])
})
