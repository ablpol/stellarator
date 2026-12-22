// Tests for launcher.js, the `stellarator` package's bin, against a fake platform package whose
// binary is a shell script.   node --test release/npm/
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const LAUNCHER = new URL('./launcher.js', import.meta.url).pathname
const libc =
  process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
    ? '-musl'
    : ''
const PLATFORM = `stellarator-${process.platform}-${process.arch}${libc}`

const FAKE = `#!/bin/sh
case "$1" in
  exit7) exit 7 ;;
  term) kill -TERM $$ ;;
  pipe) kill -PIPE $$ ;;
  ints) n=0; trap 'n=$((n+1))' INT; echo ready; i=0
    while [ $i -lt 20 ]; do sleep 0.05; i=$((i+1)); done; echo "ints $n" ;;
  wait) trap 'echo got-term; exit 3' TERM; echo ready; while :; do sleep 0.05; done ;;
  *) echo "fake: $*" ;;
esac
`

const tmp = mkdtempSync(join(tmpdir(), 'stellarator-launcher-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

// <dir>/node_modules/stellarator/bin/stellarator.js, as npm lays it out, with the platform
// package beside it when `withPlatform`.
function install(name, withPlatform) {
  const dir = join(tmp, name)
  const launcher = join(dir, 'node_modules/stellarator/bin/stellarator.js')
  mkdirSync(join(launcher, '..'), { recursive: true })
  copyFileSync(LAUNCHER, launcher)
  writeFileSync(join(dir, 'node_modules/stellarator/package.json'), '{"type":"module"}')
  if (withPlatform) {
    const pkg = join(dir, 'node_modules', PLATFORM)
    mkdirSync(join(pkg, 'bin'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: PLATFORM, version: '0.0.0' }))
    writeFileSync(join(pkg, 'bin/stellarator'), FAKE)
    chmodSync(join(pkg, 'bin/stellarator'), 0o755)
  }
  return launcher
}

const good = install('good', true)
const env = { ...process.env, STELLARATOR_BINARY: '' }
const run = (launcher, args, extra = {}) =>
  spawnSync(process.execPath, [launcher, ...args], { encoding: 'utf8', env: { ...env, ...extra } })

test('passes the arguments through to the platform binary', () => {
  const result = run(good, ['hi', 'there --x'])
  assert.equal(result.stdout, 'fake: hi there --x\n')
  assert.equal(result.status, 0)
})

test("exits with the binary's exit code", () => {
  assert.equal(run(good, ['exit7']).status, 7)
})

test('dies by the signal that killed the binary', () => {
  const result = run(good, ['term'])
  assert.equal(result.signal, 'SIGTERM')
})

test('a child killed by SIGPIPE: exit 141, not 0', () => {
  const result = run(good, ['pipe'])
  assert.equal(result.status, 141)
})

// One ^C in a terminal reaches the whole foreground group: the binary must get it once, not
// again from the launcher.
const python = spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' })
test('one ^C in a terminal reaches the binary once', {
  skip: python.status === 0 ? false : 'python3 with pty is not available',
}, () => {
  const driver = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
out = b''
while b'ready' not in out:
    out += os.read(fd, 1024)
os.write(fd, b'\x03')
while True:
    try:
        chunk = os.read(fd, 1024)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode())
sys.exit(os.waitstatus_to_exitcode(status))
`
  const result = spawnSync('python3', ['-c', driver, process.execPath, good, 'ints'], {
    encoding: 'utf8',
    env,
    timeout: 20000,
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /ints 1\b/)
})

test('forwards SIGTERM to the binary while it runs', async () => {
  const child = spawn(process.execPath, [good, 'wait'], { env })
  let out = ''
  let sent = false
  child.stdout.on('data', (chunk) => {
    out += chunk
    if (sent || !out.includes('ready')) return
    sent = true
    child.kill('SIGTERM')
  })
  const [code] = await new Promise((resolve) => child.on('exit', (...a) => resolve(a)))
  assert.equal(code, 3)
  assert.match(out, /got-term/)
})

test('STELLARATOR_BINARY overrides the platform package', () => {
  const bin = join(tmp, 'own-binary')
  writeFileSync(bin, '#!/bin/sh\necho own "$@"\n')
  chmodSync(bin, 0o755)
  const result = run(install('override', false), ['a'], { STELLARATOR_BINARY: bin })
  assert.equal(result.stdout, 'own a\n')
})

test('a missing platform package: names it and the installer, exit 1, no stack trace', () => {
  const result = run(install('missing', false), ['hi'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, new RegExp(`${PLATFORM}\\b`))
  assert.ok(result.stderr.includes('curl -fsSL https://polytrope.ai/install.sh | bash'))
  assert.doesNotMatch(result.stderr, /\n\s+at /)
  assert.equal(result.stdout, '')
})

test('a binary that is not executable: says so, exit 1, no stack trace', () => {
  const bin = join(tmp, 'not-executable')
  writeFileSync(bin, '#!/bin/sh\necho no\n')
  chmodSync(bin, 0o644)
  const result = run(good, [], { STELLARATOR_BINARY: bin })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not executable/)
  assert.ok(result.stderr.includes(bin))
  assert.doesNotMatch(result.stderr, /\n\s+at /)
})
