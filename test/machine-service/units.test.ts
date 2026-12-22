import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { selfCommand } from '../../src/machine-service/self.js'
import {
  installUnit,
  stableCommand,
  uninstallUnit,
  unitInstalled,
  unitOf,
} from '../../src/machine-service/units.js'
import type { Runner } from '../../src/polytrope/credentials.js'

const T = mkdtempSync(join(tmpdir(), 'stellarator-units-'))
afterAll(() => rmSync(T, { recursive: true, force: true }))
let n = 0
const fresh = () => {
  const d = join(T, `h${n++}`)
  mkdirSync(d, { recursive: true })
  return d
}

const recorder = (
  answer: (cmd: string, args: string[]) => { code: number; stdout: string } = () => ({
    code: 0,
    stdout: '',
  }),
) => {
  const calls: string[][] = []
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, ...args])
    return answer(cmd, args)
  }
  return { calls, run }
}

const odd = '/Users/a b&c%d'
const env = {
  SHELL: '/bin/zsh',
  STELLARATOR_HOME: `${odd}/.stellarator`,
  STELLARATOR_POLYTROPE_URL: 'https://x.test/?a=1&b=2',
  STELLARATOR_KEYCHAIN: 'off',
  OTHER: 'no',
}

describe('units', () => {
  it('the launchd unit, byte for byte', () => {
    const u = unitOf({
      platform: 'darwin',
      command: ['/opt/a b/stellarator'],
      home: `${odd}/.stellarator`,
      userHome: odd,
      uid: 501,
      env,
    })
    expect(u.path).toBe(`${odd}/Library/LaunchAgents/ai.polytrope.stellarator.machine.plist`)
    expect(u.load).toEqual([
      ['launchctl', 'bootout', 'gui/501/ai.polytrope.stellarator.machine'],
      ['launchctl', 'bootstrap', 'gui/501', u.path],
    ])
    expect(u.unload).toEqual([['launchctl', 'bootout', 'gui/501/ai.polytrope.stellarator.machine']])
    expect(u.text).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ai.polytrope.stellarator.machine</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/a b/stellarator</string>
    <string>machine</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>/Users/a b&amp;c%d/.stellarator/machine/service.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/a b&amp;c%d/.stellarator/machine/service.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SHELL</key>
    <string>/bin/zsh</string>
    <key>STELLARATOR_HOME</key>
    <string>/Users/a b&amp;c%d/.stellarator</string>
    <key>STELLARATOR_POLYTROPE_URL</key>
    <string>https://x.test/?a=1&amp;b=2</string>
    <key>STELLARATOR_KEYCHAIN</key>
    <string>off</string>
  </dict>
</dict>
</plist>
`)
  })

  it('the systemd unit, byte for byte', () => {
    const u = unitOf({
      platform: 'linux',
      command: ['/opt/a b/node', '/opt/s"x/cli.js'],
      home: `${odd}/.stellarator`,
      userHome: odd,
      uid: 1000,
      env,
    })
    expect(u.path).toBe(`${odd}/.config/systemd/user/stellarator-machine.service`)
    expect(u.load).toEqual([
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', 'stellarator-machine.service'],
    ])
    expect(u.unload).toEqual([
      ['systemctl', '--user', 'disable', '--now', 'stellarator-machine.service'],
    ])
    expect(u.text).toBe(`[Unit]
Description=Stellarator machine service

[Service]
ExecStart="/opt/a b/node" "/opt/s\\"x/cli.js" "machine" "start"
Restart=on-failure
RestartSec=10
KillMode=process
Environment="SHELL=/bin/zsh"
Environment="STELLARATOR_HOME=/Users/a b&c%%d/.stellarator"
Environment="STELLARATOR_POLYTROPE_URL=https://x.test/?a=1&b=2"
Environment="STELLARATOR_KEYCHAIN=off"

[Install]
WantedBy=default.target
`)
  })

  it('systemd: $ is doubled in ExecStart, which expands it, and kept as it is in Environment=, which does not', () => {
    const u = unitOf({
      platform: 'linux',
      command: ['/opt/$x/stellarator'],
      home: '/h/$y%z',
      userHome: '/h',
      uid: 1000,
      env: { STELLARATOR_HOME: '/h/$y%z' },
    })
    const lines = u.text.split('\n')
    expect(lines).toContain('ExecStart="/opt/$$x/stellarator" "machine" "start"')
    expect(lines).toContain('Environment="STELLARATOR_HOME=/h/$y%%z"')
  })

  it('install writes the file and runs the load commands in order; twice is the same', async () => {
    const userHome = fresh()
    const home = join(userHome, '.stellarator')
    const { calls, run } = recorder((cmd) => ({
      code: 0,
      stdout: cmd === 'loginctl' ? 'Linger=yes\n' : '',
    }))
    const o = { platform: 'linux' as const, home, userHome, uid: 1000, env: { USER: 'ann' }, run }
    const lines = await installUnit(o)
    const path = join(userHome, '.config/systemd/user/stellarator-machine.service')
    const first = readFileSync(path, 'utf8')
    expect(statSync(path).mode & 0o777).toBe(0o644)
    expect(first).not.toMatch(/token|secret/i)
    expect(calls.filter((c) => c[0] === 'systemctl').slice(-2)).toEqual([
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', 'stellarator-machine.service'],
    ])
    expect(lines.join('\n')).toContain(path)
    await installUnit(o)
    expect(readFileSync(path, 'utf8')).toBe(first)
    expect(calls.filter((c) => c[2] === 'daemon-reload')).toHaveLength(2)
    expect(unitInstalled({ platform: 'linux', userHome })).toBe(true)
  })

  it('macOS install bootstraps and says it runs while you are logged in', async () => {
    const userHome = fresh()
    const { calls, run } = recorder((_c, args) => ({
      code: args[0] === 'bootout' ? 3 : 0,
      stdout: '',
    }))
    const lines = await installUnit({
      platform: 'darwin',
      home: join(userHome, '.s'),
      userHome,
      uid: 501,
      env: {},
      run,
    })
    expect(calls.map((c) => c[1])).toEqual(['bootout', 'bootstrap'])
    expect(lines).toContain('It runs while you are logged in to this Mac.')
    expect(
      existsSync(join(userHome, 'Library/LaunchAgents/ai.polytrope.stellarator.machine.plist')),
    ).toBe(true)
    expect(existsSync(join(userHome, '.s', 'machine'))).toBe(true)
  })

  it('uninstall unloads and removes the file, and is quiet when there is none', async () => {
    const userHome = fresh()
    const { calls, run } = recorder()
    expect(await uninstallUnit({ platform: 'linux', userHome, uid: 1, run })).toEqual([])
    expect(calls).toEqual([])
    await installUnit({
      platform: 'linux',
      home: join(userHome, 's'),
      userHome,
      uid: 1,
      env: {},
      run,
    })
    calls.length = 0
    const lines = await uninstallUnit({ platform: 'linux', userHome, uid: 1, run })
    expect(calls[0]).toEqual([
      'systemctl',
      '--user',
      'disable',
      '--now',
      'stellarator-machine.service',
    ])
    expect(unitInstalled({ platform: 'linux', userHome })).toBe(false)
    expect(lines.length).toBeGreaterThan(0)
  })

  it('macOS uninstall boots the agent out and removes its file', async () => {
    const userHome = fresh()
    const { calls, run } = recorder()
    await installUnit({
      platform: 'darwin',
      home: join(userHome, '.s'),
      userHome,
      uid: 501,
      env: {},
      run,
    })
    calls.length = 0
    const lines = await uninstallUnit({ platform: 'darwin', userHome, uid: 501, run })
    expect(calls).toEqual([['launchctl', 'bootout', 'gui/501/ai.polytrope.stellarator.machine']])
    expect(unitInstalled({ platform: 'darwin', userHome })).toBe(false)
    expect(lines.at(-1)).toContain('Removed ')
  })

  it('says how to run with no login session when lingering is off, and nothing when it is on', async () => {
    const hint =
      'To keep it running with no login session (a server): sudo loginctl enable-linger ann'
    for (const [linger, says] of [
      ['Linger=no\n', true],
      ['Linger=yes\n', false],
    ] as const) {
      const userHome = fresh()
      const { calls, run } = recorder((cmd) => ({
        code: 0,
        stdout: cmd === 'loginctl' ? linger : '',
      }))
      const lines = await installUnit({
        platform: 'linux',
        home: join(userHome, 's'),
        userHome,
        uid: 1,
        env: { USER: 'ann' },
        run,
      })
      expect(calls).toContainEqual(['loginctl', 'show-user', 'ann', '-p', 'Linger'])
      expect(lines.includes(hint)).toBe(says)
    }
  })

  it('with no user systemd it writes nothing and says what to do', async () => {
    const userHome = fresh()
    const { calls, run } = recorder((cmd) => ({ code: cmd === 'systemctl' ? 1 : 0, stdout: '' }))
    const lines = await installUnit({
      platform: 'linux',
      home: join(userHome, 's'),
      userHome,
      uid: 1,
      env: { USER: 'ann' },
      run,
    })
    expect(unitInstalled({ platform: 'linux', userHome })).toBe(false)
    expect(calls.every((c) => c[0] === 'systemctl')).toBe(true)
    expect(lines.join('\n')).toContain('stellarator machine start')
  })

  it("prefers the installer's link, so an update keeps the unit working", () => {
    const userHome = fresh()
    expect(stableCommand({ userHome })).toEqual(selfCommand())
    mkdirSync(join(userHome, '.local/bin'), { recursive: true })
    writeFileSync(join(userHome, 'real'), '')
    symlinkSync(join(userHome, 'real'), join(userHome, '.local/bin/stellarator'))
    expect(stableCommand({ userHome })).toEqual([join(userHome, '.local/bin/stellarator')])
  })
})
