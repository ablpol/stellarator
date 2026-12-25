import { describe, expect, it } from 'vitest'
import type { OpenCheck } from '../../src/section/checks.js'
import {
  angleOf,
  closeAll,
  estimate,
  islandOf,
  type Lap,
  mostOpen,
  openBySector,
  questionOf,
  radiusOf,
  sectorOf,
  sectorOfLap,
  sectorsOf,
  shapeOf,
  triedOf,
} from '../../src/section/laps.js'

const open = (n: number): OpenCheck[] =>
  Array.from({ length: n }, (_, i) => ({ check: 'node --test', name: `t${i}`, file: 'src/a/x.js' }))
/** Laps by what each changed and what it left open, from `was` at the start. */
const run = (was: number, ...laps: [files: string | string[], left: number][]): Lap[] =>
  laps.map(([files, left], i) => ({
    n: i + 1,
    at: i,
    end: i,
    files: [files].flat().map((path) => ({ path, added: 2, removed: 1 })),
    was: i === 0 ? was : (laps[i - 1]?.[1] ?? 0),
    open: open(left),
    usd: 0.004,
    tokensIn: 0,
    tokensOut: 0,
    steps: [],
    said: '',
  }))
const many = (dir: string, n: number) => Array.from({ length: n }, (_, i) => `${dir}/f${i}.js`)

describe('sectorsOf', () => {
  const files = ['package.json', ...many('src/tax', 10), ...many('src/api', 6), ...many('test', 4)]
  it('splits what holds most into its folders, the files at the top as config', () => {
    const sectors = sectorsOf(files)
    expect(sectors.map((s) => [s.name, s.files])).toEqual([
      ['src/tax', 10],
      ['src/api', 6],
      ['test', 4],
      ['config', 1],
    ])
    expect(sectors[0]?.from).toBe(0)
    expect(sectors.at(-1)?.to).toBeCloseTo(360)
    const arcs = sectors.map((s) => s.to - s.from)
    expect(arcs[0]).toBeGreaterThan(arcs[1] as number)
    expect(Math.min(...arcs)).toBeGreaterThanOrEqual(16)
  })
  it('stands at most nine round the rim, the small ones together', () => {
    const wide = Array.from({ length: 30 }, (_, i) => many(`d${i}`, i + 1)).flat()
    const sectors = sectorsOf(wide)
    expect(sectors).toHaveLength(9)
    expect(sectors.at(-1)?.name).toBe('other')
    expect(sectors.reduce((n, s) => n + s.files, 0)).toBe(wide.length)
  })
  it('has none for an empty project', () => expect(sectorsOf([])).toEqual([]))
  it('finds a file by the longest name that holds it, else with the leftovers', () => {
    const sectors = sectorsOf([...many('src', 9), ...many('src/tax', 9), 'a.json'])
    const name = (file?: string) => sectors[sectorOf(sectors, file)]?.name
    expect(name('src/tax/x.js')).toBe('src/tax')
    expect(name('src/x.js')).toBe('src')
    expect(name('README.md')).toBe('config')
    expect(name(undefined)).toBeUndefined()
  })
})

describe('where a lap lands', () => {
  const sectors = sectorsOf([...many('src/tax', 5), ...many('src/api', 5)])
  it('is the arc of the directory with most changed lines', () => {
    const files = [
      { path: 'src/tax/a.js', added: 1, removed: 0 },
      { path: 'src/api/a.js', added: 3, removed: 1 },
      { path: 'src/tax/b.js', added: 1, removed: 1 },
    ]
    const at = sectorOfLap(sectors, { files })
    expect(sectors[at]?.name).toBe('src/api')
    for (let n = 1; n < 20; n++) {
      const deg = angleOf(sectors, { files, n })
      expect(deg).toBeGreaterThan(sectors[at]?.from as number)
      expect(deg).toBeLessThan(sectors[at]?.to as number)
    }
  })
  it('is as far out as the root of what stays open', () => {
    expect(radiusOf(0, 23)).toBe(0)
    expect(radiusOf(23, 23)).toBeCloseTo(0.9)
    expect(radiusOf(6, 24)).toBeCloseTo(0.45)
    expect(radiusOf(30, 23)).toBeCloseTo(0.9)
    expect(radiusOf(0, 0)).toBe(0)
  })
  it('counts the most ever open, not only the start', () => {
    expect(mostOpen({ open: open(5), ms: 1 }, run(5, ['a', 8], ['a', 2]))).toBe(8)
    expect(mostOpen(null, [])).toBe(0)
  })
  it('counts open checks by directory', () => {
    const all = [...open(2).map((o) => ({ ...o, file: 'src/tax/z.js' })), { check: 'x', name: 'y' }]
    expect(openBySector(sectors, all)).toEqual([2, 0])
  })
})

describe('islandOf', () => {
  const [a, b, c] = ['src/tax/r.js', 'src/total.js', 'src/order.js']
  it('is the same files in the same order twice with nothing closed', () => {
    const laps = run(9, ['x', 7], [a, 7], [b, 7], [c, 7], [a, 7], [b, 7], [c, 7])
    const island = islandOf(laps)
    expect(island?.period).toBe(3)
    expect(island?.laps.map((l) => l.n)).toEqual([2, 3, 4, 5, 6, 7])
  })
  it('is none while anything closes or opens, or the order differs', () => {
    expect(islandOf(run(7, [a, 7], [b, 7], [c, 7], [a, 6], [b, 7], [c, 7]))).toBeNull()
    expect(islandOf(run(7, [a, 7], [b, 7], [c, 7], [b, 7], [a, 7], [c, 7]))).toBeNull()
    expect(islandOf(run(7, [a, 7], [b, 7], [c, 7], [a, 7], [b, 7]))).toBeNull()
  })
  it('gives one file four tries before it calls it a loop', () => {
    expect(islandOf(run(7, [a, 7], [a, 7], [a, 7]))).toBeNull()
    expect(islandOf(run(7, [a, 7], [a, 7], [a, 7], [a, 7]))?.period).toBe(1)
    expect(islandOf(run(7, [a, 7], [b, 7], [a, 7], [b, 7]))?.period).toBe(2)
  })
  it('takes the files of a lap as a set, and looks only after the lap the person let go', () => {
    const laps = run(7, [[a, b], 7], [c, 7], [[b, a], 7], [c, 7])
    expect(islandOf(laps)?.period).toBe(2)
    expect(islandOf(laps, 1)).toBeNull()
  })
  it('asks about its files, and tells what was tried', () => {
    const island = islandOf(run(7, [a, 7], [b, 7], [a, 7], [b, 7]))
    if (!island) throw new Error('no island')
    expect(questionOf(island)).toBe(
      'Changes to src/tax/r.js and src/total.js undo each other: the same 7 stay open. Which of them is right as it stands and should not change?',
    )
    expect(triedOf(island)).toContain(
      '- lap 1: src/tax/r.js (+2 -1)\n- lap 2: src/total.js (+2 -1)',
    )
  })
})

describe('the shape and the way left', () => {
  const rest = { open: open(9), ms: 1 }
  it('says what the laps do', () => {
    expect(shapeOf(rest, [], null)).toBe('at rest')
    expect(shapeOf({ open: [], ms: 1 }, [], null)).toBe('on axis')
    expect(shapeOf(rest, run(9, ['a', 7]), null)).toBe('closing')
    expect(shapeOf(rest, run(9, ['a', 7], ['b', 7], ['c', 8], ['d', 7]), null)).toBe('stalling')
    expect(shapeOf(rest, run(9, ['a', 0]), null)).toBe('on axis')
  })
  it('counts laps and money from the last three, and says nothing while none closes', () => {
    const laps = run(9, ['a', 7], ['b', 4], ['c', 2])
    expect(estimate(laps)?.laps).toBe(1)
    expect(estimate(laps)?.usd).toBeCloseTo(0.004)
    expect(estimate(run(9, ['a', 9]))).toBeNull()
    expect(estimate(run(9, ['a', 0]))).toBeNull()
    expect(estimate(laps.map((l) => ({ ...l, usd: null })))?.usd).toBeNull()
  })
  it('sends every open check by name', () => {
    const checks = [{ kind: 'test' as const, name: 'node --test', command: 'npm test' }]
    const text = closeAll(
      checks,
      [{ check: 'node --test', name: 'sum', file: 'a.js', line: 3 }],
      'src',
    )
    expect(text).toContain('Close all 1 open check of this project.\nStart in src.')
    expect(text).toContain('- node --test: sum (a.js:3)')
    expect(text).toContain('run: npm test.')
    expect(closeAll(checks, open(50))).toContain('- and 10 more')
  })
})
