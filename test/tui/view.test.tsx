import { PassThrough } from 'node:stream'
import xterm from '@xterm/headless'
import type { ReactElement } from 'react'
import { beforeAll, describe, expect, test, vi } from 'vitest'
import type { AskRequest } from '../../src/safety/ask.js'
import type { CardRequest, Item, Picker, State, Store } from '../../src/tui/store.js'
import { width } from '../../src/tui/text.js'
import { type Depth, makeTheme } from '../../src/tui/theme.js'
import { decide, type KeyContext, type KeyPress, keysOf } from '../../src/tui/view/keys.js'

// The person's editor is never run here: a test stands in for it and says whether it was called.
const external = vi.hoisted(() => ({ editDraft: vi.fn(() => ({ text: 'from the editor' })) }))
vi.mock('../../src/tui/external.js', () => external)
// The @ finder's file list, which a test may hold back to answer late.
const finder = vi.hoisted(() => ({ projectFiles: vi.fn(async (_cwd: string) => [] as string[]) }))
vi.mock('../../src/tui/files.js', () => finder)

// The view rendered to a string at a chosen width, with a store that holds a fixed state. Ink
// colours through chalk, whose level is fixed when it is first imported, so colour is forced on
// before the view is imported.

type View = typeof import('../../src/tui/view/App.js')
type Ink = typeof import('ink')
let App: View['App']
let ink: Ink
let views: {
  itemLines: typeof import('../../src/tui/view/Transcript.js')['itemLines']
  paletteLines: typeof import('../../src/tui/view/Picker.js')['paletteLines']
  bandLine: typeof import('../../src/tui/view/Chrome.js')['bandLine']
  headerLines: typeof import('../../src/tui/view/Chrome.js')['headerLines']
  keysNow: typeof import('../../src/tui/view/Composer.js')['keysNow']
  inputLines: typeof import('../../src/tui/view/Composer.js')['inputLines']
  COMMANDS: typeof import('../../src/tui/commands.js')['COMMANDS']
  fuzzy: typeof import('../../src/tui/fuzzy.js')['fuzzy']
}

beforeAll(async () => {
  process.env.FORCE_COLOR = '3'
  ink = await import('ink')
  App = (await import('../../src/tui/view/App.js')).App
  const transcript = await import('../../src/tui/view/Transcript.js')
  const picker = await import('../../src/tui/view/Picker.js')
  const composer = await import('../../src/tui/view/Composer.js')
  views = {
    itemLines: transcript.itemLines,
    paletteLines: picker.paletteLines,
    bandLine: (await import('../../src/tui/view/Chrome.js')).bandLine,
    headerLines: (await import('../../src/tui/view/Chrome.js')).headerLines,
    keysNow: composer.keysNow,
    inputLines: composer.inputLines,
    COMMANDS: (await import('../../src/tui/commands.js')).COMMANDS,
    fuzzy: (await import('../../src/tui/fuzzy.js')).fuzzy,
  }
})

const MODEL = 'anthropic/claude-haiku-5-5'

function stateOf(patch: Partial<State> = {}): State {
  return {
    items: [],
    header: {
      version: '0.1.0',
      cwd: '/tmp/shop',
      shell: '/tmp/session/shell',
      home: '/tmp/home',
      sandbox: 'off',
      model: MODEL,
      demo: false,
      session: 'session-1',
    },
    busy: false,
    streaming: '',
    running: null,
    waiting: null,
    thinking: null,
    queue: [],
    card: null,
    cardSeq: 0,
    picker: null,
    status: {
      model: MODEL,
      contextPct: 21,
      costUsd: 0.006,
      budgetUsd: null,
      balance: null,
      mode: 'ask',
      full: false,
      turnFull: null,
    },
    theme: 'auto',
    reducedMotion: false,
    draft: null,
    draftImages: [],
    rewound: false,
    stopped: false,
    turns: [],
    gates: [],
    planAt: null,
    checks: [],
    section: null,
    race: null,
    exited: false,
    ...patch,
  }
}

function storeOf(state: State): Store {
  return {
    get: () => state,
    subscribe: () => () => {},
    submit: vi.fn(),
    submitRemote: vi.fn(() => true),
    setMode: vi.fn(),
    steerQueued: vi.fn(() => false),
    takeQueue: vi.fn(() => []),
    interrupt: vi.fn(),
    answer: vi.fn(() => true),
    choose: vi.fn(() => true),
    pushed: vi.fn(async () => null),
    askLeft: vi.fn(async () => {}),
    section: vi.fn(),
    answerRemote: vi.fn(() => true),
    stopJobs: vi.fn(async () => 0),
    reachable: vi.fn(),
    pick: vi.fn(),
    approvePlan: vi.fn(),
    move: vi.fn(),
    setup: vi.fn(async () => {}),
    expandStep: vi.fn(),
    wallOverCard: vi.fn(),
    command: vi.fn(),
    asker: { ask: vi.fn() },
    history: () => [],
    takeDraft: () => null,
    notice: vi.fn(),
    quit: vi.fn(async () => {}),
    farewell: () => [],
    tail: () => [],
    agents: async () => [],
  }
}

/** The view's bytes for a state, at `cols` columns. */
function draw(
  patch: Partial<State>,
  o: { cols?: number; rows?: number; scheme?: 'night' | 'day'; depth?: Depth } = {},
): string {
  const cols = o.cols ?? 80
  const theme = makeTheme(o.scheme ?? 'night', o.depth ?? 'truecolor')
  const app: ReactElement = (
    <App store={storeOf(stateOf(patch))} theme={theme} cols={cols} rows={o.rows ?? 40} />
  )
  return ink.renderToString(app, { columns: cols })
}

/** The styling's own escapes: select graphic rendition, `ESC [ … m`. */
const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const plain = (s: string) => s.replace(SGR, '')
const rows = (s: string) => plain(s).split('\n')
/** Rows of spans as text; `text`, without the field line. */
const joined = (lines: { text: string }[][]) => lines.map((l) => l.map((s) => s.text).join(''))
const text = (lines: { text: string }[][]) => joined(lines).map((row) => row.slice(6).trimEnd())
const fg = (hex: string) =>
  `38;2;${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(';')}m`
const HALPHA = fg('#FF4D2E')

const step = (over: Partial<Extract<Item, { kind: 'step' }>['step']> = {}): Item => ({
  kind: 'step',
  step: {
    callId: 'c1',
    name: 'bash',
    summary: 'pnpm test checkout',
    durationMs: 4200,
    ok: true,
    result: 'exit 1',
    output: 'exit code: 1\nFAIL checkout',
    ...over,
  },
})
const edit: Item = step({
  callId: 'c2',
  name: 'edit',
  summary: 'src/checkout/total.ts',
  durationMs: 12,
  result: '+1 −1',
  output: 'Edited.',
  diff: {
    startLine: 41,
    lines: [
      { kind: 'del', text: 'return items.reduce((s, i) => s + i.price, 0)' },
      { kind: 'add', text: 'return items.reduce((s, i) => s + i.price * i.qty, 0)' },
    ],
  },
})
const NETWORK: AskRequest = {
  id: 'net:registry.npmjs.org',
  kind: 'network_host',
  title: 'registry.npmjs.org is not allowed for this project',
  command: 'pnpm add zod',
  target: 'registry.npmjs.org',
  sources: [],
  options: ['once', 'always', 'no'],
}

const SESSION: Item[] = [
  { kind: 'user', text: 'fix the failing checkout test', images: 0 },
  { kind: 'text', markdown: "I'll run the tests first to see the failure." },
  step(),
  step({ callId: 'c3', name: 'read', summary: 'src/checkout/total.ts', durationMs: 3, result: '' }),
  edit,
  step({ callId: 'c4', durationMs: 3900, result: 'exit 0' }),
  { kind: 'text', markdown: 'Fixed: the total ignored **quantity**. All 14 tests pass.' },
  {
    kind: 'receipt',
    line: 'haiku-5.5 · 6 steps · 41.8k in, 88% cached · 1.2k out · $0.006 · 19 s',
  },
]

describe('the transcript', () => {
  test('every kind of item at 80 columns, as the sketch shows it', () => {
    const items: Item[] = [
      ...SESSION,
      { kind: 'user', text: 'use two spaces', images: 0, steered: true },
      { kind: 'expanded', step: (SESSION[2] as Extract<Item, { kind: 'step' }>).step },
      { kind: 'notice', tone: 'info', text: 'Earlier in this session' },
      { kind: 'notice', tone: 'ok', text: 'Switched to haiku-5.5.' },
      { kind: 'notice', tone: 'warn', text: 'Stopped at the step limit.' },
      { kind: 'notice', tone: 'needsYou', text: 'ANTHROPIC_API_KEY is not set.' },
      { kind: 'shell', command: 'git status', output: 'On branch main\n', code: 0 },
      { kind: 'shell', command: 'cat notes.txt', output: 'mine\n', code: 0, kept: true },
      { kind: 'card', request: NETWORK, answer: 'once' },
    ]
    const out = rows(draw({ items }))
    if (process.env.SHOW) console.log(out.join('\n'))
    const at = (start: string) => out.find((r) => r.startsWith(start)) ?? ''
    expect(at(' $    cat notes.txt')).toMatch(/notes\.txt {2,}kept from the agent · exit 0$/)
    // A ring for what the person asked, the line on through the reply, a dot for each step.
    expect(out).toContain(' ○    fix the failing checkout test')
    expect(out).toContain(" │    I'll run the tests first to see the failure.")
    const bash = at(' •    bash  pnpm test checkout')
    const editLine = at(' •    edit  src/checkout/total.ts')
    expect(bash).toMatch(/pnpm test checkout {2,}exit 1 · 4\.2 s$/)
    expect(editLine).toMatch(/total\.ts {2,}\+1 −1$/)
    // The right-hand side ends at one place for every step.
    expect(bash.length).toBe(editLine.length)
    expect(at(' •    read  src/checkout/total.ts').trimEnd()).toBe(
      ' •    read  src/checkout/total.ts',
    )
    const lines = out.map((r) => r.slice(6).trimEnd())
    expect(lines).toContain('      41 − return items.reduce((s, i) => s + i.price, 0)')
    expect(lines).toContain('      41 + return items.reduce((s, i) => s + i.price * i.qty, 0)')
    expect(lines).toContain('Fixed: the total ignored quantity. All 14 tests pass.')
    expect(at(' ├╴   haiku-5.5 · 6 steps · 41.8k in, 88% cached')).not.toBe('')
    expect(out).toContain(' ○    steer · use two spaces')
    expect(at(' ▾    bash  pnpm test checkout')).not.toBe('')
    expect(lines).toContain('      FAIL checkout')
    expect(out).toContain(' │    Earlier in this session')
    expect(out).toContain(' ✓    Switched to haiku-5.5.')
    expect(out).toContain(' ▲    Stopped at the step limit.')
    expect(out).toContain(' ●    ANTHROPIC_API_KEY is not set.')
    expect(at(' $    git status')).toMatch(/exit 0$/)
    expect(lines).toContain('      On branch main')
    expect(out).toContain(' ●    network  registry.npmjs.org · allowed once')
    // Steps sit together; everything else is spaced by one row of the line alone.
    const i = out.indexOf(bash)
    expect(out[i + 1]).toMatch(/^ • {4}read/)
    expect(out[out.indexOf(' ○    steer · use two spaces') - 1]?.trim()).toBe('│')
    for (const row of out) expect(width(row)).toBeLessThanOrEqual(80)
  })

  test('a step and a diff at 40 columns, and a wide reply at 20, stay inside the terminal', () => {
    const items: Item[] = [
      step({ summary: 'pnpm test checkout --reporter verbose --bail' }),
      edit,
      { kind: 'text', markdown: `${'x'.repeat(90)} 全角の文字と😀絵文字 ${'y'.repeat(30)}` },
      { kind: 'user', text: 'z'.repeat(70), images: 0 },
    ]
    for (const cols of [40, 20]) {
      const out = rows(draw({ items, card: NETWORK, busy: true }, { cols }))
      for (const row of out) expect(width(row), row).toBeLessThanOrEqual(cols)
    }
    const at40 = rows(draw({ items }, { cols: 40 }))
    expect(at40.some((r) => r.includes('exit 1'))).toBe(true)
    expect(at40.some((r) => /41 − return/.test(r))).toBe(true)
  })

  test('a diff longer than 20 lines says how many more and how to see them', () => {
    const lines = Array.from({ length: 34 }, (_, n) => ({
      kind: 'add' as const,
      text: `line ${n}`,
    }))
    const out = rows(draw({ items: [step({ name: 'write', result: '+34', diff: { lines } })] }))
    expect(out.filter((r) => /^ │ {10}\+ line/.test(r))).toHaveLength(20)
    expect(out).toContain(' │          … 14 more lines · ctrl+o shows all')
  })

  test('a gap in a diff is one row, and the lines after it keep their numbers', () => {
    const diff = {
      startLine: 2,
      lines: [
        { kind: 'del' as const, text: 'line 5' },
        { kind: 'add' as const, text: 'five' },
        { kind: 'gap' as const, skip: 2978 },
        { kind: 'same' as const, text: 'line 2987' },
        { kind: 'del' as const, text: 'line 2988' },
        { kind: 'add' as const, text: 'end' },
      ],
    }
    const out = rows(draw({ items: [step({ name: 'write', result: '+2 −2', diff })] }))
    const at = out.findIndex((r) => r.includes('− line 5'))
    expect(out.slice(at, at + 6).map((r) => r.slice(6).trimEnd())).toEqual([
      '         2 − line 5',
      '         2 + five',
      '           … 2,978 unchanged lines',
      '      2981   line 2987',
      '      2982 − line 2988',
      '      2982 + end',
    ])
  })

  test('the changed words of a diff line are bold and underlined, so they read without colour', () => {
    const diff = {
      startLine: 4,
      lines: [
        { kind: 'del' as const, text: 'const a = 1', marks: [[10, 11]] as [number, number][] },
        {
          kind: 'add' as const,
          text: 'const a = \x1b[2J2',
          marks: [[10, 15]] as [number, number][],
        },
        { kind: 'same' as const, text: 'const b = 1' },
      ],
    }
    const out = draw({ items: [step({ name: 'edit', result: '+1 −1', diff })] })
    const lines = out.split('\n')
    const added = lines.find((r) => plain(r).includes('+ const a = '))
    // The mark holds the escape made inert, and the attributes start on it, not before.
    expect(plain(added ?? '')).toContain('+ const a = ^[[2J2')
    const [before, mark] = (added ?? '').split('^[[2J2')[0]?.split('+ const a = ') ?? []
    expect(before).not.toContain('\x1b[1m')
    expect(before).not.toContain('\x1b[4m')
    expect(mark).toContain('\x1b[1m')
    expect(mark).toContain('\x1b[4m')
    const same = lines.find((r) => plain(r).includes('const b = 1'))
    expect(same).not.toContain('\x1b[4m')
  })

  test('a step whose summary holds escape sequences prints none of them', () => {
    const out = draw({
      items: [step({ summary: 'echo \x1b[2J\x1b]0;owned\x07 done', output: '\x1b[31mred' })],
    })
    expect(out).not.toContain('\x1b[2J')
    expect(out).not.toContain('\x1b]')
    // Every escape left is the styling's own.
    expect(plain(out)).not.toContain('\x1b')
    expect(plain(out)).toContain('echo ^[[2J^[]0;owned^G done')
  })

  test('a failed step shows its result in red with the word failed', () => {
    const out = draw({ items: [step({ ok: false, result: '', durationMs: 1500 })] })
    expect(plain(out)).toMatch(/failed · 1\.5 s/)
    expect(out).toContain(`${HALPHA}failed`)
  })
})

describe('colour', () => {
  test('depth none emits no colour code at all', () => {
    const out = draw(
      {
        items: [...SESSION, { kind: 'notice', tone: 'needsYou', text: 'Set the key.' }],
        card: NETWORK,
        busy: true,
      },
      { depth: 'none' },
    )
    for (const code of out.match(SGR) ?? []) expect(code).not.toMatch(/\[(3|4|9|10)[0-9]m$/)
    expect(out).not.toContain('38;')
    expect(out).not.toContain('48;')
  })

  test('halpha shows only on what waits for the person, runs now, failed or was taken out', () => {
    const fine = SESSION.filter(
      (item) => item.kind !== 'step' || !(item.step.result === 'exit 1' || item.step.diff),
    )
    expect(draw({ items: fine, queue: [{ text: 'next', steer: false }] })).not.toContain(HALPHA)
    expect(draw({ items: fine, busy: true })).toContain(HALPHA)
    expect(draw({ items: SESSION })).toContain(HALPHA)
    expect(draw({ items: SESSION, card: NETWORK, busy: true })).toContain(HALPHA)
    expect(
      draw({
        items: [{ kind: 'notice', tone: 'needsYou', text: 'ANTHROPIC_API_KEY is not set.' }],
      }),
    ).toContain(HALPHA)
    // The card once answered no longer needs the person: its dot is not red.
    expect(draw({ items: [{ kind: 'card', request: NETWORK, answer: 'no' }] })).not.toContain(
      HALPHA,
    )
  })

  test('Day and Night give text1 different codes', () => {
    const items: Item[] = [{ kind: 'user', text: 'hello', images: 0 }]
    expect(draw({ items }, { scheme: 'night' })).toContain(
      fg(makeTheme('night', 'truecolor').color('text1') ?? ''),
    )
    expect(draw({ items }, { scheme: 'day' })).toContain(
      fg(makeTheme('day', 'truecolor').color('text1') ?? ''),
    )
  })

  test('the store’s theme overrides the one found in the terminal', () => {
    expect(draw({ items: SESSION, theme: 'day' }, { scheme: 'night' })).toContain(
      fg(makeTheme('day', 'truecolor').color('text1') ?? ''),
    )
  })
})

describe('the card', () => {
  test('the box, the need, the command and the keys', () => {
    const out = rows(draw({ card: NETWORK, busy: true }))
    const top = out.findIndex((r) => r.startsWith(' ●   ╭─'))
    expect(top).toBeGreaterThan(-1)
    const inside = out.slice(top + 1).map((r) => /^ {5}│ (.*) │$/.exec(r)?.[1]?.trimEnd())
    expect(inside.slice(0, 8)).toEqual([
      expect.stringMatching(/^needs you {2,}held 0:00 · nothing sent$/),
      'network  registry.npmjs.org is not allowed for this project',
      '',
      // The target, what the answer is about, under the title.
      'host  registry.npmjs.org',
      '$ pnpm add zod',
      '',
      ' y  once  a  always for this project  n  no  tab  no, say instead',
      undefined,
    ])
    expect(out[top + 8]).toMatch(/^ {5}╰─+╯$/)
    // Every row of the box has the same width.
    const box = out.slice(top, top + 9).map(width)
    expect(new Set(box).size).toBe(1)
  })

  test('the step it holds runs up to the wall and stops at a shut gate', () => {
    const header = { ...stateOf().header, sandbox: 'on' as const }
    const running = { callId: 'c', name: 'bash', summary: 'pnpm add zod', startedAt: Date.now() }
    const out = rows(
      draw({ header, card: NETWORK, busy: true, running, gates: ['github.com:443'] }),
    )
    expect(
      out.some((r) => /^ ● {4}bash {2}pnpm add zod ─+ registry\.npmjs\.org ─███$/.test(r)),
    ).toBe(true)
    expect(
      out.some((r) => /^ {6}open gates {2}github\.com · package registries +▕⣿⣿$/.test(r)),
    ).toBe(true)
    expect(out.join('\n')).toContain('● waiting for you')
  })

  test('with sources, and without always', () => {
    const out = rows(
      draw({
        card: {
          ...NETWORK,
          sources: ['example.com/setup', 'README of left-pad'],
          options: ['once', 'no'],
        },
        busy: true,
      }),
    )
    expect(
      out.some((r) => /│ after reading: example\.com\/setup, README of left-pad +│/.test(r)),
    ).toBe(true)
    expect(out.some((r) => /│ {2}y {2}once {4}n {2}no {4}tab {2}no, say instead +│/.test(r))).toBe(
      true,
    )
    expect(out.join('\n')).not.toContain('always')
  })
})

/** A running row: the twist's three cells of braille over the line, then its text. */
const TWIST = (then: string) => new RegExp(`^[\\u2800-\\u28ff ]{3} {3}${then}$`)

describe('the live region', () => {
  test('the streaming block, the running step and the queue', () => {
    const out = rows(
      draw({
        items: [step()],
        busy: true,
        streaming: 'Looking at the **total** now',
        running: { callId: 'c9', name: 'bash', summary: 'pnpm test', startedAt: Date.now() },
        // A steer, then a message queued after the steer was asked for.
        queue: [
          { text: 'use two spaces\nand tabs never', steer: true },
          { text: 'then commit', steer: false },
        ],
      }),
    )
    expect(out).toContain(' │    Looking at the total now')
    expect(out.some((r) => TWIST('bash {2}pnpm test +running · 0 s').test(r))).toBe(true)
    expect(out).toContain(' ┊    steer   use two spaces  ↑ edits')
    expect(out).toContain(' ┊    queued  then commit')
  })

  test('while a card shows, the queue gives no ↑ hint: the card takes every key', () => {
    const out = rows(
      draw({ busy: true, card: NETWORK, queue: [{ text: 'then commit', steer: false }] }),
    )
    expect(out.some((r) => r.includes('queued  then commit'))).toBe(true)
    expect(out.join('\n')).not.toContain('↑ edits')
  })

  test('a long expanded output shows its first 100 rows, how many lines were left out, and its last 100', () => {
    const output = Array.from({ length: 500 }, (_, i) => `out ${i + 1}`).join('\n')
    const step = {
      ...(SESSION[2] as Extract<Item, { kind: 'step' }>).step,
      diff: undefined,
      output,
    }
    const out = text(views.itemLines({ kind: 'expanded', step }, undefined, 80))
    expect(out).toContain('      out 1')
    expect(out).toContain('      out 100')
    expect(out).not.toContain('      out 101')
    expect(out).toContain('      … 300 lines left out')
    expect(out).not.toContain('      out 400')
    expect(out).toContain('      out 401')
    expect(out).toContain('      out 500')
    expect(out.indexOf('      out 100')).toBeLessThan(out.indexOf('      … 300 lines left out'))
    expect(out.indexOf('      … 300 lines left out')).toBeLessThan(out.indexOf('      out 401'))
    // 200 rows or fewer: all of it.
    const short = Array.from({ length: 200 }, (_, i) => `out ${i + 1}`).join('\n')
    const all = text(
      views.itemLines({ kind: 'expanded', step: { ...step, output: short } }, undefined, 80),
    )
    expect(all).toContain('      out 200')
    expect(all.join('\n')).not.toContain('left out')
  })

  test('a /btw aside is dim throughout, its question first, and escape sequences inert', () => {
    const lines = views.itemLines(
      { kind: 'aside', question: 'what is -n?', text: 'It **counts**.\x1b[2J' },
      undefined,
      80,
    )
    expect(text(lines)).toEqual(['', 'btw · what is -n?', 'It counts.^[[2J'])
    for (const span of lines.flat().filter((s) => s.text.trim())) expect(span.tone).toBe('text3')
  })

  test('a thought is one dim line with its time; thinking is the spinner', () => {
    const out = joined(
      views.itemLines({ kind: 'thought', ms: 12_000, text: 'why' }, undefined, 80),
    ).map((row) => row.trimEnd())
    expect(out).toEqual([' │', ' ∴    thought for 12 s'])
    expect(
      rows(draw({ busy: true, thinking: Date.now() })).some((r) =>
        TWIST('thinking {2}0 s').test(r),
      ),
    ).toBe(true)
  })

  test('busy with nothing running or streaming says working', () => {
    expect(rows(draw({ busy: true })).some((r) => TWIST('working {2}0 s').test(r))).toBe(true)
  })

  test('while it waits, the spinner says why and counts down to the next try', () => {
    const waiting = { reason: 'rate limited (429)', until: Date.now() + 12_000, attempt: '2 of 6' }
    const out = rows(draw({ busy: true, waiting }))
    expect(
      out.some((r) =>
        TWIST('rate limited \\(429\\) · trying again in 1[12] s · 2 of 6 {2}0 s').test(r),
      ),
    ).toBe(true)
    const dropped = {
      reason: 'the reply stream dropped · asking again',
      until: null,
      attempt: null,
    }
    expect(
      rows(draw({ busy: true, waiting: dropped })).some((r) =>
        TWIST('the reply stream dropped · asking again {2}0 s').test(r),
      ),
    ).toBe(true)
  })

  test('a streaming block taller than the screen shows its tail', () => {
    const streaming = Array.from({ length: 80 }, (_, n) => `line ${n}`).join('\n\n')
    const out = rows(draw({ busy: true, streaming }, { rows: 24 }))
    expect(out.length).toBeLessThanOrEqual(24)
    expect(out.join('\n')).toContain('line 79')
    expect(out.some((r) => /… \d+ lines above/.test(r))).toBe(true)
  })

  test('idle: the prompt on its ring, the keys and the band, with the header where it fits', () => {
    const out = rows(draw({}, { rows: 24 })).map((r) => r.trimEnd())
    expect(out).toEqual([
      ' │',
      expect.stringMatching(/^ │ {2}╭─+╮$/),
      expect.stringMatching(/^ ○ {2}│ +│$/),
      expect.stringMatching(/^ {4}╰─+╯$/),
      // The keys that do not fit go; `?`, which lists them all, stays.
      '      / commands   esc esc rewind   shift+tab auto   /plan plan   ? keys',
      expect.stringMatching(
        /^ {2}▲ no wall · sandbox off {3}ask {3}haiku-5\.5 {3}context 21% +\$0\.006$/,
      ),
    ])
    // Taller, the header stands over the prompt, and says the context and the cost there.
    const tall = rows(draw({}))
    expect(tall.some((r) => /^ │ {4}\/tmp\/shop +context {2}\S/.test(r))).toBe(true)
    expect(tall.some((r) => /spent {2}\$0\.006/.test(r))).toBe(true)
  })

  test('once the person has left, only the transcript remains', () => {
    const out = plain(draw({ items: SESSION, exited: true }))
    expect(out).not.toContain('/ commands')
    expect(out).toContain('fix the failing checkout test')
  })
})

describe('the palette, the status line and the input', () => {
  test('the palette for /mo: /model first, chosen and underlined where it matched', () => {
    const lines = views.paletteLines(
      views.fuzzy('/mo', views.COMMANDS, (c) => c.name),
      0,
      80,
    )
    const text = joined(lines)
    expect(text[0]).toMatch(/^› \/model {2,}\[route\/model\] {2}Switch the model/)
    expect(lines[0]?.find((s) => s.text === '›')?.bold).toBe(true)
    const underlined = lines[0]
      ?.filter((s) => s.underline)
      .map((s) => s.text)
      .join('')
    expect(underlined).toBe('/mo')
    expect(lines.length).toBeLessThanOrEqual(8)
    for (const t of text) expect(width(t)).toBeLessThanOrEqual(80)
  })

  test('shows from iPhone on a remote message, and remote on while reachable', () => {
    const lines = views
      .itemLines({ kind: 'user', text: 'fix the cart', images: 0, from: 'iPhone' }, undefined, 80)
      .map((l) => l.map((s) => s.text).join(''))
    expect(lines.join('\n')).toContain('fix the cart')
    expect(lines.join('\n')).toContain('from iPhone')
    const mine = views
      .itemLines({ kind: 'user', text: 'fix the cart', images: 0 }, undefined, 80)
      .map((l) => l.map((s) => s.text).join(''))
    expect(mine.join('\n')).not.toContain('from')
    const line = (remote: boolean) => band({ ...(remote && { remote: true as const }) }, 100)
    expect(line(true)).toContain('remote on')
    expect(line(false)).not.toContain('remote')
  })

  /** The band's text for a status, its parts apart by three spaces and more. */
  const bandOf = (state: State, cols: number, o: { branch?: string; context?: boolean } = {}) =>
    joined([views.bandLine(state, cols, { context: true, ...o })])[0] ?? ''
  const band = (status: Partial<State['status']>, cols: number, o = {}) =>
    bandOf(stateOf({ status: { ...stateOf().status, ...status } }), cols, o)
  const withSandbox = (sandbox: State['header']['sandbox'], patch: Partial<State> = {}) =>
    stateOf({ header: { ...stateOf().header, sandbox }, ...patch })

  test('the band says after the branch what is pushed, and drops that before the branch', () => {
    const o = { branch: 'cart-schema', pushed: '2 to push' }
    expect(band({ files: 2 }, 120, o)).toContain('cart-schema · 2 to push · 2 files changed')
    const widths = Array.from({ length: 80 }, (_, i) => band({ files: 2 }, 40 + i, o))
    expect(widths.some((l) => l.includes('cart-schema') && !l.includes('to push'))).toBe(true)
    expect(widths.some((l) => l.includes('to push') && !l.includes('cart-schema'))).toBe(false)
    // A branch may hold a space that does not break, and must not say it is pushed by its name.
    const forged = 'main\u00a0·\u00a0pushed'
    expect(band({}, 120, { branch: forged })).toContain('main_·_pushed')
    expect(joined(views.headerLines(stateOf(), 120, { branch: forged })).join()).toContain(
      'main_·_pushed',
    )
    expect(band({}, 120, { pushed: 'pushed' })).not.toContain('pushed')
  })

  test('the band says the wall is up only when the sandbox holds', () => {
    const first = (state: State) => views.bandLine(state, 100).find((span) => span.text.trim())
    expect(first(withSandbox('on'))).toMatchObject({ text: '● wall up', tone: 'ok' })
    expect(first(withSandbox('starting'))?.text).toBe('○ sandbox starting')
    for (const state of ['off', 'unavailable'] as const)
      expect(first(withSandbox(state))).toMatchObject({
        text: `▲ no wall · sandbox ${state}`,
        tone: 'text1',
      })
    expect(bandOf(withSandbox('on'), 80)).toMatch(
      /^ {2}● wall up {3}ask {3}haiku-5\.5 {3}context 21% +\$0\.006 {2}$/,
    )
  })

  test('in plan mode the band says the writes are sealed, in amber, and keeps it when narrow', () => {
    const plan = withSandbox('on', { status: { ...stateOf().status, plan: true } })
    expect(views.bandLine(plan, 100).find((s) => s.text === '◇ plan · writes sealed')?.tone).toBe(
      'warn',
    )
    expect(bandOf(plan, 40)).toContain('◇ plan · writes sealed   ask')
    // With no sandbox nothing seals a command: it runs none, and the band claims no wall.
    expect(band({ plan: true }, 100)).toContain('◇ plan · read-only, no sandbox')
    // The running turn's say, while one runs.
    const running = { ...plan, status: { ...plan.status, turnPlan: false } }
    expect(bandOf(running, 100)).toContain('● wall up')
  })

  test('the band never drops the wall, the mode or remote on, and never wraps', () => {
    for (const cols of [100, 60, 34, 24]) {
      const line = bandOf(
        withSandbox('on', { status: { ...stateOf().status, mode: 'auto' } }),
        cols,
      )
      expect(line).toContain('wall up')
      expect(line).toContain('auto')
      expect(width(line)).toBeLessThanOrEqual(cols)
    }
    const far = withSandbox('on', { status: { ...stateOf().status, remote: true } })
    expect(bandOf(far, 34)).toContain('remote on')
  })

  test('with --demo the band says demo in place of a mode, and the wall as it is', () => {
    const demo = (sandbox: State['header']['sandbox']) =>
      bandOf(stateOf({ header: { ...stateOf().header, sandbox, demo: true } }), 100)
    expect(demo('on')).toMatch(/^ {2}● wall up {3}demo {3}haiku-5\.5/)
    expect(demo('unavailable')).toMatch(/^ {2}▲ no wall · sandbox unavailable {3}demo {3}/)
    expect(demo('on')).not.toMatch(/ask|auto/)
  })

  test('on Polytrope the band shows the balance left after the cost, low in the warning tone', () => {
    const spans = (balance: State['status']['balance']) =>
      views.bandLine(stateOf({ status: { ...stateOf().status, balance } }), 100)
    const left = (low: boolean) => spans({ leftUsd: 12.3, low })
    expect(joined([left(false)])[0]).toMatch(/ \$0\.006 · \$12\.30 left {2}$/)
    expect(left(false).find((s) => s.text === '$12.30 left')?.tone).toBe('text3')
    expect(left(true).find((s) => s.text === '$12.30 left')?.tone).toBe('warn')
    // A plan that pays shows its meter instead of the credits, and both when the credits are its fallback.
    const plan = joined([spans({ leftUsd: 0, low: false, planPct: 42 })])[0]
    expect(plan).toMatch(/\$0\.006 · plan 42% used {2}$/)
    const both = spans({ leftUsd: 0.4, low: true, planPct: 88 })
    expect(both.find((s) => s.text === 'plan 88% used · $0.400 left')?.tone).toBe('warn')
  })

  test('the band: a budget, a context not known, the branch, what changed, the jobs, an effort', () => {
    expect(band({ budgetUsd: 2 }, 100)).toMatch(/ \$0\.006 of \$2\.00 {2}$/)
    expect(band({ costUsd: null, budgetUsd: 2 }, 100)).toContain('cost unknown of $2.00')
    expect(band({ contextPct: null }, 100)).toContain('context unknown')
    expect(band({ files: 4 }, 100, { branch: 'main' })).toContain('main · 4 files changed')
    expect(band({ files: 1 }, 100)).toContain('1 file changed')
    expect(band({ jobs: 2 }, 120)).toContain('   2 jobs')
    expect(band({ effort: 'high' }, 100)).toContain('haiku-5.5 high')
    // A HEAD file can hold anything: the name is drawn inert.
    expect(band({}, 100, { branch: 'x\x1b]0;t\x07' })).not.toContain('\x1b')
    // What it can do without goes when there is no room, the model last.
    expect(band({}, 50, { branch: 'main' })).toMatch(
      /^ {2}▲ no wall · sandbox off {3}ask {3}haiku-5\.5 +$/,
    )
  })

  test('the keys under the prompt are what can be done now', () => {
    const keys = (patch: Partial<State>, note = false, empty = true) =>
      views.keysNow(stateOf(patch), note, empty).map(([key, words]) => `${key} ${words}`)
    expect(keys({})).toContain('/ commands')
    expect(keys({})).toContain('shift+tab auto')
    expect(keys({ busy: true })[0]).toBe('esc interrupts')
    expect(keys({ busy: true, queue: [{ text: 'x', steer: false }] })[0]).toBe('enter again steers')
    // A queued message with a picture cannot be a steer: enter would do nothing.
    const picture = { path: 'shot.png', mediaType: 'image/png', base64: '' }
    expect(keys({ busy: true, queue: [{ text: 'x', steer: false, images: [picture] }] })[0]).toBe(
      'esc interrupts',
    )
    expect(keys({ busy: true, card: NETWORK }).slice(0, 2)).toEqual([
      'esc answers no',
      'ctrl+o shows it all',
    ])
    // In Full access the wall can be put back while a turn runs, which keeps none until it ends; once done, no more.
    const { status } = stateOf()
    const inFull = { busy: true, status: { ...status, full: true, turnFull: true } }
    expect(keys(inFull).slice(0, 2)).toEqual([
      'esc interrupts',
      '/wall up the wall back after this turn',
    ])
    expect(
      keys({ busy: true, status: { ...status, full: false, turnFull: true } }).join(),
    ).not.toContain('/wall up')
    // A hosted agent's card: esc decides nothing.
    const agent = { ...NETWORK, kind: 'agent' as const, options: ['once', 'no'] as const }
    expect(keys({ busy: true, card: agent })[0]).toBe('esc stops following')
    // A plan is approved with enter only while nothing is typed.
    expect(keys({ planAt: 1 })[0]).toBe('enter approve and run')
    expect(keys({ planAt: 1 }, false, false)).toContain('/ commands')
    expect(keys({ header: { ...stateOf().header, demo: true } }).join()).not.toContain('shift+tab')
  })

  test('the input wraps by width, keeps the last eight rows and places the cursor', () => {
    const one = views.inputLines({ text: 'hello', cursor: 5 }, 80)
    expect(one.lines.map((l) => l.map((s) => s.text).join(''))).toEqual(['hello'])
    expect([one.row, one.col]).toEqual([0, 5])
    const text = Array.from({ length: 12 }, (_, n) => `line ${n}`).join('\n')
    const many = views.inputLines({ text, cursor: text.length }, 80)
    const shown = many.lines.map((l) => l.map((s) => s.text).join(''))
    expect(shown[0]).toBe('… 4 lines above')
    expect(shown.at(-1)).toBe('line 11')
    expect(many.row).toBe(8)
    // A wide character at the edge goes to the next row whole; the cursor follows it.
    const wide = views.inputLines({ text: `${'a'.repeat(6)}全`, cursor: 7 }, 8)
    expect(wide.lines.map((l) => l.map((s) => s.text).join(''))).toEqual(['aaaaaa', '全'])
    expect([wide.row, wide.col]).toEqual([1, 2])
  })
})

test('a row whose text is empty still takes its row', async () => {
  const { Rows } = await import('../../src/tui/view/Spans.js')
  const lines = [[{ text: 'a' }], [{ text: '' }], [], [{ text: '' }, { text: '' }], [{ text: 'b' }]]
  const app = <Rows lines={lines} theme={makeTheme('night', 'truecolor')} />
  expect(rows(ink.renderToString(app, { columns: 20 })).map((r) => r.trim())).toEqual([
    'a',
    '',
    '',
    '',
    'b',
  ])
})

describe('keys', () => {
  const ctx = (over: Partial<KeyContext> = {}): KeyContext => ({
    text: '',
    first: true,
    last: true,
    backslash: false,
    busy: false,
    queued: false,
    queuedAny: false,
    card: null,
    cardSince: 0,
    note: null,
    open: null,
    now: 10_000,
    lastEscape: 0,
    lastCtrlC: 0,
    lastInterrupt: 0,
    asking: false,
    ...over,
  })
  const key = (input: string, k: KeyPress = {}, c: Partial<KeyContext> = {}) =>
    decide(input, k, ctx(c)).type

  test('enter sends, queues while busy, and on an empty line turns the queue into a steer', () => {
    expect(key('', { return: true }, { text: 'hi' })).toBe('submit')
    expect(key('', { return: true }, { text: 'hi', busy: true })).toBe('submit')
    expect(key('', { return: true }, { busy: true, queued: true })).toBe('steer')
    expect(key('', { return: true }, { busy: true })).toBe('none')
    expect(key('', { return: true }, { text: '   ' })).toBe('none')
  })

  test('shift+enter, alt+enter, ctrl+j and a line ending in \\ start a new line', () => {
    expect(key('', { return: true, shift: true }, { text: 'a' })).toBe('newline')
    expect(key('', { return: true, meta: true }, { text: 'a' })).toBe('newline')
    expect(key('\n', {}, { text: 'a' })).toBe('newline')
    expect(key('j', { ctrl: true })).toBe('newline')
    expect(key('', { return: true }, { text: 'a\\', backslash: true })).toBe('continue')
  })

  test('an Auto entry is drawn as its lines, ✓ in the ok tone and ▲ for a refusal', () => {
    const rows = (item: Item) => views.itemLines(item, undefined, 80)
    const ok = rows({ kind: 'auto', ok: true, title: 'reach api.github.com:443', lines: [] })
    expect(joined(ok)).toContain(' ✓    auto · reach api.github.com:443')
    expect(ok.flat().find((s) => s.text === '✓')?.tone).toBe('ok')
    const no = rows({
      kind: 'auto',
      ok: false,
      title: 'write /etc/x',
      lines: [
        'It is outside this folder and the folders you added.',
        '/allow or ctrl+t to allow it',
      ],
    })
    expect(joined(no).slice(1)).toEqual([
      ' ▲    auto refused · write /etc/x',
      ' │    It is outside this folder and the folders you added.',
      ' │    /allow or ctrl+t to allow it',
    ])
  })

  test('shift+tab switches the mode; a plain tab never does', () => {
    expect(key('', { tab: true, shift: true })).toBe('mode')
    expect(key('', { tab: true, shift: true }, { text: 'half a message' })).toBe('mode')
    expect(key('', { tab: true, shift: true }, { busy: true })).toBe('mode')
    expect(key('', { tab: true })).not.toBe('mode')
    expect(key('', { tab: true }, { text: 'a' })).not.toBe('mode')
    expect(key('\t', {}, { text: 'a' })).not.toBe('mode')
  })

  test('shift+tab does nothing while a card or a list is open', () => {
    const shifted = { tab: true, shift: true }
    expect(key('', shifted, { card: ['once', 'no'], cardSince: 0 })).toBe('none')
    expect(key('', shifted, { card: ['once', 'no'], note: 'x' })).toBe('none')
    for (const open of ['palette', 'files', 'picker', 'keys', 'history'] as const) {
      expect(key('', shifted, { open })).toBe('none')
    }
  })

  test('alt+p opens the model picker over the input; not on a card or in a list', () => {
    expect(decide('p', { meta: true }, ctx({ text: 'half a message' }))).toEqual({
      type: 'command',
      name: '/model',
    })
    expect(key('p', { meta: true }, { busy: true })).toBe('command')
    expect(key('p', { meta: true }, { open: 'picker' })).toBe('none')
    expect(key('p', { meta: true }, { card: ['once', 'no'] })).toBe('none')
  })

  test('ctrl+t opens what Auto refused, never past a card or in a picker, and answers nothing', () => {
    expect(decide('t', { ctrl: true }, ctx({ text: 'half a message', busy: true }))).toEqual({
      type: 'command',
      name: '/allow',
    })
    expect(key('t', { ctrl: true }, { open: 'picker' })).toBe('none')
    expect(key('t', { ctrl: true }, { card: ['once', 'no'] })).toBe('none')
  })

  test('esc closes what is open, else interrupts, else clears, else twice opens rewind', () => {
    expect(key('', { escape: true }, { open: 'palette', busy: true })).toBe('close')
    expect(key('', { escape: true }, { busy: true, text: 'x' })).toBe('interrupt')
    expect(key('', { escape: true }, { text: 'x' })).toBe('clear')
    expect(key('', { escape: true }, {})).toBe('none')
    expect(key('', { escape: true }, { lastEscape: 9_500 })).toBe('rewind')
    expect(key('', { escape: true }, { lastEscape: 9_000 })).toBe('none')
  })

  test('ctrl+c interrupts, else clears, else asks, and twice within 2 s leaves; ctrl+d leaves', () => {
    expect(key('c', { ctrl: true }, { busy: true, text: 'x' })).toBe('interrupt')
    expect(key('c', { ctrl: true }, { text: 'x' })).toBe('clear')
    expect(key('c', { ctrl: true })).toBe('quitHint')
    expect(key('c', { ctrl: true }, { lastCtrlC: 8_500 })).toBe('quit')
    expect(key('c', { ctrl: true }, { lastCtrlC: 7_000 })).toBe('quitHint')
    expect(key('d', { ctrl: true })).toBe('quit')
    expect(decide('d', { ctrl: true }, ctx({ text: 'x' }))).toEqual({
      type: 'edit',
      key: { type: 'delete' },
    })
  })

  test('the second press of a double press that stopped a turn leaves the message it put back', () => {
    // The turn stopped within ms and the queue came back into the input: the press is not a clear.
    expect(key('', { escape: true }, { text: 'and run the tests', lastInterrupt: 9_850 })).toBe(
      'none',
    )
    expect(key('c', { ctrl: true }, { text: 'and run the tests', lastInterrupt: 8_500 })).toBe(
      'none',
    )
    expect(key('', { escape: true }, { text: 'x', lastInterrupt: 9_000 })).toBe('clear')
    expect(key('c', { ctrl: true }, { text: 'x', lastInterrupt: 7_000 })).toBe('clear')
  })

  test('a card takes every key: y, a and n answer what it offers, esc says no', () => {
    const card = { card: ['once', 'no'] as const }
    expect(decide('y', {}, ctx(card))).toEqual({ type: 'answer', answer: 'once' })
    expect(decide('n', {}, ctx(card))).toEqual({ type: 'answer', answer: 'no' })
    expect(key('a', {}, card)).toBe('none')
    expect(decide('', { escape: true }, ctx(card))).toEqual({ type: 'answer', answer: 'no' })
    expect(key('x', {}, card)).toBe('none')
    expect(key('', { return: true }, { ...card, text: 'typed' })).toBe('none')
    expect(key('c', { ctrl: true }, { ...card, busy: true })).toBe('interrupt')
  })

  test('a card ignores the answer keys for 400 ms after it appears; esc and ctrl+c work at once', () => {
    const card = { card: ['once', 'always', 'no'] as const, cardSince: 10_000 }
    // 50 ms before the card appears, the letter goes into the input and stays there.
    expect(decide('a', {}, ctx({ now: 9_950 }))).toEqual({
      type: 'edit',
      key: { type: 'insert', text: 'a' },
    })
    // 50 ms after, it answers nothing.
    for (const input of ['y', 'a', 'n'])
      expect(key(input, {}, { ...card, now: 10_050 })).toBe('none')
    expect(decide('', { escape: true }, ctx({ ...card, now: 10_050 }))).toEqual({
      type: 'answer',
      answer: 'no',
    })
    expect(key('c', { ctrl: true }, { ...card, busy: true, now: 10_050 })).toBe('interrupt')
    expect(key('y', {}, { ...card, now: 10_399 })).toBe('none')
    expect(decide('y', {}, ctx({ ...card, now: 10_400 }))).toEqual({
      type: 'answer',
      answer: 'once',
    })
  })

  test("a hosted agent's card: tab does nothing, esc stops following and decides nothing", () => {
    const card = { card: ['once', 'no'] as const, cardSince: 0, hosted: true }
    expect(key('', { tab: true }, card)).toBe('none')
    expect(decide('', { escape: true }, ctx(card))).toEqual({ type: 'interrupt', kill: false })
    expect(decide('n', {}, ctx(card))).toEqual({ type: 'answer', answer: 'no' })
    expect(key('y', {}, { ...card, cardSince: 9_900 })).toBe('none')
  })

  test('tab on a card opens the note; there the keys write it, enter refuses with it, esc goes back', () => {
    const card = { card: ['once', 'always', 'no'] as const, cardSince: 0 }
    expect(key('', { tab: true }, card)).toBe('note')
    // Not in the first 400 ms either: it leads to an answer.
    expect(key('', { tab: true }, { ...card, cardSince: 9_900 })).toBe('none')
    const noting = { ...card, note: 'use pn' }
    // The answer keys are letters of the note now.
    expect(decide('y', {}, ctx(noting))).toEqual({
      type: 'noteEdit',
      key: { type: 'insert', text: 'y' },
    })
    expect(decide('', { backspace: true }, ctx(noting))).toEqual({
      type: 'noteEdit',
      key: { type: 'backspace' },
    })
    expect(key('', { return: true }, noting)).toBe('answerNote')
    expect(key('', { escape: true }, noting)).toBe('unnote')
    expect(key('c', { ctrl: true }, { ...noting, busy: true })).toBe('interrupt')
    // Nothing else gets past the card: no quit, no history, no list, no submit.
    expect(key('d', { ctrl: true }, { ...noting, note: '' })).toBe('none')
    expect(key('', { upArrow: true }, noting)).toBe('none')
    expect(key('', { tab: true }, noting)).toBe('none')
    // Without a card there is no note.
    expect(key('', { tab: true })).toBe('none')
  })

  test('esc stops the agent without killing its commands; ctrl+c again kills them', () => {
    expect(decide('', { escape: true }, ctx({ busy: true }))).toEqual({
      type: 'interrupt',
      kill: false,
    })
    expect(decide('c', { ctrl: true }, ctx({ busy: true }))).toEqual({
      type: 'interrupt',
      kill: true,
    })
  })

  test('esc while idle stops a /btw being answered, the input kept; with none, it clears the input', () => {
    expect(decide('', { escape: true }, ctx({ asking: true, text: 'draft' }))).toEqual({
      type: 'interrupt',
      kill: false,
    })
    expect(key('', { escape: true }, { text: 'draft' })).toBe('clear')
  })

  test('the palette and the finder: arrows move, tab completes, enter runs or completes', () => {
    expect(decide('', { upArrow: true }, ctx({ open: 'palette' }))).toEqual({
      type: 'move',
      by: -1,
    })
    expect(key('', { tab: true }, { open: 'palette' })).toBe('complete')
    expect(key('', { return: true }, { open: 'palette', text: '/mo' })).toBe('run')
    expect(key('', { return: true }, { open: 'files', text: '@sr' })).toBe('complete')
    expect(key('o', {}, { open: 'palette', text: '/m' })).toBe('edit')
  })

  test('a picker: arrows, enter picks, typing filters, backspace unfilters', () => {
    expect(key('', { downArrow: true }, { open: 'picker' })).toBe('move')
    expect(key('', { return: true }, { open: 'picker' })).toBe('pick')
    expect(decide('/fi', {}, ctx({ open: 'picker' }))).toEqual({ type: 'filter', text: '/fi' })
    expect(key('', { backspace: true }, { open: 'picker' })).toBe('unfilter')
  })

  test('up and down walk the history on the first and last line, and move inside otherwise', () => {
    expect(decide('', { upArrow: true }, ctx())).toEqual({ type: 'history', by: -1 })
    expect(decide('', { downArrow: true }, ctx())).toEqual({ type: 'history', by: 1 })
    expect(decide('', { upArrow: true }, ctx({ first: false }))).toEqual({
      type: 'edit',
      key: { type: 'up' },
    })
  })

  test('ctrl+r searches the history; again, or the arrows, move; enter and tab take; esc leaves', () => {
    expect(key('r', { ctrl: true })).toBe('search')
    expect(key('r', { ctrl: true }, { text: 'fix' })).toBe('search')
    expect(decide('r', { ctrl: true }, ctx({ open: 'history' }))).toEqual({ type: 'move', by: 1 })
    expect(decide('', { upArrow: true }, ctx({ open: 'history' }))).toEqual({
      type: 'move',
      by: -1,
    })
    expect(key('', { return: true }, { open: 'history', text: 'fix' })).toBe('complete')
    expect(key('', { tab: true }, { open: 'history' })).toBe('complete')
    expect(key('', { escape: true }, { open: 'history' })).toBe('close')
    // Typing goes on filtering: it edits the input the list is searched by.
    expect(key('x', {}, { open: 'history' })).toBe('edit')
    // Never past a card.
    expect(key('r', { ctrl: true }, { card: ['once', 'no'] })).toBe('none')
  })

  test('up on an empty first line takes the queue back, before the history and a cleared draft', () => {
    expect(key('', { upArrow: true }, { busy: true, queuedAny: true })).toBe('unqueue')
    expect(key('', { upArrow: true }, { busy: true, queuedAny: true, text: 'x' })).toBe('history')
    expect(key('', { upArrow: true }, { busy: true })).toBe('history')
    expect(key('', { downArrow: true }, { busy: true, queuedAny: true })).toBe('history')
    expect(key('', { upArrow: true }, { queuedAny: true, card: ['once', 'no'] })).toBe('none')
  })

  test('ctrl+o, ctrl+l, ctrl+v and the emacs keys', () => {
    expect(key('o', { ctrl: true })).toBe('expand')
    expect(key('l', { ctrl: true })).toBe('redraw')
    expect(key('v', { ctrl: true })).toBe('pasteImage')
    const edits: [string, KeyPress, string][] = [
      ['a', { ctrl: true }, 'home'],
      ['e', { ctrl: true }, 'end'],
      ['k', { ctrl: true }, 'killToEnd'],
      ['u', { ctrl: true }, 'killToStart'],
      ['w', { ctrl: true }, 'deleteWord'],
      ['b', { meta: true }, 'wordLeft'],
      ['f', { meta: true }, 'wordRight'],
      ['', { backspace: true, meta: true }, 'deleteWord'],
    ]
    for (const [input, k, type] of edits) {
      expect(decide(input, k, ctx({ text: 'some words' }))).toEqual({ type: 'edit', key: { type } })
    }
  })

  test('ctrl+g opens the editor, with or without text, but never past a card or in a picker', () => {
    expect(key('g', { ctrl: true }, { text: 'x' })).toBe('editor')
    expect(key('g', { ctrl: true })).toBe('editor')
    expect(key('g', { ctrl: true }, { card: ['once', 'no'] })).toBe('none')
    expect(key('g', { ctrl: true }, { open: 'picker' })).toBe('none')
  })

  test('ctrl+z suspends to the shell, with or without text, but never past a card or in a picker', () => {
    expect(key('z', { ctrl: true }, { text: 'x' })).toBe('suspend')
    expect(key('z', { ctrl: true }, { busy: true })).toBe('suspend')
    expect(key('z', { ctrl: true }, { card: ['once', 'no'] })).toBe('none')
    expect(key('z', { ctrl: true }, { open: 'picker' })).toBe('none')
  })

  test('? on an empty input shows the keys, ? or esc closes them; with text it is a character', () => {
    expect(key('?')).toBe('keys')
    expect(decide('?', {}, ctx({ text: 'why' }))).toEqual({
      type: 'edit',
      key: { type: 'insert', text: '?' },
    })
    expect(key('?', {}, { open: 'keys' })).toBe('close')
    expect(key('', { escape: true }, { open: 'keys' })).toBe('close')
    expect(key('?', {}, { open: 'palette' })).toBe('edit')
    expect(key('?', {}, { card: ['once', 'no'] })).toBe('none')
  })

  test('ctrl+y yanks, ctrl+_ (or ctrl+-, or the bare 0x1f byte) undoes', () => {
    expect(key('y', { ctrl: true }, { text: 'x' })).toBe('yank')
    expect(key('y', { ctrl: true })).toBe('yank')
    expect(key('_', { ctrl: true }, { text: 'x' })).toBe('undo')
    expect(key('-', { ctrl: true }, { text: 'x' })).toBe('undo')
    expect(key('\x1f', {}, { text: 'x' })).toBe('undo')
    // In a chunk, 0x1f is ctrl+_ as Ink names it, not a delete.
    expect(keysOf('ab\x1f', {})).toEqual([
      { input: 'ab', key: {} },
      { input: '_', key: { ctrl: true } },
    ])
    // A card still takes every key.
    expect(key('y', { ctrl: true }, { card: ['once', 'no'] })).toBe('none')
    expect(key('_', { ctrl: true }, { card: ['once', 'no'] })).toBe('none')
  })

  test('a chunk of typed text is split into its keys: text, then Enter or a ctrl key', () => {
    expect(keysOf('hello\r', {})).toEqual([
      { input: 'hello', key: {} },
      { input: '\r', key: { return: true } },
    ])
    expect(keysOf('\x15/he', {})).toEqual([
      { input: 'u', key: { ctrl: true } },
      { input: '/he', key: {} },
    ])
    // A line break inside the chunk is a paste the terminal did not bracket: text.
    expect(keysOf('one\rtwo', {})).toEqual([{ input: 'one\ntwo', key: {} }])
    expect(keysOf('x', { ctrl: true })).toEqual([{ input: 'x', key: { ctrl: true } }])
    expect(keysOf('plain', {})).toEqual([{ input: 'plain', key: {} }])
  })

  test('typed text goes in clean; a late answer to the colour question does not', () => {
    expect(decide('héllo', {}, ctx())).toEqual({
      type: 'edit',
      key: { type: 'insert', text: 'héllo' },
    })
    expect(decide('a\r\nb', {}, ctx())).toEqual({
      type: 'edit',
      key: { type: 'insert', text: 'a\nb' },
    })
    expect(key('11;rgb:ffff/ffff/ffff', {})).toBe('none')
    expect(key('\x07', {})).toBe('none')
  })
})

describe('review fixes', () => {
  const longCommand = Array.from({ length: 40 }, (_, i) => `echo step ${i}`).join('\n')

  test('the card keeps every answer on screen at 20 columns', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const text = cardLines(NETWORK, 20, 40)
      .map((line) => line.map((s) => s.text).join(''))
      .join('\n')
    for (const words of [' y  once', ' a  always', ' n  no']) expect(text).toContain(words)
    for (const row of text.split('\n')) expect(width(row)).toBeLessThanOrEqual(20)
  })

  test('the card offers tab to refuse and say instead; noting, it shows the field and its keys', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const plain = (lines: ReturnType<typeof cardLines>) =>
      lines.map((line) => line.map((s) => s.text).join('')).join('\n')
    expect(plain(cardLines(NETWORK, 100, 40))).toContain(
      ' y  once    a  always for this project    n  no    tab  no, say instead',
    )
    const noting = plain(cardLines(NETWORK, 100, 40, { text: 'use pnpm', cursor: 8 }))
    expect(noting).toContain('instead › use pnpm')
    expect(noting).toContain('enter refuses and says this · esc goes back')
    expect(noting).not.toContain(' y  once')
  })

  test("a hosted agent's card offers y approve and n deny, no note, and esc stops following", async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const text = cardLines(
      {
        id: 'ap_1',
        kind: 'agent',
        title: 'scout asks to send (gmail_send_email): Email to bob',
        sources: [],
        options: ['once', 'no'],
      },
      100,
      40,
    )
      .map((line) => line.map((s) => s.text).join(''))
      .join('\n')
    expect(text).toContain('agent')
    expect(text).toContain(' y  approve    n  deny    esc  stop following')
    expect(text).not.toContain('tab')
  })

  test("a card for the person's own files is labelled as theirs and offers once or no, never always", async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const text = cardLines(
      {
        id: 'person:src/a.py',
        kind: 'person_files',
        title:
          'Let this command change files that hold your uncommitted work? src/a.py: 45 uncommitted lines.',
        command: 'git show HEAD:src/a.py > src/a.py',
        sources: [],
        options: ['once', 'no'],
      },
      100,
      40,
    )
      .map((line) => line.map((s) => s.text).join(''))
      .join('\n')
    expect(text).toContain('your files')
    expect(text).toContain(' y  once    n  no    tab  no, say instead')
    expect(text).not.toContain('always')
  })

  test('a long reason never hides the prefix "always" remembers, nor any file a person_files card releases', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const text = (request: AskRequest, cols: number) =>
      cardLines(request, cols, 40)
        .map((line) => line.map((s) => s.text).join(''))
        .join('\n')
    const outside: AskRequest = {
      id: 'outside',
      kind: 'unsandboxed',
      title:
        'Run a command outside the sandbox. A remembered permission does not apply: a sandboxed command of this session is still running. 3 files hold your uncommitted work; a copy of each is kept first, and /rewind of this turn puts the copies back if the command ends within its call.',
      details: ['"Always" allows, for this project, every command that starts with: npm'],
      command: 'npm test unit',
      target: '/work/app',
      sources: [],
      options: ['once', 'always', 'no'],
    }
    const files: AskRequest = {
      id: 'files',
      kind: 'person_files',
      title:
        'Let this command change files that hold your uncommitted work? A copy of each is kept first, and /rewind of this turn puts the copies back.',
      details: [
        'src/checkout.ts: 120 uncommitted lines.',
        'src/cart.ts: 4 uncommitted lines.',
        'migrations/0042_orders.sql: 300 uncommitted lines.',
        'README.md: 15 uncommitted lines.',
      ],
      command: 'pnpm prettier --write src migrations README.md',
      sources: [],
      options: ['once', 'no'],
    }
    for (const cols of [60, 80, 100, 120]) {
      expect(text(outside, cols).replace(/[│\s]+/g, ' ')).toContain(
        'every command that starts with: npm',
      )
      const shown = text(files, cols).replace(/[│\s]+/g, ' ')
      for (const row of files.details ?? []) expect(shown).toContain(row)
    }
  })

  test('a long title is shown whole: the facts the answer depends on are never cut without a line saying so', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const text = (request: AskRequest, cols: number, rows = 40) =>
      cardLines(request, cols, rows)
        .map((line) => line.map((s) => s.text).join(''))
        .join('\n')
    // Without the borders and the breaks: a long word (a host) is broken where the row ends.
    const flat = (shown: string) => shown.replace(/[│\s]+/g, '')
    // The titles as containment.ts writes them.
    const held =
      '3 files hold your uncommitted work; a copy of each is kept first, but not of 1 over 16 MiB, and /rewind of this turn puts the copies back if the command ends within its call.'
    const noSandbox: AskRequest = {
      id: 'no-sandbox',
      kind: 'unsandboxed',
      title: `The sandbox cannot run here (bubblewrap (bwrap) is not installed in /usr/bin, /bin, /usr/sbin, /sbin, /usr/local/bin): run this command without it? ${held}`,
      command: 'git clean -fdx',
      target: '/home/ana/app',
      sources: [],
      options: ['once', 'no'],
    }
    const outside: AskRequest = {
      ...noSandbox,
      id: 'outside',
      title: `Run a command outside the sandbox. ${held}`,
    }
    const local: AskRequest = {
      id: 'local',
      kind: 'network_host',
      title:
        'Let a command of this session reach docs-mirror-eu-west-3.internal-cdn.example-assets.com:8080 (127.0.0.1), an address on this machine or its local network, outside the sandbox.',
      target: 'docs-mirror-eu-west-3.internal-cdn.example-assets.com:8080 (127.0.0.1)',
      sources: [],
      options: ['always', 'no'],
    }
    for (const cols of [60, 80, 100, 120, 200]) {
      for (const card of [noSandbox, outside, local]) {
        const shown = flat(text(card, cols))
        expect(shown, `${card.id} at ${cols}`).toContain(flat(card.title))
        expect(shown).not.toContain('ctrl+o')
      }
    }
    // On a screen too short for it, the cut says so and how to read it all; the answers stay.
    const short = text(noSandbox, 60, 12)
    expect(short.split('\n').length).toBeLessThanOrEqual(12)
    expect(flat(short)).not.toContain('16MiB')
    expect(short).toMatch(/… \d+ more lines? · ctrl\+o prints it all/)
    expect(short).toContain(' y  once    n  no')
    expect(short).toContain('git clean -fdx')
  })

  test('sources too many for their two rows are cut with a line saying so, never silently', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const text = (request: AskRequest) =>
      cardLines(request, 80, 40)
        .map((line) => line.map((s) => s.text).join(''))
        .join('\n')
    const many: AskRequest = {
      ...NETWORK,
      sources: [
        'web: https://docs.example.com/guide/install',
        'mcp: notion page 12345',
        'file: /home/ana/Downloads/setup-notes.txt',
        'web: https://pastebin.example.net/raw/x9Q2',
      ],
    }
    const cut = text(many)
    expect(cut).toContain('after reading: web: https://docs.example.com/guide/install')
    expect(cut).not.toContain('pastebin')
    expect(cut).toMatch(/… 2 more lines · ctrl\+o prints it all/)
    // Sources that fit are shown whole, with no such line.
    const few = text({ ...NETWORK, sources: many.sources.slice(0, 2) })
    expect(few.replace(/[│\s]+/g, ' ')).toContain('mcp: notion page 12345')
    expect(few).not.toContain('ctrl+o')
  })

  test('every card shows its target, the real path or folder, in both views', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const deep = `/home/ana/${Array.from({ length: 12 }, (_, i) => `level-${i}`).join('/')}/deploy.sh`
    const cards: AskRequest[] = [
      {
        id: 'w',
        kind: 'write_outside',
        title: 'Write a file outside the project.',
        target: deep,
        sources: [],
        options: ['once', 'always', 'no'],
      },
      {
        ...NETWORK,
        id: 'u',
        kind: 'unsandboxed',
        title: 'Run a command outside the sandbox.',
        target: '/work/other-repo',
        command: 'git push --force',
      },
    ]
    for (const card of cards) {
      for (const cols of [40, 80, 120]) {
        const shown = cardLines(card, cols, 40)
          .map((line) => line.map((s) => s.text).join(''))
          .join('\n')
          .replace(/[│\s]+/g, '')
        expect(shown).toContain((card.target ?? '').replace(/\s+/g, ''))
      }
    }
  })

  test('a long CJK note stays inside the card at 40 columns, its cursor too', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const note = '请使用本地镜像而不是公共注册表来安装这个依赖包谢谢'
    for (const cursor of [note.length, 10]) {
      const at = { row: 0, col: 0 }
      const lines = cardLines(NETWORK, 40, 40, { text: note, cursor }, at)
      const shown = lines.map((line) => line.map((s) => s.text).join(''))
      for (const row of shown) expect(width(row)).toBeLessThanOrEqual(40)
      const row = shown[at.row] ?? ''
      expect(row).toContain('instead › ')
      // The cursor is left of the right border, which is the row's last column.
      expect(at.col).toBeLessThan(width(row) - 1)
    }
  })

  test('a card refused with a note is recorded with what was said', () => {
    const out = views
      .itemLines(
        { kind: 'card', request: NETWORK, answer: 'no', note: 'use the local mirror' },
        undefined,
        100,
      )
      .map((l) => l.map((s) => s.text).join(''))
    expect(out.join('\n')).toContain('refused · said: use the local mirror')
  })

  test('a command too long for the card says so and how to see it all', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const text = cardLines({ ...NETWORK, command: longCommand }, 80, 24)
      .map((line) => line.map((s) => s.text).join(''))
      .join('\n')
    expect(text).toMatch(/… \d+ more lines · ctrl\+o prints it all/)
    expect(text.split('\n').length).toBeLessThanOrEqual(24)
    const c: KeyContext = {
      text: '',
      first: true,
      last: true,
      backslash: false,
      busy: true,
      queued: false,
      card: NETWORK.options,
      cardSince: 0,
      open: null,
      now: 10_000,
      lastEscape: 0,
      lastCtrlC: 0,
      lastInterrupt: 0,
    }
    expect(decide('o', { ctrl: true }, c)).toEqual({ type: 'expand' })
  })

  test('the live region and the composer below it fit the screen', async () => {
    const { liveParts } = await import('../../src/tui/view/Live.js')
    const streaming = Array.from({ length: 200 }, (_, i) => `Line ${i} of a long reply`).join('\n')
    const below = 12 // the palette open over a one-line input, and the status line
    const parts = liveParts(
      { streaming, running: null, busy: true, card: null, queue: [] },
      80,
      24,
      undefined,
      below,
    )
    expect(parts.stream.length + parts.after.length + below).toBeLessThanOrEqual(24)
    const card = liveParts(
      {
        streaming: '',
        running: null,
        busy: true,
        card: { ...NETWORK, command: longCommand },
        queue: [],
      },
      80,
      24,
      undefined,
      2,
    )
    expect(card.after.length + 2).toBeLessThanOrEqual(24)
  })

  test('the live tail: under the running step, indented, inert, and only with room to spare', async () => {
    const { liveParts, spinnerLines } = await import('../../src/tui/view/Live.js')
    const running = { callId: 'c1', name: 'bash', summary: 'pnpm test', startedAt: 0 }
    const tail = ['ok 1 \x1b[2J', 'ok 2']
    const parts = liveParts(
      { streaming: '', running, busy: true, card: null, queue: [], tail },
      80,
      24,
      undefined,
      2,
    )
    const drawn = spinnerLines(parts.spinner as NonNullable<typeof parts.spinner>, 0, 3, 80)
    expect(text(drawn).slice(0, 3)).toEqual([
      expect.stringMatching(/^bash {2}pnpm test {2,}running · 3 s$/),
      '      ok 1 ^[[2J',
      '      ok 2',
    ])
    expect(
      drawn.slice(1).every((line) => line.every((s) => !s.text.trim() || s.tone !== 'text1')),
    ).toBe(true)
    // Fewer than 8 rows to spare: the step line alone.
    const tight = liveParts(
      { streaming: '', running, busy: true, card: null, queue: [], tail },
      80,
      11,
      undefined,
      2,
    )
    expect(tight.spinner?.tail).toEqual([])
    // Nothing runs: nothing to tail, whatever is left over.
    const idle = liveParts(
      { streaming: '', running: null, busy: false, card: null, queue: [], tail },
      80,
      24,
      undefined,
      2,
    )
    expect(idle.spinner).toBeNull()
  })

  test('a long open code block streams in time that does not grow with its length', async () => {
    const { liveParts } = await import('../../src/tui/view/Live.js')
    // Streams `n` lines of code a line at a time; returns the time taken and the last parts.
    const stream = (n: number) => {
      let streaming = '```ts\n'
      const started = performance.now()
      let parts = liveParts(
        { streaming, streamBlock: n, running: null, busy: true, card: null, queue: [] },
        80,
        30,
        undefined,
        2,
      )
      for (let i = 0; i < n; i++) {
        streaming += `const value${i} = ${i}\n`
        parts = liveParts(
          { streaming, streamBlock: n, running: null, busy: true, card: null, queue: [] },
          80,
          30,
          undefined,
          2,
        )
      }
      return { ms: performance.now() - started, parts }
    }
    // Each size is timed three times and the fastest run counts, so a pause from another process
    // on one run does not decide the test.
    const fastest = (n: number) =>
      [stream(n), stream(n), stream(n)].reduce((a, b) => (b.ms < a.ms ? b : a))
    stream(500)
    const short = fastest(1500)
    const long = fastest(6000)
    // Four times the lines may take about four times as long; work per line that grew with the
    // block would take sixteen. 6,000 lines take tens of ms at rest and seconds when quadratic, so
    // the 1 s floor leaves a busy machine room without hiding work that grows with the block.
    expect(long.ms).toBeLessThan(Math.max(8 * short.ms, 1000))
    const text = long.parts.stream.map((line) => line.map((s) => s.text).join('')).join('\n')
    expect(text).toContain('const value5999 = 5999')
    // Still code: indented under the fence opened 6,000 lines above.
    expect(text).toMatch(/^ │ {6}const value5999/m)
    expect(text).toMatch(/… \d+ lines above/)
  })

  test('an answered card keeps its answer whole, and a failed step its word, when narrow', () => {
    const card: Item = { kind: 'card', request: NETWORK, answer: 'always' }
    for (const cols of [80, 30]) {
      const text = views.itemLines(card, undefined, cols).map((l) => l.map((s) => s.text).join(''))
      expect(text.join('\n')).toContain('allowed for this project')
    }
    // A hosted agent's card says what Polytrope was sent, its own row or not.
    const agent: Item = {
      kind: 'card',
      request: { ...NETWORK, kind: 'agent', target: 'scout asks to send: Email to bob' },
      answer: 'once',
    }
    for (const cols of [80, 30]) {
      const text = views.itemLines(agent, undefined, cols).map((l) => l.map((s) => s.text).join(''))
      expect(text.join('\n')).toContain('approved')
      expect(text.join('\n')).not.toContain('allowed')
    }
    const failed = step({
      ok: false,
      result: '',
      summary: '日本語のテストを走らせる',
      durationMs: 5,
    })
    const row = views.itemLines(failed, undefined, 20).map((l) => l.map((s) => s.text).join(''))
    expect(row.join('\n')).toContain('failed')
  })

  test('a wrapped notice that is not a list has no hanging indent', () => {
    const notice: Item = {
      kind: 'notice',
      tone: 'needsYou',
      text: 'ANTHROPIC_API_KEY is not set. Set it and start again.',
    }
    const rows = views.itemLines(notice, undefined, 20).map((l) => l.map((s) => s.text).join(''))
    expect(rows.length).toBeGreaterThan(3)
    for (const row of rows.slice(2)) expect(row).toMatch(/^│ \S/)
  })
})

describe('review fixes, second round', () => {
  const longCommand = Array.from({ length: 40 }, (_, i) => `echo step ${i}`).join('\n')
  const queue = [
    { text: 'and then this', steer: false },
    { text: 'and this', steer: false },
  ]

  test('a card and the queue together fit the screen, with a row to spare', async () => {
    const { liveParts } = await import('../../src/tui/view/Live.js')
    // While a card shows it takes every key, so no list is open over the input: the composer is
    // the blank row, the input and the status line.
    for (const [cols, below] of [
      [80, 3],
      [24, 3],
    ] as const) {
      const parts = liveParts(
        {
          streaming: '',
          running: null,
          busy: true,
          card: { ...NETWORK, command: longCommand },
          queue,
        },
        cols,
        24,
        undefined,
        below,
      )
      expect(parts.after.length + below + 1).toBeLessThanOrEqual(24)
    }
  })

  test('the whole frame, a long reply streaming, fits the screen from the first render', () => {
    const streaming = Array.from({ length: 200 }, (_, i) => `Line ${i} of a long reply`).join('\n')
    const out = rows(draw({ streaming, busy: true }, { rows: 24 }))
    while (out.at(-1) === '') out.pop()
    expect(out.length).toBeLessThanOrEqual(24)
  })

  test('the tail of a block keeps code as code: a labelled fence inside, a fence indented four', async () => {
    const { tailOf } = await import('../../src/tui/view/Live.js')
    expect(tailOf('```ts\nconst a\n```python\nb\nc\nd\ne', 2).text).toBe('```ts\nd\ne')
    expect(tailOf('- item\n\n    ```sh\n    a\n    b\n    c', 2).text).toBe(
      '    ```sh\n    b\n    c',
    )
    expect(tailOf('```ts\na\n```\nprose\nmore', 2).text).toBe('prose\nmore')
  })

  test('the tail of a block keeps a table as a table: its header and separator are carried in', async () => {
    const { tailOf } = await import('../../src/tui/view/Live.js')
    const rows = Array.from({ length: 50 }, (_, i) => `| r${i} | ${i} |`)
    const table = ['Intro.', '', '| name | n |', '| --- | ---: |', ...rows].join('\n')
    expect(tailOf(table, 2).text).toBe('| name | n |\n| --- | ---: |\n| r48 | 48 |\n| r49 | 49 |')
    // A cut right under the header carries the header alone.
    expect(tailOf(table, 51).text).toBe(['| name | n |', '| --- | ---: |', ...rows].join('\n'))
    // Grown a line at a time, as it streams, the same.
    let grown = ''
    for (const line of table.split('\n')) {
      grown += grown ? `\n${line}` : line
      tailOf(grown, 3, 7)
    }
    expect(tailOf(grown, 2, 7).text).toBe(tailOf(table, 2).text)
    // Prose after the table ends it; pipe rows inside a fence are no table.
    expect(tailOf(`${table}\n\nafter\nmore`, 2).text).toBe('after\nmore')
    // A cut on the line right under the last row: that line is no row, so no header comes back.
    const after = `${table}\nAfter the table.\none\ntwo\nthree\nfour`
    expect(tailOf(after, 5).text).toBe('After the table.\none\ntwo\nthree\nfour')
    const fenced = ['```', '| a | b |', '| - | - |', '| 1 | 2 |', '| 3 | 4 |'].join('\n')
    expect(tailOf(fenced, 1).text).toBe('```\n| 3 | 4 |')
  })

  test('the tail of a block that grew, and of the next block, as a fresh read of each gives', async () => {
    const { tailOf } = await import('../../src/tui/view/Live.js')
    const lines = (prefix: string) => Array.from({ length: 200 }, (_, i) => `${prefix}${i}`)
    let code = '```ts'
    for (const line of lines('x')) {
      code += `\n${line}`
      tailOf(code, 5, 1)
    }
    expect(tailOf(code, 2, 1)).toEqual({ text: '```ts\nx198\nx199', skipped: 199 })
    expect(tailOf(`${code}\n\`\`\`\nafter`, 2, 1).text).toBe('```ts\n```\nafter')
    expect(tailOf(`${code}\n\`\`\`\nafter\nmore`, 2, 1).text).toBe('after\nmore')
    // The next block, as long as the last and sharing its start and the end seen: read from its own
    // start, with no fence carried over, because the store gave it a new number.
    const same = `${code.slice(0, 300)}${'z'.repeat(code.length - 600)}${code.slice(-300)}`
    expect(tailOf(same, 2, 2)).toEqual(tailOf(same, 2))
    const prose = ['intro', ...lines('y')].join('\n')
    expect(tailOf(prose, 2, 3)).toEqual({ text: 'y198\ny199', skipped: 199 })
  })
})

describe('a draft handed back', () => {
  const picture = (path: string, stand?: string) => ({
    path,
    mediaType: 'image/png',
    base64: path,
    ...(stand && { stand }),
  })

  test('its pictures are registered again under their stand-ins, each in its own message', async () => {
    const { placeImages } = await import('../../src/tui/view/Composer.js')
    const s = { pastes: new Map<string, string>(), images: new Map() }
    // Two queued messages, each with its own first picture, both called [image 1: shot.png].
    const text = placeImages(s, 'see [image 1: shot.png]\n\nand [image 1: shot.png] too', [
      picture('/a/shot.png', '[image 1: shot.png]'),
      picture('/b/shot.png', '[image 1: shot.png]'),
    ])
    expect(text).toBe('see [image 1: shot.png]\n\nand [image 2: shot.png] too')
    expect([...s.images].map(([stand, p]) => [stand, p.path])).toEqual([
      ['[image 1: shot.png]', '/a/shot.png'],
      ['[image 2: shot.png]', '/b/shot.png'],
    ])
    expect([...s.images.values()].every((p) => !('stand' in p))).toBe(true)
  })

  test('a stand-in the input already uses is renamed; a picture without one gets one at the end', async () => {
    const { placeImages } = await import('../../src/tui/view/Composer.js')
    const kept = picture('/c/kept.png')
    const s = { pastes: new Map<string, string>(), images: new Map([['[image 1: a.png]', kept]]) }
    const text = placeImages(s, 'look [image 1: a.png]', [
      picture('/a/a.png', '[image 1: a.png]'),
      picture('/d/lost.png', '[image 1: lost.png]'),
    ])
    expect(text).toBe('look [image 2: a.png] [image 1: lost.png]')
    expect(s.images.get('[image 2: a.png]')?.path).toBe('/a/a.png')
    expect(s.images.get('[image 1: lost.png]')?.path).toBe('/d/lost.png')
    expect(placeImages({ pastes: new Map(), images: new Map() }, '', [picture('/e/e.png')])).toBe(
      '[image 1: e.png]',
    )
  })
})

describe('the @ finder', () => {
  test('a query typed a letter at a time finds what a search of every file finds', async () => {
    const { listsOf } = await import('../../src/tui/view/Composer.js')
    const files = Array.from({ length: 5000 }, (_, i) => `src/area${i % 37}/module${i}/file${i}.ts`)
    files.push('src/checkout/total.ts', 'test/checkout.test.ts')
    const s = {
      editor: { text: '', cursor: 0 },
      chosen: 0,
      dismissed: null,
      filter: '',
      hint: null,
      lastEscape: 0,
      lastCtrlC: 0,
      lastInterrupt: 0,
      historyAt: null,
      saved: '',
      pastes: new Map(),
      images: new Map(),
      files,
    }
    const state = stateOf()
    let text = 'look at @'
    for (const ch of 'chktot') {
      text += ch
      s.editor = { text, cursor: text.length }
      const query = text.slice(text.indexOf('@') + 1)
      const found = listsOf(s, state).found.map((m) => m.item)
      expect(found).toEqual(
        views
          .fuzzy(query, files)
          .slice(0, 50)
          .map((m) => m.item),
      )
    }
    expect(listsOf(s, state).found[0]?.item).toBe('src/checkout/total.ts')
  })

  test('an @ that starts the input lists the hosted agents above the files, marked agent', async () => {
    const { listsOf } = await import('../../src/tui/view/Composer.js')
    const { fileLines } = await import('../../src/tui/view/Picker.js')
    const s = {
      editor: { text: '@sc', cursor: 3 },
      chosen: 0,
      dismissed: null,
      filter: '',
      hint: null,
      lastEscape: 0,
      lastCtrlC: 0,
      lastInterrupt: 0,
      historyAt: null,
      saved: '',
      pastes: new Map(),
      images: new Map(),
      files: ['src/scan.ts'],
      agents: ['scout'],
    }
    const { found, agentRows } = listsOf(s, stateOf())
    expect(found.map((m) => m.item)).toEqual(['scout', 'src/scan.ts'])
    const rows = fileLines(found, 0, 80, agentRows).map((l) => l.map((x) => x.text).join(''))
    expect(rows[0]).toMatch(/scout {2}agent$/)
    expect(rows[1]).not.toContain('agent')
    // Later in the input an @ is a file.
    s.editor = { text: 'see @sc', cursor: 7 }
    expect(listsOf(s, stateOf()).found.map((m) => m.item)).toEqual(['src/scan.ts'])
  })

  test('an agent named as a file is offered as @agent:name, and only its row is marked agent', async () => {
    const { listsOf } = await import('../../src/tui/view/Composer.js')
    const { fileLines } = await import('../../src/tui/view/Picker.js')
    const s = {
      editor: { text: '@notes', cursor: 6 },
      chosen: 0,
      dismissed: null,
      filter: '',
      hint: null,
      lastEscape: 0,
      lastCtrlC: 0,
      lastInterrupt: 0,
      historyAt: null,
      saved: '',
      pastes: new Map(),
      images: new Map(),
      files: ['notes'],
      agents: ['notes'],
    }
    const { found, agentRows } = listsOf(s, stateOf())
    expect(found.map((m) => m.item)).toEqual(['agent:notes', 'notes'])
    const rows = fileLines(found, 0, 80, agentRows).map((l) => l.map((x) => x.text).join(''))
    expect(rows[0]).toMatch(/agent:notes {2}agent$/)
    expect(rows[1]).not.toContain('agent')
  })
})

test('a steered message keeps every word, its first row narrower by the steer label', () => {
  const text = 'please also run the linter after the tests finish and tell me what it says'
  const lines = views.itemLines({ kind: 'user', text, images: 0, steered: true }, undefined, 60)
  const shown = lines.map((l) => l.map((s) => s.text).join(''))
  for (const row of shown) expect(width(row)).toBeLessThanOrEqual(60)
  expect(shown.join(' ').replace(/[│\s]+/g, ' ')).toContain(text)
})

test('two escapes read in one chunk are two escape keys, as two presses are', () => {
  // Ink reads a chunk of two ESC bytes as one escape with meta set: two quick presses, or two sent
  // together over ssh, would otherwise never open rewind.
  expect(keysOf('', { escape: true, meta: true })).toEqual([
    { input: '', key: { escape: true } },
    { input: '', key: { escape: true } },
  ])
  expect(keysOf('', { escape: true })).toEqual([{ input: '', key: { escape: true } }])
})

/**
 * The view on a fake terminal: keys and pastes go in as a terminal sends them, and the store's
 * state changes when the test sets it. Returns the screen's last frame, as text.
 */
async function typing(patch: Partial<State> = {}, history: string[] = []) {
  let state = stateOf(patch)
  const listeners = new Set<() => void>()
  const set = (next: Partial<State>) => {
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  const store: Store = {
    ...storeOf(state),
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    history: () => history,
    takeDraft: () => {
      const draft = state.draft
      set({ draft: null, draftImages: [] })
      return draft
    },
    takeQueue: () => {
      const queue = state.queue
      set({ queue: [] })
      return queue
    },
    mask: (text) => text,
  }
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  })
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 40 })
  // A terminal's own line discipline turns each line feed into a return and a feed.
  const term = new xterm.Terminal({ cols: 80, rows: 40, allowProposedApi: true, convertEol: true })
  // Every byte drawn, a frame later drawn over included.
  let written = ''
  stdout.on('data', (chunk) => {
    written += String(chunk)
    term.write(String(chunk))
  })
  const app = ink.render(
    <App store={store} theme={makeTheme('night', 'none')} cols={80} rows={40} />,
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      interactive: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  // Long enough for Ink to read the bytes and draw (it draws at most 30 times a second), and for
  // xterm to parse what it wrote.
  const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))
  await settle()
  return {
    store,
    set: async (next: Partial<State>) => {
      set(next)
      await settle()
    },
    keys: async (bytes: string) => {
      stdin.write(bytes)
      await settle()
    },
    paste: async (text: string) => {
      stdin.write(`\x1b[200~${text}\x1b[201~`)
      await settle()
    },
    /** Past the 400 ms a new card ignores its answer keys for. */
    read: () => settle(450),
    /** Everything written to the terminal so far. */
    written: () => written,
    /** What the terminal shows, row by row. */
    screen: () => {
      const buffer = term.buffer.active
      const rows: string[] = []
      for (let i = 0; i < buffer.length; i++)
        rows.push(buffer.getLine(i)?.translateToString(true) ?? '')
      return rows.join('\n')
    },
    done: () => {
      app.unmount()
      term.dispose()
    },
  }
}

const UP = '\x1b[A'
const DOWN = '\x1b[B'
const BACKSPACE = '\x7f'

describe('pictures and history', () => {
  const shot = { path: '/a/shot.png', mediaType: 'image/png', base64: 'AAAA' }

  test('a picture deleted from the input is not sent with a history entry that names its stand-in', async () => {
    const t = await typing(
      { draft: '[image 1: shot.png]', draftImages: [{ ...shot, stand: '[image 1: shot.png]' }] },
      ['look at [image 1: shot.png]'],
    )
    await t.keys(BACKSPACE)
    await t.keys(UP)
    await t.keys('\r')
    expect(t.store.submit).toHaveBeenCalledWith('look at [image 1: shot.png]', [])
    t.done()
  })

  test('a draft taken up into the history and brought back down keeps its picture', async () => {
    const t = await typing(
      { draft: '[image 1: shot.png]', draftImages: [{ ...shot, stand: '[image 1: shot.png]' }] },
      ['an old message'],
    )
    await t.keys(UP)
    await t.keys(DOWN)
    await t.keys('\r')
    expect(t.store.submit).toHaveBeenCalledWith('[image 1: shot.png]', [
      { ...shot, stand: '[image 1: shot.png]' },
    ])
    t.done()
  })
})

describe('shift+tab as a terminal sends it', () => {
  test('ESC [ Z switches the mode; a plain tab does not', async () => {
    const t = await typing()
    await t.keys('\x1b[Z')
    expect(t.store.setMode).toHaveBeenCalledWith('auto', 'local')
    await t.set({ status: { ...stateOf().status, mode: 'auto' } })
    await t.keys('\x1b[Z')
    expect(t.store.setMode).toHaveBeenLastCalledWith('ask', 'local')
    ;(t.store.setMode as ReturnType<typeof vi.fn>).mockClear()
    await t.keys('\t')
    expect(t.store.setMode).not.toHaveBeenCalled()
    t.done()
  })
})

describe('the queue taken back', () => {
  test('up on the empty input puts every queued message in it, pictures registered again', async () => {
    const shot = { path: '/a/shot.png', mediaType: 'image/png', base64: 'AAAA' }
    const queue: State['queue'] = [
      { text: 'use pnpm', steer: true },
      {
        text: 'and see [image 1: shot.png]',
        steer: false,
        images: [{ ...shot, stand: '[image 1: shot.png]' }],
      },
    ]
    const t = await typing({ busy: true, queue }, ['an old message'])
    expect(t.screen()).toContain('↑ edits')
    await t.keys(UP)
    const screen = t.screen()
    expect(screen).toMatch(/^ ○ {2}│ use pnpm +│$/m)
    expect(screen).toMatch(/^ {4}│ and see \[image 1: shot\.png\] +│$/m)
    expect(screen).not.toContain('queued')
    expect(screen).not.toContain('an old message')
    await t.set({ busy: false })
    await t.keys('\r')
    expect(t.store.submit).toHaveBeenCalledWith('use pnpm\n\nand see [image 1: shot.png]', [
      { ...shot, stand: '[image 1: shot.png]' },
    ])
    t.done()
  })
})

describe("the @ finder's file list", () => {
  test('a file list that arrives after the @ was closed is dropped, so the next @ asks again', async () => {
    let give = (_files: string[]) => {}
    finder.projectFiles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          give = resolve
        }),
    )
    const t = await typing()
    await t.keys('@')
    await t.keys(BACKSPACE)
    give(['src/old.ts'])
    await t.set({})
    // The agent wrote a file since.
    finder.projectFiles.mockResolvedValueOnce(['src/old.ts', 'src/new.ts'])
    await t.keys('@new')
    expect(t.screen()).toContain('src/new.ts')
    t.done()
  })
})

describe('a double press that stops a turn', () => {
  test('the second ctrl+c leaves the queue the first one put back, with its picture', async () => {
    const shot = { path: '/a/shot.png', mediaType: 'image/png', base64: 'AAAA' }
    const t = await typing({ busy: true })
    await t.keys('\x03')
    expect(t.store.interrupt).toHaveBeenCalledTimes(1)
    // The turn stopped at once and gave the queue back.
    await t.set({
      busy: false,
      draft: 'and run the tests [image 1: shot.png]',
      draftImages: [{ ...shot, stand: '[image 1: shot.png]' }],
    })
    await t.keys('\x03')
    expect(t.screen()).toMatch(/^ ○ {2}│ and run the tests \[image 1: shot\.png\] +│$/m)
    await t.keys('\r')
    expect(t.store.submit).toHaveBeenCalledWith('and run the tests [image 1: shot.png]', [
      { ...shot, stand: '[image 1: shot.png]' },
    ])
    t.done()
  })
})

describe('ctrl+r', () => {
  test('lists matching prompts newest first, once each; enter puts the chosen one in the input', async () => {
    const t = await typing({}, ['fix the cart', 'add a test', 'fix the cart', 'fix the\ncheckout'])
    await t.keys('fix')
    await t.keys('\x12')
    const screen = t
      .screen()
      .split('\n')
      .map((row) => row.trimEnd())
    const first = screen.findIndex((row) => row.endsWith('› fix the  2 lines'))
    expect(first).toBeGreaterThan(-1)
    expect(screen.slice(first + 1).filter((row) => row.includes('fix the cart'))).toHaveLength(1)
    expect(screen.join('\n')).not.toContain('add a test')
    await t.keys('\x12')
    await t.keys('\r')
    expect(t.screen()).toContain('○  │ fix the cart')
    expect(t.store.submit).not.toHaveBeenCalled()
    t.done()
  })

  test('esc leaves the input as it was; with no history it says so', async () => {
    const t = await typing({}, ['fix the cart'])
    await t.keys('fi')
    await t.keys('\x12')
    expect(t.screen()).toContain('fix the cart')
    await t.keys('\x1b')
    await t.read()
    expect(t.screen()).toMatch(/^ ○ {2}│ fi +│$/m)
    expect(t.screen()).not.toContain('fix the cart')
    t.done()
    const empty = await typing()
    await empty.keys('\x12')
    expect(empty.screen()).toContain('Nothing sent here yet to search')
    empty.done()
  })

  test('enter with nothing matching keeps the list open and says why nothing was taken', async () => {
    const t = await typing({}, ['fix the cart'])
    await t.keys('zzz')
    await t.keys('\x12')
    expect(t.screen()).toContain('Nothing sent before matches.')
    await t.keys('\r')
    expect(t.screen()).toContain('Nothing sent before matches.')
    expect(t.screen()).toContain('Nothing matches to take: change the search, or esc to leave it')
    expect(t.store.submit).not.toHaveBeenCalled()
    t.done()
  })
})

test('a card /allow opened holds no step: the same box, without the one running and without a wait', async () => {
  const { liveParts } = await import('../../src/tui/view/Live.js')
  const running = { callId: 'c', name: 'bash', summary: 'pnpm test', startedAt: 0 }
  const parts = (card: CardRequest) =>
    liveParts({ ...stateOf(), busy: true, card, running }, 100, 40, undefined, 2, null, {
      held: 9_000,
    })
      .after.map((line) => line.map((span) => span.text).join(''))
      .join('\n')
  const asked = parts(NETWORK)
  const opened = parts({ ...NETWORK, permit: 'reach x' })
  expect(asked).toContain('pnpm test')
  expect(asked).toContain('held ')
  expect(opened).not.toContain('pnpm test')
  expect(opened).not.toContain('held ')
  expect(opened).toContain('nothing sent')
  expect(opened).toContain('always for this project')
})

test('@ in the jobs closes them and begins a message; after a filter it is part of the filter', async () => {
  const jobs: Picker = {
    kind: 'jobs',
    screen: 'jobs',
    title: 'Jobs',
    headings: ['', 'command', 'state', 'age', 'last line'],
    rows: [
      {
        id: '0',
        label: 'job 1 · npx a@1',
        detail: '',
        cells: { live: 2, columns: ['1', 'npx a@1', 'running', '2 min', 'ready'] },
      },
      {
        id: '1',
        label: 'job 2 · npm run build',
        detail: '',
        cells: { columns: ['2', 'npm run build', 'exit 1', '4 s ago', 'dist'] },
      },
    ],
    keys: [{ key: 'x', words: 'stop it' }],
  }
  const t = await typing({ picker: jobs })
  await vi.waitFor(() => expect(t.screen()).toContain('exit 1'))
  // At 80 columns the arrows go, not what the screen does nor the way out.
  expect(t.screen()).toContain('@ message an agent')
  expect(t.screen()).toContain('esc back')
  await t.keys('a')
  await t.keys('@')
  expect(t.store.pick).not.toHaveBeenCalled()
  await t.keys('\x7f')
  await t.keys('\x7f')
  await t.keys('@')
  expect(t.store.pick).toHaveBeenCalledExactlyOnceWith(null)
  await t.set({ picker: null })
  await vi.waitFor(() => expect(t.screen()).toContain('@'))
  await t.keys('scout')
  await vi.waitFor(() => expect(t.screen()).toContain('@scout'))
  t.done()
})

describe('/wall over a card', () => {
  const wallPicker = (over?: number): Picker => ({
    kind: 'sandbox',
    screen: 'wall',
    title: 'Gates',
    headings: ['gate', 'since', 'crossings', 'last'],
    rows: [
      {
        id: 'a',
        label: 'a.example',
        detail: '',
        cells: { columns: ['a.example', 'always', '1', ''] },
      },
      {
        id: 'b',
        label: 'b.example',
        detail: '',
        cells: { columns: ['b.example', 'always', '1', ''] },
      },
    ],
    keys: [{ key: 'x', words: 'close it' }],
    ...(over !== undefined && { over }),
  })

  test('ctrl+w opens it, no key reaches the card behind it, and esc brings the card back', async () => {
    const header = { ...stateOf().header, sandbox: 'on' as const }
    const card = { ...NETWORK, rule: 'network: not in the list' }
    const t = await typing({ header, card, cardSeq: 3, busy: true })
    expect(t.screen()).toContain('ctrl+o the rule that held it')
    expect(t.screen()).toContain('ctrl+w every gate')
    await t.read()
    await t.keys('\x17')
    expect(t.store.wallOverCard).toHaveBeenCalledTimes(1)
    await t.set({ picker: wallPicker(3) })
    await vi.waitFor(() => expect(t.screen()).toContain('b.example'))
    expect(t.screen()).toContain('esc back to the card')
    expect(t.screen()).toContain('waiting for you')
    expect(t.screen()).not.toContain('needs you')
    await t.read()
    for (const key of ['y', 'a', 'n', '\t', '\x1b[Z']) await t.keys(key)
    await t.paste('y')
    expect(t.store.answer).not.toHaveBeenCalled()
    expect(t.store.setMode).not.toHaveBeenCalled()
    await t.keys('\x1b')
    expect(t.store.pick).toHaveBeenLastCalledWith(null)
    // Back on the card: what was pressed for the wall, esc too, still answers nothing for a moment.
    await t.set({ picker: null })
    await t.keys('\x1b')
    expect(t.store.answer).not.toHaveBeenCalled()
    await t.read()
    expect(t.screen()).toContain('needs you')
    // The wait it says counts the time behind the wall too.
    expect(t.screen()).toMatch(/held 0:0[1-9]/)
    await t.keys('y')
    expect(t.store.answer).toHaveBeenCalledWith('once', undefined, 3)
    t.done()
  })

  test('another card takes the window back from it', async () => {
    const t = await typing({ card: NETWORK, cardSeq: 3, busy: true, picker: wallPicker(3) })
    expect(t.screen()).not.toContain('needs you')
    await t.set({ card: { ...NETWORK, id: 'net:next', title: 'the next one' }, cardSeq: 4 })
    expect(t.screen()).toContain('the next one')
    t.done()
  })

  test('ctrl+w waits as an answer does, cuts a word in a note, and esc waits once the card is back', () => {
    const at = (input: string, key: Parameters<typeof decide>[1], over: object) =>
      decide(input, key, {
        text: '',
        first: true,
        last: true,
        card: ['once', 'no'],
        cardSince: 0,
        open: null,
        note: null,
        now: 10_000,
        ...over,
      } as unknown as KeyContext).type
    expect(at('w', { ctrl: true }, {})).toBe('wall')
    expect(at('w', { ctrl: true }, { cardSince: 9_700 })).toBe('none')
    expect(at('w', { ctrl: true }, { note: 'two words' })).toBe('noteEdit')
    // A second esc right after the one that closed the wall is still the wall's; on a new card esc works at once.
    const back = { cardBack: true, cardSince: 9_700 }
    expect(at('', { escape: true }, back)).toBe('none')
    expect(at('y', {}, back)).toBe('none')
    expect(at('c', { ctrl: true }, back)).toBe('interrupt')
    expect(at('', { escape: true }, { cardSince: 9_700 })).toBe('answer')
    expect(at('', { escape: true }, { ...back, cardSince: 9_600 })).toBe('answer')
  })
})

describe('a card and the note on it', () => {
  test('a card answered from afar leaves the terminal and the key pressed after it answers nothing', async () => {
    const t = await typing({ card: NETWORK, cardSeq: 3, busy: true })
    await t.read()
    // A key answers the card drawn, naming its showing.
    await t.keys('y')
    expect(t.store.answer).toHaveBeenCalledWith('once', undefined, 3)
    vi.mocked(t.store.answer).mockClear()
    // Another device answered the next one: it is gone from the screen, and a key meant for it lands on no card.
    await t.set({
      card: { ...NETWORK, id: 'net:example.com', title: 'example.com next' },
      cardSeq: 4,
    })
    await t.read()
    expect(t.screen()).toContain('example.com next')
    await t.set({ card: null, items: [{ kind: 'card', request: NETWORK, answer: 'once' }] })
    expect(t.screen()).not.toContain('example.com next')
    await t.keys('y')
    expect(t.store.answer).not.toHaveBeenCalled()
    t.done()
  })

  test('a paste into the open note goes in as one line; with no note it is refused, with a hint', async () => {
    const t = await typing({ card: NETWORK, busy: true })
    await t.paste('use the\nlocal mirror')
    expect(t.screen()).toContain('A card is waiting: answer it first.')
    expect(t.screen()).not.toContain('local mirror')
    await t.read()
    await t.keys('\t')
    await t.paste('use the\r\nlocal\x07 mirror')
    expect(t.screen()).toContain('instead › use the local mirror')
    await t.keys('\r')
    expect(t.store.answer).toHaveBeenCalledWith('no', 'use the local mirror', 0)
    t.done()
  })

  test('enter on an empty note refuses nothing and says what to do', async () => {
    const t = await typing({ card: NETWORK, busy: true })
    await t.read()
    await t.keys('\t')
    await t.keys('  ')
    await t.keys('\r')
    expect(t.store.answer).not.toHaveBeenCalled()
    expect(t.screen()).toContain('Type what to do instead, or esc to go back')
    expect(t.screen()).toContain('instead ›')
    t.done()
  })

  test('a note open when its card is withdrawn stays open on the next card, and with none goes into the input', async () => {
    const next: AskRequest = { ...NETWORK, id: 'net:example.com', title: 'example.com is next' }
    const t = await typing({ card: NETWORK, busy: true })
    await t.read()
    await t.keys('\t')
    await t.keys('use pnpm')
    await t.set({ card: next })
    expect(t.screen()).toContain('example.com is next')
    expect(t.screen()).toContain('instead › use pnpm')
    // The words go on into the note, and enter waits out the new card's 400 ms.
    await t.keys(' please')
    await t.keys('\r')
    expect(t.store.answer).not.toHaveBeenCalled()
    await t.set({ card: null })
    expect(t.screen()).toContain('○  │ use pnpm please')
    expect(t.screen()).not.toContain('instead ›')
    t.done()
  })
})

describe('ctrl+g', () => {
  test('opens the editor when idle; while busy it does not, and says when it will', async () => {
    const t = await typing({ busy: true })
    await t.keys('draft\x07')
    expect(external.editDraft).not.toHaveBeenCalled()
    expect(t.store.notice).toHaveBeenCalledWith(
      'info',
      'The draft opens in your editor once the agent stops; esc stops it.',
    )
    expect(t.screen()).toContain('○  │ draft')
    await t.set({ busy: false })
    await t.keys('\x07')
    expect(external.editDraft).toHaveBeenCalledWith('draft', process.env, undefined, '/tmp/shop')
    t.done()
  })
})

describe('the keys panel', () => {
  test('? on the empty input lists every key over it; ? closes it; with text ? is typed', async () => {
    const t = await typing()
    await t.keys('?')
    const open = t.screen()
    expect(open).toContain('Keys · ? or esc closes this')
    expect(open).toContain('ctrl+g opens the input in $VISUAL')
    expect(open).toContain('ctrl+_ undoes the last edit')
    expect(open).not.toMatch(/│ \? +│/)
    await t.keys('?')
    expect(
      t
        .screen()
        .split('\n')
        .filter((row) => row.includes('Keys · ?')),
    ).toHaveLength(0)
    await t.keys('why?')
    expect(t.screen()).toContain('○  │ why?')
    expect(t.screen()).not.toContain('Keys · ?')
    t.done()
  })

  test('on a short terminal the panel is cut, and says /help lists them all', async () => {
    const { keysLines } = await import('../../src/tui/view/Picker.js')
    const lines = keysLines(80, 6).map((line) => line.map((s) => s.text).join(''))
    expect(lines).toHaveLength(6)
    expect(lines.at(-1)).toMatch(/^… \d+ more lines · \/help lists every key$/)
  })
})

describe('reduced motion', () => {
  /** The spinner's frames over `ms` of fake time: each frame Ink drew, as plain text. */
  async function spinning(reducedMotion: boolean, ms: number): Promise<string[]> {
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 })
    try {
      const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 40 })
      const frames: string[] = []
      stdout.on('data', (chunk) => frames.push(plain(String(chunk))))
      const running = { callId: 'c1', name: 'bash', summary: 'pnpm test', startedAt: Date.now() }
      const app = ink.render(
        <App
          store={storeOf(stateOf({ busy: true, running, reducedMotion }))}
          theme={makeTheme('night', 'none')}
          cols={80}
          rows={40}
        />,
        {
          stdin: Object.assign(new PassThrough(), {
            isTTY: true,
            setRawMode: () => {},
            ref: () => {},
            unref: () => {},
          }) as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          debug: true,
          patchConsole: false,
        },
      )
      // React and Ink do their work on real turns of the event loop between the fake ticks.
      const turn = () => new Promise((resolve) => setImmediate(resolve))
      for (let t = 0; t < ms; t += 40) {
        await vi.advanceTimersByTimeAsync(40)
        await turn()
        await turn()
      }
      app.unmount()
      return frames.filter((frame) => frame.includes('pnpm test'))
    } finally {
      vi.useRealTimers()
    }
  }
  const glyphs = (frames: string[]) =>
    new Set(frames.map((f) => /([\u2800-\u28ff ]{3}) {3}bash/.exec(f)?.[1]))
  const seconds = (frames: string[]) => frames.map((f) => /(\d+) s/.exec(f)?.[1]).at(-1)

  test('one still twist, and the seconds still count, once a second', async () => {
    const frames = await spinning(true, 3100)
    expect(glyphs(frames)).toEqual(new Set([glyphs(frames).values().next().value]))
    expect(seconds(frames)).toBe('3')
    // A frame a second, not one a tick.
    expect(frames.length).toBeLessThanOrEqual(6)
  })

  test('without it the twist turns, at most eight times a second', async () => {
    const frames = await spinning(false, 1100)
    expect(glyphs(frames).size).toBeGreaterThan(4)
    // Nine ticks in 1.1 s, and the first frames.
    expect(frames.length).toBeLessThanOrEqual(12)
    expect(seconds(frames)).toBe('1')
  })
})

describe('the resume picker', () => {
  test('typing matches any prompt of a session, not only its label; label matches come first', async () => {
    const t = await typing({
      picker: {
        kind: 'resume',
        title: 'Resume a session',
        rows: [
          {
            id: 'a',
            label: 'fix the cart',
            detail: '',
            search: ['fix the cart', 'add a refund test'],
          },
          { id: 'b', label: 'refund page', detail: '', search: ['refund page'] },
          { id: 'c', label: 'docs', detail: '', search: ['docs'] },
        ],
      },
    })
    await t.keys('refund')
    const shown = t.screen()
    expect(shown).toContain('refund page')
    expect(shown).toContain('fix the cart')
    expect(shown).not.toMatch(/^\s*.?\s*docs/m)
    expect(shown.indexOf('refund page')).toBeLessThan(shown.indexOf('fix the cart'))
    await t.keys('\x1b[B\r')
    expect(t.store.pick).toHaveBeenCalledWith('a')
    t.done()
  })
})

describe('alt+p', () => {
  test('opens /model over the draft, which is still there when the picker closes', async () => {
    const t = await typing()
    await t.keys('half a message')
    await t.keys('\x1bp')
    expect(t.store.command).toHaveBeenCalledWith('/model')
    await t.set({
      picker: { kind: 'model', title: 'Model', rows: [{ id: 'm', label: 'm', detail: '' }] },
    })
    await t.set({ picker: null })
    expect(t.screen()).toContain('○  │ half a message')
    t.done()
  })
})

describe('a picker with a typed field', () => {
  const HEAD = 'zq9-head'
  const SENTINEL = `${HEAD}-0123456789-4f2a`
  const field = (more: Partial<NonNullable<State['picker']>> = {}) => ({
    picker: {
      kind: 'key' as const,
      title: 'Your key',
      input: 'masked' as const,
      rows: [],
      ...more,
    },
  })

  test('draws a masked field as dots and the last four', async () => {
    const t = await typing(field())
    await t.keys(SENTINEL)
    const shown = t.screen()
    expect(shown).toContain(`${'•'.repeat(SENTINEL.length - 4)}4f2a`)
    expect(shown).not.toContain(HEAD)
    t.done()
  })

  test.each([
    ['a plain field', field({ kind: 'address', title: 'Address', input: 'plain' })],
    [
      'a list',
      { picker: { kind: 'provider' as const, title: 'Which?', rows: [{ id: 'a', label: 'A' }] } },
    ],
  ])(
    'esc from a masked field never draws what was typed, not even for a frame, when %s opens',
    async (_, next) => {
      const t = await typing(field())
      await t.keys(SENTINEL)
      // The field's close handler opens the screen before it at once, as the key steps do.
      vi.mocked(t.store.pick).mockImplementation((id) => {
        if (id === null) void t.set(next)
      })
      await t.keys('\x1b')
      await t.read()
      expect(t.written()).not.toContain(HEAD)
      t.done()
    },
  )

  test('shows only dots for four characters or fewer', async () => {
    const t = await typing(field())
    await t.keys('abcd')
    expect(t.screen()).toContain('› ••••')
    expect(t.screen()).not.toContain('abcd')
    t.done()
  })

  test('a plain field shows what is typed', async () => {
    const t = await typing(field({ input: 'plain' }))
    await t.keys('https://example.test')
    expect(t.screen()).toContain('› https://example.test')
    t.done()
  })

  test.each(['\n', '\r', '\r\n'])('cuts a paste at its first line break (%j)', async (br) => {
    const t = await typing(field())
    await t.paste(`${SENTINEL}${br}rm -rf`)
    await t.keys('\r')
    expect(t.store.pick).toHaveBeenCalledWith('input', SENTINEL)
    t.done()
  })

  test('trims spaces around what was typed', async () => {
    const t = await typing(field())
    await t.keys(`  ${SENTINEL}  `)
    await t.keys('\r')
    expect(t.store.pick).toHaveBeenCalledWith('input', SENTINEL)
    t.done()
  })

  test('enter on an empty field picks nothing', async () => {
    const t = await typing(field())
    await t.keys('   ')
    await t.keys('\r')
    expect(t.store.pick).not.toHaveBeenCalled()
    t.done()
  })

  test('what follows the break of an unbracketed paste is dropped', async () => {
    const t = await typing(field())
    await t.keys(`${SENTINEL}\rrm -rf\r`)
    expect(t.store.pick).toHaveBeenCalledWith('input', SENTINEL)
    // The handler is running: the picker is busy, and nothing more reaches the field or the chat.
    await t.set(field({ busy: true }))
    await t.keys('rm -rf')
    await t.keys('\r')
    await t.keys('\x1b')
    expect(t.store.pick).toHaveBeenCalledTimes(1)
    expect(t.store.submit).not.toHaveBeenCalled()
    await t.set({ picker: null })
    expect(t.screen()).not.toContain('rm -rf')
    t.done()
  })

  test('draws every line of a title and the foot under the field and under rows', async () => {
    const t = await typing(field({ title: 'Your key\nfrom the provider', foot: ['esc goes back'] }))
    expect(t.screen()).toMatch(/Your key\n.*from the provider\n.*›.*\n.*esc goes back/)
    await t.set({
      picker: {
        kind: 'way',
        title: 'Way\nsecond',
        rows: [{ id: 'a', label: 'Alpha', detail: '' }],
        foot: ['the foot'],
      },
    })
    expect(t.screen()).toMatch(/Way\n.*second\n.*Alpha\n.*the foot/)
    t.done()
  })

  test('the typed text is dropped when the picker closes', async () => {
    const t = await typing(field())
    await t.keys(SENTINEL)
    await t.set({ picker: null })
    await t.keys('x')
    expect(t.screen()).not.toContain(HEAD)
    t.done()
  })
})

test('a picker’s body is drawn under its title', async () => {
  const t = await typing({
    picker: {
      kind: 'trust',
      title: 'Do you trust this folder?   ~/code/app',
      body: ['Stellarator reads AGENTS.md and the files here.', 'A second line.'],
      rows: [
        { id: 'yes', label: 'Yes, I trust it', detail: 'remembered for this folder' },
        { id: 'no', label: 'No', detail: '' },
      ],
    },
  })
  expect(t.screen()).toMatch(
    /Do you trust this folder\? {3}~\/code\/app\n.*\n.*Stellarator reads AGENTS\.md and the files here\.\n.*A second line\.\n.*\n.*Yes, I trust it +remembered for this folder\n.*No/,
  )
  t.done()
})

test('a row’s detail may hold a line break: each line after the first stands under the detail column', async () => {
  const t = await typing({
    picker: {
      kind: 'mode',
      title: 'How much may it do without asking?',
      rows: [
        { id: 'ask', label: 'Ask', detail: 'Work inside this folder runs.' },
        { id: 'auto', label: 'Auto', detail: 'Nothing asks.\nIt never leaves the sandbox.' },
      ],
    },
  })
  const lines = t.screen().split('\n')
  const at = lines.findIndex((l) => l.includes('Nothing asks.'))
  expect(lines[at + 1]?.indexOf('It never leaves the sandbox.')).toBe(
    lines[at]?.indexOf('Nothing asks.'),
  )
  expect(lines[at - 1]).toContain('Work inside this folder runs.')
  t.done()
})

describe('Full access in the view', () => {
  const CONFIRM: CardRequest = {
    id: 'confirm-1',
    kind: 'confirm',
    title: 'Turn on Full access?',
    details: [
      'The sandbox goes off. Commands run with your rights: they can read your keys',
      'and password stores, change or delete any file you can, and reach any address.',
      'Nothing asks. It lasts until you switch back or leave, and is never remembered.',
    ],
    keys: 'y turn it on · n stay in ask',
    piped: 'Full access is not turned on from piped input. Start with --mode full.',
    sources: [],
    options: ['once', 'no'],
  }
  const status = (patch: Partial<State['status']>, sandbox: State['header']['sandbox'] = 'on') =>
    stateOf({
      header: { ...stateOf().header, sandbox },
      status: { ...stateOf().status, ...patch },
    })
  const text = (s: State, cols = 120) => joined([views.bandLine(s, cols)])[0] ?? ''

  test('the band is filled red and says the wall is down, for as long as full access lasts', () => {
    const spans = views.bandLine(status({ full: true }), 120)
    expect(text(status({ full: true }))).toMatch(
      /^ {2}■ WALL DOWN · full access this session {3}haiku-5\.5 +\$0\.006 {2}$/,
    )
    expect(spans.every((span) => span.ground === 'alarm')).toBe(true)
    // Never dropped for room.
    expect(text(status({ full: true }), 44)).toContain('■ WALL DOWN · full access')
  })

  test('leaving during a turn keeps the wall down on the band until it ends', () => {
    const left = status({ full: false, turnFull: true, mode: 'ask' })
    expect(text(left)).toContain('■ WALL DOWN · full access until this turn ends')
    expect(text(left)).not.toContain('wall up')
    // Once it ends, the mode it left for.
    expect(text(status({ full: false, turnFull: null, mode: 'ask' }))).toMatch(
      /^ {2}● wall up {3}ask {3}haiku-5\.5/,
    )
  })

  test('entering during a turn: the band keeps the running turn’s mode', () => {
    expect(text(status({ full: true, turnFull: false, mode: 'ask' }))).toMatch(
      /^ {2}● wall up {3}ask {3}/,
    )
  })

  test('shift+tab never enters Full access, and leaves it for Ask', async () => {
    const t = await typing({ status: { ...stateOf().status, full: true } })
    await t.keys('\x1b[Z')
    expect(t.store.setMode).toHaveBeenCalledWith('ask', 'local')
    await t.set({ status: { ...stateOf().status, mode: 'auto' } })
    await t.keys('\x1b[Z')
    expect(t.store.setMode).toHaveBeenLastCalledWith('ask', 'local')
    expect(t.store.setMode).not.toHaveBeenCalledWith('full', expect.anything())
    t.done()
  })

  test('the confirm card shows its three lines and its own keys, with no note', async () => {
    const { cardLines } = await import('../../src/tui/view/Card.js')
    const shown = cardLines(CONFIRM, 100, 40)
      .map((line) => line.map((s) => s.text).join(''))
      .join('\n')
    expect(shown).toContain('Turn on Full access?')
    // Wrapped to the card's width: the words, in order, inside its borders.
    const words = shown.replace(/[│┌┐└┘─]/g, ' ').replace(/\s+/g, ' ')
    expect(words).toContain((CONFIRM.details ?? []).join(' '))
    expect(shown).toContain(' y  turn it on    n  stay in ask')
    expect(shown).not.toContain('tab')
    expect(shown).not.toContain('y once')
  })

  test('a confirm card takes y and n, and tab opens no note on it', () => {
    const c = {
      text: '',
      first: true,
      last: true,
      backslash: false,
      busy: false,
      queued: false,
      queuedAny: false,
      card: CONFIRM.options,
      confirm: true,
      cardSince: 0,
      note: null,
      open: null,
      now: 10_000,
      lastEscape: 0,
      lastCtrlC: 0,
      lastInterrupt: 0,
      asking: false,
    } as KeyContext
    expect(decide('y', {}, c)).toEqual({ type: 'answer', answer: 'once' })
    expect(decide('n', {}, c)).toEqual({ type: 'answer', answer: 'no' })
    expect(decide('a', {}, c).type).toBe('none')
    expect(decide('', { tab: true }, c).type).toBe('none')
  })
})

describe('the screens that take the whole window', () => {
  const gates = (over: Partial<Picker> = {}): Picker => ({
    kind: 'sandbox',
    screen: 'wall',
    title: 'Gates',
    headings: ['gate', 'since', 'crossings', 'last'],
    keys: [{ key: 'x', words: 'close it' }],
    foot: ['inside the wall', '  ~/shop   read, write, run'],
    rows: [
      {
        id: 'a.example',
        label: 'a.example',
        detail: 'always',
        cells: { columns: ['a.example', 'always', '2', 'curl a.example'], crossed: 'a.example' },
      },
      {
        id: 'b.example',
        label: 'b.example',
        detail: 'refused once',
        cells: { columns: ['b.example', 'refused once', '0', 'curl b.example'], shut: true },
      },
    ],
    ...over,
  })
  const REWIND: Picker = {
    kind: 'rewind',
    screen: 'rewind',
    title: 'Rewind to before',
    keys: [
      { key: 'f', words: 'fork there' },
      { key: 'd', words: 'diff' },
    ],
    // As the store gives it: keeping everything first, then the newest turn.
    rows: [
      { id: 'keep', label: 'Keep everything as it is', detail: 'nothing changes' },
      {
        id: '2',
        label: 'install zod',
        detail: 'just now',
        cells: {
          columns: ['2', 'install zod', '+3 −0', '$0.009'],
          under: '1 step',
          crossed: 'registry.npmjs.org',
          turn: true,
        },
      },
      {
        id: '1',
        label: 'fix the test',
        detail: '2 min ago',
        cells: { columns: ['1', 'fix the test', '+1 −1', '$0.006'], under: '4 steps', turn: true },
      },
    ],
  }
  const on = { ...stateOf().header, sandbox: 'on' as const }

  test('a gate’s line goes through the wall, a refused one stops at it, and the window is filled', () => {
    for (const [cols, height] of [
      [112, 34],
      [80, 24],
      [40, 16],
    ] as const) {
      const out = rows(draw({ header: on, picker: gates() }, { cols, rows: height }))
      for (const row of out) expect(width(row)).toBeLessThanOrEqual(cols)
      expect(out.length).toBeLessThanOrEqual(height)
      if (cols < 80) continue
      expect(
        out.some((row) => /^ │ {4}a\.example +always +2 +curl a\.example[ ─]+─$/.test(row)),
      ).toBe(true)
      expect(out.some((row) => /b\.example +refused once .*━━━$/.test(row))).toBe(true)
      expect(out.some((row) => row.includes('ctrl+x close it'))).toBe(true)
      expect(out.some((row) => row.includes('● wall up'))).toBe(true)
    }
  })

  test('the rewind stands oldest first with now at the foot, opened on keeping everything', async () => {
    const t = await typing({ header: on, picker: REWIND })
    const order = () => {
      const screen = t.screen().split('\n')
      return ['fix the test', 'install zod', 'Keep everything'].map((words) =>
        screen.findIndex((row) => row.includes(words)),
      )
    }
    expect(order()).toEqual([...order()].sort((a, b) => a - b))
    // Up the line to the newest turn, then the ctrl keys act on it; letters are the filter's.
    await t.keys('\x1b[A')
    await t.keys('\x06')
    expect(t.store.pick).toHaveBeenLastCalledWith('2', undefined, 'f')
    await t.keys('fix')
    await t.keys('\r')
    expect(t.store.pick).toHaveBeenLastCalledWith('1')
    t.done()
  })

  test('App switches to the alternate screen while one is open, and back when it closes', async () => {
    const { rerender, onAlt, done } = await (async () => {
      const onAlt = vi.fn()
      let state = stateOf({ header: on, items: SESSION })
      const listeners = new Set<() => void>()
      const store: Store = {
        ...storeOf(state),
        get: () => state,
        subscribe: (l) => {
          listeners.add(l)
          return () => listeners.delete(l)
        },
      }
      const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 40 })
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => {},
        ref: () => {},
        unref: () => {},
      })
      const app = ink.render(
        <App store={store} theme={makeTheme('night', 'none')} cols={80} rows={40} onAlt={onAlt} />,
        {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          interactive: true,
          patchConsole: false,
        },
      )
      return {
        onAlt,
        done: () => app.unmount(),
        rerender: async (patch: Partial<State>) => {
          state = { ...state, ...patch }
          for (const l of listeners) l()
          await new Promise((resolve) => setTimeout(resolve, 60))
        },
      }
    })()
    await rerender({})
    expect(onAlt).not.toHaveBeenCalled()
    await rerender({ picker: gates() })
    expect(onAlt.mock.calls).toEqual([[true]])
    // A list that takes no window stays under the transcript.
    await rerender({ picker: { ...gates(), screen: undefined } })
    expect(onAlt.mock.calls).toEqual([[true], [false]])
    done()
  })
})

describe('keys of the screens and of a plan', () => {
  const c = (over: Partial<KeyContext>): KeyContext =>
    ({
      text: '',
      first: true,
      last: true,
      backslash: false,
      busy: false,
      queued: false,
      queuedAny: false,
      card: null,
      cardSince: 0,
      note: null,
      open: null,
      now: 10_000,
      lastEscape: 0,
      lastCtrlC: 0,
      lastInterrupt: 0,
      asking: false,
      ...over,
    }) as KeyContext

  test('a screen’s own ctrl keys act in it alone; its letters filter', () => {
    const open = { open: 'picker' as const, keys: ['x'] }
    expect(decide('x', { ctrl: true }, c(open))).toEqual({ type: 'key', key: 'x' })
    expect(decide('x', {}, c(open)).type).not.toBe('key')
    expect(decide('n', { ctrl: true }, c(open)).type).not.toBe('key')
    expect(decide('x', { ctrl: true }, c({ keys: ['x'] })).type).not.toBe('key')
  })

  test('enter approves a plan only with nothing typed and nothing running', () => {
    expect(decide('', { return: true }, c({ plan: true }))).toEqual({ type: 'approve' })
    expect(decide('', { return: true }, c({ plan: true, text: 'no' })).type).toBe('submit')
    expect(decide('', { return: true }, c({ plan: true, busy: true })).type).not.toBe('approve')
    expect(decide('', { return: true }, c({})).type).toBe('none')
  })
})
