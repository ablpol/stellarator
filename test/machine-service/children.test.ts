import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { shellEnv, starter } from '../../src/machine-service/children.js'
import { credentialStore } from '../../src/polytrope/credentials.js'

// Every store the starter opens must be off the real keychain and inside a temp folder.
const opened = vi.hoisted(() => [] as { env?: NodeJS.ProcessEnv; home?: string }[])
vi.mock('../../src/polytrope/credentials.js', async (original) => {
  const real = await original<typeof import('../../src/polytrope/credentials.js')>()
  return {
    ...real,
    credentialStore: (o: Parameters<typeof real.credentialStore>[0]) => {
      opened.push({ env: o?.env, home: o?.home })
      return real.credentialStore(o)
    },
  }
})

const folders: string[] = []
afterEach(async () => {
  for (const o of opened.splice(0)) {
    expect(o.env?.STELLARATOR_KEYCHAIN).toBe('off')
    expect(o.home?.startsWith(realpathSync(tmpdir()))).toBe(true)
  }
  await Promise.all(folders.splice(0).map((f) => rm(f, { recursive: true, force: true })))
})
const temp = async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-children-')))
  folders.push(dir)
  return dir
}
const script = async (dir: string, name: string, body: string) => {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  await chmod(path, 0o755)
  return path
}
/** A stand-in for this program: `machine env <marker>` prints the marker, JSON and the marker. */
const fakeSelf = (dir: string, json: string) =>
  script(
    dir,
    'self.sh',
    `if [ "$1" = machine ] && [ "$2" = env ]; then printf '%s%s%s' "$3" '${json}' "$3"; fi`,
  )
/** A stand-in for $SHELL: runs the command it is given (the 4th argument), as `-l -i -c` does. */
const fakeShell = (dir: string, before = '', after = '') =>
  script(dir, 'shell.sh', `${before}\neval "$4"\n${after}`)

it('reads PATH and a provider key from the shell, with a value that holds a newline', async () => {
  const dir = await temp()
  const self = await fakeSelf(dir, '{"PATH":"/shell/bin","ANTHROPIC_API_KEY":"a\\nb"}')
  const shell = await fakeShell(dir)
  const got = await shellEnv({ env: { SHELL: shell, PATH: '/own' }, self: [self] })
  expect(got.from).toBe('read')
  expect(got.env.PATH).toBe('/shell/bin')
  expect(got.env.ANTHROPIC_API_KEY).toBe('a\nb')
})

it('a shell that prints before and after the markers is still read', async () => {
  const dir = await temp()
  const self = await fakeSelf(dir, '{"PATH":"/p"}')
  const shell = await fakeShell(dir, 'echo welcome; echo \'{"PATH":"/wrong"}\'', 'echo goodbye')
  const got = await shellEnv({ env: { SHELL: shell }, self: [self] })
  expect(got).toEqual({ env: { PATH: '/p' }, from: 'read' })
})

it("a shell that hangs is killed at the limit and the service's own environment is used", async () => {
  const dir = await temp()
  const pidFile = join(dir, 'pid')
  const shell = await script(dir, 'hang.sh', `echo $$ > '${pidFile}'\nsleep 60 &\nwait`)
  const env = { SHELL: shell, PATH: '/own' }
  const started = Date.now()
  const got = await shellEnv({ env, self: ['/none'], waitMs: 300 })
  expect(got).toEqual({ env, from: 'own' })
  expect(Date.now() - started).toBeLessThan(5000)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  await new Promise((r) => setTimeout(r, 200))
  expect(() => process.kill(pid, 0)).toThrow()
  expect(() => process.kill(-pid, 0)).toThrow()
})

it('a shell that exits 1, prints no marker or prints broken JSON falls back', async () => {
  const dir = await temp()
  const own = { PATH: '/own' }
  const fail = await script(dir, 'fail.sh', 'echo hi; exit 1')
  const none = await script(dir, 'none.sh', 'echo hi')
  const self = await fakeSelf(dir, '{"PATH": broken')
  const broken = await fakeShell(dir)
  for (const SHELL of [fail, none, broken, undefined]) {
    const env = SHELL ? { ...own, SHELL } : own
    expect(await shellEnv({ env, self: [self] })).toEqual({ env, from: 'own' })
  }
})

const server = 'https://example.test'
const storeIn = (home: string) =>
  credentialStore({ home, env: { STELLARATOR_KEYCHAIN: 'off', STELLARATOR_HOME: home } })

it('model access is key, then polytrope, then none', async () => {
  const home = await temp()
  const own = {
    STELLARATOR_KEYCHAIN: 'off',
    STELLARATOR_HOME: home,
    STELLARATOR_POLYTROPE_URL: server,
  }
  const make = (shellEnv: NodeJS.ProcessEnv) =>
    starter({ home, shell: { env: shellEnv, from: 'read' }, own, log: () => {} })
  const settled = async (s: ReturnType<typeof make>, want: string) =>
    await expect.poll(() => s.modelAccess()).toBe(want)

  await settled(make({}), 'none')
  await storeIn(home).save(server, { token: 't', deviceId: 'd', deviceName: 'n' })
  await settled(make({}), 'polytrope')
  await settled(make({ ANTHROPIC_API_KEY: 'k' }), 'key')

  // a key saved with the route's own command counts, though nothing is exported
  const other = await temp()
  await storeIn(other).saveRoute('anthropic', 'sk-saved')
  const keyed = starter({
    home: other,
    shell: { env: {}, from: 'own' },
    own: { ...own, STELLARATOR_HOME: other },
    log: () => {},
  })
  await settled(keyed, 'key')
  expect(keyed.shell()).toBe('own')
})

it("starts the program in the folder with the start on stdin, the shell's environment and no session marker", async () => {
  const dir = await temp()
  const work = join(dir, 'work')
  mkdirSync(work)
  const out = join(dir, 'out.json')
  const self = await script(
    dir,
    'self.sh',
    `cat > '${dir}/stdin'\nnode -e 'const f=require("fs");f.writeFileSync(process.argv[1],JSON.stringify({argv:process.argv.slice(3),cwd:process.cwd(),env:process.env,stdin:f.readFileSync(process.argv[2],"utf8")}))' '${out}' '${dir}/stdin' "$@"`,
  )
  const s = starter({
    home: dir,
    shell: {
      env: {
        PATH: process.env.PATH ?? '',
        FROM_SHELL: '1',
        STELLARATOR_SESSION: '1',
        STELLARATOR_HOME: '/shell-home',
        PWD: '/service-folder',
        OLDPWD: '/before',
      },
      from: 'read',
    },
    own: {
      STELLARATOR_HOME: dir,
      STELLARATOR_POLYTROPE_URL: 'https://p.test',
      STELLARATOR_KEYCHAIN: 'off',
    },
    self: [self],
    log: () => {},
  })
  const start = { ticket: 't1', cwd: work, text: 'hi' }
  s.start(start)
  await expect.poll(() => existsSync(out)).toBe(true)
  await new Promise((r) => setTimeout(r, 50))
  const seen = JSON.parse(readFileSync(out, 'utf8'))
  expect(seen.argv).toEqual(['machine', 'session'])
  expect(seen.cwd).toBe(work)
  expect(JSON.parse(seen.stdin)).toEqual(start)
  expect(seen.stdin.endsWith('\n')).toBe(true)
  expect(seen.env.FROM_SHELL).toBe('1')
  expect(seen.env.STELLARATOR_SESSION).toBeUndefined()
  expect(seen.env.STELLARATOR_HOME).toBe(dir)
  expect(seen.env.PWD).toBe(work)
  expect(seen.env.OLDPWD).toBeUndefined()
  expect(seen.env.STELLARATOR_POLYTROPE_URL).toBe('https://p.test')
  expect(seen.env.STELLARATOR_KEYCHAIN).toBe('off')
})

it('the session takes the service home and drops what the service lacks', async () => {
  const dir = await temp()
  const work = join(dir, 'work')
  mkdirSync(work)
  const out = join(dir, 'env.json')
  const self = await script(
    dir,
    'self.sh',
    `node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify(process.env))' '${out}'`,
  )
  starter({
    home: dir,
    shell: {
      env: {
        STELLARATOR_HOME: '/elsewhere',
        STELLARATOR_POLYTROPE_URL: 'https://shell.test',
        PATH: process.env.PATH ?? '',
      },
      from: 'read',
    },
    own: { STELLARATOR_KEYCHAIN: 'off' },
    self: [self],
    log: () => {},
  }).start({ ticket: 't', cwd: work })
  await expect.poll(() => existsSync(out)).toBe(true)
  await new Promise((r) => setTimeout(r, 50))
  const seen = JSON.parse(readFileSync(out, 'utf8'))
  expect(seen.STELLARATOR_HOME).toBe(dir)
  expect(seen.STELLARATOR_POLYTROPE_URL).toBeUndefined()
})

it("a stray background job holding the shell's output does not delay the read", async () => {
  const dir = await temp()
  const self = await fakeSelf(dir, '{"PATH":"/p"}')
  const shell = await fakeShell(dir, '', 'sleep 3 &')
  const started = Date.now()
  const got = await shellEnv({ env: { SHELL: shell }, self: [self], waitMs: 8000 })
  expect(got).toEqual({ env: { PATH: '/p' }, from: 'read' })
  expect(Date.now() - started).toBeLessThan(2000)
})

it('a start that ends at once says why in one line', async () => {
  const dir = await temp()
  const work = join(dir, 'work')
  mkdirSync(work)
  const run = () =>
    starter({
      home: dir,
      shell: { env: {}, from: 'own' },
      own: { STELLARATOR_KEYCHAIN: 'off', STELLARATOR_HOME: dir },
      self: [join(dir, 'x.sh')],
      log: () => {},
    })
  await script(dir, 'x.sh', `echo "No such folder" >&2\necho second >&2\nexit 3`)
  expect(await run().start({ ticket: 't', cwd: work }).failed).toBe('No such folder')
  await script(dir, 'x.sh', 'exit 7')
  expect(await run().start({ ticket: 't', cwd: work }).failed).toBe('exit 7')
  await script(dir, 'x.sh', `printf '${'a'.repeat(500)}\\n' >&2`)
  expect((await run().start({ ticket: 't', cwd: work }).failed).length).toBe(200)
})
