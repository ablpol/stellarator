import { expect, test } from 'vitest'
import { fuzzy } from '../../src/tui/fuzzy.js'

test('a subsequence matches, case-insensitive, and the rest drop out', () => {
  expect(fuzzy('mdl', ['/model', '/budget']).map((m) => m.item)).toEqual(['/model'])
  expect(fuzzy('MoD', ['/model'])[0]?.positions).toEqual([1, 2, 3])
  expect(fuzzy('zz', ['/model'])).toEqual([])
})

test('a match at the start of a word beats one in the middle', () => {
  expect(fuzzy('mo', ['demo', 'model']).map((m) => m.item)).toEqual(['model', 'demo'])
  expect(fuzzy('fb', ['xfxb', 'foo/bar']).map((m) => m.item)).toEqual(['foo/bar', 'xfxb'])
  expect(fuzzy('fb', ['foo/bar'])[0]?.positions).toEqual([0, 4])
  expect(fuzzy('ts', ['bits', 'tool-set']).map((m) => m.item)).toEqual(['tool-set', 'bits'])
  expect(fuzzy('rs', ['ours', 'runSteps']).map((m) => m.item)).toEqual(['runSteps', 'ours'])
})

test('the best placement is found, not the first', () => {
  // A greedy match takes the r of "src" and ends scattered; the best is "run" at the word start.
  expect(fuzzy('run', ['src/tui/run.ts'])[0]?.positions).toEqual([8, 9, 10])
})

test('consecutive characters beat scattered ones', () => {
  expect(fuzzy('abc', ['xaxbxc', 'xabc']).map((m) => m.item)[0]).toBe('xabc')
})

test('ties go to the shorter, then the original order', () => {
  expect(fuzzy('ab', ['ab-long', 'ab', 'ab-xx', 'ab-yy']).map((m) => m.item)).toEqual([
    'ab',
    'ab-xx',
    'ab-yy',
    'ab-long',
  ])
})

test('an empty query returns everything in order', () => {
  expect(fuzzy('', ['b', 'a'])).toEqual([
    { item: 'b', positions: [] },
    { item: 'a', positions: [] },
  ])
})

test('a key picks the text to match', () => {
  const items = [{ name: '/help' }, { name: '/model' }]
  expect(fuzzy('mo', items, (i) => i.name).map((m) => m.item)).toEqual([{ name: '/model' }])
})
