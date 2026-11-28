// Writes the npm packages for a release from its binaries:
//   <out>/stellarator/                 the launcher: package.json, bin/stellarator.js, README, LICENSE
//   <out>/stellarator-<target>/        one per binary present: package.json, bin/stellarator, LICENSE
//
//   node release/npm/assemble.mjs --version <v> --artifacts <dir> --out <dir> [--repo owner/name]
//
// The repository defaults to GITHUB_REPOSITORY, then ablpol/stellarator; npm provenance needs it
// to match the repository that builds. No package has install scripts.
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const TARGETS = {
  'linux-x64': { os: ['linux'], cpu: ['x64'], libc: ['glibc'] },
  'linux-arm64': { os: ['linux'], cpu: ['arm64'], libc: ['glibc'] },
  'linux-x64-musl': { os: ['linux'], cpu: ['x64'], libc: ['musl'] },
  'linux-arm64-musl': { os: ['linux'], cpu: ['arm64'], libc: ['musl'] },
  'darwin-x64': { os: ['darwin'], cpu: ['x64'] },
  'darwin-arm64': { os: ['darwin'], cpu: ['arm64'] },
}
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/
const here = new URL('.', import.meta.url).pathname
const root = join(here, '../..')

function fail(message) {
  process.stderr.write(`assemble: ${message}\n`)
  process.exit(1)
}

let values
try {
  ;({ values } = parseArgs({
    options: {
      version: { type: 'string' },
      artifacts: { type: 'string' },
      out: { type: 'string' },
      repo: { type: 'string' },
    },
  }))
} catch (error) {
  fail(error.message)
}
const { version, artifacts, out } = values
const repo = values.repo || process.env.GITHUB_REPOSITORY || 'ablpol/stellarator'
if (!version || !artifacts || !out) {
  fail('usage: assemble.mjs --version <v> --artifacts <dir> --out <dir> [--repo owner/name]')
}
if (!VERSION.test(version)) fail(`not a version: ${version} (expected 1.2.3 or 1.2.3-rc.1)`)
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(`not a repository: ${repo} (expected owner/name)`)

const present = Object.keys(TARGETS).filter((t) => existsSync(join(artifacts, `stellarator-${t}`)))
if (present.length === 0) fail(`no stellarator-<target> binaries in ${artifacts}`)

const common = {
  version,
  license: 'Apache-2.0',
  repository: { type: 'git', url: `git+https://github.com/${repo}.git` },
  homepage: 'https://polytrope.ai/stellarator',
}
const write = (dir, pkg) => {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  copyFileSync(join(root, 'LICENSE'), join(dir, 'LICENSE'))
}

for (const target of present) {
  const name = `stellarator-${target}`
  const dir = join(out, name)
  write(dir, {
    name,
    ...common,
    description: `The Stellarator binary for ${target}, run by the stellarator package.`,
    ...TARGETS[target],
    files: ['bin/stellarator'],
  })
  copyFileSync(join(artifacts, name), join(dir, 'bin/stellarator'))
  chmodSync(join(dir, 'bin/stellarator'), 0o755)
}

const launcher = join(out, 'stellarator')
write(launcher, {
  name: 'stellarator',
  ...common,
  description: 'Stellarator, the terminal agent from Polytrope.',
  type: 'module',
  bin: { stellarator: 'bin/stellarator.js', stella: 'bin/stellarator.js' },
  files: ['bin/stellarator.js'],
  engines: { node: '>=18' },
  optionalDependencies: Object.fromEntries(
    Object.keys(TARGETS).map((t) => [`stellarator-${t}`, version]),
  ),
})
copyFileSync(join(here, 'launcher.js'), join(launcher, 'bin/stellarator.js'))
chmodSync(join(launcher, 'bin/stellarator.js'), 0o755)
if (existsSync(join(root, 'README.md'))) {
  copyFileSync(join(root, 'README.md'), join(launcher, 'README.md'))
}
