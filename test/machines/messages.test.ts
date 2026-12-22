import { describe, expect, it } from 'vitest'
import { fromMachineSchema, itemSchema, toMachineSchema } from '../../src/machines/index.js'

const card = {
  id: 'c1',
  kind: 'write_outside',
  title: 'Write outside the folder',
  command: 'touch ../x',
  target: '/tmp/x',
  details: ['one'],
  sources: ['a'],
  options: ['once', 'no'],
}
const step = {
  callId: 'call-1',
  name: 'edit',
  summary: 'src/a.ts',
  durationMs: 12,
  ok: true,
  result: 'done',
  output: '',
  diff: {
    startLine: 3,
    lines: [
      { kind: 'same', text: 'a' },
      { kind: 'del', text: 'b', marks: [[0, 1]] },
      { kind: 'add', text: 'c' },
      { kind: 'gap', skip: 40 },
    ],
  },
}
const summary = {
  id: 's1',
  folder: '/work',
  title: 'Fix it',
  state: 'waiting',
  at: 1_800_000_000_000,
  startedAt: 1_799_999_000_000,
  costUsd: null,
  card: { id: 'c1', title: 'Write outside' },
}
const picture = { mediaType: 'image/png', base64: 'AAAA' }

const toMachine = [
  { type: 'machine.read', id: '1', protocol: 1, app: '1.2.3' },
  { type: 'session.open', id: '2', session: 's1', process: 'p1', from: 0 },
  { type: 'session.close', id: '3', session: 's1' },
  {
    type: 'session.start',
    id: '4',
    folder: '/work',
    text: 'go',
    images: [picture],
    model: 'm',
    effort: 'xhigh',
    plan: true,
  },
  { type: 'session.continue', id: '5', session: 's1' },
  { type: 'session.send', id: '6', session: 's1', text: 'hi', images: [picture] },
  { type: 'card.answer', id: '7', session: 's1', card: 'c1', answer: 'always', note: 'n' },
  { type: 'session.interrupt', id: '8', session: 's1' },
  { type: 'jobs.stop', id: '9', session: 's1' },
]

const live = {
  type: 'session.live',
  session: 's1',
  process: 'p1',
  busy: true,
  streaming: 'abc',
  streamBlock: 2,
  running: { callId: 'x', name: 'bash', summary: 'ls', startedAt: 5 },
  thinking: 3,
  waiting: { reason: 'rate', until: null, attempt: '1/3' },
  card,
  queue: [{ text: 'next', steer: false, images: 0 }],
  status: { model: 'm', contextPct: 40, costUsd: 0.5, effort: 'high', plan: false, jobs: 1 },
}

const fromMachine = [
  {
    type: 'machine.state',
    re: '1',
    protocol: 1,
    version: '0.1.1',
    name: 'Mac',
    system: 'macos',
    remember: true,
    modelAccess: 'key',
    folders: [{ path: '/work', name: 'work' }],
    sessions: [summary],
  },
  {
    type: 'session.items',
    re: '2',
    session: 's1',
    process: 'p1',
    from: 0,
    total: 1,
    items: [{ kind: 'text', markdown: 'hi' }],
  },
  live,
  { type: 'ok', re: '4', session: 's1' },
  { type: 'error', re: '4', session: 's1', code: 'card_gone', message: 'gone' },
]

const items = [
  { kind: 'user', text: 'hi', images: 1, steered: true, from: 'phone' },
  { kind: 'text', markdown: '**x**' },
  { kind: 'step', step },
  { kind: 'receipt', line: 'cost' },
  { kind: 'notice', tone: 'needsYou', text: 'look' },
  { kind: 'shell', command: 'ls', output: 'a', code: null, kept: true },
  { kind: 'card', request: card, answer: 'once', note: 'ok' },
  { kind: 'thought', ms: 900, text: 'hm' },
  { kind: 'aside', question: 'q', text: 'a' },
]

describe('messages', () => {
  it('parses one of every message to a machine and from one', () => {
    for (const m of toMachine) expect(toMachineSchema.parse(m)).toEqual(m)
    for (const m of fromMachine) expect(fromMachineSchema.parse(m)).toEqual(m)
    for (const m of items) expect(itemSchema.parse(m)).toEqual(m)
  })

  it('accepts a minimal message with every optional field left out', () => {
    expect(
      toMachineSchema.parse({ type: 'session.start', id: '1', folder: '/w', text: 'x' }),
    ).toEqual({ type: 'session.start', id: '1', folder: '/w', text: 'x' })
    expect(fromMachineSchema.parse({ type: 'error', code: 'failed' })).toEqual({
      type: 'error',
      code: 'failed',
    })
    expect(fromMachineSchema.parse({ type: 'ok', re: '1' })).toEqual({ type: 'ok', re: '1' })
  })

  it('refuses an unknown type, a missing id, an id over 32 characters, an answer that is not once, always or no, and a negative from', () => {
    const close = { type: 'session.close', id: '1', session: 's' }
    const bad = [
      { ...close, type: 'session.explode' },
      { type: 'session.close', session: 's' },
      { ...close, id: '' },
      { ...close, id: 'x'.repeat(33) },
      { type: 'card.answer', id: '1', session: 's', card: 'c', answer: 'maybe' },
      { type: 'session.open', id: '1', session: 's', from: -1 },
      { type: 'session.start', id: '1', folder: '/w', text: 'x', effort: 'huge' },
      { type: 'machine.read', id: '1', protocol: '1', app: 'a' },
    ]
    for (const m of bad) expect(toMachineSchema.safeParse(m).success).toBe(false)
    expect(toMachineSchema.safeParse({ ...close, id: 'x'.repeat(32) }).success).toBe(true)
    expect(fromMachineSchema.safeParse({ type: 'error', code: 'nope' }).success).toBe(false)
    expect(itemSchema.safeParse({ kind: 'notice', tone: 'loud', text: 't' }).success).toBe(false)
  })

  it('drops a key it does not know', () => {
    expect(
      toMachineSchema.parse({ type: 'session.close', id: '1', session: 's', extra: 1 }),
    ).toEqual({ type: 'session.close', id: '1', session: 's' })
  })
})
