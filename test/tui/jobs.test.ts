import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { openContainment } from '../../src/safety/containment.js'
import { openSession } from '../../src/session/session.js'
import { groupLives } from '../../src/tools/shell.js'
import { createStore, type State, type Store } from '../../src/tui/store.js'
import { call, home, reply, scripted, stores, waitFor, withTempFolders, work } from './helpers.js'

// /jobs: the jobs turns left running, listed with their age, read (the last lines, masked) and
// stopped (asked to end, then killed, as an interrupt stops commands); the status line counts them.

const KEY = 'sk-ant-api03-test0123456789abcdefghij'

/**
 * Pids a test says an unrelated process has taken: their group exists and lives. In `later` too, the /proc
 * check says that process started after the job; left out, as where /proc cannot say, only having seen the
 * group gone tells.
 */
const reused = vi.hoisted(() => new Set<number>())
const later = vi.hoisted(() => new Set<number>())
vi.mock('../../src/tools/shell.js', async (original) => {
  const actual = await original<typeof import('../../src/tools/shell.js')>()
  return {
    ...actual,
    groupExists: (pid: number) => reused.has(pid) || actual.groupExists(pid),
    groupLives: (pid: number) => reused.has(pid) || actual.groupLives(pid),
    startedAfter: (pid: number, ms: number) => later.has(pid) || actual.startedAfter(pid, ms),
  }
})
afterEach(() => {
  reused.clear()
  later.clear()
})

withTempFolders()

async function makeStore(command: string, contain = false, plain = false) {
  const { send } = scripted([[call('bash', { command, wait_sec: 1 })], [reply('started')]])
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => send,
    secrets: () => [KEY],
    plain,
    ...(contain && {
      contain: (sessionDir: string) => openContainment({ cwd: work, home, sessionDir }),
    }),
  })
  stores.push(store)
  return store
}

const notices = (s: State) => s.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []))
// A container's PID 1 may leave dead entries in the group: those are not alive.
const groupAlive = groupLives

/** The list /jobs shows. */
async function listed(store: Store) {
  store.submit('/jobs')
  return waitFor(store, (s) => s.picker?.kind === 'jobs' && s.picker)
}

/** /jobs, then the first job: enter shows it, ctrl+x stops it. */
async function jobAction(store: Store, what: 'show' | 'stop') {
  const list = await listed(store)
  store.pick(list.rows[0]?.id ?? null, undefined, what === 'stop' ? 'x' : undefined)
}

test('/jobs lists a job left running, shows its last lines masked, and stops it by asking first', async () => {
  const store = await makeStore(
    `trap 'echo asked > stopped.txt; exit 0' TERM; echo line one; echo "key ${KEY}"; printf 'tail \\033]0;x\\007\\n'; while true; do sleep 0.1; done`,
  )
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  expect(store.get().status.jobs).toBe(1)
  store.submit('/jobs')
  const list = await waitFor(store, (s) => s.picker?.kind === 'jobs' && s.picker)
  expect(list.rows).toHaveLength(1)
  expect(list.rows[0]?.label).toMatch(/^job 1 · trap /)
  expect(list.rows[0]?.detail).toMatch(/^\d+ s$/)
  store.pick(null)

  await jobAction(store, 'show')
  const shown = await waitFor(store, (s) => {
    const last = s.items.at(-1)
    return last?.kind === 'expanded' && last.step
  })
  expect(shown.name).toBe('job 1')
  expect(shown.output).toContain('line one')
  expect(shown.output).toContain('key ****')
  expect(shown.output).not.toContain(KEY)
  const pid = Number(
    /pid (\d+)/.exec(notices(store.get()).find((n) => n.startsWith('Job 1')) ?? '')?.[1],
  )

  await jobAction(store, 'stop')
  await waitFor(store, (s) => notices(s).includes('Stopped job 1.'))
  // It was asked to end before anything was killed: its trap ran.
  expect(existsSync(join(work, 'stopped.txt'))).toBe(true)
  expect(groupAlive(pid)).toBe(false)
  await waitFor(store, (s) => s.status.jobs === 0)
  // It stays in the list for the session, with how it ended and when, and nothing to stop.
  const after = await listed(store)
  expect(after.rows.map((r) => [r.cells?.columns[2], r.cells?.live])).toEqual([
    ['stopped', undefined],
  ])
  expect(after.rows[0]?.detail).toMatch(/^stopped, \d+ s ago$/)
  expect(after.keys).toBeUndefined()
})

test('a job that ended on its own stays listed with its exit code and its output; a new session starts without it', async () => {
  const store = await makeStore('echo built; sleep 1.5; echo 412 kB; exit 3')
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  expect((await listed(store)).rows[0]?.cells?.columns[2]).toBe('running')
  store.pick(null)
  await waitFor(store, (s) => s.status.jobs === 0)
  const list = await listed(store)
  expect(list.rows[0]?.cells?.columns).toEqual([
    '1',
    'echo built; sleep 1.5; echo 412 kB; exit 3',
    'exit 3',
    expect.stringMatching(/^\d s ago$/),
    '412 kB',
  ])
  // Stop does nothing to it, and enter opens its output at once.
  store.pick(list.rows[0]?.id ?? null, undefined, 'x')
  await waitFor(store, (s) => notices(s).includes('Job 1 had already ended.'))
  await jobAction(store, 'show')
  const shown = await waitFor(store, (s) => {
    const last = s.items.at(-1)
    return last?.kind === 'expanded' && last.step
  })
  expect(shown.output).toBe('built\n412 kB')
  store.submit('/clear')
  await waitFor(store, (s) => notices(s).at(-1)?.startsWith('New session.'))
  store.submit('/jobs')
  await waitFor(store, (s) => notices(s).at(-1) === 'No job is running.')
})

test('the jobs count is taken again every 5 s while a job is listed, so one that ended on its own leaves it', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    // The command ends at once; the server it started keeps its group, and so the job, alive.
    const store = await makeStore('sleep 300 >/dev/null 2>&1 & echo started')
    store.submit('go')
    await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
    const pid = Number(
      /pid (\d+)/.exec(notices(store.get()).find((n) => n.startsWith('Job 1')) ?? '')?.[1],
    )
    await waitFor(store, (s) => s.status.jobs === 1)
    // Ended outside the interface: nothing tells the store.
    process.kill(-pid, 'SIGKILL')
    // Polled: nothing in the store changes when it goes.
    while (groupAlive(pid)) await new Promise((r) => setTimeout(r, 20))
    expect(store.get().status.jobs).toBe(1)
    vi.advanceTimersByTime(5000)
    expect(store.get().status.jobs).toBe(0)
    // With none left the timer is gone.
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

test('a job that will not end when asked is killed after the grace', async () => {
  const store = await makeStore(`trap '' TERM; while true; do sleep 0.1; done`)
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  const pid = Number(
    /pid (\d+)/.exec(notices(store.get()).find((n) => n.startsWith('Job 1')) ?? '')?.[1],
  )
  const at = Date.now()
  await jobAction(store, 'stop')
  await waitFor(store, (s) => notices(s).includes('Stopped job 1.'))
  expect(Date.now() - at).toBeGreaterThanOrEqual(1900)
  expect(groupAlive(pid)).toBe(false)
})

test('a sandboxed job is stopped too', async (context) => {
  const store = await makeStore('echo started; sleep 300', true)
  const sandbox = await waitFor(store, (s) => s.header.sandbox !== 'starting' && s.header.sandbox)
  if (sandbox !== 'on') {
    if (process.env.STELLARATOR_REQUIRE_SANDBOX === '1') throw new Error('the sandbox cannot run')
    context.skip()
  }
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  expect(store.get().status.jobs).toBe(1)
  const pid = Number(
    /pid (\d+)/.exec(notices(store.get()).find((n) => n.startsWith('Job 1')) ?? '')?.[1],
  )
  await jobAction(store, 'stop')
  await waitFor(store, (s) => notices(s).includes('Stopped job 1.'))
  expect(groupAlive(pid)).toBe(false)
  await waitFor(store, (s) => s.status.jobs === 0)
})

test('plain mode: /jobs is a numbered list, then a numbered choice', async () => {
  const { runPlain } = await import('../../src/tui/plain.js')
  const { PassThrough } = await import('node:stream')
  const store = await makeStore('echo hello there; sleep 300', false, true)
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  const input = new PassThrough()
  let out = ''
  const done = runPlain(store, {
    input,
    write: (text) => {
      out += text
    },
  })
  input.write('/jobs\n')
  await waitFor(store, (s) => s.picker?.kind === 'jobs')
  input.write('1\n')
  await waitFor(store, (s) => s.picker?.kind === 'job')
  input.write('1\n')
  await waitFor(store, (s) => s.items.at(-1)?.kind === 'expanded')
  input.write('/jobs\n')
  await waitFor(store, (s) => s.picker?.kind === 'jobs')
  input.write('1\n')
  await waitFor(store, (s) => s.picker?.kind === 'job')
  input.write('2\n')
  await waitFor(store, (s) => notices(s).includes('Stopped job 1.'))
  input.end()
  await done
  expect(out).toMatch(
    /Jobs the agent left running\n1\. job 1 · echo hello there; sleep 300 \(\d+ s\)\n/,
  )
  expect(out).toContain('1. Show the last 40 lines\n2. Stop it\n')
  expect(out).toContain('output of job 1 echo hello there; sleep 300:\nhello there')
  expect(out).toContain('Done: Stopped job 1.')
})

/** The first job's pid, from the line that says it was left running. */
const firstPid = (store: Store) =>
  Number(/pid (\d+)/.exec(notices(store.get()).find((n) => n.startsWith('Job 1')) ?? '')?.[1])

test("a job's pid taken by a later process once its group was seen gone: listed as ended, never signalled", async () => {
  const store = await makeStore('echo started; exec sleep 300')
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  const pid = firstPid(store)
  // Listed while it ran; it ends, and its pid is taken, before ctrl+x stops it.
  const list = await listed(store)
  process.kill(-pid, 'SIGKILL')
  await waitFor(store, (s) => s.status.jobs === 0)
  reused.add(pid)
  const kill = vi.spyOn(process, 'kill')
  try {
    store.pick(list.rows[0]?.id ?? null, undefined, 'x')
    await waitFor(store, (s) => notices(s).includes('Job 1 had already ended.'))
    expect(kill.mock.calls.filter(([p, signal]) => p === -pid && signal !== 0)).toEqual([])
    expect((await listed(store)).rows[0]?.cells?.columns[2]).toBe('ended by SIGKILL')
    expect(store.farewell().some((line) => line.startsWith('Job 1'))).toBe(false)
  } finally {
    kill.mockRestore()
  }
})

test("a job's pid taken by a later process before anyone looked: it started after the job, so the job is gone", async () => {
  const store = await makeStore('echo started; exec sleep 300')
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  const pid = firstPid(store)
  reused.add(pid)
  later.add(pid)
  process.kill(-pid, 'SIGKILL')
  await waitFor(store, (s) => s.status.jobs === 0)
  expect((await listed(store)).rows[0]?.cells?.columns[2]).toBe('ended by SIGKILL')
})

test("a job's pid taken while Stop waits out its grace: the kill after it is never sent", async () => {
  const store = await makeStore('echo started; exec sleep 300')
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  const pid = firstPid(store)
  const real = process.kill.bind(process)
  const kill = vi.spyOn(process, 'kill')
  // The ask ends the job, and another program takes its pid at once.
  kill.mockImplementation((target, signal) => {
    const sent = real(target, signal)
    if (target === -pid && signal === 'SIGTERM') {
      reused.add(pid)
      later.add(pid)
    }
    return sent
  })
  try {
    await jobAction(store, 'stop')
    await waitFor(store, (s) => notices(s).includes('Stopped job 1.'))
    expect(kill.mock.calls.filter(([p, signal]) => p === -pid && signal === 'SIGKILL')).toEqual([])
  } finally {
    kill.mockRestore()
  }
})

test('a clock stepped forward after a job started does not make it gone: Stop still asks it to end', async () => {
  const at = Date.now
  // The job is recorded on a clock 5 s behind the one it is stopped on.
  const behind = vi.spyOn(Date, 'now').mockImplementation(() => at() - 5000)
  const store = await makeStore(
    `trap 'echo asked > stopped.txt; exit 0' TERM; echo started; while true; do sleep 0.1; done`,
  )
  store.submit('go')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  behind.mockRestore()
  const pid = firstPid(store)
  await jobAction(store, 'stop')
  await waitFor(store, (s) => notices(s).includes('Stopped job 1.'))
  expect(existsSync(join(work, 'stopped.txt'))).toBe(true)
  expect(groupAlive(pid)).toBe(false)
})
