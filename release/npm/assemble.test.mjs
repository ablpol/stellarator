// Tests for assemble.mjs: the npm packages it writes, and a real `npm pack` and install of them.
//   node --test release/npm/
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const ASSEMBLE = new URL('./assemble.mjs', import.meta.url).pathname
const LICENSE = new URL('../../LICENSE', import.meta.url).pathname
const TARGETS = {
  'linux-x64': ['linux', 'x64', 'glibc'],
  'linux-arm64': ['linux', 'arm64', 'glibc'],
  'linux-x64-musl': ['linux', 'x64', 'musl'],
  'linux-arm64-musl': ['linux', 'arm64', 'musl'],
  'darwin-x64': ['darwin', 'x64'],
  'darwin-arm64': ['darwin', 'arm64'],
}
const VERSION = '0.0.0-test.1'

const tmp = mkdtempSync(join(tmpdir(), 'stellarator-assemble-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const artifacts = join(tmp, 'artifacts')
mkdirSync(artifacts)
for (const target of Object.keys(TARGETS)) {
  writeFileSync(join(artifacts, `stellarator-${target}`), `#!/bin/sh\necho "${target}: $*"\n`)
}
writeFileSync(join(artifacts, 'SHA256SUMS'), 'not a package\n')

const assemble = (...args) =>
  spawnSync(process.execPath, [ASSEMBLE, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REPOSITORY: '' },
  })
const out = join(tmp, 'out')
const made = assemble('--version', VERSION, '--artifacts', artifacts, '--out', out, '--repo', 'o/r')
const read = (name) => JSON.parse(readFileSync(join(out, name, 'package.json'), 'utf8'))
const repository = { type: 'git', url: 'git+https://github.com/o/r.git' }

test('assembles the launcher and the six platform packages', () => {
  assert.equal(made.status, 0, made.stderr)
  const names = Object.keys(TARGETS).map((t) => `stellarator-${t}`)
  assert.deepEqual(
    execFileSync('ls', [out], { encoding: 'utf8' }).trim().split('\n').sort(),
    ['stellarator', ...names].sort(),
  )
})

test('the launcher package', () => {
  const pkg = read('stellarator')
  assert.equal(pkg.name, 'stellarator')
  assert.equal(pkg.version, VERSION)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'Apache-2.0')
  assert.deepEqual(pkg.repository, repository)
  assert.deepEqual(pkg.bin, { stellarator: 'bin/stellarator.js', stella: 'bin/stellarator.js' })
  assert.deepEqual(pkg.engines, { node: '>=18' })
  assert.equal('scripts' in pkg, false)
  assert.deepEqual(
    pkg.optionalDependencies,
    Object.fromEntries(Object.keys(TARGETS).map((t) => [`stellarator-${t}`, VERSION])),
  )
  assert.equal(
    readFileSync(join(out, 'stellarator/bin/stellarator.js'), 'utf8'),
    readFileSync(new URL('./launcher.js', import.meta.url), 'utf8'),
  )
  assert.equal(
    readFileSync(join(out, 'stellarator/LICENSE'), 'utf8'),
    readFileSync(LICENSE, 'utf8'),
  )
  assert.ok(existsSync(join(out, 'stellarator/README.md')))
})

test('each platform package', () => {
  for (const [target, [os, cpu, libc]] of Object.entries(TARGETS)) {
    const name = `stellarator-${target}`
    const pkg = read(name)
    assert.equal(pkg.name, name)
    assert.equal(pkg.version, VERSION)
    assert.deepEqual(pkg.os, [os])
    assert.deepEqual(pkg.cpu, [cpu])
    assert.deepEqual(pkg.libc, libc ? [libc] : undefined, name)
    assert.deepEqual(pkg.files, ['bin/stellarator'])
    assert.equal(pkg.license, 'Apache-2.0')
    assert.deepEqual(pkg.repository, repository)
    assert.equal('scripts' in pkg, false)
    assert.equal('bin' in pkg, false)
    const bin = join(out, name, 'bin/stellarator')
    assert.equal(statSync(bin).mode & 0o777, 0o755)
    assert.equal(readFileSync(bin, 'utf8'), readFileSync(join(artifacts, name), 'utf8'))
    assert.equal(readFileSync(join(out, name, 'LICENSE'), 'utf8'), readFileSync(LICENSE, 'utf8'))
  }
})

test('the repository defaults to GITHUB_REPOSITORY, then ablpol/stellarator', () => {
  const plain = join(tmp, 'plain')
  assert.equal(assemble('--version', VERSION, '--artifacts', artifacts, '--out', plain).status, 0)
  const url = JSON.parse(readFileSync(join(plain, 'stellarator/package.json'), 'utf8')).repository
    .url
  assert.equal(url, 'git+https://github.com/ablpol/stellarator.git')
  const fromEnv = join(tmp, 'env')
  spawnSync(
    process.execPath,
    [ASSEMBLE, '--version', VERSION, '--artifacts', artifacts, '--out', fromEnv],
    {
      env: { ...process.env, GITHUB_REPOSITORY: 'a/b' },
    },
  )
  const envUrl = JSON.parse(
    readFileSync(join(fromEnv, 'stellarator-linux-x64/package.json'), 'utf8'),
  ).repository.url
  assert.equal(envUrl, 'git+https://github.com/a/b.git')
})

test('refuses a bad version, a bad repository, missing arguments and an empty artifacts folder', () => {
  const empty = join(tmp, 'empty')
  mkdirSync(empty)
  for (const args of [
    ['--version', 'v1.2.3', '--artifacts', artifacts, '--out', join(tmp, 'x1')],
    ['--version', '1.2', '--artifacts', artifacts, '--out', join(tmp, 'x2')],
    [
      '--version',
      '1.2.3',
      '--artifacts',
      artifacts,
      '--out',
      join(tmp, 'x3'),
      '--repo',
      'no-slash',
    ],
    ['--version', '1.2.3', '--artifacts', artifacts],
    ['--version', '1.2.3', '--artifacts', empty, '--out', join(tmp, 'x4')],
    ['--version', '1.2.3', '--artifacts', artifacts, '--out', join(tmp, 'x5'), '--bogus', 'x'],
  ]) {
    const result = assemble(...args)
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, /^assemble: /, args.join(' '))
  }
})

test('npm pack and install of the assembled packages runs the binary through `stella`', () => {
  const libc =
    process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
      ? '-musl'
      : ''
  const target = `${process.platform}-${process.arch}${libc}`
  assert.ok(target in TARGETS, `no package for this machine: ${target}`)
  chmodSync(join(out, `stellarator-${target}/bin/stellarator`), 0o755)
  const packs = join(tmp, 'packs')
  mkdirSync(packs)
  const npm = (...args) =>
    execFileSync('npm', [...args, '--no-audit', '--no-fund', '--loglevel=error'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        npm_config_cache: join(tmp, 'npm-cache'),
        npm_config_update_notifier: 'false',
      },
    })
  const tarballs = ['stellarator', `stellarator-${target}`].map((name) =>
    join(packs, npm('pack', join(out, name), '--pack-destination', packs).trim().split('\n').pop()),
  )
  const prefix = join(tmp, 'prefix')
  npm('install', '--global', '--prefix', prefix, '--offline', ...tarballs)
  assert.equal(
    execFileSync(join(prefix, 'bin/stella'), ['hi'], { encoding: 'utf8' }),
    `${target}: hi\n`,
  )
  assert.equal(
    execFileSync(join(prefix, 'bin/stellarator'), ['--version'], { encoding: 'utf8' }),
    `${target}: --version\n`,
  )
})
