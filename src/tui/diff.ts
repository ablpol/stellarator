// A line diff for showing edits: the shortest edit script (Myers), removed lines before added.

export type DiffLine =
  | {
      kind: 'same' | 'add' | 'del'
      text: string
      /** The changed words of a paired removed or added line: `[start, end)` in `text`. */
      marks?: [number, number][]
    }
  /** Unchanged lines left out between two changes: both sides' line numbers move on by `skip`. */
  | { kind: 'gap'; skip: number }

// Past this many changed lines the search grows with their square; the change is shown whole. The
// cost follows the changes, not the file: two changes 3,000 lines apart are cheap.
const LIMIT = 1000

/** Lines of a text; a final newline ends the last line rather than starting an empty one. */
function linesOf(s: string): string[] {
  const lines = s.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Myers' shortest edit script from `x` to `y`, or null past LIMIT changed lines. Each step keeps
 * its frontier (the furthest x on each diagonal) to walk back along; a deletion is taken before an
 * insertion, so a replaced run reads as its removed lines, then its added ones.
 */
function editScript(x: string[], y: string[]): DiffLine[] | null {
  const n = x.length
  const m = y.length
  const off = n + m + 1
  const v = new Int32Array(2 * off + 1)
  const trace: Int32Array[] = []
  for (let d = 0; ; d++) {
    if (d > LIMIT) return null
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v[off + k - 1] ?? 0) < (v[off + k + 1] ?? 0))
      let i = down ? (v[off + k + 1] ?? 0) : (v[off + k - 1] ?? 0) + 1
      let j = i - k
      while (i < n && j < m && x[i] === y[j]) {
        i++
        j++
      }
      v[off + k] = i
      if (i >= n && j >= m) {
        trace.push(v.slice(off - d, off + d + 1))
        return walkBack(trace, x, y)
      }
    }
    trace.push(v.slice(off - d, off + d + 1))
  }
}

/** The script, from the frontiers `editScript` kept: trace[d][k + d] is step d's x on diagonal k. */
function walkBack(trace: Int32Array[], x: string[], y: string[]): DiffLine[] {
  const out: DiffLine[] = []
  let i = x.length
  let j = y.length
  const same = () => {
    j--
    out.push({ kind: 'same', text: x[--i] ?? '' })
  }
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d - 1] as Int32Array
    const at = (k: number) => prev[k + d - 1] ?? 0
    const k = i - j
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1))
    const pk = down ? k + 1 : k - 1
    const pi = at(pk)
    const pj = pi - pk
    while (i > pi && j > pj) same()
    if (down) out.push({ kind: 'add', text: y[--j] ?? '' })
    else out.push({ kind: 'del', text: x[--i] ?? '' })
  }
  while (i > 0 && j > 0) same()
  return out.reverse()
}

export function diffLines(before: string, after: string): DiffLine[] {
  const a = linesOf(before)
  const b = linesOf(after)
  // Lines shared at both ends are the same whatever lies between, and cost nothing to set aside.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++
  const same = (text: string): DiffLine => ({ kind: 'same', text })
  const del = (text: string): DiffLine => ({ kind: 'del', text })
  const add = (text: string): DiffLine => ({ kind: 'add', text })
  const x = a.slice(start, a.length - end)
  const y = b.slice(start, b.length - end)
  const middle = editScript(x, y) ?? [...x.map(del), ...y.map(add)]
  return [...a.slice(0, start).map(same), ...middle, ...b.slice(b.length - end).map(same)]
}

/**
 * The changed runs of a whole file's diff, each with `context` unchanged lines around it, and a gap
 * row for the unchanged lines between: a change at line 5 and one at line 2990 show as two short
 * windows, not as the 3,000 lines between. `startLine` is the first shown line's number.
 */
export function hunks(lines: DiffLine[], context = 3): { startLine?: number; lines: DiffLine[] } {
  const shown = new Uint8Array(lines.length)
  lines.forEach((line, i) => {
    if (line.kind === 'same') return
    shown.fill(1, Math.max(0, i - context), i + context + 1)
  })
  const first = shown.indexOf(1)
  if (first < 0) return { lines: [] }
  const last = shown.lastIndexOf(1)
  const out: DiffLine[] = []
  for (let i = first; i <= last; i++) {
    if (shown[i]) {
      out.push(lines[i] as DiffLine)
      continue
    }
    let end = i
    while (!shown[end]) end++
    // A gap of one line would take the row the line itself takes: the line is shown instead.
    if (end - i === 1) out.push(lines[i] as DiffLine)
    else out.push({ kind: 'gap', skip: end - i })
    i = end - 1
  }
  return { startLine: first + 1, lines: out }
}

/**
 * Words, runs of space, and each other character on its own: what a changed line is compared by.
 * A word is letters and digits of any script, so Cyrillic is compared by words, as Latin is.
 */
const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu
/** Lines of a block paired for marks: more than this on a side is a rewrite, not a change of words. */
const PAIR_LINES = 3
/** The most token pairs one line pair is compared over; a longer line is shown without marks. */
const PAIR_CELLS = 40_000

/**
 * The changed words of `a` and of `b`: what their longest common run of tokens leaves out, as
 * ranges without the spaces at either end. Null when they share no word (the whole line is the
 * change) or are too long to compare quickly.
 */
function wordMarks(a: string, b: string): [[number, number][], [number, number][]] | null {
  const x = a.match(TOKEN) ?? []
  const y = b.match(TOKEN) ?? []
  if (x.length * y.length > PAIR_CELLS) return null
  // lcs[i][j]: the longest common run of x[i..] and y[j..], in one flat table.
  const w = y.length + 1
  const lcs = new Uint16Array((x.length + 1) * w)
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      lcs[i * w + j] =
        x[i] === y[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0)
    }
  }
  const keptX = new Uint8Array(x.length)
  const keptY = new Uint8Array(y.length)
  let shared = false
  for (let i = 0, j = 0; i < x.length && j < y.length; ) {
    if (x[i] === y[j]) {
      if (/\S/.test(x[i] ?? '')) shared = true
      keptX[i++] = 1
      keptY[j++] = 1
    } else if ((lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0)) i++
    else j++
  }
  if (!shared) return null
  return [ranges(x, keptX), ranges(y, keptY)]
}

/** The runs of tokens not kept, as character ranges trimmed of space; all-space runs dropped. */
function ranges(tokens: string[], kept: Uint8Array): [number, number][] {
  const out: [number, number][] = []
  let at = 0
  let start = -1
  const close = (end: number) => {
    if (start < 0) return
    const run = tokens.join('').slice(start, end)
    const lead = run.length - run.trimStart().length
    const trail = run.length - run.trimEnd().length
    if (run.trim()) out.push([start + lead, end - trail])
    start = -1
  }
  tokens.forEach((token, i) => {
    if (kept[i]) close(at)
    else if (start < 0) start = at
    at += token.length
  })
  close(at)
  return out
}

/**
 * `lines` with the changed words marked: in each run of at most 3 removed lines followed by at most
 * 3 added ones, the first removed line is compared with the first added, and so on.
 */
export function marked(lines: DiffLine[]): DiffLine[] {
  const out = [...lines]
  for (let i = 0; i < out.length; ) {
    let dels = i
    while (out[dels]?.kind === 'del') dels++
    let adds = dels
    while (out[adds]?.kind === 'add') adds++
    const nDel = dels - i
    const nAdd = adds - dels
    if (nDel > 0 && nAdd > 0 && nDel <= PAIR_LINES && nAdd <= PAIR_LINES) {
      for (let k = 0; k < Math.min(nDel, nAdd); k++) {
        const del = out[i + k] as Extract<DiffLine, { text: string }>
        const add = out[dels + k] as Extract<DiffLine, { text: string }>
        const got = wordMarks(del.text, add.text)
        if (!got) continue
        if (got[0].length) out[i + k] = { ...del, marks: got[0] }
        if (got[1].length) out[dels + k] = { ...add, marks: got[1] }
      }
    }
    i = Math.max(adds, i + 1)
  }
  return out
}

export function diffStat(d: DiffLine[]): { added: number; removed: number } {
  return {
    added: d.filter((l) => l.kind === 'add').length,
    removed: d.filter((l) => l.kind === 'del').length,
  }
}
