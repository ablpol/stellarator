import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { readConfig } from '../../src/machine-service/config.js'
import { keyStore } from '../../src/machine-service/keys.js'
import { polytropeServer } from '../../src/polytrope/api.js'
import { credentialStore } from '../../src/polytrope/credentials.js'
import { openTerminal } from '../tui/terminal.js'
import { type FakeRelay, fakeRelay, newDevicePairing } from './fake-relay.js'

// The built command on a pseudo-terminal, as a person runs it, against the fake relay; no keychain, a temporary
// Stellarator home and user home.

const PKG = fileURLToPath(new URL('../..', import.meta.url))
const OUT = join(PKG, 'node_modules', '.machine-dist')
const CLI = join(OUT, 'cli.js')
vi.setConfig({ testTimeout: 60_000 })

beforeAll(() => {
  const tsc = createRequire(join(PKG, 'package.json')).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '-p', PKG, '--outDir', OUT])
}, 120_000)
afterAll(async () => {
  await rm(OUT, { recursive: true, force: true })
})

let root: string
let home: string
let relay: FakeRelay
beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'st-mcli-')))
  home = join(root, 'st')
  mkdirSync(join(root, 'user'))
  relay = await fakeRelay()
})
afterEach(async () => {
  await relay.close()
  await rm(root, { recursive: true, force: true })
})

const env = () => ({
  STELLARATOR_HOME: home,
  STELLARATOR_KEYCHAIN: 'off',
  STELLARATOR_POLYTROPE_URL: relay.url,
  HOME: join(root, 'user'),
  STELLARATOR_SESSION: undefined,
})
const server = () => polytropeServer({ STELLARATOR_POLYTROPE_URL: relay.url })
const keys = () => keyStore({ home, server: server(), env: env() })
const signIn = (token: string) =>
  credentialStore({ env: env(), home }).save(server(), {
    token,
    deviceId: 'device-1',
    deviceName: 'box',
  })
const machine = (...args: string[]) =>
  openTerminal([process.execPath, CLI, 'machine', ...args], { env: env(), cwd: root })

it('setup shows a code, pairs when the app types it, and says who it paired with', async () => {
  const app = relay.app('Phone')
  await signIn(relay.terminal().token)
  const work = join(root, 'work')
  mkdirSync(work)
  const t = machine('setup')
  await t.waitFor('Folder to work in')
  t.type(`${work}\r`)
  await t.waitFor(/Pairing code: \d{3} \d{3}/)
  const code = (/Pairing code: (\d{3}) (\d{3})/.exec(t.scrollback().join('\n')) as RegExpExecArray)
    .slice(1)
    .join('')
  expect(await app.approve(code)).toBe('done')
  await t.waitFor('Paired with Phone.')
  await t.waitFor('Start with this machine? (y/n)')
  t.type('n\r')
  expect(await t.exit()).toBe(0)
  const text = t.scrollback().join('\n')
  expect(text).toContain(`Approved ${work}.`)
  expect(text).toContain(
    'Open Polytrope › Settings › Security › Devices on a device you already use and type this code.',
  )
  expect(readConfig(home).folders).toEqual([work])
  const saved = await keys().load()
  expect(saved?.id).toBeDefined()
})

it('approve pairs a waiting app from the code typed at the prompt', async () => {
  const app = relay.app('Phone')
  const { token } = relay.terminal()
  await signIn(token)
  const p = await newDevicePairing(relay.url, token, {
    kind: 'machine',
    name: 'box',
    system: 'linux',
  })
  expect(await app.approve(p.code)).toBe('done')
  const me = await p.done
  await keys().save({
    id: me.id,
    name: 'box',
    system: 'linux',
    keyPair: me.keyPair,
    accountKey: me.accountKey,
    generation: me.generation,
  })
  const waiting = await app.beginPairing()
  const t = machine('approve')
  await t.waitFor('Code: ')
  t.type(`${waiting.code.slice(0, 3)} ${waiting.code.slice(3)}\r`)
  await t.waitFor('Paired with Phone 2.')
  expect(await t.exit()).toBe(0)
  const tablet = await waiting.done
  expect(tablet.devices.map((d) => d.id)).toContain(me.id)
})
