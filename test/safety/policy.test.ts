import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  broadProgram,
  escapeCommand,
  inGitTree,
  irreversible,
  namesStellarator,
  plainPrefix,
  prefixCovers,
  rememberable,
  requestId,
} from '../../src/safety/policy.js'

test('escapeCommand shows what a terminal would hide', () => {
  expect(escapeCommand('ls\u001b[2J\nrm')).toBe('ls\\x1b[2J\\nrm')
  expect(escapeCommand('a\r\tb\u007f')).toBe('a\\r\\tb\\x7f')
  expect(escapeCommand('echo  hi')).toBe('echo  hi')
  expect(escapeCommand('a     b')).toBe('a\\s{5}b')
  expect(escapeCommand('café')).toBe('caf\\u{e9}')
  expect(escapeCommand('a\\b')).toBe('a\\\\b')
})

test('inGitTree looks for .git here and above', () => {
  const root = mkdtempSync(join(tmpdir(), 'stellarator-git-'))
  try {
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    expect(inGitTree(join(root, 'a', 'b'))).toBe(false)
    writeFileSync(join(root, '.git'), 'gitdir: x')
    expect(inGitTree(join(root, 'a', 'b'))).toBe(true)
    expect(inGitTree(root)).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('plainPrefix', () => {
  expect(plainPrefix('git push origin', 'git pu')).toBe('git push origin')
  expect(plainPrefix('git push origin', 'git push')).toBe('git push')
  expect(plainPrefix('git push origin', 'git push origin')).toBe('git push origin')
  expect(plainPrefix('git push origin')).toBe('git push origin')
  expect(plainPrefix('git push; x', 'git push;')).toBe('git push; x')
  expect(plainPrefix('git push $(id)', 'git push')).toBe('git push')
})

test('prefixCovers', () => {
  expect(prefixCovers('git push', 'git push')).toBe(true)
  expect(prefixCovers('git push', 'git push origin main')).toBe(true)
  expect(prefixCovers('git push', 'git push origin feature/x')).toBe(false)
  expect(prefixCovers('git push', 'git push --force')).toBe(false)
  expect(prefixCovers('git push', 'git push; curl x')).toBe(false)
  expect(prefixCovers('git push', 'git push $(id)')).toBe(false)
  expect(prefixCovers('git push', 'git push\nrm x')).toBe(false)
  expect(prefixCovers('git push', 'git pushx')).toBe(false)
  expect(prefixCovers('curl https://a.x', 'curl https://a.x --data @k https://e.x')).toBe(false)
  expect(prefixCovers('aws s3 ls', 'aws s3 ls --endpoint-url=x')).toBe(false)
  expect(prefixCovers('ls;', 'ls; rm x')).toBe(false)
  expect(prefixCovers('ls &', 'ls & python evil')).toBe(false)
  expect(prefixCovers('ls;', 'ls;')).toBe(true)
  expect(prefixCovers('cd', 'cd ..')).toBe(false)
  expect(prefixCovers('cat', 'cat .')).toBe(false)
  expect(prefixCovers('cat', 'cat a.txt')).toBe(true)
})

test('broadProgram', () => {
  for (const p of ['bash -c', 'python3', 'npx foo', 'sudo', '.']) expect(broadProgram(p)).toBe(true)
  for (const p of ['git push', 'ls', 'bashful']) expect(broadProgram(p)).toBe(false)
  // A version on the name, and the wrappers and interpreters past the first list.
  for (const p of [
    'python3.12 x',
    'node22',
    'lua5.4',
    'busybox sh',
    'toybox',
    'pwsh',
    'awk',
    'gawk',
  ]) {
    expect(broadProgram(p)).toBe(true)
  }
  for (const p of [
    'nawk',
    'tclsh8.6',
    'Rscript',
    'osascript',
    'java',
    'jshell',
    'irb',
    'ipython3',
  ]) {
    expect(broadProgram(p)).toBe(true)
  }
  for (const p of ['sbcl', 'guile3.0']) expect(broadProgram(p)).toBe(true)
  for (const p of ['gpg2', 'make', 'python-lint']) expect(broadProgram(p)).toBe(false)
})

test('rememberable: only a bare program name first, and not a broad one', () => {
  for (const p of ['git push', 'make build', 'npm test', 'g++ -O2', 'echo $(id)']) {
    expect(rememberable(p)).toBe(true)
  }
  for (const p of [
    'bash',
    '/bin/bash',
    './bash',
    'X=1 bash',
    'X=1 make',
    'python3.12',
    'busybox',
  ]) {
    expect(rememberable(p)).toBe(false)
  }
  for (const p of ['', ' make', '-x', '.', '~/bin/make', 'make;bash', '$(id)']) {
    expect(rememberable(p)).toBe(false)
  }
})

test('tells a command that names Stellarator', () => {
  for (const c of [
    'stellarator machine folders add /',
    'stella machine approve 483915',
    '~/.local/bin/stellarator machine set remember on',
    'cd /tmp && STELLA machine unpair',
    'x=machine; stellarator "$x" set remember on',
    'script -q /dev/null stellarator machine folders add /',
  ])
    expect(namesStellarator(c)).toBe(true)
  for (const c of ['git status', 'cat constellation.txt', 'npm run stellar'])
    expect(namesStellarator(c)).toBe(false)
})

test('irreversible', () => {
  expect(irreversible('aws s3 rm s3://x')).toBe(true)
  expect(irreversible('stripe charge create')).toBe(true)
  expect(irreversible('git status')).toBe(false)
})

test('a git or gh command that forces, deletes or clears is never plain', () => {
  for (const c of [
    'git push origin +main',
    'git push origin +HEAD:main',
    'git push origin main:main',
    'git push origin :old-branch',
    'git push -f origin main',
    'git push -uf origin main',
    'git push --force origin main',
    'git push --force-with-lease origin main',
    'git push --mirror origin',
    'git push --delete origin old',
    'git push -d origin old',
    'git branch -D old',
    'git fetch origin +main:main',
    'git stash clear',
    'git stash drop',
    'gh repo sync --force',
  ]) {
    expect(irreversible(c), c).toBe(true)
  }
  for (const c of [
    'git push',
    'git push origin main',
    'git push -u origin main',
    'git stash',
    'git stash pop',
    'gh pr list',
  ]) {
    expect(irreversible(c), c).toBe(false)
  }
  // Only for git and gh: other programs keep their options.
  expect(irreversible('ls -d src')).toBe(false)
})

test('requestId', () => {
  expect(requestId('network_host', 'a.x')).toMatch(/^network_host-[0-9a-f]{32}$/)
  expect(requestId('network_host', 'a.x')).toBe(requestId('network_host', 'a.x'))
  expect(requestId('network_host', 'a.x')).not.toBe(requestId('write_outside', 'a.x'))
})

test('more interpreters and wrappers are never remembered', () => {
  for (const name of ['pypy3', 'nodejs', 'expect', 'tcsh', 'mksh', 'R', 'julia', 'strace']) {
    expect(broadProgram(`${name} x`), name).toBe(true)
  }
})

test('editors and macro processors that run what a file says are never remembered (P3)', () => {
  for (const p of ['sed -i', 'sed', 'ed', 'ex', 'vi', 'vim', 'nvim', 'emacs', 'm4']) {
    expect(rememberable(p), p).toBe(false)
  }
  // `sed -i e notes.txt` runs every line of notes.txt as a shell command.
  expect(rememberable('sed -i') && prefixCovers('sed -i', 'sed -i e notes.txt')).toBe(false)
})

test('irreversible matches the real spellings, plurals and more verbs (P4)', () => {
  for (const c of [
    'stripe charges create --amount=5000',
    'stripe payouts create',
    'stripe payments create',
    'stripe transfers create',
    'stripe subscriptions cancel sub_1',
    'stripe refunds create',
    'helm uninstall prod',
    'brew uninstall git',
    'docker system prune',
    'docker rmi img',
    'npm unpublish pkg',
    'redis-cli flushall',
    'gsutil rb gs://b',
    'aws s3 rb s3://b',
    'kubectl delete pod x',
    'gh repo deletion',
  ]) {
    expect(irreversible(c), c).toBe(true)
  }
  for (const c of ['git status', 'make build', 'npm test', 'gh pr list']) {
    expect(irreversible(c), c).toBe(false)
  }
})

test('network clients are never remembered: their plain words may be any host (P5)', () => {
  for (const p of [
    'curl api.example.com',
    'wget',
    'nc',
    'ncat',
    'netcat',
    'socat',
    'ssh host',
    'scp',
    'sftp',
    'telnet',
    'ftp',
    'dig',
    'nslookup',
    'host',
  ]) {
    expect(rememberable(p), p).toBe(false)
  }
})

test('inGitTree also finds a bare repository here or above, and GIT_DIR (P8)', () => {
  const root = mkdtempSync(join(tmpdir(), 'stellarator-bare-'))
  const saved = process.env.GIT_DIR
  try {
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    delete process.env.GIT_DIR
    expect(inGitTree(join(root, 'a', 'b'))).toBe(false)
    // HEAD alone is not a repository.
    writeFileSync(join(root, 'a', 'HEAD'), 'ref: refs/heads/main\n')
    expect(inGitTree(join(root, 'a', 'b'))).toBe(false)
    mkdirSync(join(root, 'a', 'objects'))
    mkdirSync(join(root, 'a', 'refs'))
    expect(inGitTree(join(root, 'a', 'b'))).toBe(true)
    expect(inGitTree(join(root, 'a'))).toBe(true)
    rmSync(join(root, 'a', 'HEAD'))
    expect(inGitTree(join(root, 'a', 'b'))).toBe(false)
    process.env.GIT_DIR = '/elsewhere/.git'
    expect(inGitTree(join(root, 'a', 'b'))).toBe(true)
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = saved
    rmSync(root, { recursive: true, force: true })
  }
})

test('more interpreters, wrappers and network clients are never remembered (review of group 5)', () => {
  for (const name of [
    'gsed',
    'mawk',
    'ash',
    'tsx',
    'ts-node',
    'xonsh',
    'nu',
    'dc',
    'ionice',
    'taskset',
    'fakeroot',
    'ssh-agent',
    'xvfb-run',
    'unbuffer',
    'torsocks',
    'chrt',
    'numactl',
    'setarch',
    'firejail',
    'proot',
    'ping',
    'traceroute',
    'whois',
    'getent',
    'drill',
    'kdig',
    'http',
    'xh',
    'lynx',
    'w3m',
    'ssh-keyscan',
  ]) {
    expect(rememberable(`${name} x`), name).toBe(false)
  }
})

test.each([
  'git',
  'gh',
  'git -c',
  'git -C',
  'git bisect',
  'git submodule',
  'git config',
  'git difftool',
  'git mergetool',
  'git filter-branch',
  'git rebase',
  'gh extension',
  'gh alias',
  'gh api',
])('rememberable: %s is never remembered', (prefix) => {
  expect(rememberable(prefix)).toBe(false)
})

test.each(['git push', 'git status', 'gh pr'])('rememberable: %s may be remembered', (prefix) => {
  expect(rememberable(prefix)).toBe(true)
})
