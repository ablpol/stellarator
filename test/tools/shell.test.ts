import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { FunctionTool } from '../../src/engine/tool.js'
import type { Guard } from '../../src/safety/containment.js'
import type { ToolEnv } from '../../src/tools/env.js'
import { shellTools } from '../../src/tools/shell.js'

// Real processes on a temporary directory, with short bounded waits.

let home: string
let shell: ReturnType<typeof shellTools>

const make = (env: Partial<ToolEnv> = {}) => {
  shell = shellTools({ cwd: home, stateDir: join(home, '.state'), ...env })
  return shell
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-shell-')))
  make()
})

afterEach(async () => {
  await shell.close()
  rmSync(home, { recursive: true, force: true })
})

const find = (name: string): FunctionTool['function'] => {
  const found = shell.tools.find((entry) => entry.function.name === name)
  if (!found) throw new Error(`no tool ${name}`)
  return found.function
}

const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
  const fn = find(name)
  const input = fn.inputSchema.parse(args)
  return (await fn.execute?.(input, {
    callId: 'c',
    signal: new AbortController().signal,
  })) as string
}

const pidOf = (out: string) => Number(/\(pid (\d+)\)/.exec(out)?.[1])

/** The processes of a group that still run (a zombie has ended). */
const groupAlive = (pgid: number) =>
  execFileSync('ps', ['-eo', 'pgid=,stat='], { encoding: 'utf8' })
    .split('\n')
    .map((row) => row.trim().split(/\s+/))
    .filter(([group, stat]) => group === String(pgid) && !stat?.startsWith('Z'))

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('a quick command gives its exit code and its output', async () => {
  expect(await call('bash', { command: 'echo hi' })).toBe('exit code: 0\nhi\n')
  expect(await call('bash', { command: 'echo oops >&2; exit 3' })).toBe('exit code: 3\noops\n')
  expect(await call('bash', { command: 'true' })).toBe('exit code: 0\n[no output]')
})

test('the working directory carries over, variables do not', async () => {
  mkdirSync(join(home, 'sub'))
  await call('bash', { command: 'cd sub' })
  expect(await call('bash', { command: 'pwd' })).toBe(`exit code: 0\n${join(home, 'sub')}\n`)
  expect(shell.cwd()).toBe(join(home, 'sub'))
  await call('bash', { command: 'X=1' })
  expect(await call('bash', { command: 'echo $X' })).toBe('exit code: 0\n\n')
})

test('a carried directory that is gone falls back to the start, and says so', async () => {
  mkdirSync(join(home, 'sub'))
  await call('bash', { command: 'cd sub' })
  rmSync(join(home, 'sub'), { recursive: true })
  const out = await call('bash', { command: 'pwd' })
  expect(out).toContain(`${join(home, 'sub')} is gone`)
  expect(out).toContain(`\n${home}\n`)
  expect(shell.cwd()).toBe(home)
})

test('a command that outlives its wait goes on as a job, and bash_output returns the rest', async () => {
  const started = Date.now()
  const out = await call('bash', { command: 'echo one; sleep 5; echo two', wait_sec: 1 })
  expect(Date.now() - started).toBeLessThan(2000)
  expect(out).toMatch(/^still running as job 1 \(pid \d+\) after 1 s/)
  expect(out).toContain('call the tool bash_output with {"job": 1}')
  expect(out).toContain(`kill -- -${pidOf(out)}`)
  expect(out).toContain('\none\n')
  expect(await call('bash', { command: 'echo other' })).toMatch(
    /^exit code: 0\nother\n\n\[job 1 still running after \d s: echo one; sleep 5; echo two\]$/,
  )
  expect(await call('bash_output', { job: 1, wait_sec: 10 })).toBe('exit code: 0\ntwo\n')
  expect(await call('bash_output', { job: 1 })).toBe('exit code: 0\n[no output]')
  await expect(call('bash_output', { job: 9 })).rejects.toThrow('(1, 2)')
}, 15_000)

test('a server started with & and no redirection does not hold the call, and lives on', async () => {
  const mark = join(home, 'served')
  const started = Date.now()
  const out = await call('bash', { command: `(sleep 1; touch ${mark}) &\necho started` })
  expect(out).toBe('exit code: 0\nstarted\n')
  expect(Date.now() - started).toBeLessThan(1000)
  await pause(1500)
  expect(existsSync(mark)).toBe(true)
})

test('long output keeps its head and tail, and memory stays flat', async () => {
  const before = process.memoryUsage().rss
  const out = await call('bash', { command: 'yes | head -c 50000000' })
  const grown = process.memoryUsage().rss - before
  expect(out.length).toBeLessThan(11_000)
  expect(out).toContain('earlier bytes are only in')
  expect(out).toContain('characters cut')
  expect(grown).toBeLessThan(20 * 1024 * 1024)
})

test('bytes that are not UTF-8 do not throw', async () => {
  const out = await call('bash', { command: "printf 'a\\xff\\xfeb'" })
  expect(out).toMatch(/^exit code: 0\na.*b$/)
})

test('a command does not see the parent’s secrets', async () => {
  process.env.GITHUB_TOKEN = 'x'
  try {
    expect(await call('bash', { command: 'echo "[$GITHUB_TOKEN]"' })).toBe('exit code: 0\n[]\n')
  } finally {
    delete process.env.GITHUB_TOKEN
  }
})

test('close ends every job and what it started', async () => {
  const out = await call('bash', { command: 'sleep 600 & sleep 600', wait_sec: 1 })
  const pid = pidOf(out)
  expect(groupAlive(pid).length).toBe(3)
  await shell.close()
  expect(groupAlive(pid)).toEqual([])
})

test('a job killed from outside ends its wait without an exit code', async () => {
  const out = await call('bash', { command: 'sleep 30', wait_sec: 1 })
  process.kill(-pidOf(out), 'SIGKILL')
  const started = Date.now()
  expect(await call('bash_output', { job: 1, wait_sec: 20 })).toMatch(/^ended without an exit code/)
  expect(Date.now() - started).toBeLessThan(2000)
})

test('stopping a job the way its result says stops it with exit code 143', async () => {
  const out = await call('bash', { command: 'sleep 30', wait_sec: 1 })
  await call('bash', { command: `kill -- -${pidOf(out)}` })
  expect(await call('bash_output', { job: 1, wait_sec: 10 })).toMatch(/^exit code: 143/)
})

test('a job that ends while another call runs is named in that call’s result', async () => {
  expect(await call('bash', { command: 'sleep 1.5; exit 4', wait_sec: 1 })).toMatch(/^still/)
  await pause(1000)
  const out = await call('bash', { command: 'echo next' })
  expect(out).toContain(`[job 1 has ended with exit code 4: its output is in ${home}/.state/`)
  expect(await call('bash', { command: 'true' })).toBe('exit code: 0\n[no output]')
})

test('every result shows the time left, and a wait ends 5 seconds before the deadline', async () => {
  let clock = 1_000_000
  await shell.close()
  make({ deadlineMs: clock + 600_000, now: () => clock })
  expect(await call('bash', { command: 'true' })).toBe(
    'exit code: 0\n[no output]\n[time left: 10 min]',
  )
  clock += 593_000
  const started = Date.now()
  const out = await call('bash', { command: 'sleep 20', wait_sec: 30 })
  expect(Date.now() - started).toBeLessThan(3000)
  expect(out).toContain('after 2 s')
  expect(out).toMatch(/\[time left: 7 s\]$/)
  clock += 10_000
  expect(await call('bash', { command: 'true' })).toMatch(/\[time is up\]$/)
})

test('the loop keys: waiting on a running job is exempt, the same result again is not', async () => {
  const bash = find('bash').loopKey as (input: unknown) => unknown
  const output = find('bash_output').loopKey as (input: unknown) => unknown
  await call('bash', { command: 'sleep 3', wait_sec: 1 })
  expect(output({ job: 1 })).toBeNull()
  await call('bash_output', { job: 1, wait_sec: 10 })
  expect(output({ job: 1 })).toBe(1)
  const first = bash({ command: 'cat f' })
  await call('bash', { command: 'cat f' })
  const second = bash({ command: 'cat f' })
  await call('bash', { command: 'cat f' })
  expect(bash({ command: 'cat f' })).toEqual(second)
  expect(second).not.toEqual(first)
  await call('bash', { command: 'echo changed > f' })
  await call('bash', { command: 'cat f' })
  expect(bash({ command: 'cat f' })).not.toEqual(second)
})

test('a finished command whose output is cut names its log', async () => {
  const out = await call('bash', { command: 'yes | head -c 30000' })
  const log = /\[\.\.\. 20,001 characters cut; the whole output is in (\S+) \.\.\.\]/.exec(out)?.[1]
  expect(log).toBeDefined()
  expect(existsSync(String(log))).toBe(true)
})

test('a second shell on the same folder numbers its jobs past the first’s, never reusing a log', async () => {
  await call('bash', { command: 'echo one' })
  await call('bash', { command: 'echo two' })
  await shell.close()
  make()
  const out = await call('bash', { command: 'sleep 5', wait_sec: 1 })
  expect(out).toContain('as job 3 ')
  expect(out).toContain(join(home, '.state', 'job-3.log'))
  expect(readFileSync(join(home, '.state', 'job-1.log'), 'utf8')).toBe('one\n')
})

test('a wait the run’s abort ends says the run was interrupted and the job is ended', async () => {
  const controller = new AbortController()
  const fn = find('bash')
  setTimeout(() => controller.abort(), 300)
  const out = (await fn.execute?.(fn.inputSchema.parse({ command: 'sleep 30', wait_sec: 60 }), {
    callId: 'c',
    signal: controller.signal,
  })) as string
  expect(out).toMatch(
    /^interrupted: the run was stopped while job 1 \(pid \d+\) ran, and the job is ended\./,
  )
  expect(out).not.toContain('It goes on')
})

test('running lists the jobs still running', async () => {
  await call('bash', { command: 'echo done' })
  const out = await call('bash', { command: 'sleep 30', wait_sec: 1 })
  expect(shell.running()).toEqual([
    {
      number: 2,
      pid: pidOf(out),
      command: 'sleep 30',
      log: join(home, '.state', 'job-2.log'),
      ended: expect.any(Promise),
      started: expect.any(Number),
      sandboxed: false,
    },
  ])
  await shell.close()
  expect(shell.running()).toEqual([])
})

test('running lists a job whose command ended but whose background process lives on', async () => {
  const out = await call('bash', { command: 'sleep 30 & echo started' })
  expect(out).toContain('exit code: 0\nstarted')
  const [job] = shell.running()
  expect(job).toMatchObject({ number: 1, command: 'sleep 30 & echo started' })
  expect(groupAlive(job?.pid ?? -1).length).toBeGreaterThan(0)
  await shell.close()
  expect(shell.running()).toEqual([])
})

test('close kills the background process of a job whose command ended', async () => {
  const out = await call('bash', { command: 'sleep 30 & echo started' })
  expect(out).toContain('exit code: 0\nstarted')
  const pid = shell.running()[0]?.pid ?? -1
  expect(groupAlive(pid).length).toBeGreaterThan(0)
  await shell.close()
  expect(groupAlive(pid)).toEqual([])
})

test('bash_output on a job from an earlier turn names its log and how to check or stop it', async () => {
  const out = await call('bash', { command: 'sleep 30', wait_sec: 1 })
  const pid = pidOf(out)
  await call('bash', { command: 'echo early' })
  const first = shell
  // The next turn's shell, on the same folder: the first's job still runs.
  make()
  try {
    const running = await call('bash_output', { job: 1 })
    const log = join(home, '.state', 'job-1.log')
    expect(running).toContain('job 1 was started by an earlier turn')
    expect(running).toContain(`still runs (pid ${pid})`)
    expect(running).toContain(log)
    expect(running).toContain(`kill -0 -- -${pid}`)
    expect(running).toContain(`kill -- -${pid}`)
    expect(await call('bash_output', { job: 2 })).toContain(
      `job 2 was started by an earlier turn of this session and has ended. Its output is in ${join(home, '.state', 'job-2.log')}`,
    )
    await expect(call('bash_output', { job: 7 })).rejects.toThrow('none yet')
  } finally {
    await first.close()
  }
}, 10_000)

test("stop never signals a group an earlier job's pid now names: a reused pid, or a job that ended", async () => {
  // An unrelated process group, live, with the pid an earlier turn's job had.
  const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
  const pid = other.pid as number
  const state = join(home, '.state')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'job-1.log'), '')
  writeFileSync(join(state, 'job-1.pid'), String(pid))
  const guard = { sandboxed: false, notes: () => [] } as unknown as Guard
  try {
    make({ guard })
    // The pid file is older than the process that has the pid now: the pid was reused.
    if (process.platform === 'linux') {
      const hourAgo = new Date(Date.now() - 3_600_000)
      utimesSync(join(state, 'job-1.pid'), hourAgo, hourAgo)
      expect(await call('bash_output', { job: 1 })).toContain('has ended')
      expect(await call('bash_output', { job: 1, stop: true })).toContain('has ended')
      expect(groupAlive(pid)).not.toEqual([])
      utimesSync(join(state, 'job-1.pid'), new Date(), new Date())
    }
    // The job's own cwd file proves nothing: a sandboxed job may write it to hide from stop.
    writeFileSync(join(state, 'job-1.cwd'), `${home}\n`)
    expect(await call('bash_output', { job: 1, stop: true })).toContain('it is stopped')
    await once(other, 'exit')
  } finally {
    other.kill('SIGKILL')
  }
})

test("a job's group, once seen gone, is never signalled again (its pid may be reused)", async () => {
  const out = await call('bash', { command: 'echo done' })
  expect(out).toBe('exit code: 0\ndone\n')
  const pid = Number(readFileSync(join(home, '.state', 'job-1.pid'), 'utf8'))
  expect(shell.running()).toEqual([])
  const kill = vi.spyOn(process, 'kill')
  try {
    shell.running()
    shell.kill()
    await shell.close()
    expect(kill.mock.calls.filter(([target]) => target === -pid)).toEqual([])
  } finally {
    kill.mockRestore()
  }
})

test('the state folder is private: the folder 0700, the logs and the files beside them 0600', async () => {
  await call('bash', { command: 'echo hi' })
  const mode = (name: string) => statSync(join(home, '.state', name)).mode & 0o777
  expect(statSync(join(home, '.state')).mode & 0o777).toBe(0o700)
  for (const name of ['job-1.log', 'job-1.pid', 'cwd']) expect(mode(name)).toBe(0o600)
})

test('a background job that ends late does not move the working directory', async () => {
  mkdirSync(join(home, 'sub'))
  const out = await call('bash', { command: 'cd sub; sleep 1.5', wait_sec: 1 })
  expect(out).toMatch(/^still running as job 1/)
  await pause(1500)
  expect(await call('bash', { command: 'pwd' })).toMatch(
    new RegExp(`^exit code: 0\n${home}\n\n\\[job 1 has ended with exit code 0`),
  )
  expect(shell.cwd()).toBe(home)
}, 10_000)

test('kill ends every job at once, with no grace', async () => {
  const out = await call('bash', { command: "trap '' TERM; sleep 30", wait_sec: 1 })
  shell.kill()
  await pause(200)
  expect(groupAlive(pidOf(out))).toEqual([])
})

// The shell's own command line holds nothing of the command. With the command there, the model's
// `pkill -f <text>` matched the shell running it and ended the command itself, and `pgrep -f` counted it
// (a benchmark run lost its sampler this way, 2026-11-28).
test('a command that finds or ends processes by a pattern in its own text does not match itself', async () => {
  const found = await call('bash', {
    command: 'echo "found $(pgrep -f zzmarker9417 | wc -l | tr -d " ")"',
  })
  expect(found).toBe('exit code: 0\nfound 0\n')
  const out = await call('bash', {
    command: "sleep 300.417 & pkill -f 'sleep 300.417'; wait; echo survived",
  })
  expect(out).toMatch(/^exit code: 0\n/)
  expect(out).toContain('survived')
})

// A fifth of a benchmark run's time went to `sleep N; tail log` on work that had already ended (2026-11-30).
test('a sleep that opens a command ends when what an earlier command left running has finished, and the rest runs', async () => {
  await call('bash', { command: '(sleep 1; echo built > out.txt) > /dev/null 2>&1 & echo started' })
  const from = Date.now()
  const out = await call('bash', { command: 'sleep 20; cat out.txt', wait_sec: 25 })
  expect(Date.now() - from).toBeLessThan(10_000)
  expect(out).toContain('exit code: 0\nbuilt')
  expect(out).toMatch(/\[job 1 has nothing running any more: the sleep ended after \d+ s of 20\]/)
}, 30_000)

test('an interrupt during a held sleep stops the whole command: what follows the sleep is not run', async () => {
  await call('bash', { command: 'sleep 30 > /dev/null 2>&1 & echo started' })
  const controller = new AbortController()
  const fn = find('bash')
  setTimeout(() => controller.abort(), 1_200)
  const out = (await fn.execute?.(
    fn.inputSchema.parse({ command: 'sleep 20; touch ran.txt', wait_sec: 25 }),
    { callId: 'c', signal: controller.signal },
  )) as string
  expect(out).toMatch(/^interrupted: /)
  // Not started as a job either, where the rest would run once the shell's own sleep ended.
  expect(shell.running().map((job) => job.number)).toEqual([1])
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(existsSync(join(home, 'ran.txt'))).toBe(false)
}, 30_000)

test('a sleep runs whole when nothing was left running, and when what was left goes on', async () => {
  let from = Date.now()
  let out = await call('bash', { command: 'sleep 2; echo alone' })
  expect(Date.now() - from).toBeGreaterThanOrEqual(1_900)
  expect(out).toContain('exit code: 0\nalone')
  expect(out).not.toContain('the sleep ended')
  await call('bash', { command: 'sleep 30 > /dev/null 2>&1 & echo started' })
  from = Date.now()
  out = await call('bash', { command: 'sleep 2 && echo late' })
  expect(Date.now() - from).toBeGreaterThanOrEqual(1_900)
  expect(out).toContain('exit code: 0\nlate')
  expect(out).not.toContain('the sleep ended')
}, 30_000)

test('a sleep longer than the call waits, one in the background and one with more to it are left as they are', async () => {
  await call('bash', { command: '(sleep 1) > /dev/null 2>&1 & echo started' })
  // Longer than the wait: it goes on as a job, as any command does.
  expect(await call('bash', { command: 'sleep 20; echo never', wait_sec: 1 })).toContain(
    'still running as job 2',
  )
  await call('bash', { command: '(sleep 1) > /dev/null 2>&1 & echo started' })
  const from = Date.now()
  expect(await call('bash', { command: 'sleep 20 & echo now' })).toContain('exit code: 0\nnow')
  expect(await call('bash', { command: 'sleep 0.1 || echo no; echo yes' })).toContain('yes')
  expect(Date.now() - from).toBeLessThan(5_000)
}, 30_000)
