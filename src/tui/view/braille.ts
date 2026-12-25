// Dots in a terminal: a grid of cells, each two dots wide and four high, drawn as braille characters. Whoever draws
// (the flux map, the running twist, the Section) sets dots in dot coordinates; the lines come out as spans.

import type { Line, Span } from '../markdown.js'
import type { Tone } from '../theme.js'

export interface Ink {
  tone: Tone
  dim?: true
  /** A cell has one colour: the ink with the highest rank in it wins, the later one among equals. */
  rank?: number
}

/** The bit of each dot in a cell, by column then row (U+2800 and up). */
const BITS = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
] as const

export interface Raster {
  /** The size in dots. */
  readonly width: number
  readonly height: number
  /** Sets a dot; one outside the grid is left out. */
  dot(x: number, y: number, ink: Ink): void
  /** A line of dots from one point to another. */
  line(x0: number, y0: number, x1: number, y1: number, ink: Ink): void
  /** The rows of cells; one with no dot is a space, so a character can be laid over it. */
  lines(): Line[]
}

export function raster(cols: number, rows: number): Raster {
  const bits = new Uint8Array(cols * rows)
  const inks: (Ink | undefined)[] = []
  const dot = (x: number, y: number, ink: Ink) => {
    const cx = Math.floor(x / 2)
    const cy = Math.floor(y / 4)
    if (cx < 0 || cy < 0 || cx >= cols || cy >= rows) return
    const at = cy * cols + cx
    bits[at] = (bits[at] ?? 0) | (BITS[x & 1]?.[y & 3] ?? 0)
    if ((ink.rank ?? 0) >= (inks[at]?.rank ?? 0)) inks[at] = ink
  }
  return {
    width: cols * 2,
    height: rows * 4,
    dot,
    line(x0, y0, x1, y1, ink) {
      const steps = Math.max(1, Math.round(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))))
      for (let i = 0; i <= steps; i++)
        dot(Math.round(x0 + ((x1 - x0) * i) / steps), Math.round(y0 + ((y1 - y0) * i) / steps), ink)
    },
    lines() {
      return Array.from({ length: rows }, (_, y) => {
        const line: Line = []
        for (let x = 0; x < cols; x++) {
          const b = bits[y * cols + x] ?? 0
          const ink = b ? inks[y * cols + x] : undefined
          const text = b ? String.fromCharCode(0x2800 + b) : ' '
          const last = line.at(-1)
          // A space takes any colour, so it joins what stands before it.
          if (last && (!ink || (last.tone === ink.tone && last.dim === ink.dim))) last.text += text
          else {
            const span: Span = { text }
            if (ink) {
              span.tone = ink.tone
              if (ink.dim) span.dim = true
            }
            line.push(span)
          }
        }
        return line
      })
    },
  }
}
