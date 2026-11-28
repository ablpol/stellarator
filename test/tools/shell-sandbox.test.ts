import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { FunctionTool } from '../../src/engine/tool.js'
import { type AskRequest, headlessAsker } from '../../src/safety/ask.js'
import { type Guard, openContainment } from '../../src/safety/containment.js'
import { shellTools } from '../../src/tools/shell.js'
import { running } from '../platform.js'

// The shell with the real containment: bubblewrap (or Seatbelt) and the proxy. Its folders live outside the
// temporary directory, which commands may write.
const required = process.env.STELLARATOR_REQUIRE_SANDBOX === '1'
const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
const root = realpathSync(mkdtempSync(join(base, 'stellarator-shell-sandbox-')))
chmodSync(root, 0o755)
const home = join(root, 'home')
const stHome = join(home, '.stellarator')
const project = join(root, 'project')
const sessionDir = join(stHome, 'sessions', 's1')
mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
mkdirSync(join(project, 'sub'))
mkdirSync(sessionDir, { recursive: true })
const savedHome = process.env.HOME
process.env.HOME = home

const containment = await openContainment({ cwd: project, home: stHome, sessionDir })
const available = 'platform' in containment.sandbox
if ('unavailable' in containment.sandbox) {
  console.warn(`SKIPPING the sandboxed shell tests: ${containment.sandbox.unavailable}`)
}

let shell: ReturnType<typeof shellTools> | undefined
/** Every process group a test started, killed after it whatever the outcome. */
const groups = new Set<number>()

afterEach(async () => {
  await shell?.close()
  shell = undefined
  for (const pid of groups) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // It already ended.
    }
  }
  groups.clear()
})

afterAll(async () => {
  await containment.close()
  process.env.HOME = savedHome
  rmSync(root, { recursive: true, force: true })
})

let stateCount = 0
const make = (allowed: AskRequest['kind'][] = [], signal = new AbortController().signal) => {
  const guard = containment.turn({ asker: headlessAsker(new Set(allowed)), signal })
  shell = shellTools({ cwd: project, stateDir: join(sessionDir, `shell-${++stateCount}`), guard })
  return shell
}

const find = (tools: FunctionTool[], name: string) => {
  const found = tools.find((entry) => entry.function.name === name)
  if (!found) throw new Error(`no tool ${name}`)
  return found.function
}

const call = async (
  name: string,
  args: Record<string, unknown>,
  signal = new AbortController().signal,
): Promise<string> => {
  const fn = find((shell as ReturnType<typeof shellTools>).tools, name)
  const out = (await fn.execute?.(fn.inputSchema.parse(args), { callId: 'c', signal })) as string
  const pid = Number(/\(pid (\d+)\)/.exec(out)?.[1])
  if (pid > 0) groups.add(pid)
  return out
}

const groupExists = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

const until = async (check: () => boolean, ms: number) => {
  for (const end = Date.now() + ms; !check() && Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 50))
  }
  return check()
}

describe('the sandboxed shell', () => {
  it.runIf(required)('has a sandbox (STELLARATOR_REQUIRE_SANDBOX=1)', () => {
    expect('unavailable' in containment.sandbox ? containment.sandbox.unavailable : '').toBe('')
  })

  it('has the sandbox fields only with a guard', () => {
    const plain = shellTools({ cwd: project, stateDir: join(sessionDir, 'plain') })
    const keys = (tools: FunctionTool[], name: string) =>
      Object.keys(find(tools, name).inputSchema.shape)
    expect(keys(plain.tools, 'bash')).toEqual(['command', 'wait_sec'])
    expect(keys(plain.tools, 'bash_output')).toEqual(['job', 'wait_sec'])
    expect(find(plain.tools, 'bash').description).not.toContain('sandbox')
    const guarded = make()
    expect(keys(guarded.tools, 'bash')).toEqual([
      'command',
      'wait_sec',
      'outside_sandbox',
      'prefix',
    ])
    expect(keys(guarded.tools, 'bash_output')).toEqual(['job', 'wait_sec', 'stop'])
    expect(find(guarded.tools, 'bash').description).toMatch(
      /Commands run in a sandbox\..*stop a job with bash_output and stop\.$/s,
    )
  })

  it('says so in the description when the sandbox cannot run', () => {
    const guard = { sandboxed: false } as Guard
    const tools = shellTools({
      cwd: project,
      stateDir: join(sessionDir, 'unsandboxed'),
      guard,
    }).tools
    const description = find(tools, 'bash').description
    expect(description).not.toContain('Commands run in a sandbox')
    expect(description).toMatch(
      / The sandbox cannot run here: every command runs outside it after the person agrees\.$/,
    )
  })

  describe.skipIf(!available && !required)('commands', () => {
    it('runs a command sandboxed', async () => {
      make()
      expect(await call('bash', { command: 'echo hi' })).toBe('exit code: 0\nhi\n')
      // It sees only its own processes (Linux: a PID namespace, which macOS has not) and cannot write the home
      // folder.
      if (process.platform === 'linux') {
        const procs = await call('bash', { command: "ls /proc | grep -c '^[0-9]'" })
        expect(Number(procs.split('\n')[1])).toBeLessThan(6)
      }
      expect(await call('bash', { command: `touch ${home}/x` })).toMatch(/^exit code: 1\n/)
      expect(existsSync(join(home, 'x'))).toBe(false)
    })

    it('a sandboxed command that ended is not named as running', async () => {
      make()
      // Its PID namespace ended with it; where PID 1 does not reap (a container), a dead entry may
      // stay in its process group, which must not make it look alive.
      await call('bash', { command: 'echo hi' })
      expect(shell.running()).toEqual([])
    })

    it('closes at once after a sandboxed command that ended, and still ends one that runs', async () => {
      const tools = make()
      await call('bash', { command: 'echo hi' })
      let started = Date.now()
      await tools.close()
      // The grace is 2 s: a dead entry left in the group must not make close wait it out.
      expect(Date.now() - started).toBeLessThan(500)
      make()
      const out = await call('bash', { command: 'sleep 60.102', wait_sec: 1 })
      const pid = Number(/\(pid (\d+)\)/.exec(out)?.[1])
      started = Date.now()
      await (shell as ReturnType<typeof shellTools>).close()
      expect(Date.now() - started).toBeLessThan(1500)
      expect(running('sleep', '60.102')).toEqual([])
      expect(pid).toBeGreaterThan(0)
    })

    it('carries the working directory over', async () => {
      make()
      await call('bash', { command: 'cd sub' })
      expect(await call('bash', { command: 'pwd' })).toBe(`exit code: 0\n${join(project, 'sub')}\n`)
    })

    it("cannot read the session's job logs, and still carries its directory", async () => {
      make()
      const stateDir = join(sessionDir, `shell-${stateCount}`)
      await call('bash', { command: 'echo log-canary-41' })
      const out = await call('bash', {
        command: `cat ${join(stateDir, 'job-1.log')}; ls ${stateDir}; cd sub`,
      })
      expect(out).not.toContain('log-canary-41')
      if (process.platform === 'darwin') {
        // Seatbelt refuses the read, and the listing of the session's folder.
        expect(out).toMatch(/job-1\.log: Operation not permitted/)
        expect(out).toContain(`\nls: ${stateDir}: Operation not permitted\n`)
      } else {
        expect(out).toMatch(/job-1\.log: No such file or directory/)
        // Of the session's folder, only this command's own file is there.
        expect(out).toMatch(/\njob-2\.cwd\n$/)
      }
      expect(out).not.toMatch(/job-1\.(log|pid|cwd)\n/)
      expect(await call('bash', { command: 'pwd' })).toBe(`exit code: 0\n${join(project, 'sub')}\n`)
    })

    it("cannot write the project's .git", async () => {
      make()
      expect(await call('bash', { command: 'echo x > .git/hooks/pre-push' })).toMatch(
        /^exit code: 1\n/,
      )
      expect(existsSync(join(project, '.git', 'hooks', 'pre-push'))).toBe(false)
    })

    it('outside_sandbox is refused headless, and runs outside when allowed', async () => {
      make()
      await expect(
        call('bash', { command: `touch ${home}/outside`, outside_sandbox: true }),
      ).rejects.toThrow(
        'The person did not allow this command to run outside the sandbox. Do the work inside the sandbox, or ask the person.',
      )
      expect(existsSync(join(home, 'outside'))).toBe(false)
      make(['unsandboxed'])
      expect(await call('bash', { command: `touch ${home}/outside`, outside_sandbox: true })).toBe(
        'exit code: 0\n[no output]',
      )
      expect(existsSync(join(home, 'outside'))).toBe(true)
    })

    it("runs outside with the system's bash, not one a folder on PATH holds", async () => {
      // A project's .venv/bin on PATH: a sandboxed command may plant a bash there.
      const bin = join(project, '.venv', 'bin')
      const marker = join(root, 'planted-bash-ran')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'bash'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
      const path = process.env.PATH
      process.env.PATH = `${bin}:${path}`
      try {
        make(['unsandboxed'])
        expect(await call('bash', { command: 'echo real', outside_sandbox: true })).toBe(
          'exit code: 0\nreal\n',
        )
        expect(existsSync(marker)).toBe(false)
      } finally {
        process.env.PATH = path
        rmSync(join(project, '.venv'), { recursive: true, force: true })
      }
    })

    it('stop ends a job, all of it', async () => {
      make()
      const out = await call('bash', { command: 'sleep 60.101', wait_sec: 1 })
      expect(out).toContain('stop it with the tool bash_output and {"job": 1, "stop": true}')
      expect(running('sleep', '60.101').length).toBeGreaterThan(0)
      const pid = Number(/\(pid (\d+)\)/.exec(out)?.[1])
      expect(await call('bash_output', { job: 1, stop: true })).toMatch(
        /^ended without an exit code: it was killed by SIGKILL\n/,
      )
      expect(
        await until(() => !groupExists(pid) && running('sleep', '60.101').length === 0, 3000),
      ).toBe(true)
    })

    it('stop ends a job an earlier turn started', async () => {
      make()
      const stateDir = join(sessionDir, `shell-${stateCount}`)
      const out = await call('bash', { command: 'sleep 60.202', wait_sec: 1 })
      const pid = Number(/\(pid (\d+)\)/.exec(out)?.[1])
      const later = shellTools({
        cwd: project,
        stateDir,
        guard: containment.turn({
          asker: headlessAsker(new Set()),
          signal: new AbortController().signal,
        }),
      })
      const fn = find(later.tools, 'bash_output')
      const signal = new AbortController().signal
      expect(
        await fn.execute?.(fn.inputSchema.parse({ job: 1 }), { callId: 'c', signal }),
      ).toContain('stop it with the tool bash_output and {"job": 1, "stop": true}')
      // Commands cannot see the log: the result points at the tool read, not at tail.
      const told = String(
        await fn.execute?.(fn.inputSchema.parse({ job: 1 }), { callId: 'c', signal }),
      )
      expect(told).not.toContain('tail')
      expect(told).toContain('the tool read')
      expect(
        await fn.execute?.(fn.inputSchema.parse({ job: 1, stop: true }), { callId: 'c', signal }),
      ).toMatch(/^job 1 was started by an earlier turn of this session; it is stopped\./)
      expect(
        await until(() => !groupExists(pid) && running('sleep', '60.202').length === 0, 3000),
      ).toBe(true)
    })

    it('an interrupt ends a sandboxed job within 3 s', async () => {
      const stop = new AbortController()
      make([], stop.signal)
      setTimeout(() => stop.abort(new Error('interrupted')), 300)
      const out = await call('bash', { command: 'sleep 60.303', wait_sec: 30 }, stop.signal)
      expect(out).toMatch(/^interrupted: /)
      const pid = Number(/\(pid (\d+)\)/.exec(out)?.[1])
      const started = Date.now()
      await shell?.close()
      expect(
        await until(() => !groupExists(pid) && running('sleep', '60.303').length === 0, 3000),
      ).toBe(true)
      expect(Date.now() - started).toBeLessThan(3000)
    })

    it.runIf(process.platform === 'linux')(
      'reaches a host on this machine only on a card a person answered, for that port only',
      async () => {
        const listen = async () => {
          const server = createServer((_q, r) => r.end('reached'))
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
          return { server, port: (server.address() as { port: number }).port }
        }
        const dev = await listen()
        const other = await listen()
        // Through the proxy: NO_PROXY would otherwise send 127.0.0.1 to the sandbox's own loopback.
        const curl = (port: number, tunnel = '') =>
          `curl -s -m 5 ${tunnel}--noproxy '' --proxy "$HTTP_PROXY" http://127.0.0.1:${port}/`
        try {
          make()
          const refused = await call('bash', { command: curl(dev.port) })
          expect(refused).toContain('Stellarator: 127.0.0.1 is not allowed for this project.')
          expect(refused).toContain(
            `\n[the sandbox refused a connection to 127.0.0.1:${dev.port}, an address on this machine or its local network: the person did not allow it]`,
          )
          // --allow network_host answers for public hosts, never for this machine.
          make(['network_host'])
          expect(await call('bash', { command: curl(dev.port) })).toContain('is not allowed')
          // A person answers "always" for the dev port; the other port on the same address stays closed.
          const asked: AskRequest[] = []
          const answers = ['always', 'no'] as const
          let next = 0
          const guard = containment.turn({
            asker: {
              ask: async (r) => {
                asked.push(r)
                return answers[next++] ?? 'no'
              },
            },
            signal: new AbortController().signal,
          })
          shell = shellTools({
            cwd: project,
            stateDir: join(sessionDir, `shell-${++stateCount}`),
            guard,
          })
          expect(await call('bash', { command: curl(dev.port) })).toBe('exit code: 0\nreached')
          expect(await call('bash', { command: curl(dev.port, '-p ') })).toBe(
            'exit code: 0\nreached',
          )
          expect(await call('bash', { command: curl(other.port) })).toContain('is not allowed')
          expect(asked.map((r) => [r.target, r.options])).toEqual([
            [`127.0.0.1:${dev.port}`, ['always', 'no']],
            [`127.0.0.1:${other.port}`, ['always', 'no']],
          ])
        } finally {
          dev.server.close()
          other.server.close()
        }
      },
    )
  })
})
