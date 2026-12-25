import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  addCrossings,
  type CrossingRecord,
  gateUse,
  readCrossings,
} from '../../src/session/crossings.js'
import { projectDir } from '../../src/session/session.js'

let home: string
let project: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'stellarator-crossings-home-'))
  project = await mkdtemp(join(tmpdir(), 'stellarator-crossings-'))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
  await rm(project, { recursive: true, force: true })
})

const record = (over: Partial<CrossingRecord> = {}): CrossingRecord => ({
  at: 1,
  to: 'api.example.com',
  kind: 'host',
  open: true,
  how: 'once',
  command: 'curl api.example.com',
  session: 's1',
  ...over,
})
const file = () => join(projectDir(home, project), 'crossings.jsonl')

test('kept in the project’s own folder, for the person alone, and read back; a torn line is skipped', async () => {
  expect(readCrossings(home, project)).toEqual([])
  await addCrossings(home, project, [record(), record({ at: 2, open: false, how: 'no' })])
  expect(statSync(file()).mode & 0o777).toBe(0o600)
  expect(readdirSync(project)).toEqual([])
  appendFileSync(file(), '{"at":3,"to":"cut\n"a string"\nnull\n')
  await addCrossings(home, project, [record({ at: 4 })])
  expect(readCrossings(home, project).map((r) => r.at)).toEqual([1, 2, 4])
})

test('only the newest two thousand are kept', async () => {
  await addCrossings(
    home,
    project,
    Array.from({ length: 4100 }, (_, at) => record({ at })),
  )
  const kept = readCrossings(home, project)
  expect(kept).toHaveLength(2000)
  expect(kept.at(-1)?.at).toBe(4099)
  expect(readFileSync(file(), 'utf8').split('\n').length).toBeLessThan(2100)
  // Written again whole: the next line starts on its own.
  await addCrossings(home, project, [record({ at: 5000 })])
  expect(readCrossings(home, project).at(-1)?.at).toBe(5000)
})

test('a gate’s use: what crossed is counted, a refusal and an opening by hand are not', () => {
  const log = [
    record({ at: 1, how: 'always', command: 'first' }),
    record({ at: 2, open: false, how: 'no' }),
    record({ at: 3, how: 'hand', command: '' }),
    record({ at: 4, how: 'standing', command: 'last' }),
    record({ at: 5, to: 'other.example' }),
  ]
  const use = gateUse(log, 'api.example.com')
  expect(use).toMatchObject({ since: 3, crossings: 2 })
  expect(use.last?.command).toBe('last')
  expect(gateUse(log, 'nowhere.example')).toEqual({ crossings: 0 })
})
