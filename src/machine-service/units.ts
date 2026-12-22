import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { type Runner, spawnRunner } from '../polytrope/credentials.js'
import { machineDir } from './config.js'
import { selfCommand } from './self.js'

type Platform = 'darwin' | 'linux'

const LABEL = 'ai.polytrope.stellarator.machine'
const SERVICE = 'stellarator-machine.service'
const ENV_NAMES = ['SHELL', 'STELLARATOR_HOME', 'STELLARATOR_POLYTROPE_URL', 'STELLARATOR_KEYCHAIN']

const unitPath = (platform: Platform, userHome: string) =>
  platform === 'darwin'
    ? join(userHome, 'Library', 'LaunchAgents', `${LABEL}.plist`)
    : join(userHome, '.config', 'systemd', 'user', SERVICE)

/** The installer's link when it is there (an update replaces what it points to), else this program. */
export function stableCommand(o: { userHome: string }): string[] {
  const link = join(o.userHome, '.local', 'bin', 'stellarator')
  return existsSync(link) ? [link] : selfCommand()
}

const xml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** One systemd word: double-quoted, with the quote, the backslash and newlines escaped, and `%` doubled. */
const word = (s: string) =>
  `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/%/g, '%%')}"`
/** One word of an `Exec*=` line, which also expands `$`: doubled too. */
const execWord = (s: string) => word(s.replace(/\$/g, '$$$$'))

export function unitOf(o: {
  platform: Platform
  command: string[]
  home: string
  userHome: string
  uid: number
  env: NodeJS.ProcessEnv
}): { path: string; text: string; load: string[][]; unload: string[][] } {
  const path = unitPath(o.platform, o.userHome)
  const vars = ENV_NAMES.flatMap((k): [string, string][] => {
    const v = o.env[k]
    return v ? [[k, v]] : []
  })
  if (o.platform === 'linux') {
    const text = [
      '[Unit]',
      'Description=Stellarator machine service',
      '',
      '[Service]',
      `ExecStart=${[...o.command, 'machine', 'start'].map(execWord).join(' ')}`,
      'Restart=on-failure',
      'RestartSec=10',
      'KillMode=process',
      ...vars.map(([k, v]) => `Environment=${word(`${k}=${v}`)}`),
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n')
    return {
      path,
      text,
      load: [
        ['systemctl', '--user', 'daemon-reload'],
        ['systemctl', '--user', 'enable', '--now', SERVICE],
      ],
      unload: [['systemctl', '--user', 'disable', '--now', SERVICE]],
    }
  }
  // installUnit makes the folder; uninstall names the unit with no home.
  const log = join(o.home, 'machine', 'service.log')
  const s = (v: string) => `<string>${xml(v)}</string>`
  const text = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  ${s(LABEL)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...[...o.command, 'machine', 'start'].map((a) => `    ${s(a)}`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>AbandonProcessGroup</key>',
    '  <true/>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  ${s(log)}`,
    '  <key>StandardErrorPath</key>',
    `  ${s(log)}`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...vars.flatMap(([k, v]) => [`    <key>${xml(k)}</key>`, `    ${s(v)}`]),
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
  const target = `gui/${o.uid}/${LABEL}`
  return {
    path,
    text,
    load: [
      ['launchctl', 'bootout', target],
      ['launchctl', 'bootstrap', `gui/${o.uid}`, path],
    ],
    unload: [['launchctl', 'bootout', target]],
  }
}

const say = (c: string[]) => c.join(' ')

/** Writes the unit, loads it, and returns the lines to say: what it wrote, what it ran, and the hint. */
export async function installUnit(o: {
  platform: Platform
  home: string
  userHome: string
  uid: number
  env: NodeJS.ProcessEnv
  run?: Runner
}): Promise<string[]> {
  const run = o.run ?? spawnRunner()
  const attempt = async (c: string[]) => {
    try {
      return (await run(c[0] as string, c.slice(1))).code
    } catch {
      return 127
    }
  }
  if (
    o.platform === 'linux' &&
    (await attempt(['systemctl', '--user', 'show-environment'])) !== 0
  ) {
    return [
      'systemd is not running for your user, so nothing was installed.',
      'Run `stellarator machine start` under the supervisor this system has.',
    ]
  }
  const unit = unitOf({ ...o, command: stableCommand(o) })
  mkdirSync(dirname(unit.path), { recursive: true })
  mkdirSync(machineDir(o.home), { recursive: true })
  writeFileSync(unit.path, unit.text, { mode: 0o644 })
  chmodSync(unit.path, 0o644)
  const lines = [`Wrote ${unit.path}`]
  for (const c of unit.load) {
    const code = await attempt(c)
    // A bootout of a unit that was not loaded is expected to fail.
    if (code !== 0 && c[1] !== 'bootout') lines.push(`Ran ${say(c)}: it failed (${code}).`)
    else lines.push(`Ran ${say(c)}`)
  }
  if (o.platform === 'darwin') {
    lines.push('It runs while you are logged in to this Mac.')
    return lines
  }
  const user = o.env.USER || o.env.LOGNAME || userInfo().username
  try {
    const r = await run('loginctl', ['show-user', user, '-p', 'Linger'])
    if (r.stdout.trim() !== 'Linger=yes') {
      lines.push(
        `To keep it running with no login session (a server): sudo loginctl enable-linger ${user}`,
      )
    }
  } catch {}
  return lines
}

export async function uninstallUnit(o: {
  platform: Platform
  userHome: string
  uid: number
  run?: Runner
}): Promise<string[]> {
  if (!unitInstalled(o)) return []
  const run = o.run ?? spawnRunner()
  const unit = unitOf({ ...o, command: [], home: '', env: {} })
  const lines: string[] = []
  for (const c of unit.unload) {
    await run(c[0] as string, c.slice(1)).catch(() => undefined)
    lines.push(`Ran ${say(c)}`)
  }
  rmSync(unit.path, { force: true })
  lines.push(`Removed ${unit.path}`)
  if (o.platform === 'linux')
    await run('systemctl', ['--user', 'daemon-reload']).catch(() => undefined)
  return lines
}

export function unitInstalled(o: { platform: Platform; userHome: string }): boolean {
  return existsSync(unitPath(o.platform, o.userHome))
}
