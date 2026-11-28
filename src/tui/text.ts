// Measuring and cleaning text for the terminal. Widths are measured per grapheme (what a person sees
// as one character), never assumed from the string's length, so CJK and emoji line up.

const segmenter = new Intl.Segmenter()

/** The string split into graphemes: an emoji joined with zero-width joiners stays one. */
export function graphemes(s: string): string[] {
  return Array.from(segmenter.segment(s), (g) => g.segment)
}

// East Asian Wide and Fullwidth blocks: Hangul Jamo, CJK and its punctuation, kana, Hangul
// syllables, compatibility ideographs, vertical and small forms, fullwidth forms, Tangut, kana
// supplements, enclosed ideographs and the supplementary ideograph planes.
const WIDE =
  /^[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏ꥠ-꥿가-힣豈-﫿︐-︙︰-﹯＀-｠￠-￦\u{16FE0}-\u{18AFF}\u{1B000}-\u{1B2FF}\u{1F200}-\u{1F2FF}\u{20000}-\u{3FFFD}]/u
// A grapheme that starts with a combining mark, a format character (zero-width space, joiner) or a
// control character takes no column.
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}\p{Cc}]/u
const EMOJI = /\p{Emoji_Presentation}/u
const EMOJI_BASE = /^\p{Emoji}/u

const ASCII = /^[\x20-\x7e]*$/
// Characters that never join another into one grapheme: no marks, joiners, modifiers, Hangul jamo
// or characters outside the basic plane (emoji, flags).
const SIMPLE = /^[^\p{M}\p{Cf}\p{Sk}\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF\u{10000}-\u{10FFFF}]*$/u
const LONE_REGIONAL = /^[\u{1F1E6}-\u{1F1FF}]$/u

function cell(g: string): number {
  if (g === '\t') return 2 // what inert turns it into
  if (ZERO.test(g)) return 0
  // Half a flag: terminals draw a lone regional indicator as a letter in one column.
  if (LONE_REGIONAL.test(g)) return 1
  // An emoji shown as a picture: one that is by default, or a symbol followed by the emoji selector.
  if (EMOJI.test(g) || (g.includes('️') && EMOJI_BASE.test(g))) return 2
  return WIDE.test(g) ? 2 : 1
}

/** Terminal columns a string takes. */
export function width(s: string): number {
  // Printable ASCII is one column a character; only the rest is segmented, together with the
  // character before it, which may combine with it (a keycap is a digit and two marks).
  if (ASCII.test(s)) return s.length
  let n = 0
  let done = 0
  for (const m of s.matchAll(/[^\x20-\x7e]+/g)) {
    const end = m.index + m[0].length
    if (SIMPLE.test(m[0])) {
      // Nothing here joins its neighbours, so each character is a grapheme of its own.
      n += m.index - done
      for (const c of m[0]) n += cell(c)
    } else {
      const start = m.index > done ? m.index - 1 : m.index
      n += start - done
      for (const g of graphemes(s.slice(start, end))) n += cell(g)
    }
    done = end
  }
  return n + s.length - done
}

/** Fits a string into `cols` columns, ending with … when it was cut. */
export function truncate(s: string, cols: number): string {
  if (ASCII.test(s)) return s.length <= cols ? s : cols <= 0 ? '' : `${s.slice(0, cols - 1)}…`
  let used = 0
  let fit = 0 // where the text ends if it is cut, leaving a column for the ellipsis
  for (const { segment, index } of segmenter.segment(s)) {
    used += cell(segment)
    if (used > cols) return cols <= 0 ? '' : `${s.slice(0, fit)}…`
    if (used <= cols - 1) fit = index + segment.length
  }
  return s
}

// Controls that change the order a line reads in without being in its bytes' order.
const BIDI = /[؜‎‏‪-‮⁦-⁩]/

/**
 * Text from a tool or a model with every control character shown as visible text (`^[` for escape,
 * `\x9b` for the C1 range, `\u{202e}` for a direction control), so it cannot move the cursor,
 * change the terminal or make a line read differently from what it holds. Tabs become two spaces
 * and Windows line ends plain newlines, which would otherwise show `^M` on every line.
 */
export function inert(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(new RegExp(`[\\p{Cc}]|${BIDI.source}`, 'gu'), (c) => {
    if (c === '\n') return c
    if (c === '\t') return '  '
    const n = c.charCodeAt(0)
    if (n < 0x20) return `^${String.fromCharCode(n + 64)}`
    if (n === 0x7f) return '^?'
    if (n < 0xa0) return `\\x${n.toString(16)}`
    return `\\u{${n.toString(16)}}`
  })
}

/**
 * Characters that show nothing yet reach the model: zero-width spaces and joiners other than ZWJ
 * and ZWNJ (which emoji and Persian need), the byte-order mark, the soft hyphen, the Mongolian
 * vowel separator, Hangul fillers, interlinear annotation marks, direction embeddings and
 * isolates, tag characters, and variation selectors, which can carry a byte each. Kept: a
 * subdivision flag (U+1F3F4, 2 to 7 tag letters or digits, the cancel tag, as England's), the emoji
 * and text selectors right after a symbol they can modify, and the direction marks in a message
 * that holds Hebrew or Arabic, where they are how the text is written.
 */
const INVISIBLE =
  /\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,7}\u{E007F}|\ufe0e|\ufe0f|[\ufe00-\ufe0d]|[\u200e\u200f\u061c]|[\u200b\u2060-\u2064\ufeff\u00ad\u180e\u3164\uffa0\ufff9-\ufffb\u202a-\u202e\u2066-\u2069\u{E0000}-\u{E007F}]|[\u{E0100}-\u{E01EF}]/gu
// A symbol or an emoji (a keycap's digit included) that VS15 or VS16 picks text or emoji style for.
const SELECTABLE = /^(?![A-Za-z])[\p{Emoji}\p{S}]$/u
const RTL_LETTER = /(?=\p{L})[\p{Script=Hebrew}\p{Script=Arabic}]/u

/** `text` with the invisible characters taken out, and how many there were. */
export function stripInvisible(text: string): { text: string; removed: number } {
  let removed = 0
  const rtl = RTL_LETTER.test(text)
  const kept = text.replace(INVISIBLE, (c, at: number) => {
    if (c.startsWith('\u{1F3F4}')) return c
    if (rtl && /^[\u200e\u200f\u061c]$/.test(c)) return c
    if (c === '\ufe0e' || c === '\ufe0f') {
      // The character before it in what was typed: one selector after a symbol, never a run.
      const before = Array.from(text.slice(Math.max(0, at - 2), at)).at(-1) ?? ''
      if (SELECTABLE.test(before)) return c
    }
    removed += 1
    return ''
  })
  return { text: kept, removed }
}

/** Breaks by width alone, never splitting a grapheme: for code, where a space means nothing. */
export function hardWrap(s: string, cols: number): string[] {
  const step = Math.max(1, cols)
  if (ASCII.test(s)) {
    const rows: string[] = []
    for (let i = 0; i < s.length; i += step) rows.push(s.slice(i, i + step))
    return rows.length ? rows : ['']
  }
  const rows = ['']
  let used = 0
  for (const g of graphemes(s)) {
    const w = cell(g)
    if (used + w > cols && used > 0) {
      rows.push('')
      used = 0
    }
    rows[rows.length - 1] += g
    used += w
  }
  return rows
}

/**
 * Wraps to `cols` columns: at spaces where it can, and inside a run longer than a line where it
 * must, never splitting a grapheme. Newlines in the text are kept as line breaks.
 */
export function wrap(s: string, cols: number): string[] {
  const out: string[] = []
  for (const source of s.split('\n')) {
    let line = ''
    let used = 0
    const push = () => {
      out.push(line.trimEnd())
      line = ''
      used = 0
    }
    for (const token of source.match(/\s+|\S+/g) ?? []) {
      const w = width(token)
      if (used + w <= cols) {
        line += token
        used += w
      } else if (/^\s/.test(token)) {
        if (used > 0) push() // the space at a break is dropped
      } else {
        if (used > 0) push()
        const rows = w <= cols ? [token] : hardWrap(token, cols)
        for (const row of rows.slice(0, -1)) out.push(row)
        line = rows.at(-1) ?? ''
        used = width(line)
      }
    }
    out.push(line)
  }
  return out
}
