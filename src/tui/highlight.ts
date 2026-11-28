// Code highlighting in weight and tone only (the design's first law keeps colour for what needs the
// person): comments faint and italic, strings in the second tone, keywords bold. A small lexer per
// language is enough for reading code in a terminal; it does not have to parse it.

import type { Line, Span } from './markdown.js'
import { inert } from './text.js'

interface Lang {
  comment?: string
  strings: string
  keywords: string
  /** Keywords in any case, as SQL takes them. */
  anyCase?: boolean
}

const C_COMMENT = String.raw`//[^\n]*|/\*[\s\S]*?(?:\*/|$)`
// A string may be left open at the end of its line, as it is while someone is still typing it.
const DOUBLE = String.raw`"(?:[^"\\\n]|\\.)*"?`
const SINGLE = String.raw`'(?:[^'\\\n]|\\.)*'?`
const BACKTICK = String.raw`\`(?:[^\`\\]|\\[\s\S])*\`?`
const HASH_COMMENT = '#[^\\n]*'
const BLOCK_COMMENT = String.raw`/\*[\s\S]*?(?:\*/|$)`
const TRIPLE = String.raw`"""[\s\S]*?(?:"""|$)`
// Strings closed on their line: in markup and SQL an apostrophe in prose is not a string's start.
const CLOSED = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`
// A quote CLOSED could not close is plain to the end of its line, taken in one step: left to be
// taken a character at a time, each quote after it would be scanned to the line's end again.
const UNCLOSED = String.raw`"(?:[^"\\\n]|\\.)*|'(?:[^'\\\n]|\\.)*`
const C_TYPES =
  'int char void long short float double unsigned signed const static struct union enum typedef return if else for while do switch case default break continue sizeof goto extern'

const JS: Lang = {
  comment: C_COMMENT,
  strings: `${DOUBLE}|${SINGLE}|${BACKTICK}`,
  keywords:
    'const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of void delete yield this super null undefined true false interface type enum implements as readonly public private protected static declare keyof satisfies',
}
const LANGS: Record<string, Lang> = {
  js: JS,
  py: {
    comment: '#[^\\n]*',
    strings: String.raw`"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|${DOUBLE}|${SINGLE}`,
    keywords:
      'def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield None True False global nonlocal async await assert del match case',
  },
  sh: {
    // A hash starts a comment only at the start of a word: `${#a}` and `a#b` are not comments.
    comment: String.raw`(?<!\S)#[^\n]*`,
    strings: String.raw`"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?`,
    keywords:
      'if then else elif fi for while until do done case esac in function return local export select time',
  },
  json: { strings: DOUBLE, keywords: 'true false null' },
  go: {
    comment: C_COMMENT,
    strings: `${DOUBLE}|${SINGLE}|\`[^\`]*\`?`,
    keywords:
      'package import func return if else for range switch case default break continue go defer chan map struct interface type var const select fallthrough goto nil true false',
  },
  rust: {
    comment: C_COMMENT,
    // A character literal is exactly one character, so a lifetime such as 'a is left alone.
    strings: String.raw`${DOUBLE}|'(?:[^'\\\n]|\\[^\n]+?)'`,
    keywords:
      'fn let mut pub struct enum impl trait use mod crate self Self super return if else match for while loop in break continue as ref move where async await dyn const static unsafe extern type true false',
  },
  c: { comment: C_COMMENT, strings: `${DOUBLE}|${SINGLE}`, keywords: `${C_TYPES} NULL` },
  cpp: {
    comment: C_COMMENT,
    strings: `${DOUBLE}|${SINGLE}`,
    keywords: `${C_TYPES} class public private protected virtual template typename namespace using new delete this nullptr true false auto bool try catch throw operator override`,
  },
  java: {
    comment: C_COMMENT,
    strings: `${TRIPLE}|${DOUBLE}|${SINGLE}`,
    keywords:
      'class interface enum extends implements import package public private protected static final abstract void int long double float boolean char byte short return if else for while do switch case default break continue new this super null true false try catch finally throw throws var record instanceof synchronized',
  },
  kotlin: {
    comment: C_COMMENT,
    strings: `${TRIPLE}|${DOUBLE}|${SINGLE}`,
    keywords:
      'fun val var class object interface data sealed enum open override private public internal protected return if else when for while do in is as import package null true false try catch finally throw this super companion suspend',
  },
  csharp: {
    comment: C_COMMENT,
    strings: `${DOUBLE}|${SINGLE}`,
    keywords:
      'using namespace class struct interface enum record public private protected internal static readonly const void int long double float bool char string var return if else for foreach in while do switch case default break continue new this base null true false try catch finally throw async await get set override virtual abstract sealed',
  },
  swift: {
    comment: C_COMMENT,
    strings: `${TRIPLE}|${DOUBLE}`,
    keywords:
      'func let var class struct enum protocol extension import return if else guard for in while repeat switch case default break continue nil true false self Self init try catch throw throws async await public private internal static override',
  },
  ruby: {
    comment: HASH_COMMENT,
    strings: `${DOUBLE}|${SINGLE}`,
    keywords:
      'def end class module if elsif else unless while until for in do return yield begin rescue ensure raise case when then self nil true false and or not require super break next lambda',
  },
  php: {
    comment: `${C_COMMENT}|${HASH_COMMENT}`,
    strings: `${DOUBLE}|${SINGLE}`,
    keywords:
      'function return if else elseif for foreach while do switch case default break continue class interface trait extends implements new public private protected static const echo use namespace try catch finally throw null true false array fn match yield abstract final',
  },
  sql: {
    comment: `--[^\\n]*|${BLOCK_COMMENT}`,
    strings: CLOSED,
    anyCase: true,
    keywords:
      'select from where and or not insert into values update set delete create table drop alter add index on join left right inner outer group by order having limit offset as distinct null is in exists primary key foreign references default union all case when then else end begin commit rollback with returning like between',
  },
  yaml: {
    comment: String.raw`(?<!\S)#[^\n]*`,
    strings: CLOSED,
    keywords: 'true false null yes no on off',
  },
  toml: { comment: HASH_COMMENT, strings: `${TRIPLE}|${CLOSED}`, keywords: 'true false' },
  css: {
    comment: BLOCK_COMMENT,
    strings: CLOSED,
    keywords: 'important media import supports keyframes font-face inherit initial unset none auto',
  },
  html: {
    comment: String.raw`<!--[\s\S]*?(?:-->|$)`,
    strings: CLOSED,
    keywords:
      'html head body div span a p script style link meta title img ul ol li table tr td th form input button label select option textarea section header footer nav main article aside svg path g xml',
  },
  lua: {
    comment: '--[^\\n]*',
    strings: `${DOUBLE}|${SINGLE}`,
    keywords:
      'and break do else elseif end false for function goto if in local nil not or repeat return then true until while',
  },
  // Any other language: strings closed on their line, nothing else.
  plain: { strings: CLOSED, keywords: '' },
}
const ALIASES: Record<string, string> = {
  ts: 'js',
  tsx: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  typescript: 'js',
  javascript: 'js',
  python: 'py',
  bash: 'sh',
  shell: 'sh',
  zsh: 'sh',
  golang: 'go',
  rs: 'rust',
  h: 'c',
  hpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  kt: 'kotlin',
  cs: 'csharp',
  rb: 'ruby',
  yml: 'yaml',
  scss: 'css',
  xml: 'html',
  svg: 'html',
}

const COMMENT: Omit<Span, 'text'> = { tone: 'text3', italic: true }
const STRING: Omit<Span, 'text'> = { tone: 'text2' }
const KEYWORD: Omit<Span, 'text'> = { bold: true }

const lexers = new Map<string, { re: RegExp; keywords: Set<string>; anyCase?: boolean }>()
function lexer(name: string) {
  let l = lexers.get(name)
  if (!l) {
    const lang = LANGS[name] ?? (LANGS.plain as Lang)
    const parts = [
      lang.comment && `(?<c>${lang.comment})`,
      `(?<s>${lang.strings})`,
      '(?<w>[A-Za-z_$][\\w$]*)',
      lang.strings.includes(CLOSED) && UNCLOSED,
    ]
    l = {
      // A run that cannot start a comment, a string or a word is plain and taken whole.
      re: new RegExp(`${parts.filter(Boolean).join('|')}|[^A-Za-z_$"'\`/#<-]+|[\\s\\S]`, 'g'),
      keywords: new Set(
        lang.anyCase ? lang.keywords.toUpperCase().split(' ') : lang.keywords.split(' '),
      ),
      anyCase: lang.anyCase,
    }
    lexers.set(name, l)
  }
  return l
}

/** One `Line` a source line. */
export function highlight(code: string, lang: string): Line[] {
  const text = inert(code)
  const key = lang.toLowerCase()
  if (key === 'diff' || key === 'patch')
    return text.split('\n').map((line): Line => {
      if (!line) return []
      if (line.startsWith('+')) return [{ text: line, tone: 'ok' }]
      if (line.startsWith('-')) return [{ text: line, tone: 'text3' }]
      return [{ text: line }]
    })

  const { re, keywords, anyCase } = lexer(ALIASES[key] ?? (key in LANGS ? key : 'plain'))
  const lines: Line[] = [[]]
  const put = (s: string, style: Omit<Span, 'text'>) => {
    s.split('\n').forEach((part, i) => {
      if (i > 0) lines.push([])
      if (!part) return
      const line = lines.at(-1) as Line
      const last = line.at(-1)
      // Plain characters arrive one at a time; join them into one span.
      if (last && Object.keys(style).length === 0 && Object.keys(last).length === 1)
        last.text += part
      else line.push({ text: part, ...style })
    })
  }
  for (const m of text.matchAll(re)) {
    const g = m.groups ?? {}
    if (g.c) put(m[0], COMMENT)
    else if (g.s) put(m[0], STRING)
    else if (g.w && keywords.has(anyCase ? g.w.toUpperCase() : g.w)) put(m[0], KEYWORD)
    else put(m[0], {})
  }
  return lines
}
