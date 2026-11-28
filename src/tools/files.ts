import { constants, createReadStream, type Stats } from 'node:fs'
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { z } from 'zod'
import {
  type FunctionTool,
  IMAGE_BYTES_MAX,
  imageResult,
  ToolError,
  type ToolImage,
  tool,
} from '../engine/tool.js'
import { untrusted } from '../safety/redact.js'
import { under } from '../safety/sandbox.js'
import type { ToolEnv } from './env.js'

const LINES_DEFAULT = 2_000
const LINE_MAX = 2_000
/** The most one `read` returns; it stops between lines. */
const READ_BYTES_MAX = 50_000
/** The widest or tallest picture `read` returns: a bigger one can fail the model's requests. */
const PICTURE_SIDE_MAX = 3_000
/** How many lines of the file a missed `edit` shows. */
const NEAR_LINES = 12
/** The biggest file `edit` takes whole into memory; a bigger one is a command's job. */
const EDIT_BYTES_MAX = 10_000_000

const PATH = z
  .string()
  .describe("The file's path, absolute or relative to the shell's working directory.")

/** The picture type a file's first bytes say, if any. */
function pictureOf(head: Buffer): ToolImage['mime'] | 'image/gif' | undefined {
  if (head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png'
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg'
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp'
  return undefined
}

/** A picture's width and height from its header in `data`; undefined when not found. */
function pictureSize(data: Buffer, mime: ToolImage['mime']): [number, number] | undefined {
  if (mime === 'image/png') {
    if (data.length < 24 || data.toString('latin1', 12, 16) !== 'IHDR') return undefined
    return [data.readUInt32BE(16), data.readUInt32BE(20)]
  }
  if (mime === 'image/webp') {
    if (data.length < 30) return undefined
    const kind = data.toString('latin1', 12, 16)
    if (kind === 'VP8X') return [data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1]
    if (kind === 'VP8L' && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21)
      return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]
    }
    if (kind === 'VP8 ' && data.readUIntBE(23, 3) === 0x9d012a) {
      return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff]
    }
    return undefined
  }
  // A JPEG: markers from after the start one to the first frame header (SOF0-SOF15 but the DHT,
  // JPG and DAC markers). Fill bytes and markers without a length move on by themselves; a
  // segment shorter than its length field or running past the end is refused.
  let position = 2
  while (position + 1 < data.length) {
    if (data[position] !== 0xff) return undefined
    const kind = data[position + 1] as number
    if (kind === 0xff) {
      position++
      continue
    }
    if (kind === 0x01 || kind === 0xd8 || (kind >= 0xd0 && kind <= 0xd7)) {
      position += 2
      continue
    }
    if (kind === 0xd9 || kind === 0xda || position + 4 > data.length) return undefined
    const length = data.readUInt16BE(position + 2)
    if (length < 2 || position + 2 + length > data.length) return undefined
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) {
      if (length < 7) return undefined
      return [data.readUInt16BE(position + 7), data.readUInt16BE(position + 5)]
    }
    position += 2 + length
  }
  return undefined
}

/**
 * The picture at `abs` for the model, refused when its bytes or its sides are too many. It is read
 * once, after the size check, and the sides come from the same bytes that are sent.
 */
async function picture(abs: string, mime: ToolImage['mime'], size: number, handle?: FileHandle) {
  const smaller = 'Make a smaller copy first with a command, and read that.'
  const tooBig = (bytes: number) =>
    new ToolError(
      `${abs} is ${bytes} bytes, more than the ${IMAGE_BYTES_MAX} a picture may have.`,
      smaller,
    )
  if (size > IMAGE_BYTES_MAX) throw tooBig(size)
  const data = handle ? await handle.readFile() : await readFile(abs)
  // It may have grown since the check.
  if (data.length > IMAGE_BYTES_MAX) throw tooBig(data.length)
  const sides = pictureSize(data, mime)
  if (!sides) throw new ToolError(`${abs}: could not read the size of the picture.`, smaller)
  const [width, height] = sides
  if (width > PICTURE_SIDE_MAX || height > PICTURE_SIDE_MAX) {
    throw new ToolError(
      `${abs} is ${width} x ${height} pixels, more than the ` +
        `${PICTURE_SIDE_MAX.toLocaleString('en-US')} a side a picture may have.`,
      smaller,
    )
  }
  return imageResult(
    `${abs}: a ${mime} picture of ${width} x ${height} pixels, ${data.length} bytes`,
    [{ data, mime }],
  )
}

/**
 * A device, pipe or socket would never end or would block a read or write: only a regular file is
 * worked on (a /proc file is one).
 */
function refuseSpecial(abs: string, found: Stats) {
  if (found.isDirectory()) throw new ToolError(`${abs} is a folder.`, 'Give a file path.')
  if (!found.isFile()) {
    throw new ToolError(`${abs} is not a regular file.`, 'Work on it with bash.')
  }
}

/** The file at `at` (`abs` unless a checked real path); a missing path or one that is not a file is the model's to fix. */
async function fileStat(abs: string, at = abs): Promise<Stats> {
  const found = await stat(at).catch(() => undefined)
  if (!found) throw new ToolError(`There is no file at ${abs}.`, 'Check the path.')
  refuseSpecial(abs, found)
  return found
}

/** macOS's O_NOFOLLOW_ANY, which Node does not name: the open fails on a link anywhere in the path. */
const O_NOFOLLOW_ANY = 0x20000000

/**
 * The flags a checked file is opened with: no link followed at the end (on macOS, anywhere), and
 * never blocking or taking a terminal, should a pipe or a device be put there after the check.
 * macOS takes O_NOFOLLOW_ANY alone: with O_NOFOLLOW beside it every open fails (EINVAL), and
 * "anywhere" covers the end.
 */
export function openFlags(flags: number, platform: NodeJS.Platform = process.platform): number {
  return (
    flags |
    constants.O_NONBLOCK |
    constants.O_NOCTTY |
    (platform === 'darwin' ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW)
  )
}

/**
 * `path`, a real path the guard checked, opened with `openFlags(flags)`, refused unless the open file
 * is the regular file at that path: a link put there, or in place of one of its folders, after the
 * check would otherwise be followed. Linux names the open file in /proc/self/fd; on macOS no link
 * can be on the way, and the path's device and inode must be the open file's. A file this open
 * created (`O_EXCL`) is removed again when it is refused.
 */
async function openChecked(
  abs: string,
  path: string,
  flags: number,
  doing: 'read' | 'written',
): Promise<FileHandle> {
  const changed = () => new ToolError(`${abs} changed while it was being ${doing}.`, 'Try again.')
  let handle: FileHandle
  try {
    handle = await open(path, openFlags(flags), 0o666)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP' || code === 'EEXIST') throw changed()
    if (code === 'ENOENT') throw new ToolError(`There is no file at ${abs}.`, 'Check the path.')
    if (code === 'EISDIR') throw new ToolError(`${abs} is a folder.`, 'Give a file path.')
    if (code === 'ENXIO') {
      throw new ToolError(`${abs} is not a regular file.`, 'Work on it with bash.')
    }
    throw error
  }
  let mine: Stats | undefined
  let where = path
  try {
    mine = await handle.stat()
    if (process.platform === 'linux') {
      where = await readlink(`/proc/self/fd/${handle.fd}`).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        throw new ToolError(`${abs} cannot be checked: /proc is not mounted here.`, 'Use bash.')
      })
      if (where !== path) throw changed()
    } else {
      const there = await lstat(path).catch(() => undefined)
      if (there?.dev !== mine.dev || there?.ino !== mine.ino) throw changed()
    }
    refuseSpecial(abs, mine)
    return handle
  } catch (error) {
    if (flags & constants.O_EXCL && mine) {
      const there = await lstat(where).catch(() => undefined)
      if (there?.dev === mine.dev && there?.ino === mine.ino) await unlink(where).catch(() => {})
    }
    await handle.close()
    throw error
  }
}

/** Refuses an open file that is not the one checked before it was opened (a rename or a hard link put there). */
function sameFile(
  abs: string,
  checked: { dev: number; ino: number },
  open: Stats,
  doing: 'read' | 'written',
) {
  if (checked.dev !== open.dev || checked.ino !== open.ino) {
    throw new ToolError(`${abs} changed while it was being ${doing}.`, 'Try again.')
  }
}

/** The open file's whole content replaced by `content`, written from its start. */
async function replaceContent(handle: FileHandle, content: string) {
  const bytes = Buffer.from(content)
  await handle.truncate(0)
  for (let at = 0; at < bytes.length; ) {
    at += (await handle.write(bytes, at, bytes.length - at, at)).bytesWritten
  }
}

/** What says a file changed: its modification time and size. */
const versionOf = (found: Stats) => `${found.mtimeMs}:${found.size}`

/** A line as `read` shows it: numbered, a long one cut. */
const numbered = (number: number, line: string) =>
  `${String(number).padStart(6)}\t${
    line.length > LINE_MAX
      ? `${line.slice(0, LINE_MAX)} [line cut at ${LINE_MAX.toLocaleString('en-US')} characters]`
      : line
  }`

/** A line as the tolerant match compares it: typographic quotes, dashes and spaces as ASCII. */
const folded = (line: string) =>
  line
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, '-')
    .replace(/\u00a0/g, ' ')
    .trimEnd()

/**
 * Where `before` matches whole lines of `body` once trailing whitespace is ignored and quotes,
 * dashes and spaces are folded: each match's span from its first line's start. When `before` ends
 * in a line break the span takes the last line's own break too (to the next line's start, or the
 * end of the file), as an exact match would; otherwise it ends at the last line's content, so the
 * file keeps its break.
 */
function tolerantSpans(body: string, before: string): [number, number][] {
  const want = (before.endsWith('\n') ? before.slice(0, -1) : before).split('\n').map(folded)
  const lines = body.split('\n')
  const starts: number[] = []
  let offset = 0
  for (const line of lines) {
    starts.push(offset)
    offset += line.length + 1
  }
  const spans: [number, number][] = []
  for (let i = 0; i + want.length <= lines.length; i++) {
    if (!want.every((line, k) => folded(lines[i + k] as string) === line)) continue
    const last = lines[i + want.length - 1] as string
    const end = before.endsWith('\n')
      ? (starts[i + want.length] ?? body.length)
      : (starts[i + want.length - 1] as number) + last.length - (last.endsWith('\r') ? 1 : 0)
    spans.push([starts[i] as number, end])
  }
  return spans
}

/** Up to NEAR_LINES numbered lines around the one that starts most like `before`'s first line. */
function nearestLines(body: string, before: string): string {
  const lines = body.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length === 0) return '(the file is empty)'
  const first = folded(before.split('\n').find((line) => line.trim()) ?? '').trim()
  let best = 0
  let bestLength = -1
  lines.forEach((line, index) => {
    const text = folded(line).trim()
    let length = 0
    while (length < text.length && text[length] === first[length]) length++
    if (length > bestLength) {
      best = index
      bestLength = length
    }
  })
  const from = Math.max(0, Math.min(best - 3, lines.length - NEAR_LINES))
  return lines
    .slice(from, from + NEAR_LINES)
    .map((line, index) => numbered(from + index + 1, line))
    .join('\n')
}

const notText = (abs: string, size: number) =>
  new ToolError(
    `${abs} is not UTF-8 text (${size} bytes).`,
    'Look at it with a command made for its format.',
  )

/** How many lines a piece of text spans: a final line break ends a line, it starts none. */
const lineCount = (text: string) =>
  text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)

/**
 * Lines `offset` to `offset + limit - 1` of a text file, numbered, at most READ_BYTES_MAX bytes and
 * whole lines, read as a stream so a big file is never all in memory; a line longer than LINE_MAX
 * keeps only its start. When it stops early it counts the file's lines from the raw bytes. The
 * run's `signal` stops it between chunks.
 */
async function numberedLines(
  abs: string,
  size: number,
  offset: number,
  limit: number,
  signal: AbortSignal,
  handle?: FileHandle,
) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const shown: string[] = []
  let seen = 0
  let bytes = 0
  let stopped = false
  let partial = ''
  /** After a stop: whether the bytes since the last line break hold a line not yet counted. */
  let open = false
  const take = (raw: string) => {
    seen++
    if (seen < offset) return
    const entry = numbered(seen, raw.endsWith('\r') ? raw.slice(0, -1) : raw)
    const cost = Buffer.byteLength(entry) + 1
    if (shown.length === limit || bytes + cost > READ_BYTES_MAX) {
      stopped = true
      return
    }
    bytes += cost
    shown.push(entry)
  }
  const stream = handle
    ? handle.createReadStream({ start: 0, autoClose: false })
    : createReadStream(abs)
  try {
    for await (const chunk of stream) {
      signal.throwIfAborted()
      const buffer = chunk as Buffer
      if (stopped) {
        let breaks = 0
        for (let at = buffer.indexOf(0x0a); at !== -1; at = buffer.indexOf(0x0a, at + 1)) breaks++
        seen += breaks
        if (buffer.length > 0) open = buffer.at(-1) !== 0x0a
        continue
      }
      const parts = (partial + decoder.decode(buffer, { stream: true })).split('\n')
      // Of a line still open only what can be shown is kept, and one more character to mark the cut.
      partial = (parts.pop() ?? '').slice(0, LINE_MAX + 1)
      for (let index = 0; index < parts.length; index++) {
        take(parts[index] as string)
        if (stopped) {
          seen += parts.length - 1 - index
          open = partial !== ''
          break
        }
      }
    }
    if (!stopped) {
      const rest = partial + decoder.decode()
      if (rest) take(rest)
    } else if (open) seen++
  } catch (error) {
    if (error instanceof TypeError) throw notText(abs, size)
    throw error
  } finally {
    stream.destroy()
  }
  if (seen === 0) return '[the file is empty]'
  if (shown.length === 0) return `[the file has ${seen} lines]`
  const last = offset + shown.length - 1
  return stopped
    ? `${shown.join('\n')}\n[lines ${offset}-${last} of ${seen}; continue with offset=${last + 1}]`
    : shown.join('\n')
}

/** `read`, `edit` and `write` on the person's files; relative paths resolve against `cwd()`. */
export function fileTools(env: ToolEnv, cwd: () => string): FunctionTool[] {
  /** Per absolute path, the file's version when this session last read, edited or wrote it. */
  const known = new Map<string, string>()

  /**
   * Without a guard: a file shown from outside the project goes to `env.sourced`, but not this session's own job
   * logs, which hold its commands' output (as bash_output shows it).
   */
  const sourceOutside = async (abs: string) => {
    if (!env.sourced) return
    const real = await realpath(abs).catch(() => abs)
    if (under(real, await realpath(env.cwd).catch(() => env.cwd))) return
    const state = await realpath(env.stateDir).catch(() => env.stateDir)
    if (dirname(real) === state && /^job-\d+\.log$/.test(basename(real))) return
    await env.sourced(real)
  }

  const read = tool({
    name: 'read',
    description:
      'Reads a text file and returns its lines, numbered from 1: ' +
      `${LINES_DEFAULT.toLocaleString('en-US')} lines from offset when limit is left out, at ` +
      `most ${READ_BYTES_MAX.toLocaleString('en-US')} bytes, a line longer than ` +
      `${LINE_MAX.toLocaleString('en-US')} characters cut; when it stops early it says where to ` +
      'continue. A PNG, JPEG or WebP picture up to ' +
      `${PICTURE_SIDE_MAX.toLocaleString('en-US')} pixels a side comes back as the picture. ` +
      'Any other file that is not UTF-8 text is refused.',
    inputSchema: z.object({
      path: PATH,
      offset: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('The first line to return; 1 when left out.'),
      limit: z.number().int().min(1).optional().describe('How many lines to return.'),
    }),
    execute: async ({ path, offset, limit }, { signal }) => {
      const abs = resolve(cwd(), path)
      // With a guard the file is the real one it judged, opened once and read only through that open.
      const checked = env.guard ? await env.guard.read(abs, signal) : undefined
      // A pipe or a device is refused before it is opened: opening one can wake a writer or a device.
      if (checked) await fileStat(abs, checked.path)
      // Without a guard and a source record nothing is awaited: the refusals stay as prompt as before.
      if (!checked && env.sourced) await sourceOutside(abs)
      const checkedHandle =
        checked && (await openChecked(abs, checked.path, constants.O_RDONLY, 'read'))
      try {
        if (checked && checkedHandle) sameFile(abs, checked, await checkedHandle.stat(), 'read')
        const found = checkedHandle ? await checkedHandle.stat() : await fileStat(abs)
        const size = found.size
        const head = Buffer.alloc(12)
        if (checkedHandle) await checkedHandle.read(head, 0, 12, 0)
        else {
          const handle = await open(abs, 'r')
          try {
            await handle.read(head, 0, 12, 0)
          } finally {
            await handle.close()
          }
        }
        const mime = pictureOf(head)
        if (mime === 'image/gif') {
          throw new ToolError(
            `${abs} is a GIF picture, which cannot be shown.`,
            'Convert it to PNG with a command and read that.',
          )
        }
        const result = mime
          ? await picture(abs, mime, size, checkedHandle)
          : await numberedLines(
              abs,
              size,
              offset ?? 1,
              Math.min(limit ?? LINES_DEFAULT, LINES_DEFAULT),
              signal,
              checkedHandle,
            )
        // Even part of a file counts as read: the model has seen its current version.
        known.set(checked?.path ?? abs, versionOf(found))
        return checked?.outside && typeof result === 'string'
          ? untrusted(result, checked.path)
          : result
      } finally {
        await checkedHandle?.close()
      }
    },
  })

  const edit = tool({
    name: 'edit',
    description:
      'Replaces old_string with new_string in a text file. old_string must match the file ' +
      'exactly, spaces and line breaks included, and only once unless replace_all is set. With ' +
      'no exact match, whole lines are matched once more with trailing whitespace ignored and ' +
      'typographic quotes, dashes and non-breaking spaces read as ASCII, if exactly one place ' +
      "matches. The file's line endings are kept. Returns how many lines were added and removed.",
    inputSchema: z.object({
      path: PATH,
      old_string: z.string().describe('The exact text to replace.'),
      new_string: z.string().describe('The text to put in its place.'),
      replace_all: z.boolean().optional().describe('Replace every match, not just one.'),
    }),
    execute: async ({ path, old_string, new_string, replace_all }, { signal }) => {
      const abs = resolve(cwd(), path)
      // With a guard the file is the real one it judged, read and written through one checked open. A missed
      // match shows the file's lines, so it is judged as read too: an outside file is a source, a .env asks.
      const target = env.guard ? await env.guard.write(abs, signal) : abs
      const checked = env.guard ? await env.guard.read(abs, signal) : undefined
      if (checked && checked.path !== target) {
        throw new ToolError(`${abs} changed while it was being written.`, 'Try again.')
      }
      // A pipe or a device is refused before it is opened: opening one can wake a writer or a device.
      if (checked) await fileStat(abs, target)
      const handle = checked
        ? await openChecked(abs, target, constants.O_RDWR, 'written')
        : undefined
      try {
        if (checked && handle) sameFile(abs, checked, await handle.stat(), 'written')
        const size = (handle ? await handle.stat() : await fileStat(abs)).size
        if (size > EDIT_BYTES_MAX) {
          throw new ToolError(
            `${abs} is ${size.toLocaleString('en-US')} bytes, more than the ` +
              `${EDIT_BYTES_MAX.toLocaleString('en-US')} edit takes.`,
            'Change it with a command (sed, a script) instead.',
          )
        }
        let text: string
        try {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            handle ? await handle.readFile() : await readFile(abs),
          )
        } catch (error) {
          if (error instanceof TypeError) throw notText(abs, size)
          throw error
        }
        // A file whose every line ends in CRLF is edited as LF and written back as CRLF.
        const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text)
        const lf = (value: string) => (crlf ? value.replaceAll('\r\n', '\n') : value)
        const body = lf(text)
        const before = lf(old_string)
        const after = lf(new_string)
        if (before === '') {
          throw new ToolError('old_string is empty.', 'Give the text to replace, or use write.')
        }
        if (before === after) {
          throw new ToolError('old_string and new_string are the same.', 'Give the change to make.')
        }
        const found = body.split(before).length - 1
        if (found > 1 && !replace_all) {
          throw new ToolError(
            `edit found ${found} matches of old_string in ${abs}.`,
            'Give more of the text around it so it matches once, or set replace_all.',
          )
        }
        let changed: string
        let tolerant = false
        if (found > 0) {
          const at = body.indexOf(before)
          changed = replace_all
            ? body.split(before).join(after)
            : body.slice(0, at) + after + body.slice(at + before.length)
        } else {
          const spans = tolerantSpans(body, before)
          if (spans.length > 1) {
            throw new ToolError(
              `edit found 0 exact matches of old_string in ${abs}, and ${spans.length} ` +
                'whitespace-tolerant ones.',
              'Give more of the text around it so it matches once.',
            )
          }
          const [span] = spans
          if (!span) {
            const applied =
              after && body.includes(after)
                ? '; the edit seems to be applied already, since new_string is in the file'
                : ''
            const near = nearestLines(body, before)
            if (!checked) await sourceOutside(abs)
            throw new ToolError(
              `edit found 0 matches of old_string in ${abs}${applied}.`,
              'Read the file and copy the text exactly, spaces and line breaks included. The ' +
                `lines nearest old_string's first line:\n${checked?.outside ? untrusted(near, checked.path) : near}`,
            )
          }
          changed = body.slice(0, span[0]) + after + body.slice(span[1])
          tolerant = true
        }
        // The snapshot is taken from the open file, never by name again.
        await env.beforeWrite?.(target, handle)
        const content = crlf ? changed.replaceAll('\n', '\r\n') : changed
        if (handle) {
          await replaceContent(handle, content)
          known.set(target, versionOf(await handle.stat()))
          // The bytes the edit found (the decoding was exact) and the bytes it left.
          await env.hands?.wrote(target, Buffer.from(text), Buffer.from(content))
        } else {
          await writeFile(abs, content)
          known.set(abs, versionOf(await stat(abs)))
        }
        const times = replace_all && found > 0 ? found : 1
        const counts = { added: lineCount(after) * times, removed: lineCount(before) * times }
        return tolerant
          ? {
              ...counts,
              note:
                'No exact match: a whitespace-tolerant match was used (whole lines, trailing ' +
                'whitespace ignored, typographic quotes, dashes and spaces read as ASCII).',
            }
          : counts
      } finally {
        await handle?.close()
      }
    },
  })

  const write = tool({
    name: 'write',
    description:
      'Writes content to a file, replacing it if it exists and creating missing folders. ' +
      'An existing file must have been read in this session since it last changed. ' +
      'Says whether the file was created or replaced.',
    inputSchema: z.object({
      path: PATH,
      content: z.string().describe("The file's whole new content."),
    }),
    execute: async ({ path, content }, { signal }) => {
      const abs = resolve(cwd(), path)
      // With a guard the file is the real one it judged; a link found there now was put there since.
      const target = env.guard ? await env.guard.write(abs, signal) : abs
      const found = await (env.guard ? lstat : stat)(target).catch(() => undefined)
      const unread = () =>
        new ToolError(
          `${abs} exists and has not been read in this session since it last changed.`,
          'To replace it, read it first, or use edit.',
        )
      if (found) {
        if (found.isSymbolicLink()) {
          throw new ToolError(`${abs} changed while it was being written.`, 'Try again.')
        }
        refuseSpecial(abs, found)
        // Writing over what the model has not seen would lose another's change.
        if (known.get(target) !== versionOf(found)) throw unread()
      }
      if (!env.guard) {
        await env.beforeWrite?.(target)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(abs, content)
        known.set(abs, versionOf(await stat(abs)))
        return `${found ? 'Replaced' : 'Created'} ${abs}.`
      }
      // A new file's snapshot says it was not there, without looking at the name again.
      if (!found) await env.beforeWrite?.(target, null)
      await mkdir(dirname(target), { recursive: true })
      // Opened without truncating, so nothing is lost before the open file is known to be the
      // checked one, and checked again as it is now; a new file must be this open's own.
      const handle = await openChecked(
        abs,
        target,
        found ? constants.O_RDWR : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        'written',
      )
      try {
        const now = await handle.stat()
        if (found) sameFile(abs, found, now, 'written')
        if ((found || now.size > 0) && known.get(target) !== versionOf(now)) throw unread()
        // The snapshot is taken from the open file, never by name again.
        if (found) await env.beforeWrite?.(target, handle)
        const old = found && env.hands ? await handle.readFile() : null
        await replaceContent(handle, content)
        known.set(target, versionOf(await handle.stat()))
        await env.hands?.wrote(target, old, Buffer.from(content))
      } finally {
        await handle.close()
      }
      return `${found ? 'Replaced' : 'Created'} ${abs}.`
    },
  })

  return [read, edit, write]
}
