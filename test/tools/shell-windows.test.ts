import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { shellTools } from '../../src/tools/shell.js'

// Redaction runs per result: a job's output is read in windows that never cut a line, so a key printed on one line
// is never split between two results, nor cut at its front by the newest-bytes tail.

let home: string
let shell: ReturnType<typeof shellTools>

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stellarator-windows-'))
  shell = shellTools({ cwd: home, stateDir: join(home, '.state') })
})

afterEach(async () => {
  await shell.close()
  rmSync(home, { recursive: true, force: true })
})

const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
  const fn = shell.tools.find((entry) => entry.function.name === name)?.function
  if (!fn) throw new Error(`no tool ${name}`)
  return (await fn.execute?.(fn.inputSchema.parse(args), {
    callId: 'c',
    signal: new AbortController().signal,
  })) as string
}

const KEY = `sk-ant-api03-${'Q'.repeat(40)}`

test('a line still being printed waits for its end before a running job shows it', async () => {
  const first = await call('bash', {
    command: `printf 'done\\n${KEY.slice(0, 20)}'; sleep 2; printf '${KEY.slice(20)}\\n'; sleep 30`,
    wait_sec: 1,
  })
  expect(first).toContain('still running as job 1')
  expect(first).toContain('done\n')
  expect(first).not.toContain(KEY.slice(0, 20))
  const second = await call('bash_output', { job: 1, wait_sec: 3 })
  expect(second).toContain(`${KEY}\n`)
})

test("the newest bytes of a long output start at a line's start", async () => {
  // 300 lines of 1,001 bytes: the newest 200,000 bytes would start inside a line.
  const out = await call('bash', {
    command: `for i in $(seq 1 300); do printf 'LINE-%0995d\\n' $i; done`,
  })
  const body = out.split('\n').slice(2)
  expect(out.split('\n')[1]).toMatch(/^\[\.\.\. [\d,]+ earlier bytes are only in /)
  expect(body[0]).toMatch(/^LINE-0+\d+$/)
})

test('a result cut to its head and tail cuts between lines', async () => {
  // 30 lines of 1,001 bytes: 5,000 characters from either end would end and start inside a line.
  const out = await call('bash', {
    command: `for i in $(seq 1 30); do printf 'LINE-%0995d\\n' $i; done`,
  })
  const [head = '', tail = ''] = out.split(
    /\n\[\.\.\. [\d,]+ characters cut; the whole output is in \S+ \.\.\.\]\n/,
  )
  for (const line of [...head.split('\n').slice(1), ...tail.split('\n')].filter(Boolean)) {
    expect(line).toMatch(/^LINE-0+\d+$/)
  }
})

test("a running job's unfinished line longer than 4 KB is not shown either", async () => {
  const first = await call('bash', {
    command: `printf 'x%.0s' $(seq 1 5000); printf '${KEY}'; sleep 2; printf '\\n'; sleep 30`,
    wait_sec: 1,
  })
  expect(first).toContain('still running as job 1')
  expect(first).not.toContain('sk-ant')
  expect(first).not.toContain('QQQ')
})

test('a cut with no line break near drops the cut line, never showing part of a key', async () => {
  // The newest 200,000 bytes start 34 bytes into the key, on a line with no break near.
  const cutAtReadMax = await call('bash', {
    command: `head -c 100000 /dev/zero | tr '\\0' x; printf '${KEY}'; head -c 199980 /dev/zero | tr '\\0' y; echo`,
  })
  expect(cutAtReadMax).not.toContain('QQQ')
  // One line of 20,003 characters: the last 5,000 would start inside the key.
  const cutByClip = await call('bash', {
    command: `head -c 15000 /dev/zero | tr '\\0' x; printf '${KEY}'; head -c 4950 /dev/zero | tr '\\0' y`,
  })
  expect(cutByClip).toContain('characters cut')
  expect(cutByClip).not.toContain('QQQ')
})
