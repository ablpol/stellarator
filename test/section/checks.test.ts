import { describe, expect, it } from 'vitest'
import { type Check, findChecks, isCheck, openOf, runsCheck } from '../../src/section/checks.js'

const from = (files: Record<string, string>) => findChecks((name) => files[name] ?? null)
const pkg = (scripts: Record<string, string>, more = {}) => JSON.stringify({ scripts, ...more })
const check = (kind: Check['kind'], name: string, command = name): Check => ({
  kind,
  name,
  command,
})
const failed = (c: Check, output: string, cwd = '/p') => openOf(c, { code: 1, output }, cwd)

describe('findChecks', () => {
  it('finds the test, the type check and the lint of a package.json, named by their program', () => {
    const found = from({
      'package.json': pkg({ test: 'node --test', typecheck: 'tsc --noEmit', lint: 'npx eslint .' }),
    })
    expect(found).toEqual([
      { kind: 'test', name: 'node --test', command: 'npm test', body: 'node --test' },
      { kind: 'typecheck', name: 'tsc', command: 'npm run typecheck', body: 'tsc --noEmit' },
      { kind: 'lint', name: 'eslint', command: 'npm run lint', body: 'npx eslint .' },
    ])
  })
  it('runs them with the package manager the project uses', () => {
    const scripts = { test: 'vitest run' }
    expect(from({ 'package.json': pkg(scripts), 'pnpm-lock.yaml': '' })[0]?.command).toBe(
      'pnpm test',
    )
    expect(
      from({ 'package.json': pkg(scripts, { packageManager: 'yarn@4.1.0' }) })[0]?.command,
    ).toBe('yarn test')
    expect(from({ 'package.json': pkg(scripts), 'bun.lock': '' })[0]?.command).toBe('bun run test')
  })
  it('takes the test npm writes for none, and a broken manifest too', () => {
    const none = 'echo "Error: no test specified" && exit 1'
    expect(from({ 'package.json': pkg({ test: none }) })).toEqual([])
    expect(from({ 'package.json': '{' })).toEqual([])
    expect(from({ 'package.json': '{"scripts":[1]}' })).toEqual([])
    expect(from({})).toEqual([])
  })
  it('reads pyproject.toml, Cargo.toml and a Makefile', () => {
    const py = '[tool.pytest.ini_options]\n[tool.mypy]\n[tool.ruff]\n'
    expect(from({ 'pyproject.toml': py }).map((c) => c.name)).toEqual(['pytest', 'mypy', 'ruff'])
    expect(from({ 'Cargo.toml': '[package]' }).map((c) => c.command)).toEqual([
      'cargo test --no-fail-fast',
      'cargo check',
    ])
    expect(from({ Makefile: 'test:\n\tx\nlint := y\n' }).map((c) => c.command)).toEqual([
      'make test',
    ])
  })
  it('fills only the kinds the first manifest left out from the next', () => {
    const found = from({ 'package.json': pkg({ test: 'jest' }), Makefile: 'test:\n\nlint:\n' })
    expect(found.map((c) => c.command)).toEqual(['npm test', 'make lint'])
  })
})

describe('runsCheck', () => {
  const checks = from({ 'package.json': pkg({ test: 'node --test', typecheck: 'tsc --noEmit' }) })
  it.each([
    'npm test',
    'npm run test -- --watch=false',
    'npm test 2>&1 | tail -20',
    'node --test test/tax.test.js',
    'npx tsc -p .',
    'cd /p && npm --silent test',
  ])('takes %s for a check', (command) => expect(runsCheck(command, checks)).toBe(true))
  it.each(['ls', 'npm install', 'cat tsconfig.json', 'git log --grep test', 'echo tscx'])(
    'does not take %s for one',
    (command) => expect(runsCheck(command, checks)).toBe(false),
  )
  it("a script of the project's own is known by the script that runs it, not by its program", () => {
    const own = from({ 'package.json': pkg({ lint: 'node tools/lint.js' }) })
    expect(own.map((c) => c.name)).toEqual(['lint'])
    expect(runsCheck('npm run lint', own)).toBe(true)
    expect(runsCheck('node tools/lint.js --fix', own)).toBe(true)
    expect(runsCheck('node tools/build.js', own)).toBe(false)
    expect(runsCheck('cat docs/lint notes', own)).toBe(false)
  })
  it('knows a command that is the whole check from one that is a part of it', () => {
    const [test] = checks as [Check]
    expect(isCheck('npm test', test)).toBe(true)
    expect(isCheck(' node   --test ', test)).toBe(true)
    expect(isCheck('npm test 2>&1', test)).toBe(true)
    expect(isCheck('npm test | tail -5', test)).toBe(false)
    expect(isCheck('node --test test/a.test.js', test)).toBe(false)
  })
})

describe('openOf', () => {
  const test = check('test', 'node --test', 'npm test')
  it('holds nothing open after a check that passed, whatever it printed', () => {
    expect(openOf(test, { code: 0, output: 'not ok 1 - x' }, '/p')).toEqual([])
  })
  it('counts a failure it cannot read as one, with its last line', () => {
    expect(failed(test, 'boom\nsegmentation fault\n\n')).toEqual([
      { check: 'node --test', name: 'npm test failed', message: 'segmentation fault' },
    ])
    expect(openOf(test, { code: null, output: '' }, '/p')).toEqual([
      { check: 'node --test', name: 'npm test did not run to its end' },
    ])
  })
  it('reads TAP, its failing suites counted by their tests', () => {
    const out = `TAP version 13
# Subtest: totals
    not ok 1 - rounds per line
      ---
      duration_ms: 1.2
      location: '/p/test/total.test.js:7:3'
      failureType: 'testCodeFailure'
      error: 'expected 1249, got 1250'
      ...
    ok 2 - adds
    not ok 3 - later # TODO
    1..3
not ok 1 - totals
  ---
  location: '/p/test/total.test.js:5:1'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  ...
not ok 2 - loads
  ---
  error: |-
    Cannot find module
  ...
`
    expect(failed(test, out)).toEqual([
      {
        check: 'node --test',
        name: 'rounds per line',
        file: 'test/total.test.js',
        line: 7,
        message: 'expected 1249, got 1250',
      },
      { check: 'node --test', name: 'loads', message: 'Cannot find module' },
    ])
  })
  it("reads node's spec reporter from its own list of failures", () => {
    const out = `✖ sum (0.9ms)
ℹ fail 1

✖ failing tests:

test at cart.test.js:4:1
✖ sum (0.9ms)
  AssertionError [ERR_ASSERTION]: 2 == 3
`
    expect(failed(test, out)).toEqual([
      {
        check: 'node --test',
        name: 'sum',
        file: 'cart.test.js',
        line: 4,
        message: 'AssertionError [ERR_ASSERTION]: 2 == 3',
      },
    ])
  })
  it('reads vitest, jest, pytest, cargo and go', () => {
    const vitest = `\u001b[31m FAIL \u001b[39m src/a.test.ts > sums > adds
AssertionError: expected 1 to be 2
 ❯ src/a.test.ts:9:12
⎯⎯[1/2]⎯
 FAIL  src/b.test.ts [ src/b.test.ts ]
Error: Cannot find package
`
    expect(failed(check('test', 'vitest'), vitest)).toMatchObject([
      { name: 'sums > adds', file: 'src/a.test.ts', line: 9 },
      { name: 'src/b.test.ts', message: 'Error: Cannot find package' },
    ])
    const jest = `FAIL src/a.test.js
  ● sums › adds

    expected 2

Summary of all failing tests
FAIL src/a.test.js
  ● sums › adds
`
    expect(failed(check('test', 'jest'), jest)).toEqual([
      { check: 'jest', name: 'sums › adds', file: 'src/a.test.js', message: 'expected 2' },
    ])
    const pytest = 'FAILED tests/test_a.py::T::test_x[1] - assert 1 == 2\nERROR tests/test_b.py\n'
    expect(failed(check('test', 'pytest'), pytest)).toMatchObject([
      { name: 'T::test_x[1]', file: 'tests/test_a.py', message: 'assert 1 == 2' },
      { name: 'tests/test_b.py', file: 'tests/test_b.py' },
    ])
    const cargo = `test tests::adds ... FAILED
thread 'tests::adds' panicked at src/lib.rs:12:9:
assertion failed
`
    expect(failed(check('test', 'cargo test'), cargo)).toMatchObject([
      { name: 'tests::adds', file: 'src/lib.rs', line: 12, message: 'assertion failed' },
    ])
    const go = `--- FAIL: TestAll (0.00s)
    --- FAIL: TestAll/one (0.00s)
        a_test.go:9: got 1
--- FAIL: TestB (0.00s)
    b_test.go:3: no
`
    expect(failed(check('test', 'go test'), go)).toMatchObject([
      { name: 'TestAll/one', file: 'a_test.go', line: 9 },
      { name: 'TestB', message: 'no' },
    ])
  })
  it('reads tsc, eslint, biome, ruff, mypy and rustc, and leaves warnings out', () => {
    const tsc = 'src/a.ts(3,5): error TS2322: No.\nsrc/b.ts:4:1 - error TS1005: Yes.\n'
    expect(failed(check('typecheck', 'tsc'), tsc)).toEqual([
      { check: 'tsc', name: 'TS2322', file: 'src/a.ts', line: 3, message: 'No.' },
      { check: 'tsc', name: 'TS1005', file: 'src/b.ts', line: 4, message: 'Yes.' },
    ])
    const eslint = `
/p/src/a.js
  1:1   warning  Odd     no-odd
  2:10  error    'x' is unused  no-unused-vars

✖ 2 problems
`
    expect(failed(check('lint', 'eslint'), eslint)).toEqual([
      {
        check: 'eslint',
        name: 'no-unused-vars',
        file: 'src/a.js',
        line: 2,
        message: "'x' is unused",
      },
    ])
    const biome = `src/a.ts:3:7 lint/style/useConst ━━━━━

  × This let is never changed.

src/b.ts:1:1 lint/x ━━━

  ! A warning.
`
    expect(failed(check('lint', 'biome'), biome)).toEqual([
      {
        check: 'biome',
        name: 'lint/style/useConst',
        file: 'src/a.ts',
        line: 3,
        message: 'This let is never changed.',
      },
    ])
    expect(failed(check('lint', 'ruff'), 'a.py:1:1: F401 `os` unused\n')).toMatchObject([
      { name: 'F401', file: 'a.py', line: 1 },
    ])
    expect(failed(check('lint', 'ruff'), 'F401 [*] `os` unused\n --> a.py:1:8\n')).toMatchObject([
      { name: 'F401', file: 'a.py', line: 1 },
    ])
    const mypy = 'a.py:2: error: Bad type  [arg-type]\na.py:3: note: See\n'
    expect(failed(check('typecheck', 'mypy'), mypy)).toMatchObject([{ name: 'arg-type', line: 2 }])
    const rust = 'error[E0308]: mismatched\n --> src/lib.rs:5:9\nerror: could not compile `x`\n'
    expect(failed(check('typecheck', 'cargo check'), rust)).toEqual([
      { check: 'cargo check', name: 'E0308', file: 'src/lib.rs', line: 5, message: 'mismatched' },
    ])
  })
  it('names one thing once and no file outside the project', () => {
    const tsc = '../x/a.ts(3,5): error TS1: No.\n../x/a.ts(3,5): error TS1: No.\n'
    expect(failed(check('typecheck', 'tsc'), tsc)).toEqual([
      { check: 'tsc', name: 'TS1', line: 3, message: 'No.' },
    ])
  })
  it('takes no longer over a line no person wrote', () => {
    const said = `a.js\n  1:1  error  ${' '.repeat(200_000)}a b\n${'\x1b]8;;'.repeat(50_000)}`
    const from = performance.now()
    expect(failed(check('lint', 'eslint'), said)).toMatchObject([{ file: 'a.js', line: 1 }])
    expect(performance.now() - from).toBeLessThan(1_000)
  })
  it('reads through links and colours a program draws', () => {
    const said = '\x1b]8;;file:///x\x1b\\src/a.ts\x1b]8;;\x1b\\(3,5): \x1b[31merror\x1b[0m TS1: No.'
    expect(failed(check('typecheck', 'tsc'), said)).toMatchObject([{ file: 'src/a.ts', line: 3 }])
  })
})
