import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Lap } from '../../src/section/laps.js'
import { readLaps, saveLap, saveRest } from '../../src/section/record.js'
import { openSession } from '../../src/session/session.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'stellarator-record-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const lapOf = (n: number, point?: number): Lap => ({
  n,
  at: n,
  end: n,
  files: [{ path: 'a.js', added: 1, removed: 0 }],
  was: 3,
  open: [],
  usd: 0,
  tokensIn: 0,
  tokensOut: 0,
  steps: [],
  said: '',
  ...(point !== undefined && { point }),
})

it('the laps of a session are there again when it is opened again, and go with a rewind', async () => {
  const session = await openSession({ home: dir, cwd: dir })
  await saveRest(session, { open: [{ check: 'tsc', name: 'x' }], ms: 9 })
  await session.beginTurn('fix it')
  await writeFile(join(dir, 'a.js'), 'one')
  await saveLap(session, lapOf(1, await session.markLap(1)))
  await saveLap(session, lapOf(2, await session.markLap(2)))
  expect(readLaps(session.dir).laps.map((l) => l.n)).toEqual([1, 2])
  expect(readLaps(session.dir).rest?.ms).toBe(9)
  // The marks are places, not turns of the person's.
  expect((await session.turns()).map((t) => t.prompt)).toEqual(['fix it'])

  await session.rewind(readLaps(session.dir).laps[0]?.point as number)
  expect(readLaps(session.dir).laps.map((l) => l.n)).toEqual([1])
  await session.undoRewind()
  expect(readLaps(session.dir).laps.map((l) => l.n)).toEqual([1, 2])
  await session.rewind(1)
  expect(readLaps(session.dir).laps).toEqual([])
  await session.close()
})

it('a rewind to a lap puts the files back as that lap left them', async () => {
  const session = await openSession({ home: dir, cwd: dir })
  const file = join(dir, 'a.js')
  await writeFile(file, 'zero')
  await session.beginTurn('fix it')
  await session.snapshot(file)
  await writeFile(file, 'one')
  await session.save(session.state)
  const point = await session.markLap(1)
  await session.snapshot(file)
  await writeFile(file, 'two')
  await session.save(session.state)
  const { restored } = await session.rewind(point)
  expect(restored).toHaveLength(1)
  expect(await readFile(file, 'utf8')).toBe('one')
  await session.close()
})

it('a line cut short by a crash is passed over', async () => {
  await writeFile(
    join(dir, 'events.jsonl'),
    `${JSON.stringify({ type: 'lap', turn: 1, lap: lapOf(1) })}\n{"type":"lap","turn":1,"la`,
  )
  expect(readLaps(dir).laps).toHaveLength(1)
})
