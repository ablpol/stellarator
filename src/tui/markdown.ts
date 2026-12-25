// Markdown from the model turned into styled, wrapped lines for the terminal. It covers what replies
// use (paragraphs, headings, emphasis, code, links, lists, quotes, rules, fences, tables) and stays
// readable while the text is still arriving: an open fence or an open `**` closes at the end.

import { highlight } from './highlight.js'
import { hardWrap, inert, truncate, width, wrap } from './text.js'
import type { Ground, Tone } from './theme.js'

export type Span = {
  text: string
  bold?: true
  italic?: true
  dim?: true
  underline?: true
  code?: true
  tone?: Tone
  /** What it stands on; markdown sets none. */
  ground?: Ground
}
export type Line = Span[]
type Style = Omit<Span, 'text'>

export const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/
const TABLE = /^\s*\|/
const QUOTE = /^\s*>/
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/

export const isClose = (line: string, mark: string) => {
  const t = line.trim()
  return t.length >= mark.length && t === (mark[0] ?? '').repeat(t.length)
}
const startsBlock = (line: string) =>
  [FENCE, RULE, HEADING, TABLE, QUOTE, ITEM].some((re) => re.test(line))

const same = (a: Style, b: Style) =>
  a.bold === b.bold &&
  a.italic === b.italic &&
  a.dim === b.dim &&
  a.underline === b.underline &&
  a.code === b.code &&
  a.tone === b.tone

/** Adds text to a line, joining it to the last span when the style is the same. */
function put(line: Line, text: string, style: Style) {
  if (!text) return
  const last = line.at(-1)
  if (last && same(last, style)) last.text += text
  else line.push({ text, ...style })
}

const PLAIN = /[^\\`[*_]+/y
const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c)

// Longer than this a url is not one, and stopping keeps a page of `[a](` from being slow.
const MAX_URL = 2048

/** `[label](url)` at `i`, the url holding at most one level of balanced parentheses. */
function linkAt(text: string, i: number, next: (needle: string, from: number) => number) {
  const close = next('](', i + 1)
  const newline = next('\n', i + 1)
  if (close < 0 || next(']', i + 1) !== close || (newline >= 0 && newline < close)) return null
  let depth = 0
  for (let j = close + 2; j < text.length && j < close + 2 + MAX_URL; j++) {
    const c = text[j] ?? ''
    if (/\s/.test(c)) return null
    if (c === '(') {
      if (++depth > 1) return null
    } else if (c === ')') {
      if (depth-- === 0)
        return { label: text.slice(i + 1, close), url: text.slice(close + 2, j), end: j + 1 }
    }
  }
  return null
}

/** Inline Markdown to spans. With `open`, an emphasis or code span still unclosed runs to the end. */
function inline(text: string, open: boolean, base: Style = {}): Line {
  // Every search below looks ahead from a position that only moves forward, so each needle's
  // last answer stays good until the position passes it: the whole walk stays linear.
  const found = new Map<string, { from: number; at: number }>()
  const next = (needle: string, from: number) => {
    const last = found.get(needle)
    if (last && last.from <= from && (last.at < 0 || last.at >= from)) return last.at
    const at = text.indexOf(needle, from)
    found.set(needle, { from, at })
    return at
  }
  const out: Line = []
  let bold = false
  let italic = false
  const style = (): Style => ({
    ...base,
    ...(bold ? { bold: true as const } : {}),
    ...(italic ? { italic: true as const } : {}),
  })
  let i = 0
  while (i < text.length) {
    const c = text[i] ?? ''
    PLAIN.lastIndex = i
    const plain = PLAIN.exec(text)
    if (plain) {
      put(out, plain[0], style())
      i += plain[0].length
      continue
    }
    if (c === '\\' && /[!-/:-@[-`{-~]/.test(text[i + 1] ?? '')) {
      put(out, text[i + 1] ?? '', style())
      i += 2
      continue
    }
    if (c === '`') {
      let k = 1
      while (text[i + k] === '`') k++
      const close = next('`'.repeat(k), i + k)
      if (close >= 0 || open) {
        const end = close >= 0 ? close : text.length
        put(out, text.slice(i + k, end), { ...style(), code: true, tone: 'text2' })
        i = end + k
      } else {
        put(out, '`'.repeat(k), style())
        i += k
      }
      continue
    }
    if (c === '[') {
      const link = linkAt(text, i, next)
      if (link) {
        put(out, link.label, { ...style(), underline: true })
        if (link.url !== link.label) put(out, ` (${link.url})`, { ...base, dim: true })
        i = link.end
      } else {
        put(out, c, style())
        i++
      }
      continue
    }
    // Four or more stars are text, never emphasis: a key in use is masked as ****, which must show.
    if (c === '*' && text.startsWith('****', i)) {
      let k = 4
      while (text[i + k] === '*') k++
      put(out, text.slice(i, i + k), style())
      i += k
      continue
    }
    // `*` or `_`: two toggle bold, one italic. An underscore inside a word is just an underscore.
    const double = text[i + 1] === c
    const mark = double ? c + c : c
    const after = text[i + mark.length]
    const intraword = c === '_' && isWordChar(text[i - 1]) && isWordChar(after)
    const on = double ? bold : italic
    const closes = next(mark, i + mark.length) >= 0 || open
    if (!intraword && (on || (closes && after !== undefined && !/\s/.test(after)))) {
      if (double) bold = !bold
      else italic = !italic
    } else {
      put(out, mark, style())
    }
    i += mark.length
  }
  return out
}

/** Wraps a styled line, keeping each span's style across the breaks. */
function wrapLine(line: Line, cols: number, hard = false): Line[] {
  const text = line.map((s) => s.text).join('')
  const out: Line[] = []
  let at = 0
  // The rows and the spans both move forward, so each span is visited about once.
  let span = 0
  let spanStart = 0
  for (const row of hard ? hardWrap(text, cols) : wrap(text, cols)) {
    while (!text.startsWith(row, at)) at++ // past the spaces dropped at a break
    const end = at + row.length
    while (span < line.length && spanStart + (line[span]?.text.length ?? 0) <= at) {
      spanStart += line[span]?.text.length ?? 0
      span++
    }
    const part: Line = []
    for (let k = span, start = spanStart; k < line.length && start < end; k++) {
      const { text: t, ...style } = line[k] as Span
      put(
        part,
        t.slice(Math.max(at, start) - start, Math.min(end, start + t.length) - start),
        style,
      )
      start += t.length
    }
    out.push(part)
    at = end
  }
  return out
}

// ---- tables ----

type Align = 'left' | 'center' | 'right'
/** Between two columns. */
const COLUMN_GAP = 2
const SEPARATOR_CELL = /^:?-+:?$/
/** A `|` no backslash escapes. */
const hasPipe = (line: string) => /(?:^|[^\\])\|/.test(line)

/** A row's cells: split at each unescaped `|`, the outer ones dropped; `\|` stays for `inline`. */
function cellsOf(line: string): string[] {
  let t = line.trim()
  if (t.startsWith('|')) t = t.slice(1)
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1)
  const cells: string[] = []
  let cell = ''
  for (let i = 0; i < t.length; i++) {
    const c = t[i] ?? ''
    if (c === '\\' && t[i + 1] === '|') {
      cell += '\\|'
      i++
    } else if (c === '|') {
      cells.push(cell.trim())
      cell = ''
    } else cell += c
  }
  cells.push(cell.trim())
  return cells
}

/** The columns' alignment, when `line` is a separator row for `n` columns; else null. */
function alignsOf(line: string, n: number): Align[] | null {
  if (!hasPipe(line) && n > 1) return null
  const cells = cellsOf(line)
  if (cells.length !== n || !cells.every((c) => SEPARATOR_CELL.test(c))) return null
  return cells.map((c) =>
    c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left',
  )
}

/** True when `line` is the separator row of a table whose header is `header`. */
export function separates(header: string, line: string): boolean {
  return hasPipe(header) && alignsOf(line, cellsOf(header).length) !== null
}

/** True when `line` goes on a table above it: a row that is not blank and holds a `|`. */
export const continuesTable = (line: string) => line.trim() !== '' && hasPipe(line)

const textOf = (line: Line) => line.map((s) => s.text).join('')

/**
 * A table as aligned columns in `cols`: when too wide, the widest column gives a column at a time,
 * down to its longest word, and its cells wrap inside it. Null when even that cannot fit.
 */
function tableLines(rows: string[][], aligns: Align[], cols: number, open: boolean): Line[] | null {
  const cells = rows.map((row, r) =>
    aligns.map((_, c) => inline(row[c] ?? '', open, r === 0 ? { bold: true } : {})),
  )
  const natural = aligns.map((_, c) =>
    Math.max(1, ...cells.map((row) => width(textOf(row[c] ?? [])))),
  )
  const least = aligns.map((_, c) =>
    Math.max(
      1,
      ...cells.flatMap((row) =>
        textOf(row[c] ?? [])
          .split(/\s+/)
          .map(width),
      ),
    ),
  )
  const room = cols - COLUMN_GAP * (aligns.length - 1)
  if (least.reduce((a, b) => a + b, 0) > room) return null
  const widths = [...natural]
  for (let over = widths.reduce((a, b) => a + b, 0) - room; over > 0; over--) {
    let widest = -1
    widths.forEach((w, c) => {
      if (w > (least[c] ?? 1) && (widest < 0 || w > (widths[widest] ?? 0))) widest = c
    })
    widths[widest] = (widths[widest] ?? 1) - 1
  }
  const out: Line[] = []
  cells.forEach((row, r) => {
    const wrapped = row.map((cell, c) => wrapLine(cell, widths[c] ?? 1))
    const height = Math.max(...wrapped.map((w) => w.length))
    for (let k = 0; k < height; k++) {
      const line: Line = []
      wrapped.forEach((parts, c) => {
        const part = parts[k] ?? []
        const pad = (widths[c] ?? 0) - width(textOf(part))
        const before =
          aligns[c] === 'right' ? pad : aligns[c] === 'center' ? Math.floor(pad / 2) : 0
        put(line, `${c > 0 ? ' '.repeat(COLUMN_GAP) : ''}${' '.repeat(before)}`, {})
        for (const { text, ...style } of part) put(line, text, style)
        put(line, ' '.repeat(pad - before), {})
      })
      // No padding after the last cell: a row is as long as what it shows.
      while (line.length && !line.at(-1)?.text.trim()) line.pop()
      const last = line.at(-1)
      if (last && !last.bold && !last.code && !last.italic && !last.underline)
        last.text = last.text.trimEnd()
      out.push(line)
    }
    if (r === 0)
      out.push([{ text: widths.map((w) => '─'.repeat(w)).join(' '.repeat(COLUMN_GAP)), dim: true }])
  })
  return out
}

/** Markdown to styled lines, wrapped to `cols`. `open: true` means the text is still arriving. */
export function renderMarkdown(source: string, cols: number, o: { open?: boolean } = {}): Line[] {
  const open = o.open ?? false
  const w = Math.max(1, cols)
  const lines = inert(source).split('\n')
  const out: Line[] = []
  const block = (ls: Line[]) => {
    if (out.length) out.push([])
    out.push(...ls)
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (!line.trim()) {
      i++
      continue
    }
    const fence = FENCE.exec(line)
    if (fence) {
      const mark = fence[1] ?? '```'
      const body: string[] = []
      for (i++; i < lines.length && !isClose(lines[i] ?? '', mark); i++) body.push(lines[i] ?? '')
      i++ // the closing fence; a fence still open just ends with the text
      const inner = Math.max(1, w - 2)
      block(
        highlight(body.join('\n'), fence[2] ?? '').flatMap((l) =>
          wrapLine(l, inner, true).map((row): Line => (row.length ? [{ text: '  ' }, ...row] : [])),
        ),
      )
      continue
    }
    if (RULE.test(line)) {
      block([[{ text: '─'.repeat(w), dim: true }]])
      i++
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      const level = heading[1]?.length ?? 1
      const base: Style = level <= 2 ? { bold: true, underline: true } : { bold: true }
      block(wrapLine(inline(heading[2] ?? '', open, base), w))
      i++
      continue
    }
    // A table is known by the separator row under its header: until then (still streaming, or no
    // table at all) pipe rows show as written.
    const aligns = hasPipe(line) ? alignsOf(lines[i + 1] ?? '', cellsOf(line).length) : null
    if (aligns) {
      let end = i + 2
      while (end < lines.length && continuesTable(lines[end] ?? '')) end++
      const rows = [line, ...lines.slice(i + 2, end)].map(cellsOf)
      block(
        tableLines(rows, aligns, w, open) ??
          lines.slice(i, end).flatMap((l) => wrapLine([{ text: l, tone: 'text2' }], w, true)),
      )
      i = end
      continue
    }
    if (TABLE.test(line) || QUOTE.test(line)) {
      const re = TABLE.test(line) ? TABLE : QUOTE
      const group: string[] = []
      while (i < lines.length && re.test(lines[i] ?? '')) group.push(lines[i++] ?? '')
      if (re === TABLE) {
        block(group.flatMap((l) => wrapLine([{ text: l, tone: 'text2' }], w, true)))
      } else {
        // Strip the marks every line shares in one pass, and draw only the gutters that leave the
        // text a column: deeper levels are shown flat rather than overflowing or recursing.
        const depth = group.reduce(
          (d, l) => Math.min(d, (/^(?:\s*>)+/.exec(l)?.[0] ?? '').split('>').length - 1),
          Number.POSITIVE_INFINITY,
        )
        const drawn = Math.min(depth, Math.floor((w - 1) / 2))
        const strip = drawn === 0 ? /^(?:\s*>)+ ?/ : new RegExp(`^(?:\\s*>){${depth}} ?`)
        const inner = group.map((l) => l.replace(strip, '')).join('\n')
        const gutter: Span = { text: '│ '.repeat(drawn), dim: true }
        const rows = renderMarkdown(inner, w - 2 * drawn, o)
        block(drawn ? rows.map((l) => [gutter, ...l]) : rows)
      }
      continue
    }
    if (ITEM.test(line)) {
      const items: { indent: number; marker: string; text: string }[] = []
      for (; i < lines.length; i++) {
        const l = lines[i] ?? ''
        const m = ITEM.exec(l)
        const last = items.at(-1)
        if (m) items.push({ indent: m[1]?.length ?? 0, marker: m[2] ?? '-', text: m[3] ?? '' })
        else if (last && l.trim() && !startsBlock(l)) last.text += ` ${l.trim()}`
        else break
      }
      const indents: number[] = []
      const rows: Line[] = []
      for (const item of items) {
        while (indents.length && item.indent < (indents.at(-1) ?? 0)) indents.pop()
        if (!indents.length || item.indent > (indents.at(-1) ?? 0)) indents.push(item.indent)
        // Deep nesting stops indenting on a narrow terminal so the text keeps room.
        const pad = '  '.repeat(Math.min(indents.length - 1, Math.floor(w / 8)))
        const marker = /\d/.test(item.marker) ? item.marker : '·'
        // A prefix leaves at least one column for the text; a long number is cut to fit.
        const room = w - 1
        const prefix =
          pad.length + marker.length + 1 <= room
            ? `${pad}${marker} `
            : room >= 2
              ? `${truncate(marker, room - 1)} `
              : ''
        const wrapped = wrapLine(inline(item.text, open), Math.max(1, w - prefix.length))
        wrapped.forEach((row, n) => {
          rows.push([{ text: n === 0 ? prefix : ' '.repeat(prefix.length) }, ...row])
        })
      }
      block(rows)
      continue
    }
    const para: string[] = []
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() &&
      (para.length === 0 || !startsBlock(lines[i] ?? ''))
    )
      para.push((lines[i++] ?? '').trim())
    block(wrapLine(inline(para.join(' '), open), w))
  }
  return out
}
