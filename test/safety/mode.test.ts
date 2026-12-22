import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { maySet, startMode, turnFull } from '../../src/safety/mode.js'

const base = {
  origin: 'local',
  remoteAuto: false,
  piped: false,
  sandbox: 'on',
  trusted: true,
} as const

it.each(['local', 'remote'] as const)('%s may always set ask', (origin) => {
  expect(
    maySet('ask', {
      origin,
      remoteAuto: false,
      piped: true,
      sandbox: { unavailable: 'x' },
      trusted: false,
    }),
  ).toBe(true)
})

it('a remote origin can never set Full access', () => {
  for (const remoteAuto of [true, false])
    for (const trusted of [true, false])
      for (const piped of [true, false])
        expect(
          maySet('full', { origin: 'remote', remoteAuto, piped, sandbox: 'on', trusted }),
        ).toBe('Full access cannot be turned on from another device.')
})

it('a remote origin sets Auto only when the machine allows it', () => {
  expect(maySet('auto', { ...base, origin: 'remote' })).toBe(
    'Auto cannot be turned on from another device on this machine.',
  )
  expect(maySet('auto', { ...base, origin: 'remote', remoteAuto: true })).toBe(true)
})

it('piped input sets neither Auto nor Full access', () => {
  for (const to of ['auto', 'full'] as const)
    expect(maySet(to, { ...base, piped: true })).toBe(
      'The mode comes from --mode when input is piped.',
    )
})

it('Full access is refused in a folder not trusted, with its line', () => {
  expect(maySet('full', { ...base, trusted: false })).toBe(
    'Full access is for folders you trust. /permissions trusts this one.',
  )
  expect(maySet('full', { ...base, sandbox: { unavailable: 'x' } })).toBe(true)
})

it('Auto is refused with no sandbox and in a folder not trusted', () => {
  expect(maySet('auto', { ...base, trusted: false })).toBe(
    'Auto is for folders you trust. /permissions trusts this one.',
  )
  expect(maySet('auto', { ...base, sandbox: { unavailable: 'no bwrap' } })).toBe(
    'Auto needs the sandbox, which cannot run here: no bwrap.',
  )
  expect(maySet('auto', { ...base, sandbox: 'starting' })).toBe(true)
  expect(maySet('auto', base)).toBe(true)
})

it('a turn started from afar is never a Full access turn', () => {
  expect(turnFull(true, 'remote')).toBe(false)
  expect(turnFull(true, 'local')).toBe(true)
  expect(turnFull(false, 'local')).toBe(false)
})

it('config.mode "full" reads as ask; "auto" as auto; anything else as ask', () => {
  const home = mkdtempSync(join(tmpdir(), 'stellarator-mode-'))
  try {
    expect(startMode(home)).toBe('ask')
    for (const [text, want] of [
      ['{"mode":"auto"}', 'auto'],
      ['{"mode":"full"}', 'ask'],
      ['{"mode":"AUTO"}', 'ask'],
      ['{"mode":7}', 'ask'],
      ['{ broken', 'ask'],
    ] as const) {
      writeFileSync(join(home, 'config.json'), text)
      expect(startMode(home)).toBe(want)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
