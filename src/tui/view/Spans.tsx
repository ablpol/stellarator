// Styled lines to Ink. Every view builds its rows as `Line`s already cut to the terminal's width, so
// Ink never wraps anything itself and the height of each part is known before it is drawn (the
// cursor's row depends on it). `truncate-end` is only a guard.

import { Box, Text } from 'ink'
import { memo } from 'react'
import type { Line, Span } from '../markdown.js'
import { truncate, width } from '../text.js'
import type { Theme, Tone } from '../theme.js'

export type { Line, Span }

function styleOf(span: Span, theme: Theme) {
  const tone: Tone = span.tone ?? 'text1'
  return {
    color: theme.color(tone),
    dimColor: span.dim === true || theme.dim(tone),
    bold: span.bold === true,
    italic: span.italic === true,
    underline: span.underline === true,
  }
}

export const Row = memo(function Row({ line, theme }: { line: Line; theme: Theme }) {
  if (line.length === 0) return <Text> </Text>
  return (
    <Text wrap="truncate-end">
      {line.map((span, i) => (
        // A line's spans never move, so their place is their key.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <Text key={i} {...styleOf(span, theme)}>
          {span.text}
        </Text>
      ))}
    </Text>
  )
})

export function Rows({ lines, theme }: { lines: Line[]; theme: Theme }) {
  return (
    <Box flexDirection="column">
      {lines.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are rebuilt whole, in order
        <Row key={i} line={line} theme={theme} />
      ))}
    </Box>
  )
}

/**
 * The live frame as last drawn: each row's width and the cursor's row and column in it. A
 * terminal that is made narrower rewraps rows wider than it, and this says by how much.
 */
export interface Frame {
  widths: number[]
  row: number
  col: number
}

/** The columns a line takes. */
export const lineWidth = (line: Line): number => line.reduce((n, s) => n + width(s.text), 0)

/** A line cut to `cols` columns, the last span ending with … when it was cut. */
export function clip(line: Line, cols: number): Line {
  const out: Line = []
  let left = cols
  for (const span of line) {
    const w = width(span.text)
    if (w <= left) {
      out.push(span)
      left -= w
      continue
    }
    if (left > 0) out.push({ ...span, text: truncate(span.text, left) })
    break
  }
  return out
}

/** `n` spaces as a span. */
export const gap = (n: number): Span => ({ text: ' '.repeat(Math.max(0, n)) })

/** Content width for a terminal `cols` wide: two columns of margin each side, at most 100. */
export const contentWidth = (cols: number): number => Math.max(1, Math.min(cols - 4, 100))

/** `0.4 s`, `4.2 s`, `19 s`, `2 min 5 s`. */
export function seconds(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`
}

export { shortModel } from '../../providers/prices.js'

export const plural = (n: number, word: string): string =>
  `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`
