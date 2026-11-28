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
  sessions: { path: '/home/me/.stellarator/sessions/abc', mode: 0o40755 },
  onPath: () => false,
  system: () => false,
  inRepo: null,
  depth: '16',
  background: false,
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

test('openai-chat without an address, a polytrope model without a sign-in, and --no-sandbox each say what to do', () => {
  const text = doctorText([
    ...checks({ ...failing, model: 'openai-chat/local', sandbox: 'off' }),
    ...checks({
      ...failing,
      model: 'polytrope/anthropic/claude-haiku-5.5',
      polytrope: 'unreadable',
    }),
  ])
  expect(text).toContain(
    '▲ Sandbox off (--no-sandbox): commands run unprotected · fix: start without --no-sandbox',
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
