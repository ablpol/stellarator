import { describe, expect, it } from 'vitest'
import type { CommandEnd, ToolEvent } from '../../src/run.js'
import { type Check, findChecks } from '../../src/section/checks.js'
import { follow } from '../../src/section/follow.js'
import type { LapStep } from '../../src/section/laps.js'

const MANIFEST = JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } })
const checks: Check[] = findChecks((name) => (name === 'package.json' ? MANIFEST : null))

/** What `node --test` prints for these failing tests. */
const failing = (...names: string[]) =>
  `TAP version 13\n${names.map((n, i) => `not ok ${i + 1} - ${n}\n`).join('')}`
const tests = (...names: string[]) => ({ code: 1, output: failing(...names) })
const clean: CommandEnd = { code: 0, output: '' }
const step = (name: string, summary: string): LapStep => ({
  name,
  summary,
  ms: 5,
  ok: true,
  result: '',
})
const bash = (command: string, output: string): Extract<ToolEvent, { phase: 'end' }> => ({
  phase: 'end',
  callId: 'c',
  name: 'bash',
  summary: command,
  args: { command },
  ok: true,
  output,
  durationMs: 5,
})

/** A follower whose checks answer from `now`, with every command it ran. */
function followed() {
  const ran: string[] = []
  const answers: { test: CommandEnd; lint: CommandEnd } = { test: tests('a', 'b'), lint: clean }
  let clock = 0
  const f = follow({ cwd: '/shop', checks, now: () => ++clock, onChange: () => {} })
  const run = async (command: string) => {
    ran.push(command)
    return command.includes('lint') ? answers.lint : answers.test
  }
  const edit = (path: string) => f.step(step('edit', path), { path, added: 2, removed: 1 })
  return { f, run, ran, answers, edit }
}

describe('follow', () => {
  it('measures what is open before anything is said, every check once', async () => {
    const { f, run, ran } = followed()
    await f.measure(run)
    expect(ran).toEqual(checks.map((c) => c.command))
    expect(f.get().rest?.open.map((c) => c.name)).toEqual(['a', 'b'])
    expect(f.get().checking).toBeNull()
  })

  it('a lap is the edits up to a check run; what that run did not cover is run', async () => {
    const { f, run, ran, answers, edit } = followed()
    await f.measure(run)
    ran.length = 0
    edit('src/a.js')
    edit('src/a.js')
    edit('src/b.js')
    f.said('Swapped the order.')
    f.used({ inputTokens: 100, outputTokens: 10, cost: 0.002 })
    expect(f.get().now).toMatchObject({ n: 1, step: 'edit src/b.js' })
    // The agent's own run of the tests stands for them; the lint it did not run is run.
    answers.test = tests('never read')
    expect(await f.after(bash('npm test', `exit code: 1\n${failing('b')}`), run, true)).toBe(true)
    expect(ran).toEqual(['npm run lint'])
    const [lap] = f.get().laps
    expect(lap).toMatchObject({
      n: 1,
      was: 2,
      usd: 0.002,
      tokensIn: 100,
      said: 'Swapped the order.',
    })
    expect(lap?.files).toEqual([
      { path: 'src/a.js', added: 4, removed: 2 },
      { path: 'src/b.js', added: 2, removed: 1 },
    ])
    expect(f.get().open.map((c) => c.name)).toEqual(['b'])
    expect(f.get().now).toBeNull()
  })

  it('no lap for a check with nothing changed, nor for a command that is no check', async () => {
    const { f, run, ran, edit } = followed()
    expect(await f.after(bash('npm test', 'exit code: 0\n'), run, true)).toBe(false)
    edit('src/a.js')
    expect(await f.after(bash('ls', 'exit code: 0\n'), run, true)).toBe(false)
    expect(ran).toEqual([])
    expect(f.get().laps).toEqual([])
  })

  it('runs the check again when its output was cut or it ran in another folder', async () => {
    for (const [output, home] of [
      [`exit code: 1\n${failing('b')}[... 900 lines ...]\n`, true],
      [`exit code: 1\n${failing('b')}`, false],
    ] as const) {
      const { f, run, ran, edit } = followed()
      edit('src/a.js')
      await f.after(bash('npm test', output), run, home)
      expect(ran).toEqual(checks.map((c) => c.command))
    }
  })

  it("ends the lap at the turn's end when files changed and no check ran, and only then", async () => {
    const { f, run, edit } = followed()
    expect(await f.finish(run)).toBe(false)
    edit('src/a.js')
    expect(await f.finish(run)).toBe(true)
    expect(f.get().laps).toHaveLength(1)
  })

  it("a cost no one reported makes the lap's unknown, never zero", async () => {
    const { f, run, edit } = followed()
    f.used({ inputTokens: 1, outputTokens: 1, cost: 0.001 })
    f.used({ inputTokens: 1, outputTokens: 1, cost: undefined })
    edit('a.js')
    await f.finish(run)
    expect(f.get().laps[0]?.usd).toBeNull()
  })

  it('finds an island, and leaves it be for as long as the person lets it', async () => {
    const { f, run, edit } = followed()
    await f.measure(run)
    const lap = async () => {
      edit('src/a.js')
      await f.finish(run)
    }
    while (!f.island()) {
      await lap()
      expect(f.get().laps.length).toBeLessThan(9)
    }
    const at = f.get().laps.length
    f.letGo(2)
    expect(f.island()).toBeNull()
    await lap()
    expect(f.island()).toBeNull()
    await lap()
    expect(f.island()?.laps.at(-1)?.n).toBe(at + 2)
    f.letGo()
    await lap()
    expect(f.island()).toBeNull()
  })

  it('a check stopped half way is no lap: what was edited waits for the next', async () => {
    const { f, edit } = followed()
    edit('src/a.js')
    await expect(
      f.finish(async () => {
        throw new Error('stopped')
      }),
    ).rejects.toThrow('stopped')
    expect(f.get()).toMatchObject({ laps: [], checking: null, now: { n: 1 } })
  })
})
