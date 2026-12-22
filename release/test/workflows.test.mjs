// Shape checks for the GitHub workflows, read as plain text: pinned actions, least permissions,
// the tag and main triggers, what the attestation covers, no token, drafts published only when complete,
// and no expression expanded inside a shell script.   node --test release/test/workflows.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (name) =>
  readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8')
const files = { 'test.yml': read('test.yml'), 'release.yml': read('release.yml') }
const release = files['release.yml']

// The text of each job: from `  <name>:` under `jobs:` to the next job.
function jobs(text) {
  const body = text.slice(text.indexOf('\njobs:\n'))
  const out = {}
  for (const part of body.split(/\n(?= {2}[\w-]+:\n)/).slice(1)) {
    out[/^ {2}([\w-]+):/.exec(part)[1]] = part
  }
  return out
}
const releaseJobs = jobs(release)

// The `permissions:` block of a job, as { scope: level }.
function permissions(job) {
  const block = /\n {4}permissions:\n((?: {6}[\w-]+: \w+\n)+)/.exec(job)
  assert.ok(block, 'job has a permissions block')
  return Object.fromEntries(
    block[1]
      .trim()
      .split('\n')
      .map((l) => l.trim().split(': ')),
  )
}

// Every line of every `run:` script.
function runLines(text) {
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run:(.*)$/.exec(lines[i])
    if (!m) continue
    out.push(m[2])
    const indent = m[1].length
    while (
      i + 1 < lines.length &&
      (lines[i + 1].trim() === '' || /^\s*/.exec(lines[i + 1])[0].length > indent + 2)
    ) {
      out.push(lines[++i])
    }
  }
  return out
}

test('every action is pinned to a full commit with its tag in a comment', () => {
  for (const [name, text] of Object.entries(files)) {
    for (const line of text.split('\n').filter((l) => /^\s*(- )?uses:/.test(l))) {
      if (/uses: \.\/\.github\/workflows\/[\w-]+\.yml$/.test(line)) continue
      assert.match(line, /uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${name}: ${line}`)
    }
  }
})

test('no permissions by default; each job only what it needs', () => {
  for (const [name, text] of Object.entries(files)) {
    assert.match(text, /\npermissions: \{\}\n/, name)
    for (const [job, body] of Object.entries(jobs(text)))
      assert.ok(permissions(body), `${name} ${job}`)
  }
  assert.deepEqual(permissions(releaseJobs.release), {
    contents: 'write',
    'id-token': 'write',
    attestations: 'write',
  })
  assert.deepEqual(permissions(releaseJobs.npm), { contents: 'read', 'id-token': 'write' })
  for (const job of ['test', 'build-linux', 'build-darwin']) {
    assert.deepEqual(permissions(releaseJobs[job]), { contents: 'read' }, job)
  }
  // The version job may push the release's tag, and nothing else.
  assert.deepEqual(permissions(releaseJobs.version), { contents: 'write' })
})

test('releases a pushed v* tag, or a push to main whose version has no tag yet, after the tests, the builds and the release', () => {
  assert.match(
    release,
    /\non:\n {2}push:\n {4}branches:\n {6}- main\n {4}tags:\n {6}- (['"])v\*\1\n/,
  )
  // The version job names the release (release/tag.sh); with none, nothing after it runs.
  assert.match(
    releaseJobs.version,
    /run: \|\n(?: {10}.*\n)*? {10}tag="\$\(bash release\/tag\.sh "\$REF_TYPE" "\$REF_NAME"\)"\n/,
  )
  assert.match(releaseJobs.version, /outputs:\n {6}tag: \$\{\{ steps\.tag\.outputs\.tag \}\}\n/)
  assert.match(releaseJobs.test, /needs: version\n {4}if: needs\.version\.outputs\.tag != ''\n/)
  assert.match(releaseJobs.test, /uses: \.\/\.github\/workflows\/test\.yml/)
  assert.match(files['test.yml'], /\n {2}workflow_call:\n/)
  assert.match(releaseJobs['build-linux'], /needs: \[version, test\]\n/)
  assert.match(releaseJobs['build-darwin'], /needs: \[version, test\]\n/)
  assert.match(releaseJobs.release, /needs: \[version, build-linux, build-darwin\]\n/)
  assert.match(releaseJobs.npm, /needs: \[version, release\]\n/)
  assert.match(releaseJobs.npm, /environment: npm\n/)
  // Every later job takes the tag from the version job: on a push to main the ref is the branch.
  for (const job of ['build-linux', 'build-darwin', 'release', 'npm']) {
    assert.match(releaseJobs[job], /TAG: \$\{\{ needs\.version\.outputs\.tag \}\}\n/, job)
    assert.doesNotMatch(releaseJobs[job], /github\.ref/, job)
  }
})

test('the attestation covers the six binaries and SHA256SUMS', () => {
  const step =
    /attest-build-provenance@.*\n {8}with:\n {10}subject-path: \|\n((?: {12}.+\n)+)/.exec(
      releaseJobs.release,
    )
  assert.ok(step)
  assert.deepEqual(step[1].trim().split(/\s+/).sort(), [
    'dist/SHA256SUMS',
    'dist/stellarator-darwin-arm64',
    'dist/stellarator-darwin-x64',
    'dist/stellarator-linux-arm64',
    'dist/stellarator-linux-arm64-musl',
    'dist/stellarator-linux-x64',
    'dist/stellarator-linux-x64-musl',
  ])
})

test('the release is a draft until every file is uploaded', () => {
  const create = releaseJobs.release.indexOf('gh release create')
  const publish = releaseJobs.release.indexOf('gh release edit "$TAG" --draft=false')
  assert.ok(create > 0 && publish > create)
  const line = releaseJobs.release.slice(create, releaseJobs.release.indexOf('\n', create))
  for (const part of [
    '--draft',
    'prerelease[@]',
    'dist/stellarator-*',
    'dist/SHA256SUMS',
    'dist/VERSION',
  ]) {
    assert.ok(line.includes(part), part)
  }
  assert.match(releaseJobs.release, /\*-\*\) prerelease=\(--prerelease\)/)
})

test('a rerun skips what is already published', () => {
  const r = releaseJobs.release
  assert.match(r, /gh release view "\$TAG" --json isDraft --jq \.isDraft/)
  assert.match(r, /false\) echo .*already published.*; exit 0 ;;/)
  assert.match(
    r,
    /true\) gh release upload "\$TAG" --clobber dist\/stellarator-\* dist\/SHA256SUMS dist\/VERSION ;;/,
  )
  assert.match(
    releaseJobs.npm,
    /if \[ "\$\(npm view "\$name@\$version" version 2>\/dev\/null\)" = "\$version" \]; then\n.*\n\s+continue\n/,
  )
})

test('npm publishes with provenance through trusted publishing, no token', () => {
  for (const [name, text] of Object.entries(files)) {
    assert.doesNotMatch(text, /NODE_AUTH_TOKEN|NPM_TOKEN|secrets\./, name)
  }
  assert.match(releaseJobs.npm, /node-version: 24\n/)
  assert.match(releaseJobs.npm, /registry-url: https:\/\/registry\.npmjs\.org\n/)
  assert.match(releaseJobs.npm, /npm publish "\$dir" --provenance --access public --tag "\$tag"/)
  assert.match(releaseJobs.npm, /\*-\*\) tag=next/)
  assert.match(releaseJobs.npm, /\|\| npm install -g npm@11\.\d+\.\d+\n/)
  assert.match(releaseJobs.npm, /for dir in npm\/stellarator-\*\/ npm\/stellarator\/; do/)
})

test('checkouts keep no credentials, and no expression is expanded inside a script', () => {
  for (const [name, text] of Object.entries(files)) {
    const checkouts = text.match(/uses: actions\/checkout@/g) ?? []
    assert.ok(checkouts.length > 0, name)
    const kept = text.match(
      /uses: actions\/checkout@.*\n {8}with:\n {10}persist-credentials: false\n/g,
    )
    assert.equal(kept?.length, checkouts.length, name)
    const scripts = runLines(text)
    assert.ok(scripts.length > 5, name)
    for (const line of scripts) assert.doesNotMatch(line, /\$\{\{/, `${name}: ${line}`)
  }
})

test('the tests run on Linux and macOS, the installer under macOS bash 3.2', () => {
  const t = files['test.yml']
  assert.match(t, /os: \[ubuntu-latest, macos-latest\]/)
  for (const step of [
    'bun install --frozen-lockfile',
    'bun run typecheck',
    'bun run test',
    'bun run test:vectors',
    'node --test release/npm/*.test.mjs release/test/workflows.test.mjs',
    'bash release/test/build.test.sh',
    '/bin/bash release/test/install.test.sh',
    'bash release/test/mirror.test.sh',
    'bash release/test/tag.test.sh',
  ]) {
    assert.ok(t.includes(`run: ${step}\n`), step)
  }
})
