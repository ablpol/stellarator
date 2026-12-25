// The flux map: the context as a cross-section of the machine, 14 by 4 cells of braille dots. The lit core is how
// full the context is, its dim middle the share read from the cache, the outer ring the wall. Ported from the
// design's flux-map.js, dot for dot.

import type { Line } from '../markdown.js'
import { type Ink, raster } from './braille.js'

export const FLUX_COLS = 14
export const FLUX_ROWS = 4

/** The cell the drawing was made in, in px: the rings are round only at a cell about this tall. */
const CELL_W = 8.4
const CELL_H = 24

const FAINT: Ink = { tone: 'text3', dim: true }
const CACHED: Ink = { tone: 'text3', rank: 1 }
const FRESH: Ink = { tone: 'text1', rank: 2 }
/** `plan` is the sealed wall: text1 in the drawing. `down` is where the wall was; none at all draws no ring. */
const RING: Record<'up' | 'held' | 'plan' | 'down', Ink> = {
  up: { tone: 'text3', rank: 1 },
  held: { tone: 'halpha', rank: 1 },
  plan: { tone: 'text1', rank: 1 },
  down: { tone: 'halpha', dim: true, rank: 1 },
}

const share = (n: number) => Math.min(1, Math.max(0, n))

export function fluxMap(o: {
  /** How full the context is, and how much of that came from the cache: shares, 0 when not known. */
  fill: number
  cached: number
  wall: keyof typeof RING | 'none'
}): Line[] {
  const r = raster(FLUX_COLS, FLUX_ROWS)
  const w = FLUX_COLS * CELL_W
  const h = FLUX_ROWS * CELL_H
  const fresh = Math.sqrt(share(o.fill)) * 0.86
  const core = fresh * Math.sqrt(share(o.cached))
  for (let j = 0; j < r.height; j++)
    for (let i = 0; i < r.width; i++) {
      const px = (i + 0.5) * (CELL_W / 2)
      const py = (j + 0.5) * (CELL_H / 4)
      const v = (py - h / 2) / (h / 2 - 2)
      const u = (px - w / 2) / (w / 2 - 2) + 0.2 * (1 - v * v) - 0.1
      const rho = Math.sqrt(u * u + v * v)
      if (o.fill > 0 && rho <= core) r.dot(i, j, CACHED)
      else if (o.fill > 0 && rho <= fresh) r.dot(i, j, FRESH)
      else if (rho > 0.86 && rho <= 1.02) {
        if (o.wall !== 'none') r.dot(i, j, RING[o.wall])
      } else if (
        rho < 0.86 &&
        (i + j) % 2 === 0 &&
        (Math.abs(rho - 0.5) < 0.06 || Math.abs(rho - 0.7) < 0.06)
      )
        r.dot(i, j, FAINT)
    }
  return r.lines()
}
