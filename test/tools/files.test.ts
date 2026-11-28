import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { ImageResult, ToolError } from '../../src/engine/tool.js'
import type { ToolEnv } from '../../src/tools/env.js'
import { fileTools } from '../../src/tools/files.js'

let home: string
let tools: ReturnType<typeof fileTools>

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const make = (env: Partial<ToolEnv> = {}) => {
  tools = fileTools({ cwd: home, stateDir: join(home, '.state'), ...env }, () => home)
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stellarator-files-')))
  make()
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
  const fn = tools.find((entry) => entry.function.name === name)?.function
  if (!fn) throw new Error(`no tool ${name}`)
  return fn.execute?.(fn.inputSchema.parse(args), {
    callId: 'c',
    signal: new AbortController().signal,
  })
}

test('read numbers lines and honours offset and limit', async () => {
  writeFileSync(join(home, 'a.txt'), 'one\ntwo\r\nthree\nfour\n')
  expect(await call('read', { path: 'a.txt' })).toBe(
    '     1\tone\n     2\ttwo\n     3\tthree\n     4\tfour',
  )
  const part = await call('read', { path: join(home, 'a.txt'), offset: 2, limit: 2 })
  expect(part).toBe('     2\ttwo\n     3\tthree\n[lines 2-3 of 4; continue with offset=4]')
  expect(await call('read', { path: 'a.txt', offset: 9 })).toBe('[the file has 4 lines]')
})

test('read cuts a long line', async () => {
  writeFileSync(join(home, 'long.txt'), 'x'.repeat(5000))
  const out = String(await call('read', { path: 'long.txt' }))
  expect(out.length).toBeLessThan(2100)
  expect(out).toContain('[line cut at 2,000 characters]')
})

test('read of a PNG returns an image result', async () => {
  writeFileSync(join(home, 'dot.png'), PNG)
  const out = await call('read', { path: 'dot.png' })
  expect(out).toBeInstanceOf(ImageResult)
  expect((out as ImageResult).images[0]?.mime).toBe('image/png')
})

test('read of random bytes is refused with the size', async () => {
  writeFileSync(
    join(home, 'blob'),
    Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), randomBytes(997)]),
  )
  await expect(call('read', { path: 'blob' })).rejects.toThrow('1000 bytes')
})

test('edit with two matches fails saying how many it found', async () => {
  writeFileSync(join(home, 'a.txt'), 'x = 1\nx = 1\n')
  await expect(
    call('edit', { path: 'a.txt', old_string: 'x = 1', new_string: 'y' }),
  ).rejects.toThrow('found 2')
  await expect(call('edit', { path: 'a.txt', old_string: 'z', new_string: 'y' })).rejects.toThrow(
    'found 0',
  )
  expect(
    await call('edit', {
      path: 'a.txt',
      old_string: 'x = 1',
      new_string: 'y = $&',
      replace_all: true,
    }),
  ).toEqual({ added: 2, removed: 2 })
  expect(readFileSync(join(home, 'a.txt'), 'utf8')).toBe('y = $&\ny = $&\n')
})

test('edit on a CRLF file keeps every line’s CRLF', async () => {
  writeFileSync(join(home, 'w.txt'), 'a\r\nb\r\nc\r\n')
  expect(await call('edit', { path: 'w.txt', old_string: 'b\n', new_string: 'B\nB2\n' })).toEqual({
    added: 2,
    removed: 1,
  })
  expect(readFileSync(join(home, 'w.txt'), 'utf8')).toBe('a\r\nB\r\nB2\r\nc\r\n')
})

test('edit on a file that is not UTF-8 is refused and leaves its bytes', async () => {
  const bytes = Buffer.from([0x61, 0xff, 0x62, 0x0a])
  writeFileSync(join(home, 'bin'), bytes)
  await expect(call('edit', { path: 'bin', old_string: 'a', new_string: 'c' })).rejects.toThrow(
    'UTF-8',
  )
  expect(readFileSync(join(home, 'bin')).equals(bytes)).toBe(true)
})

test('write creates missing folders and says created or replaced', async () => {
  expect(await call('write', { path: 'new/deep/f.txt', content: 'hi\n' })).toContain('Created')
  expect(readFileSync(join(home, 'new/deep/f.txt'), 'utf8')).toBe('hi\n')
  expect(await call('write', { path: 'new/deep/f.txt', content: 'bye\n' })).toContain('Replaced')
})

test('beforeWrite runs once with the absolute path before the content changes', async () => {
  const file = join(home, 'f.txt')
  writeFileSync(file, 'old\n')
  const seen: string[] = []
  make({
    beforeWrite: async (path) => {
      seen.push(`${path}:${readFileSync(path, 'utf8')}`)
    },
  })
  await call('edit', { path: 'f.txt', old_string: 'old', new_string: 'mid' })
  await call('write', { path: 'f.txt', content: 'new\n' })
  expect(seen).toEqual([`${file}:old\n`, `${file}:mid\n`])
})

test('a beforeWrite that throws leaves the file untouched', async () => {
  const file = join(home, 'f.txt')
  writeFileSync(file, 'old\n')
  make({
    beforeWrite: async () => {
      throw new Error('no snapshot')
    },
  })
  await call('read', { path: 'f.txt' })
  await expect(call('edit', { path: 'f.txt', old_string: 'old', new_string: 'x' })).rejects.toThrow(
    'no snapshot',
  )
  await expect(call('write', { path: 'f.txt', content: 'x' })).rejects.toThrow('no snapshot')
  await expect(call('write', { path: 'd/g.txt', content: 'x' })).rejects.toThrow('no snapshot')
  expect(readFileSync(file, 'utf8')).toBe('old\n')
  expect(existsSync(join(home, 'd'))).toBe(false)
})

/** The call's error, or a failure when it has not settled within a second. */
const refusal = (pending: Promise<unknown>) =>
  Promise.race([
    pending.then(
      () => new Error('it answered'),
      (error: unknown) => error,
    ),
    new Promise((resolve) => setTimeout(() => resolve(new Error('still running after 1 s')), 1000)),
  ])

test('read, edit and write refuse what is not a regular file, at once', async () => {
  const fifo = join(home, 'pipe')
  execFileSync('mkfifo', [fifo])
  // Each is watched from its start, so a refusal that comes before its turn in the loop is not unhandled.
  for (const pending of [
    call('read', { path: '/dev/zero' }),
    call('read', { path: fifo }),
    call('edit', { path: '/dev/zero', old_string: 'a', new_string: 'b' }),
    call('write', { path: fifo, content: 'x' }),
  ].map(refusal)) {
    const error = await pending
    expect(error).toBeInstanceOf(ToolError)
    expect(String(error)).toContain('not a regular file')
  }
})

test.runIf(process.platform === 'linux')('read of a /proc file still works', async () => {
  expect(await call('read', { path: '/proc/self/status' })).toMatch(/^ {5}1\tName:/)
})

test('read stops at 50,000 bytes, between lines, and offset goes on from there', async () => {
  const lines = Array.from(
    { length: 4000 },
    (_, i) => `${String(i + 1).padStart(5, '0')} ${'x'.repeat(43)}`,
  )
  writeFileSync(join(home, 'big.txt'), `${lines.join('\n')}\n`)
  const out = String(await call('read', { path: 'big.txt' }))
  expect(Buffer.byteLength(out)).toBeLessThan(50_100)
  const end = /\[lines 1-(\d+) of 4000; continue with offset=(\d+)\]$/.exec(out)
  expect(end).not.toBeNull()
  const last = Number(end?.[1])
  expect(Number(end?.[2])).toBe(last + 1)
  expect(out.split('\n').at(-2)).toBe(`${String(last).padStart(6)}\t${lines[last - 1]}`)
  const next = String(await call('read', { path: 'big.txt', offset: last + 1 }))
  expect(next.startsWith(`${String(last + 1).padStart(6)}\t${lines[last]}\n`)).toBe(true)
})

/** A real grey PNG of the given size. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('read refuses a picture wider or taller than 3,000 pixels', async () => {
  writeFileSync(join(home, 'wide.png'), png(3001, 10))
  await expect(call('read', { path: 'wide.png' })).rejects.toThrow('smaller copy')
  writeFileSync(join(home, 'fits.png'), png(3000, 10))
  expect(await call('read', { path: 'fits.png' })).toBeInstanceOf(ImageResult)
})

test('read finds the size in JPEG and WebP headers, and refuses one it cannot read', async () => {
  const sof = Buffer.from([0xff, 0xc0, 0, 17, 8, 0, 10, 0x0f, 0xa0])
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0, 16]), Buffer.alloc(14)])
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(20)])
  const riff = (chunk: string, data: number[]) =>
    Buffer.concat([
      Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'),
      Buffer.from(chunk, 'latin1'),
      Buffer.alloc(4),
      Buffer.from(data),
      Buffer.alloc(20),
    ])
  const pictures = {
    // 4000 x 10
    'a.jpg': jpeg,
    'b.webp': riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 0xa0, 0x0f, 10, 0]),
    // 4000 x 10: width-1 and height-1 in 14 bits each after the 0x2f signature.
    'c.webp': riff('VP8L', [0x2f, 0x9f, 0x4f, 0x02, 0]),
    'd.webp': riff('VP8X', [0, 0, 0, 0, 0x9f, 0x0f, 0, 9, 0, 0]),
  }
  for (const [name, bytes] of Object.entries(pictures)) {
    writeFileSync(join(home, name), bytes)
    await expect(call('read', { path: name })).rejects.toThrow('4000 x 10')
  }
  writeFileSync(join(home, 'cut.png'), png(10, 10).subarray(0, 12))
  await expect(call('read', { path: 'cut.png' })).rejects.toThrow('could not read the size')
})

test('edit falls back to a whitespace-tolerant match of whole lines, once', async () => {
  const file = join(home, 'q.py')
  writeFileSync(file, 'a = 1  \nsay(\u201chi\u201d)\t\nb = 2\n')
  const spaces = await call('edit', {
    path: 'q.py',
    old_string: 'a = 1\nsay(\u201chi\u201d)',
    new_string: 'a = 3\nsay(\u201chi\u201d)',
  })
  expect(JSON.stringify(spaces)).toContain('whitespace-tolerant')
  expect(readFileSync(file, 'utf8')).toBe('a = 3\nsay(\u201chi\u201d)\nb = 2\n')
  writeFileSync(file, 'x = 0\nsay(\u201chi\u201d) \u2014 ok\nb = 2  \n')
  const quotes = await call('edit', {
    path: 'q.py',
    old_string: 'say("hi") - ok\n',
    new_string: 'say("bye")\n',
  })
  expect(JSON.stringify(quotes)).toContain('whitespace-tolerant')
  expect(readFileSync(file, 'utf8')).toBe('x = 0\nsay("bye")\nb = 2  \n')
})

test('a tolerant match in two places fails with the count', async () => {
  writeFileSync(join(home, 't.txt'), 'go \nstop\ngo\t\n')
  await expect(
    call('edit', { path: 't.txt', old_string: 'go\n', new_string: 'went\n' }),
  ).rejects.toThrow('2 whitespace-tolerant')
})

test('a miss shows the nearest numbered lines, and says when the edit seems applied', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
  writeFileSync(join(home, 'm.txt'), `${lines.join('\n')}\n`)
  const miss = call('edit', { path: 'm.txt', old_string: 'line 20 typo', new_string: 'x' })
  await expect(miss).rejects.toThrow('    20\tline 20')
  await expect(miss).rejects.not.toThrow('    40\t')
  await expect(
    call('edit', { path: 'm.txt', old_string: 'line twenty', new_string: 'line 20' }),
  ).rejects.toThrow('the edit seems to be applied already')
})

test('write over a file needs this session to have read it since it changed', async () => {
  const file = join(home, 'w.txt')
  writeFileSync(file, 'theirs\n')
  await expect(call('write', { path: 'w.txt', content: 'mine\n' })).rejects.toThrow(
    'read it first, or use edit',
  )
  expect(readFileSync(file, 'utf8')).toBe('theirs\n')
  await call('read', { path: 'w.txt' })
  expect(await call('write', { path: 'w.txt', content: 'mine\n' })).toContain('Replaced')
  execFileSync('sh', ['-c', `echo more >> '${file}'`])
  await expect(call('write', { path: 'w.txt', content: 'again\n' })).rejects.toThrow(
    'read it first, or use edit',
  )
  expect(await call('write', { path: 'fresh.txt', content: 'new\n' })).toContain('Created')
})

test('a tolerant line deletion leaves the file as the exact one would', async () => {
  const cases = [
    ['keep\ndrop me  \nnext\n', 'keep\nnext\n'],
    ['keep\r\ndrop me  \r\nnext\r\n', 'keep\r\nnext\r\n'],
    ['keep\ndrop me  \n', 'keep\n'],
    // No exact match exists here; the line goes, and the line before keeps its break.
    ['keep\ndrop me  ', 'keep\n'],
  ]
  for (const [text, left] of cases) {
    writeFileSync(join(home, 'd.txt'), String(text))
    const out = await call('edit', { path: 'd.txt', old_string: 'drop me\n', new_string: '' })
    expect(out).toMatchObject({ added: 0, removed: 1 })
    expect(readFileSync(join(home, 'd.txt'), 'utf8')).toBe(left)
  }
  // The same deletion through the exact path, for comparison.
  writeFileSync(join(home, 'd.txt'), 'keep\ndrop me\nnext\n')
  await call('edit', { path: 'd.txt', old_string: 'drop me\n', new_string: '' })
  expect(readFileSync(join(home, 'd.txt'), 'utf8')).toBe('keep\nnext\n')
})

const sof = (width: number, height: number) =>
  Buffer.from([0xff, 0xc0, 0, 17, 8, height >> 8, height & 0xff, width >> 8, width & 0xff])

test('a JPEG walk is quick on fill bytes and refuses a bad segment', async () => {
  writeFileSync(
    join(home, 'fill.jpg'),
    Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(3_700_000, 0xff)]),
  )
  const error = await refusal(call('read', { path: 'fill.jpg' }))
  expect(String(error)).toContain('could not read the size')
  writeFileSync(
    join(home, 'rst.jpg'),
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd0]), sof(20, 10), Buffer.alloc(20)]),
  )
  const out = await call('read', { path: 'rst.jpg' })
  expect(out).toBeInstanceOf(ImageResult)
  expect(String((out as ImageResult).output)).toContain('20 x 10')
})

test('read returns at most 2,000 lines even when limit asks for more', async () => {
  writeFileSync(join(home, 'many.txt'), `${Array.from({ length: 2500 }, (_, i) => i).join('\n')}\n`)
  const out = String(await call('read', { path: 'many.txt', limit: 3000 }))
  expect(out.endsWith('[lines 1-2000 of 2500; continue with offset=2001]')).toBe(true)
})

test('read counts the lines of a big file past where it stops, a last line without a break too', async () => {
  const body = Array.from({ length: 300_000 }, (_, i) => `line ${i}`).join('\n')
  writeFileSync(join(home, 'huge.txt'), body)
  const out = String(await call('read', { path: 'huge.txt' }))
  expect(out.endsWith('[lines 1-2000 of 300000; continue with offset=2001]')).toBe(true)
})

test('a read the run stops stops too, however big the file', async () => {
  writeFileSync(join(home, 'huge.txt'), 'line\n'.repeat(2_000_000))
  const fn = tools.find((entry) => entry.function.name === 'read')?.function
  const stop = new AbortController()
  const reason = new Error('the run was stopped')
  stop.abort(reason)
  await expect(
    fn?.execute?.(fn.inputSchema.parse({ path: 'huge.txt' }), { callId: 'c', signal: stop.signal }),
  ).rejects.toBe(reason)
})

test('edit refuses a file over 10 MB, which a command edits better', async () => {
  writeFileSync(join(home, 'big.log'), 'a'.repeat(10_000_001))
  await expect(
    call('edit', { path: 'big.log', old_string: 'a', new_string: 'b', replace_all: true }),
  ).rejects.toThrow('10,000,000')
})
