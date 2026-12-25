// The interface's colours. The values are copied from packages/tokens/src/colors.ts (the `night` and
// `day` objects) on 2026-12-22, because this package may import nothing from outside its directory.
// Only the tones the terminal uses are here. Keep them in step by hand if the tokens change.

export type Tone = 'text1' | 'text2' | 'text3' | 'line' | 'halpha' | 'onHalpha' | 'ok' | 'warn'
/**
 * What a span may stand on: the status band, a chosen row or a key, a diff's lines, the wall-down band; `reverse`, the
 * lap chosen in the Section, light on dark turned round.
 */
export type Ground = 'band' | 'chosen' | 'added' | 'removed' | 'alarm' | 'reverse'
export type Depth = 'none' | '16' | '256' | 'truecolor'
export interface Theme {
  name: 'night' | 'day'
  depth: Depth
  /** What Ink's `color` takes for a tone at this depth; undefined means the terminal's own colour. */
  color(tone: Tone): string | undefined
  /** True where a tone can only be shown by dimming (16 colours: text3 and line). */
  dim(tone: Tone): boolean
  /**
   * A ground as Ink takes it. With 16 colours or none, a chosen row, a key and the wall-down band are shown in
   * reverse video, and the others not at all: what stands on them says it in words or signs.
   */
  ground(ground: Ground): { backgroundColor?: string; inverse?: true }
}

const VALUES: Record<'night' | 'day', Record<Tone, string>> = {
  night: {
    text1: '#EEECE6',
    text2: '#A2A2A6',
    text3: '#868991',
    line: '#24272E',
    halpha: '#FF4D2E',
    onHalpha: '#0B0B0C',
    ok: '#5AD69B',
    warn: '#F5C451',
  },
  day: {
    text1: '#0B0C0F',
    text2: '#3D4047',
    text3: '#62666F',
    line: '#DFE2E7',
    halpha: '#C92D10',
    onHalpha: '#FFFFFF',
    ok: '#0F7A45',
    warn: '#8F5A00',
  },
}

// The tokens `surface`, `surface2` and `halpha`; `removed` is `halphaSoft`, which is see-through there and laid on
// `bg` here, since a terminal's cell is opaque.
const GROUNDS: Record<'night' | 'day', Record<Exclude<Ground, 'reverse'>, string>> = {
  night: {
    band: '#101215',
    chosen: '#16191E',
    added: '#16191E',
    removed: '#26110F',
    alarm: '#FF4D2E',
  },
  day: {
    band: '#FFFFFF',
    chosen: '#EEF0F3',
    added: '#EEF0F3',
    removed: '#F1E2E1',
    alarm: '#C92D10',
  },
}

// With 16 colours the person's own palette decides how things look, so only the statuses get a colour.
const SIXTEEN: Partial<Record<Tone, string>> = {
  halpha: 'red',
  // Drawn in reverse video, so this is the ground it stands on.
  onHalpha: 'red',
  ok: 'green',
  warn: 'yellow',
}

export function depthOf(env: NodeJS.ProcessEnv, isTTY: boolean): Depth {
  if (env.NO_COLOR) return 'none'
  if (!isTTY || env.TERM === 'dumb') return 'none'
  if (env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit') return 'truecolor'
  if (env.TERM?.includes('256color')) return '256'
  return '16'
}

/** COLORFGBG ends with the background's palette index: 0 to 6 and 8 are dark. */
export function schemeFromEnv(env: NodeJS.ProcessEnv): 'night' | 'day' | undefined {
  const last = env.COLORFGBG?.split(';').at(-1) ?? ''
  if (!/^\d+$/.test(last)) return undefined
  const bg = Number(last)
  return bg <= 6 || bg === 8 ? 'night' : 'day'
}

/** The terminal's answer to OSC 11, `rgb:RRRR/GGGG/BBBB` with one to four hex digits a channel. */
export function schemeFromOsc11(reply: string): 'night' | 'day' | undefined {
  const m = /rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(reply)
  if (!m) return undefined
  const [r, g, b] = m.slice(1).map((h) => Number.parseInt(h, 16) / (16 ** h.length - 1)) as [
    number,
    number,
    number,
  ]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 ? 'day' : 'night'
}

const CUBE = [0, 95, 135, 175, 215, 255]

/** The xterm 256-colour index nearest a hex colour: the 6x6x6 cube or the 24-step grey ramp. */
function ansi256(hex: string): number {
  const rgb = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
  const dist = (c: number[]) => c.reduce((s, v, i) => s + (v - (rgb[i] ?? 0)) ** 2, 0)
  const near = (v: number) =>
    CUBE.reduce((best, c, i) => (Math.abs(c - v) < Math.abs((CUBE[best] ?? 0) - v) ? i : best), 0)
  const [r, g, b] = rgb.map(near) as [number, number, number]
  const cube = 16 + 36 * r + 6 * g + b
  const avg = (rgb.reduce((s, v) => s + v, 0) / 3 - 8) / 10
  const step = Math.min(23, Math.max(0, Math.round(avg)))
  const grey = 8 + 10 * step
  return dist([grey, grey, grey]) < dist([CUBE[r], CUBE[g], CUBE[b]] as number[])
    ? 232 + step
    : cube
}

export function makeTheme(name: 'night' | 'day', depth: Depth): Theme {
  const values = VALUES[name]
  return {
    name,
    depth,
    color(tone) {
      if (depth === 'truecolor') return values[tone]
      if (depth === '256') return `ansi256(${ansi256(values[tone])})`
      if (depth === '16') return SIXTEEN[tone]
      return undefined
    },
    dim(tone) {
      return (depth === '16' || depth === 'none') && (tone === 'text3' || tone === 'line')
    },
    ground(ground) {
      if (ground === 'reverse') return { inverse: true }
      if (depth === 'truecolor') return { backgroundColor: GROUNDS[name][ground] }
      if (depth === '256') return { backgroundColor: `ansi256(${ansi256(GROUNDS[name][ground])})` }
      return ground === 'chosen' || ground === 'alarm' ? { inverse: true } : {}
    },
  }
}
