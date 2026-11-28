import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'

// A process of the group read as dead once, as when it forks a child after /proc was listed and ends before its
// stat is read: the child is not in that listing, and the one scan sees only dead entries.
const fake = vi.hoisted(() => ({ pid: 0 }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const readFileSync = ((path: unknown, ...rest: unknown[]) => {
    const text = (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest)
    if (fake.pid !== 0 && path === `/proc/${fake.pid}/stat` && typeof text === 'string') {
      fake.pid = 0
      const at = text.lastIndexOf(')') + 2
      return `${text.slice(0, at)}Z${text.slice(at + 1)}`
    }
    return text
  }) as typeof fs.readFileSync
  return { ...fs, default: { ...fs, readFileSync }, readFileSync }
})

const { shellTools } = await import('../../src/tools/shell.js')

const members = (pgid: number) =>
  execFileSync('ps', ['-eo', 'pid=,pgid=,stat='], { encoding: 'utf8' })
    .split('\n')
    .map((row) => row.trim().split(/\s+/))
    .filter(([, group, stat]) => group === String(pgid) && !stat?.startsWith('Z'))
    .map(([pid]) => Number(pid))

const home = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-dead-')))
afterEach(() => rmSync(home, { recursive: true, force: true }))

test.skipIf(process.platform !== 'linux')(
  'a group read once as only dead is not taken for gone: close still kills what lives in it',
  async () => {
    const shell = shellTools({ cwd: home, stateDir: join(home, '.state') })
    const bash = shell.tools.find((t) => t.function.name === 'bash')?.function
    const input = bash?.inputSchema.parse({ command: 'sleep 30 & echo started' })
    await bash?.execute?.(input, { callId: 'c', signal: new AbortController().signal })
    const pgid = shell.running()[0]?.pid ?? -1
    const [child] = members(pgid)
    expect(child).toBeGreaterThan(0)
    fake.pid = child as number
    // The one scan that misreads it does not decide: the job still runs.
    expect(shell.running().map((job) => job.pid)).toEqual([pgid])
    fake.pid = child as number
    await shell.close()
    expect(members(pgid)).toEqual([])
  },
)
