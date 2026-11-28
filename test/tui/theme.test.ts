import { expect, test } from 'vitest'
import { depthOf, makeTheme, schemeFromEnv, schemeFromOsc11 } from '../../src/tui/theme.js'

test('depthOf reads the environment', () => {
  expect(depthOf({ NO_COLOR: '1', COLORTERM: 'truecolor' }, true)).toBe('none')
  expect(depthOf({ NO_COLOR: '', COLORTERM: 'truecolor' }, true)).toBe('truecolor')
  expect(depthOf({ COLORTERM: 'truecolor' }, false)).toBe('none')
  expect(depthOf({ TERM: 'dumb', COLORTERM: 'truecolor' }, true)).toBe('none')
  expect(depthOf({ COLORTERM: '24bit' }, true)).toBe('truecolor')
  expect(depthOf({ TERM: 'xterm-256color' }, true)).toBe('256')
  expect(depthOf({ TERM: 'xterm' }, true)).toBe('16')
  expect(depthOf({}, true)).toBe('16')
})

test('schemeFromEnv reads COLORFGBG', () => {
  expect(schemeFromEnv({ COLORFGBG: '15;0' })).toBe('night')
  expect(schemeFromEnv({ COLORFGBG: '0;15' })).toBe('day')
  expect(schemeFromEnv({ COLORFGBG: '12;default;8' })).toBe('night')
  expect(schemeFromEnv({ COLORFGBG: '0;7' })).toBe('day')
  expect(schemeFromEnv({ COLORFGBG: 'x' })).toBeUndefined()
  expect(schemeFromEnv({})).toBeUndefined()
})

test('schemeFromOsc11 reads the background colour reply', () => {
  expect(schemeFromOsc11('\x1b]11;rgb:ffff/ffff/ffff\x07')).toBe('day')
  expect(schemeFromOsc11('\x1b]11;rgb:0000/0000/0000\x1b\\')).toBe('night')
  expect(schemeFromOsc11('rgb:08/09/0b')).toBe('night')
  expect(schemeFromOsc11('rgb:f6f6/f7f7/f9f9')).toBe('day')
  expect(schemeFromOsc11('garbage')).toBeUndefined()
})

test('truecolor gives the token hex', () => {
  const night = makeTheme('night', 'truecolor')
  expect(night.name).toBe('night')
  expect(night.depth).toBe('truecolor')
  expect(night.color('text1')).toBe('#EEECE6')
  expect(night.color('halpha')).toBe('#FF4D2E')
  expect(night.dim('text3')).toBe(false)
  const day = makeTheme('day', 'truecolor')
  expect(day.color('text1')).toBe('#0B0C0F')
  expect(day.color('ok')).toBe('#117A45')
  expect(day.color('line')).toBe('#DFE2E7')
})

test('256 colours picks the nearest cube or grey index', () => {
  const t = makeTheme('night', '256')
  expect(t.color('text1')).toBe('ansi256(255)') // #EEECE6 is nearest grey 238
  expect(t.color('halpha')).toBe('ansi256(202)') // #FF4D2E: cube 5,1,0 (255,95,0)
  expect(t.color('text2')).toBe('ansi256(248)') // #A2A2A6: grey 168
  expect(t.color('line')).toBe('ansi256(235)') // #24272E: grey 38
  expect(t.dim('text3')).toBe(false)
})

test('16 colours uses the terminal palette and dims the faint tones', () => {
  const t = makeTheme('day', '16')
  expect(t.color('text1')).toBeUndefined()
  expect(t.color('text2')).toBeUndefined()
  expect(t.color('text3')).toBeUndefined()
  expect(t.color('halpha')).toBe('red')
  expect(t.color('ok')).toBe('green')
  expect(t.color('warn')).toBe('yellow')
  expect(t.dim('text3')).toBe(true)
  expect(t.dim('line')).toBe(true)
  expect(t.dim('text2')).toBe(false)
})

test('no colour: nothing coloured, faint tones still dim', () => {
  const t = makeTheme('night', 'none')
  for (const tone of ['text1', 'text2', 'text3', 'line', 'halpha', 'ok', 'warn'] as const)
    expect(t.color(tone)).toBeUndefined()
  expect(t.dim('text3')).toBe(true)
  expect(t.dim('line')).toBe(true)
  expect(t.dim('halpha')).toBe(false)
})

test('an empty or malformed COLORFGBG says nothing', () => {
  expect(schemeFromEnv({ COLORFGBG: '' })).toBeUndefined()
  expect(schemeFromEnv({ COLORFGBG: '15;' })).toBeUndefined()
  expect(schemeFromEnv({ COLORFGBG: '15;0x' })).toBeUndefined()
})
