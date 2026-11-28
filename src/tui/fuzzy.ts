// Fuzzy matching for the command palette and the file list: the query's characters in order,
// anywhere in the text, scored so that word starts and runs of consecutive characters win.

export interface Match<T> {
  item: T
  /** Indexes into the matched text, one for each query character. */
  positions: number[]
}

const NONE = Number.NEGATIVE_INFINITY

/** What a character at `j` earns for where it stands: the start, after a separator, a capital. */
function bonus(text: string, j: number): number {
  if (j === 0) return 3
  const prev = text[j - 1] ?? ''
  if ('/-_. '.includes(prev)) return 2
  const c = text[j] ?? ''
  return c !== c.toLowerCase() && prev === prev.toLowerCase() ? 2 : 0
}

/** The best placement of a lower-case query in `text`, or null when it is not a subsequence. */
function score(query: string, text: string): { score: number; positions: number[] } | null {
  // A quick left-to-right pass rejects most of a long file list before the full search.
  let k = 0
  for (let j = 0; j < text.length && k < query.length; j++)
    if (text[j]?.toLowerCase() === query[k]) k++
  if (k < query.length) return null

  // row[j]: the best score with this query character at text[j]; back[i][j]: where the one before sat.
  let prev: number[] = []
  const back: number[][] = []
  for (let i = 0; i < query.length; i++) {
    const row = new Array<number>(text.length).fill(NONE)
    const from = new Array<number>(text.length).fill(-1)
    let gap = NONE // the best of the previous row at least two places back
    let gapAt = -1
    for (let j = 0; j < text.length; j++) {
      if (i > 0 && j >= 2 && (prev[j - 2] ?? NONE) > gap) {
        gap = prev[j - 2] ?? NONE
        gapAt = j - 2
      }
      if (text[j]?.toLowerCase() !== query[i]) continue
      const own = 1 + bonus(text, j)
      if (i === 0) {
        row[j] = own
        continue
      }
      const run = (prev[j - 1] ?? NONE) + 2 // right after the previous character
      if (run === NONE && gap === NONE) continue
      if (run >= gap) {
        row[j] = own + run
        from[j] = j - 1
      } else {
        row[j] = own + gap
        from[j] = gapAt
      }
    }
    prev = row
    back.push(from)
  }
  let end = 0
  for (let j = 1; j < prev.length; j++) if ((prev[j] ?? NONE) > (prev[end] ?? NONE)) end = j
  const positions = [end]
  for (let i = query.length - 1; i > 0; i--) positions.unshift(back[i]?.[positions[0] ?? 0] ?? 0)
  return { score: prev[end] ?? 0, positions }
}

/** Items matching `query`, best first; ties go to the shorter text, then the original order. */
export function fuzzy<T>(
  query: string,
  items: readonly T[],
  key: (item: T) => string = String,
): Match<T>[] {
  if (!query) return items.map((item) => ({ item, positions: [] }))
  const q = query.toLowerCase()
  const found: (Match<T> & { score: number; length: number; index: number })[] = []
  items.forEach((item, index) => {
    const text = key(item)
    const s = score(q, text)
    if (s) found.push({ item, positions: s.positions, score: s.score, length: text.length, index })
  })
  found.sort((a, b) => b.score - a.score || a.length - b.length || a.index - b.index)
  return found.map(({ item, positions }) => ({ item, positions }))
}
