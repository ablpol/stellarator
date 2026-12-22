import { expect, test } from 'vitest'
import { checks, doctorText, type Facts } from '../../src/tui/doctor.js'

const KEY = 'sk-ant-doctor-0123456789-never-shown'
const OPENAI = 'sk-openai-doctor-0123456789-never-shown'

/** Every check failing at once. */
const failing: Facts = {
  version: '0.1.0',
  runtime: 'node v22.0.0 at /usr/bin/node',
  platform: 'linux',
  env: { TERM: 'xterm', OPENAI_API_KEY: OPENAI, EDITOR: 'no-such-editor' },
  model: 'anthropic/claude-haiku-5-5',
  baseUrl: undefined,
  sandbox: { unavailable: 'bubblewrap (bwrap) is not installed' },
  polytrope: { signedOut: 'https://polytrope.ai' },
  routes: [],
  sessions: { path: '/home/me/.stellarator/sessions/abc', mode: 0o40755 },
  onPath: () => false,
  system: () => false,
  inRepo: null,
  depth: '16',
  background: false,
  mode: 'ask',
  folder: { trusted: undefined, wide: false },
}

test('each check stubbed to fail shows a ▲ line with its fix', () => {
  const text = doctorText(checks(failing))
  const lines = text.split('\n')
  expect(lines[0]).toBe('✓ stellarator 0.1.0 · node v22.0.0 at /usr/bin/node')
  for (const expected of [
    '▲ Sandbox unavailable: bubblewrap (bwrap) is not installed; every command asks first · fix: install bubblewrap',
    '▲ anthropic/claude-haiku-5-5: ANTHROPIC_API_KEY is not set · fix: set ANTHROPIC_API_KEY',
    '▲ Polytrope: not signed in at https://polytrope.ai/ · fix: stellarator login, or /login',
    '▲ Sessions folder /home/me/.stellarator/sessions/abc can be read by others (mode 755) · fix: chmod -R go-rwx /home/me/.stellarator/sessions/abc',
    '▲ git is not installed · fix: install git',
    '▲ Clipboard: none of xclip, xsel, wl-copy is installed · fix: install xclip',
    '▲ Colours: 16 · fix: set COLORTERM=truecolor',
    '▲ Background: the terminal did not say its colour; night colours are used · fix: /theme day or /theme night',
    '▲ Keys: shift+enter may not start a line in this terminal · fix: alt+enter, ctrl+j or \\ then enter always do',
    '▲ Editor for ctrl+g: no-such-editor is not found · fix: set $VISUAL or $EDITOR',
  ]) {
    expect(lines.some((l) => l.startsWith(expected))).toBe(true)
  }
  // The sandbox's own words on AppArmor, as the first notice gives them.
  expect(text).toContain('AppArmor')
  expect(text).not.toContain(OPENAI)
})

test('openai-chat without an address, a polytrope model without a sign-in, and Full access each say what to do', () => {
  const text = doctorText([
    ...checks({ ...failing, model: 'openai-chat/local', sandbox: 'off' }),
    ...checks({
      ...failing,
      model: 'polytrope/anthropic/claude-haiku-5.5',
      polytrope: 'unreadable',
    }),
  ])
  expect(text).toContain(
    '▲ Sandbox off (Full access): commands run unprotected · fix: start without --mode full, except in a throwaway container or CI',
  )
  expect(text).toContain('✓ openai-chat/local: OPENAI_API_KEY is set')
  expect(text).toContain('▲ openai-chat has no address · fix: start with --base-url <address>')
  expect(text).toContain(
    '▲ polytrope/anthropic/claude-haiku-5.5: needs the Polytrope sign-in · fix: stellarator login, or /login',
  )
  expect(text).toContain('▲ Polytrope: the keychain could not be read · fix: unlock the keychain')
  expect(text).not.toContain(OPENAI)
})

test('all well: every line is ✓, and no key or password in an address is ever printed', () => {
  const list = checks({
    ...failing,
    env: {
      TERM: 'xterm-kitty',
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_BASE_URL: `https://user:${KEY}@proxy.example/v1`,
      EDITOR: '/bin/sh',
      COLORTERM: 'truecolor',
    },
    sandbox: { platform: 'bwrap' },
    polytrope: { server: 'https://polytrope.ai' },
    sessions: { path: '/home/me/.stellarator/sessions/abc', mode: 0o40700 },
    onPath: (name) => name === 'xclip',
    system: (name) => name === 'xclip',
    inRepo: true,
    depth: 'truecolor',
    background: true,
  })
  expect(list.every((c) => c.ok)).toBe(true)
  const text = doctorText(list)
  expect(text).toContain('✓ anthropic/claude-haiku-5-5: ANTHROPIC_API_KEY is set')
  expect(text).toContain('✓ Address: https://proxy.example/v1 (ANTHROPIC_BASE_URL)')
  expect(text).toContain('✓ Sandbox on (bwrap)')
  expect(text).not.toContain(KEY)
  expect(text).not.toContain('user')
})

test('a clipboard tool only on PATH, where a project folder may plant one, is not counted: it would not run', () => {
  const text = doctorText(checks({ ...failing, onPath: () => true }))
  expect(text).toContain('▲ Clipboard: none of xclip, xsel, wl-copy is installed')
})

test('an address is shown as its origin and path: a query or a fragment, where a key may ride, is left out and said to be', () => {
  const text = doctorText(
    checks({
      ...failing,
      model: 'openai-chat/local',
      baseUrl: `https://proxy.example/v1?key=${KEY}#${KEY}`,
      env: { OPENAI_API_KEY: KEY },
    }),
  )
  expect(text).toContain('✓ Address: https://proxy.example/v1 (query left out)')
  expect(text).not.toContain(KEY)
  expect(doctorText(checks({ ...failing, baseUrl: 'https://proxy.example/v1#x' }))).toContain(
    'Address: https://proxy.example/v1\n',
  )
})

test('a line from the environment or the model is drawn inert', () => {
  const text = doctorText(
    checks({ ...failing, model: 'anthropic/\x1b]0;owned\x07x', env: { EDITOR: '\x1b[2Jvi' } }),
  )
  expect(text).not.toContain('\x1b')
  expect(text).not.toContain('\x07')
})

test('a route’s own variable is the one the doctor looks for', () => {
  const facts = { ...failing, model: 'openrouter/x/y', env: { OPENROUTER_API_KEY: 'k' } }
  expect(doctorText(checks(facts))).toContain('✓ openrouter/x/y: OPENROUTER_API_KEY is set')
  expect(doctorText(checks({ ...facts, env: {} }))).toContain(
    '▲ openrouter/x/y: OPENROUTER_API_KEY is not set',
  )
})

test('the model’s key as a run finds it: a stored one is ✓, one the keychain did not answer for is needed', () => {
  const at = (modelKey: Facts['modelKey']) =>
    checks({ ...failing, model: 'openrouter/x/y', env: {}, modelKey })
  expect(doctorText(at('keychain'))).toContain('✓ openrouter/x/y: its key is in the keychain')
  expect(doctorText(at('file'))).toContain('✓ openrouter/x/y: its key is in ~/.stellarator/auth')
  expect(at('unreadable').find((c) => c.line.startsWith('openrouter/x/y'))).toEqual({
    ok: false,
    needed: true,
    line: 'openrouter/x/y: the keychain did not answer',
    fix: 'unlock the keychain, then try again',
  })
})

test('a line per route set up says where its key is, and never a value', () => {
  const lines = doctorText(
    checks({
      ...failing,
      routes: [
        { label: 'Anthropic', from: 'keychain' },
        { label: 'OpenAI', from: 'env', variable: 'OPENAI_API_KEY' },
        { label: 'OpenRouter', from: 'file' },
      ],
    }),
  ).split('\n')
  expect(lines).toContain('✓ Anthropic key: in the keychain')
  expect(lines).toContain('✓ OpenAI key: OPENAI_API_KEY in your environment')
  expect(lines).toContain('✓ OpenRouter key: in ~/.stellarator/auth')
})

test('a key the keychain did not answer for is a not-ok line with its fix', () => {
  const list = checks({ ...failing, routes: [{ label: 'Anthropic', from: 'unreadable' }] })
  expect(doctorText(list)).toContain(
    '▲ Anthropic key: the keychain did not answer · fix: unlock the keychain, or run stellarator login key anthropic',
  )
  // Exit codes are unchanged: this line alone never makes the doctor fail.
  expect(list.find((c) => c.line.startsWith('Anthropic key'))?.needed).toBeUndefined()
})

test('no route set up, no line', () => {
  expect(doctorText(checks(failing))).not.toMatch(/ key: /)
})

test('the mode at start, and whether the folder is trusted and wide', () => {
  const lines = (facts: Partial<Facts>) => doctorText(checks({ ...failing, ...facts })).split('\n')
  expect(lines({})).toContain('✓ Mode at start: ask')
  expect(lines({})).toContain('✓ This folder: not answered yet')
  expect(lines({ mode: 'auto', folder: { trusted: true, wide: false } })).toEqual(
    expect.arrayContaining(['✓ Mode at start: auto', '✓ This folder: trusted']),
  )
  expect(lines({ mode: 'full', folder: { trusted: false, wide: true } })).toEqual(
    expect.arrayContaining([
      '✓ Mode at start: full access (--mode full)',
      '✓ This folder: not trusted, wide',
    ]),
  )
  // Read-only to commands only where the sandbox line is ✓: Full access in use shows the sandbox off.
  expect(
    lines({ sandbox: { platform: 'bwrap' }, folder: { trusted: true, wide: true } }),
  ).toContain('✓ This folder: trusted, wide: read-only to commands')
  expect(lines({ folder: { trusted: true, wide: true } })).toContain('✓ This folder: trusted, wide')
  expect(lines({ sandbox: 'off', mode: 'full', folder: { trusted: true, wide: true } })).toContain(
    '✓ This folder: trusted, wide',
  )
  // Started with --mode full, then back to Ask: the sandbox is on and holds the folder.
  expect(
    lines({ sandbox: { platform: 'bwrap' }, mode: 'full', folder: { trusted: true, wide: true } }),
  ).toContain('✓ This folder: trusted, wide: read-only to commands')
  // Exit codes are unchanged: neither line makes the doctor fail.
  const list = checks({ ...failing, folder: { trusted: false, wide: true } })
  expect(list.filter((c) => /^(Mode at start|This folder)/.test(c.line)).every((c) => c.ok)).toBe(
    true,
  )
})
