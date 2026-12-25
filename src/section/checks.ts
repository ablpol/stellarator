// The project's own checks: which commands say the work is right, found in its manifest and never asked for, and what
// each of them still holds open, read from what it printed. Pure: whoever runs the commands does it under the same
// rules as any other command (run.ts).

import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

export interface Check {
  kind: 'test' | 'typecheck' | 'lint'
  /** The program it comes down to: `node --test`, `tsc`, `eslint`; a script of the project's own by its name. */
  name: string
  command: string
  /** The script behind the command, as the manifest has it: the agent may run it by that. */
  body?: string
}

/** One thing a check holds open: a failing test, a type error, a lint error. */
export interface OpenCheck {
  /** `Check.name`. */
  check: string
  name: string
  /** From the project's folder. */
  file?: string
  line?: number
  message?: string
}

const KINDS = ['test', 'typecheck', 'lint'] as const
/** The names a manifest gives each kind, the first found counts. */
const SCRIPTS: Record<Check['kind'], readonly string[]> = {
  test: ['test'],
  typecheck: ['typecheck', 'type-check', 'check-types', 'types', 'tsc'],
  lint: ['lint'],
}
/** What `npm init` writes in place of a test. */
const NO_TEST = /no test specified/

/** `NODE_ENV=test npx tsc --noEmit -p .` → `tsc`; `node --test x` → `node --test`. */
function programOf(script: string): string {
  const words = script
    .split(/&&|;|\|/)
    .at(-1)
    ?.trim()
    .split(/\s+/)
    .filter((word) => !/^\w+=/.test(word) && !/^(npx|bunx|exec|dlx|run|cross-env)$/.test(word))
  const [first = '', second = ''] = words ?? []
  if (/^(pnpm|npm|yarn|bun)$/.test(first) && second) return second
  const program = first.split('/').at(-1) ?? first
  if (program === 'node' && second === '--test') return 'node --test'
  return /^(python3?|cargo|go|make)$/.test(program) && second
    ? `${program} ${second === '-m' ? (words?.[2] ?? '') : second}`
    : program
}

/**
 * The checks of the project whose files `read` gives (null: no such file): one a kind, from the first manifest that
 * names it. None when nothing does.
 */
export function findChecks(read: (name: string) => string | null): Check[] {
  const found = new Map<Check['kind'], Check>()
  const add = (kind: Check['kind'], name: string, command: string, body?: string) => {
    if (!found.has(kind)) found.set(kind, { kind, name, command, ...(body && { body }) })
  }
  const pkg = read('package.json')
  if (pkg !== null) {
    let manifest: { scripts?: unknown; packageManager?: unknown } = {}
    try {
      manifest = JSON.parse(pkg) ?? {}
    } catch {
      // Not a manifest anything could run.
    }
    const scripts =
      manifest.scripts && typeof manifest.scripts === 'object'
        ? (manifest.scripts as Record<string, unknown>)
        : {}
    const named = /^(npm|pnpm|yarn|bun)@/.exec(String(manifest.packageManager ?? ''))?.[1]
    const manager =
      named ??
      (read('pnpm-lock.yaml') !== null
        ? 'pnpm'
        : read('yarn.lock') !== null
          ? 'yarn'
          : read('bun.lock') !== null || read('bun.lockb') !== null
            ? 'bun'
            : 'npm')
    for (const kind of KINDS) {
      const script = SCRIPTS[kind].find((name) => {
        const body = scripts[name]
        return typeof body === 'string' && body.trim() !== '' && !NO_TEST.test(body)
      })
      if (!script) continue
      const body = String(scripts[script]).trim()
      // `bun test` is bun's own runner, not the script.
      const run = script === 'test' && manager !== 'bun' ? 'test' : `run ${script}`
      const program = programOf(body)
      // A script of the project's own has no name but the one it is run by: `node` would be every script.
      const own = /^(node|python3?|sh|bash|deno|tsx|bun)$/.test(program)
      add(kind, own ? script : program, `${manager} ${run}`, body)
    }
  }
  const py = read('pyproject.toml')
  if (py !== null) {
    if (/\bpytest\b/.test(py)) add('test', 'pytest', 'python -m pytest -q')
    if (/^\[(tool\.mypy)/m.test(py)) add('typecheck', 'mypy', 'python -m mypy .')
    if (/^\[tool\.ruff/m.test(py)) add('lint', 'ruff', 'ruff check .')
  }
  if (read('Cargo.toml') !== null) {
    add('test', 'cargo test', 'cargo test --no-fail-fast')
    add('typecheck', 'cargo check', 'cargo check')
  }
  const make = read('Makefile')
  if (make !== null)
    for (const kind of KINDS) {
      const target = SCRIPTS[kind].find((name) => new RegExp(`^${name}\\s*:(?!=)`, 'm').test(make))
      if (target) add(kind, `make ${target}`, `make ${target}`)
    }
  return KINDS.flatMap((kind) => found.get(kind) ?? [])
}

/** `findChecks` on the folder `cwd`. */
export const checksIn = (cwd: string): Check[] =>
  findChecks((name) => {
    const path = join(cwd, name)
    // A lock file is only asked whether it is there.
    if (!existsSync(path)) return null
    if (/lock/.test(name)) return ''
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  })

/** Whether a command the agent ran is one of the checks, whole or in part: with it a lap ends. */
export function runsCheck(command: string, checks: readonly Check[]): boolean {
  const said = command.replace(/\s+/g, ' ')
  return checks.some(({ kind, name, command: own, body }) => {
    if (said.includes(own) || (body && said.includes(body))) return true
    if (
      // Named after its script, it says nothing by its name: `test` is a word of any command.
      (!body || programOf(body) === name) &&
      new RegExp(`(^|[\\s/;&|(])${literal(name)}($|[\\s;&|)])`).test(said)
    )
      return true
    return SCRIPTS[kind].some((script) =>
      new RegExp(`\\b(npm|pnpm|yarn|bun)( -\\S+( \\S+)?)*( run)? ${literal(script)}\\b`).test(said),
    )
  })
}
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether `command` is that check and nothing else, so its output says all the check would. */
export const isCheck = (command: string, check: Check): boolean => {
  const said = command.trim().replace(/\s+/g, ' ')
  return said === check.command || said === `${check.command} 2>&1` || said === check.body
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the escapes that colour a program's output
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
/** More than this says nothing a person could read; the count stays true. */
const MAX_LISTED = 2_000
/** A line longer than this is data, not a finding: read whole, a pattern could take minutes over it. */
const MAX_LINE = 2_000

/**
 * What a check that ended with `code` holds open. A failure whose output names nothing this can read is one open
 * check, with the last line it printed: it counts as open, and no number is made up for it.
 */
export function openOf(
  check: Check,
  ended: { code: number | null; output: string },
  cwd: string,
): OpenCheck[] {
  if (ended.code === 0) return []
  const text = ended.output.replace(ANSI, '').replace(/\r/g, '')
  const lines = text.split('\n').map((line) => line.slice(0, MAX_LINE))
  const read = check.kind === 'test' ? testsIn(lines) : []
  const found = read.length > 0 ? read : errorsIn(lines)
  const seen = new Set<string>()
  const open = found
    .filter((f) => {
      const key = `${f.file ?? ''}\0${f.line ?? ''}\0${f.name}\0${f.message ?? ''}`
      return !seen.has(key) && seen.add(key)
    })
    .slice(0, MAX_LISTED)
    .map((f): OpenCheck => {
      const file = f.file && place(f.file, cwd)
      return {
        check: check.name,
        name: f.name,
        ...(file && { file }),
        ...(f.line && { line: f.line }),
        ...(f.message && { message: f.message.trim().slice(0, 300) }),
      }
    })
  if (open.length > 0) return open
  const last = lines.findLast((line) => line.trim() && !/^\[|^npm (error|ERR!)/.test(line.trim()))
  return [
    {
      check: check.name,
      name:
        ended.code === null ? `${check.command} did not run to its end` : `${check.command} failed`,
      ...(last && { message: last.trim().slice(0, 300) }),
    },
  ]
}

/** A path as a check printed it, from the project's folder; none for one outside it. */
function place(path: string, cwd: string): string | undefined {
  const plain = path.replace(/^file:\/\//, '')
  const at = isAbsolute(plain) ? relative(cwd, plain) : plain.replace(/^\.\//, '')
  return at.startsWith('..') ? undefined : at
}

type Found = Omit<OpenCheck, 'check'>
const at = (text: string | undefined): Pick<Found, 'file' | 'line'> => {
  const m = /^(.*?):(\d+)(?::\d+)?$/.exec(text ?? '')
  return m ? { file: m[1] as string, line: Number(m[2]) } : {}
}

/** The failing tests a test run named. */
function testsIn(lines: string[]): Found[] {
  return [tap, nodeSpec, vitest, jest, pytest, cargo, go].reduce<Found[]>(
    (found, read) => (found.length > 0 ? found : read(lines)),
    [],
  )
}

/** TAP, as `node --test` writes it into a pipe: a suite that failed only by its subtests is not one more. */
function tap(lines: string[]): Found[] {
  const found: Found[] = []
  lines.forEach((line, i) => {
    const m = /^(\s*)not ok \d+(?: - (.*))?$/.exec(line)
    if (!m || /# (TODO|SKIP)\b/i.test(line)) return
    let file: Pick<Found, 'file' | 'line'> = {}
    let message: string | undefined
    let suite = false
    if (lines[i + 1]?.trim() === '---')
      for (let n = i + 2; n < lines.length && lines[n]?.trim() !== '...'; n++) {
        const field = /^\s+(location|error|failureType): (.*)$/.exec(lines[n] ?? '')
        if (!field) continue
        const value = (field[2] ?? '').replace(/^'(.*)'$/, '$1')
        if (field[1] === 'location') file = at(value)
        else if (field[1] === 'failureType') suite = value === 'subtestsFailed'
        else message ??= /^[|>]-?$/.test(value) ? lines[n + 1]?.trim() : value
      }
    if (!suite) found.push({ name: m[2] ?? 'a test', ...file, ...(message && { message }) })
  })
  return found
}

/** node's spec reporter: the failing tests once more at its end, each under where it is. */
function nodeSpec(lines: string[]): Found[] {
  const from = lines.findIndex((line) => /^✖ failing tests:/.test(line))
  if (from < 0) return []
  const found: Found[] = []
  for (let i = from + 1; i < lines.length; i++) {
    const where = /^test at (.*)$/.exec(lines[i] ?? '')
    const name = /^✖ (.*?)(?: \([\d.]+ms\))?$/.exec(lines[i + 1] ?? '')
    if (!where || !name) continue
    const message = lines[i + 2]?.trim()
    found.push({ name: name[1] ?? '', ...at(where[1]), ...(message && { message }) })
  }
  return found
}

function vitest(lines: string[]): Found[] {
  const found: Found[] = []
  lines.forEach((line, i) => {
    const m = /^\s*FAIL\s+(?:\|[^|]*\|\s+)?(\S+)(?: > (.*)| \[ .* \])$/.exec(line)
    if (!m) return
    const rest = lines.slice(i + 1, i + 40)
    const end = rest.findIndex((l) => /^\s*FAIL\s|^⎯+\[/.test(l))
    const of = end < 0 ? rest : rest.slice(0, end)
    const spot = of
      .map((l) => /^\s*❯ (?:.* )?(\S+?):(\d+):\d+$/.exec(l))
      .find((l) => l?.[1] === m[1])
    const message = of.find((l) => l.trim())?.trim()
    found.push({
      name: m[2] ?? m[1] ?? '',
      file: m[1] as string,
      ...(spot && { line: Number(spot[2]) }),
      ...(message && { message }),
    })
  })
  // A test that failed for the same reason as another shares its lines: each still counts, once.
  return found.filter(
    (f, i) => found.findIndex((g) => g.name === f.name && g.file === f.file) === i,
  )
}

function jest(lines: string[]): Found[] {
  const found: Found[] = []
  let file: string | undefined
  lines.forEach((line, i) => {
    const suite = /^\s*FAIL\s+(\S+)/.exec(line)
    if (suite) file = suite[1]
    const m = /^\s+● (.+)$/.exec(line)
    if (!m || !file) return
    const name = m[1] ?? ''
    if (found.some((f) => f.name === name && f.file === file)) return
    const message = lines.slice(i + 1, i + 6).find((l) => l.trim())
    found.push({ name, file, ...(message && { message: message.trim() }) })
  })
  return found
}

function pytest(lines: string[]): Found[] {
  return lines.flatMap((line): Found[] => {
    const m = /^(?:FAILED|ERROR) (\S+?)(?:::(\S.*?))?(?: - (.*))?$/.exec(line)
    if (!m || !/\.py$/.test(m[1] ?? '')) return []
    return [{ name: m[2] ?? m[1] ?? '', file: m[1] as string, ...(m[3] && { message: m[3] }) }]
  })
}

function cargo(lines: string[]): Found[] {
  return lines.flatMap((line): Found[] => {
    const m = /^test (\S+) \.\.\. FAILED$/.exec(line)
    if (!m) return []
    const from = lines.findIndex(
      (l) => l.startsWith(`thread '${m[1]}'`) && l.includes('panicked at'),
    )
    const where = /panicked at (\S+?):?$/.exec(lines[from] ?? '')
    const message = from < 0 ? undefined : lines[from + 1]?.trim()
    return [{ name: m[1] ?? '', ...at(where?.[1]), ...(message && { message }) }]
  })
}

function go(lines: string[]): Found[] {
  const found: Found[] = []
  lines.forEach((line, i) => {
    const m = /^(\s*)--- FAIL: (\S+)/.exec(line)
    if (!m) return
    // A test that failed by a subtest is the parent of the next line's.
    if (/^\s+--- FAIL: /.test(lines[i + 1] ?? '') && !m[1]) return
    const said = /^\s+(\S+\.go):(\d+): (.*)$/.exec(lines[i + 1] ?? '')
    found.push({
      name: m[2] ?? '',
      ...(said && { file: said[1] as string, line: Number(said[2]), message: said[3] as string }),
    })
  })
  return found
}

/** The errors a type checker or a linter named, warnings left out. */
function errorsIn(lines: string[]): Found[] {
  const found: Found[] = []
  let file: string | undefined
  lines.forEach((line, i) => {
    // tsc, plain and pretty.
    const ts =
      /^(\S.*?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(line) ??
      /^(\S.*?):(\d+):\d+ - error (TS\d+): (.*)$/.exec(line)
    if (ts) {
      found.push({
        name: ts[3] ?? '',
        file: ts[1] as string,
        line: Number(ts[2]),
        message: ts[4] as string,
      })
      return
    }
    // rustc and clippy: the place is on a line of its own.
    const rust = /^error(?:\[(E\d+)\])?: (.*)$/.exec(line)
    if (rust) {
      const spot = lines.slice(i + 1, i + 6).map((l) => /^\s*--> (.*)$/.exec(l)?.[1])
      const where = at(spot.find(Boolean))
      if (where.file) found.push({ name: rust[1] ?? 'error', ...where, message: rust[2] as string })
      return
    }
    // biome: a heading, then × and what is wrong.
    const biome =
      /^(\S+?)(?::(\d+):\d+)? (lint|format|assist|parse|organizeImports)\S*(?:\s.*)?$/.exec(line)
    if (biome) {
      const said = lines.slice(i + 1, i + 4).find((l) => l.trim())
      const wrong = /^\s*[×✖] (.*)$/.exec(said ?? '')
      if (wrong)
        found.push({
          name: line.split(/\s+/)[1] ?? '',
          file: biome[1] as string,
          ...(biome[2] && { line: Number(biome[2]) }),
          message: wrong[1] as string,
        })
      return
    }
    // eslint: the file, then its errors under it.
    const es = /^\s+(\d+):\d+\s+error\s+(.*?)(?:\s{2,}(\S+))?$/.exec(line)
    if (es && file) {
      found.push({ name: es[3] ?? 'error', file, line: Number(es[1]), message: es[2] as string })
      return
    }
    // mypy, ruff, flake8, go vet and most others.
    const other = /^(\S+?\.\w+):(\d+)(?::\d+)?:\s+(.*)$/.exec(line)
    if (other) {
      const said = other[3] ?? ''
      if (/^(note|warning|info)\b/i.test(said)) return
      const code = /^(?:error:\s*)?([A-Z]+\d+)\b/.exec(said)?.[1] ?? /\[([\w-]+)\]$/.exec(said)?.[1]
      found.push({
        name: code ?? 'error',
        file: other[1] as string,
        line: Number(other[2]),
        message: said.replace(/^error:\s*/, ''),
      })
      return
    }
    // ruff's own long form: the code and the words, then where.
    const ruff = /^([A-Z]+\d+) (?:\[\*\] )?(.*)$/.exec(line)
    const spot = ruff && /^\s*--> (.*)$/.exec(lines[i + 1] ?? '')?.[1]
    if (ruff && spot) found.push({ name: ruff[1] ?? '', ...at(spot), message: ruff[2] as string })
    if (/^\S.*\.\w+$/.test(line)) file = line.trim()
  })
  return found
}
