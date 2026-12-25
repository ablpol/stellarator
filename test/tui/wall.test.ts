import { expect, test } from 'vitest'
import type { State } from '../../src/tui/store.js'
import { width } from '../../src/tui/text.js'
import { raster } from '../../src/tui/view/braille.js'
import { FLUX_COLS, FLUX_ROWS, fluxMap } from '../../src/tui/view/flux.js'
import {
  ends,
  framed,
  gridOf,
  type Port,
  reach,
  wallOf,
  wallSpans,
} from '../../src/tui/view/wall.js'

// The drawing's own parts: the dots, the flux map, and the wall as the sandbox really is.

const text = (line: { text: string }[]) => line.map((s) => s.text).join('')

/** What `wallOf` reads of a state. */
const at = (
  sandbox: State['header']['sandbox'],
  status: { full?: boolean; turnFull?: boolean | null; plan?: true; turnPlan?: boolean } = {},
) => wallOf({ header: { sandbox }, status: { full: false, turnFull: null, ...status } } as State)

test('the wall is up only while the sandbox holds the commands', () => {
  expect(at('on')).toEqual({ is: 'up' })
  for (const sandbox of ['off', 'unavailable', 'starting'] as const) {
    expect(at(sandbox)).toBeUndefined()
    // Plan mode seals nothing where there is no sandbox to seal it.
    expect(at(sandbox, { plan: true })).toBeUndefined()
  }
  expect(at('on', { plan: true })).toEqual({ is: 'up', sealed: true })
  // Full access took it down, whatever the sandbox could do; a running turn's own say goes first.
  for (const sandbox of ['on', 'unavailable'] as const)
    expect(at(sandbox, { full: true })).toEqual({ is: 'down' })
  expect(at('on', { full: false, turnFull: true })).toEqual({ is: 'down' })
  expect(at('on', { full: true, turnFull: false })).toEqual({ is: 'up' })
})

test('a row never passes the window, whatever its wall shows', () => {
  const body = [{ text: 'x'.repeat(300) }]
  const ports: Port[] = ['wall', 'held', 'open', 'refused', 'above', 'below']
  // A box (`from`) stands left of the text; its rows have no gate of their own.
  for (const cols of [16, 30, 40, 60, 72, 80, 112, 200])
    for (const wall of [
      undefined,
      { is: 'up' },
      { is: 'up', sealed: true },
      { is: 'down' },
    ] as const)
      for (const port of ports)
        for (const from of port === 'wall' ? [undefined, gridOf(cols).text - 1] : [undefined]) {
          const line = framed(
            body,
            { wall, port, ...(from !== undefined && { from }) },
            gridOf(cols),
          )
          expect(width(text(line)), `${cols} ${port}`).toBeLessThanOrEqual(cols)
        }
  // Too narrow for a wall: none is drawn.
  expect(wallSpans({ is: 'up' }, 'wall', gridOf(50))).toEqual([])
})

test('a gate: shut, open with the line through it, refused with a bar', () => {
  const g = gridOf(80)
  const show = (port: Port, wall: Parameters<typeof wallSpans>[0]) =>
    text(wallSpans(wall, port, g)).trim()
  const UP = { is: 'up' } as const
  expect(show('wall', UP)).toBe('▕⣿⣿')
  expect(show('held', UP)).toBe('─███')
  expect(show('open', UP)).toMatch(/^─+$/)
  expect(show('refused', UP)).toBe('━━━')
  expect(show('wall', { is: 'up', sealed: true })).toBe('┃▕⣿⣿')
  // Where there is no wall, a row that reaches nothing shows none.
  expect(show('wall', undefined)).toBe('')
})

test('ends and reach keep to their width, the left cut where the two would meet', () => {
  expect(text(ends([{ text: 'left' }], [{ text: 'right' }], 12))).toBe('left   right')
  expect(width(text(ends([{ text: 'a long left side' }], [{ text: 'right' }], 12)))).toBe(12)
  expect(text(reach([{ text: 'curl' }], [{ text: 'example.com' }], 'text3', 24))).toBe(
    'curl ─────── example.com',
  )
})

test('the raster sets the dots of a braille cell and joins runs of one colour', () => {
  const r = raster(3, 1)
  expect([r.width, r.height]).toEqual([6, 4])
  r.dot(0, 0, { tone: 'text3' })
  r.dot(1, 3, { tone: 'text3' })
  r.dot(4, 0, { tone: 'ok' })
  // Outside the grid: left out.
  r.dot(-1, 0, { tone: 'ok' })
  r.dot(6, 0, { tone: 'ok' })
  r.dot(0, 4, { tone: 'ok' })
  expect(r.lines()).toEqual([
    [
      { text: '\u2881 ', tone: 'text3' },
      { text: '\u2801', tone: 'ok' },
    ],
  ])
  // One colour a cell: the highest rank, the later among equals.
  const over = raster(1, 1)
  over.dot(0, 0, { tone: 'halpha', rank: 1 })
  over.dot(0, 1, { tone: 'text3' })
  expect(over.lines()[0]?.[0]?.tone).toBe('halpha')
  const line = raster(2, 1)
  line.line(0, 0, 3, 3, { tone: 'text1' })
  expect(text(line.lines()[0] ?? [])).toBe('\u2811\u2884')
})

test('the flux map: its ring only where there is a wall, its core grows with the context', () => {
  const map = (o: Partial<Parameters<typeof fluxMap>[0]>) =>
    fluxMap({ fill: 0, cached: 0, wall: 'up', ...o })
  const lit = (lines: ReturnType<typeof fluxMap>, tone: string) =>
    lines.flat().reduce((n, s) => n + (s.tone === tone ? s.text.trim().length : 0), 0)
  for (const lines of [map({}), map({ fill: 1, cached: 0.5 }), map({ wall: 'none' })]) {
    expect(lines).toHaveLength(FLUX_ROWS)
    for (const line of lines) expect(text(line)).toHaveLength(FLUX_COLS)
  }
  expect(lit(map({ fill: 0 }), 'text1')).toBe(0)
  expect(lit(map({ fill: 0.6 }), 'text1')).toBeGreaterThan(lit(map({ fill: 0.1 }), 'text1'))
  expect(lit(map({ wall: 'held' }), 'halpha')).toBeGreaterThan(0)
  expect(text(map({ wall: 'none' })[0] ?? [])).not.toBe(text(map({})[0] ?? []))
  // Out of range, as a context past its window: full, not broken.
  expect(map({ fill: 3, cached: -1 })).toEqual(map({ fill: 1, cached: 0 }))
})
