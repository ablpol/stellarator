// What the service needs to start sessions: the person's own shell environment (PATH, provider keys), read once,
// and a session process started the way `stellarator machine session` expects. Nothing a session says or holds
// is read here; the log lines hold events and numbers only.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readConfig, savedAddress } from '../config.js'
import { polytropeServer } from '../polytrope/api.js'
import { credentialStore } from '../polytrope/credentials.js'
import { envRoutes, ROUTES, storeId } from '../providers/routes.js'
import { selfCommand } from './self.js'
import type { ServedStart } from './served.js'
import type { Starter } from './service.js'
import type { Log } from './trust.js'

/** How long the person's shell has to print its environment. */
export const SHELL_WAIT_MS = 10_000
const OUTPUT_MAX_CHARS = 1024 * 1024
const ACCESS_REREAD_MS = 60_000
const STDERR_KEEP_BYTES = 4096
const FAILED_LINE_MAX = 200

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`

/** The text between the first two `marker`s of `out`, parsed as an environment; null when it is not one. */
function between(out: string, marker: string): NodeJS.ProcessEnv | null {
  const from = out.indexOf(marker)
  const to = from < 0 ? -1 : out.indexOf(marker, from + marker.length)
  if (to < 0) return null
  try {
    const parsed: unknown = JSON.parse(out.slice(from + marker.length, to))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const env: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') env[k] = v
    return env
  } catch {
    return null
  }
}

/**
 * The environment the person's login shell gives a terminal, which a service started by the system does not
 * have. The shell runs once (`$SHELL -l -i -c`, no stdin, its own process group) and runs this program's
 * `machine env <marker>`; only the text between the two markers is read. Any failure is the service's own.
 */
export function shellEnv(o: {
  env: NodeJS.ProcessEnv
  self?: string[]
  waitMs?: number
}): Promise<{ env: NodeJS.ProcessEnv; from: 'read' | 'own' }> {
  const own = { env: o.env, from: 'own' as const }
  const shell = o.env.SHELL
  if (!shell) return Promise.resolve(own)
  const marker = `stellarator-env-${randomBytes(12).toString('hex')}`
  const command = [...(o.self ?? selfCommand()), 'machine', 'env', marker].map(quote).join(' ')
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const child = spawn(shell, ['-l', '-i', '-c', command], {
      env: o.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
    })
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }
    const finish = (value: NodeJS.ProcessEnv | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value ? { env: value, from: 'read' } : own)
    }
    const timer = setTimeout(() => {
      killGroup()
      finish(null)
    }, o.waitMs ?? SHELL_WAIT_MS)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      out += chunk
      if (out.length > OUTPUT_MAX_CHARS) {
        killGroup()
        finish(null)
        return
      }
      // Both markers are in: the read is whole, whatever a stray background job keeps open.
      const env = between(out, marker)
      if (env) finish(env)
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code === 0 ? between(out, marker) : null))
  })
}

/** The first line of `text`, 200 characters at most; empty when there is none. */
const firstLine = (text: string) =>
  (text.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, FAILED_LINE_MAX)

/**
 * The service's starter. Model access is `key` when the shell's environment holds a provider key or one is
 * saved, else `polytrope` when a sign-in is stored for the server, else `none`; what is stored is read at most
 * once a minute, and never held longer than that answer.
 */
export function starter(o: {
  home: string
  shell: { env: NodeJS.ProcessEnv; from: 'read' | 'own' }
  own: NodeJS.ProcessEnv
  self?: string[]
  log: Log
}): Starter {
  const store = credentialStore({ env: o.own, home: o.home })
  let saved: 'key' | 'polytrope' | 'none' = 'none'
  let readAt = 0
  let reading = false
  const reread = async () => {
    reading = true
    try {
      const address = savedAddress(readConfig(o.home))
      const held = await Promise.all(
        ROUTES.filter((r) => r.kind === 'key').map((r) =>
          store.readRoute(storeId(r, address)).catch(() => null),
        ),
      )
      if (held.some((v) => typeof v === 'string' && v !== 'unreadable' && v)) saved = 'key'
      else {
        const credential = await store.read(polytropeServer(o.own)).catch(() => null)
        saved = credential && credential !== 'unreadable' ? 'polytrope' : 'none'
      }
    } catch {
      saved = 'none'
    } finally {
      readAt = Date.now()
      reading = false
    }
  }
  void reread()
  return {
    modelAccess() {
      if (envRoutes(o.shell.env).length > 0) return 'key'
      if (!reading && Date.now() - readAt >= ACCESS_REREAD_MS) void reread()
      return saved
    },
    shell: () => o.shell.from,
    start(start: ServedStart) {
      const env: NodeJS.ProcessEnv = { ...o.shell.env }
      delete env.STELLARATOR_SESSION
      // The session dials the service's own socket, so it takes the service's home, whatever the shell exports.
      env.STELLARATOR_HOME = o.home
      for (const name of ['STELLARATOR_POLYTROPE_URL', 'STELLARATOR_KEYCHAIN']) {
        if (o.own[name] === undefined) delete env[name]
        else env[name] = o.own[name]
      }
      // The shell's idea of where it is is the service's folder, not the session's.
      delete env.OLDPWD
      env.PWD = start.cwd
      const [program, ...args] = o.self ?? selfCommand()
      const failed = new Promise<string>((resolve) => {
        let stderr = ''
        const child = spawn(program as string, [...args, 'machine', 'session'], {
          cwd: start.cwd,
          env,
          stdio: ['pipe', 'ignore', 'pipe'],
          detached: true,
        })
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (chunk: string) => {
          if (stderr.length < STDERR_KEEP_BYTES) stderr += chunk
        })
        child.stdin.on('error', () => {})
        child.stdin.end(`${JSON.stringify(start)}\n`)
        child.on('error', () => resolve('The program could not be started.'))
        child.on('close', (code, signal) => {
          o.log('session.ended', { code: code ?? -1 })
          resolve(firstLine(stderr) || `exit ${code ?? signal}`)
        })
        child.unref()
      })
      return { failed }
    },
  }
}
