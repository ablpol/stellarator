import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { exportSession } from '../../src/session/export.js'
import { redact } from '../../src/session/redact.js'
import { openSession } from '../../src/session/session.js'

// The example token from Discord's documentation, in parts: written whole, its shape stops a push
// at a host that scans for secrets.
const DISCORD_EXAMPLE = ['MTk4NjIyNDgzNDcxOTI1MjQ4', 'Cl2FMQ', 'ZnCjm1XVW7vRze4b7Cq4se7kKWs'].join(
  '.',
)

test.each([
  ['an Anthropic key', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'],
  ['an OpenAI key', 'sk-proj_abcdefghijklmnopqrstuv'],
  ['an OpenRouter key', 'sk-or-v1-0123456789abcdef0123456789abcdef'],
  ['a GitHub token', `ghp_${'a1B2'.repeat(9)}`],
  ['a longer GitHub token, all of it', `gho_${'a1B2'.repeat(12)}`],
  ['a GitHub server token', `ghs_${'Z9y8'.repeat(9)}`],
  ['a fine-grained GitHub token', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop'],
  ['an AWS key id', 'AKIAIOSFODNN7EXAMPLE'],
  ['a Slack token', 'xoxb-123456789012-abcdefghijkl'],
  ['a Google key', `AIza${'S'.repeat(35)}`],
  ['a Stripe live key', 'sk_live_51Habcdefghijklmnop'],
  ['a Stripe test key', 'sk_test_51Habcdefghijklmnop'],
  ['a Stripe restricted key', 'rk_live_51Habcdefghijklmnop'],
  ['a GitLab token', 'glpat-abcdefghij0123456789'],
  ['a Hugging Face token', `hf_${'aB3'.repeat(11)}`],
  ['an npm token', `npm_${'aB3d'.repeat(9)}`],
  ['a Groq key', `gsk_${'aB3d'.repeat(13)}`],
  ['an xAI key', `xai-${'aB3d'.repeat(20)}`],
  ['a Perplexity key', `pplx-${'aB3d'.repeat(12)}`],
  ['a Replicate token', `r8_${'aB3d'.repeat(9)}`],
  ['a webhook signing secret', 'whsec_abcdefghij0123456789ABCD'],
  ['a SendGrid key', `SG.${'aB3d'.repeat(5)}.${'aB3d'.repeat(10)}`],
  ['a Google OAuth token', `ya29.${'aB3d'.repeat(10)}`],
  [
    'a JWT',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  ],
])('redact hides %s', (_name, key) => {
  expect(redact(`before ${key} after`)).toBe('before [redacted] after')
  // A key straight after a dash, as in a header name, is still a key.
  expect(redact(`x-${key}`)).toBe('x-[redacted]')
  expect(redact(`-${key}`)).toBe('-[redacted]')
})

test('redact hides a private key block, a bearer token and a password in an address', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE KEY-----'
  expect(redact(`key:\n${pem}\nend`)).toBe('key:\n[redacted]\nend')
  expect(redact('Authorization: Bearer abcdefghij0123456789.xyz')).toBe(
    'Authorization: Bearer [redacted]',
  )
  expect(redact('authorization: bearer abcdefghij0123456789.xyz')).toBe(
    'authorization: bearer [redacted]',
  )
  expect(redact('git clone https://me:s3cretpass@example.com/r.git')).toBe(
    'git clone https://me:[redacted]@example.com/r.git',
  )
  expect(redact('postgres://app:pw@db:5432/x')).toBe('postgres://app:[redacted]@db:5432/x')
})

test('redact hides a private key cut short, Basic credentials, and passwords given to commands', () => {
  const cut = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAABG5vbmU'
  expect(redact(`key:\n${cut}`)).toBe('key:\n[redacted]')
  expect(redact('Authorization: Basic dXNlcjpwYXNzd29yZA==')).toBe(
    'Authorization: Basic [redacted]',
  )
  expect(redact('-H "authorization: basic dXNlcjpwYXNzd29yZA=="')).toBe(
    '-H "authorization: basic [redacted]"',
  )
  expect(redact('curl -u admin:s3cretpass https://x')).toBe('curl -u admin:[redacted] https://x')
  expect(redact('curl --user admin:s3cretpass https://x')).toBe(
    'curl --user admin:[redacted] https://x',
  )
  expect(redact('login --password hunter2hunter2 next')).toBe('login --password [redacted] next')
  expect(redact('login --password=hunter2hunter2')).toBe('login --password=[redacted]')
  expect(redact('machine api.x.com login me password hunter2hunter2')).toBe(
    'machine api.x.com login me password [redacted]',
  )
})

test('redact hides a private key whose line breaks are written as \\n, as in JSON text', () => {
  const pem =
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\nZ3VhcmQgYm9keQ\n-----END RSA PRIVATE KEY-----\n'
  // A write call's arguments are saved as JSON text, so the key's line breaks are \n there.
  expect(redact(JSON.stringify({ path: 'k.pem', content: pem }))).toBe(
    '{"path":"k.pem","content":"[redacted]\\n"}',
  )
  expect(redact(JSON.stringify({ command: `cat > k.pem <<EOF\n${pem}EOF` }))).toBe(
    '{"command":"cat > k.pem <<EOF\\n[redacted]\\nEOF"}',
  )
  expect(redact(`"private_key_pem": ${JSON.stringify(pem)},`)).toBe(
    '"private_key_pem": "[redacted]\\n",',
  )
  // Long shell output loses its middle; the key's tail after the cut still goes.
  const cut =
    '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n[... 900 characters cut ...]\ndPqInv\n-----END RSA PRIVATE KEY-----'
  expect(redact(cut)).toBe('[redacted]')
  expect(redact(JSON.stringify(cut))).toBe('"[redacted]"')
  // Cut short with no END, the escaped body still goes.
  expect(redact('"-----BEGIN RSA PRIVATE KEY-----\\nMIIE\\nZ3Vh')).toBe('"[redacted]')
})

test('redact hides a multi-line .netrc password, a quoted --password and a multi-word NAME= value', () => {
  expect(
    redact(
      'machine api.heroku.com\n  login me@example.com\n  password c4cd94da15ea0544802c2cfd5ec4ead324327430\n',
    ),
  ).toBe('machine api.heroku.com\n  login me@example.com\n  password [redacted]\n')
  expect(redact('az login --service-principal -u app-id --password "Xk9~mQ2pL7zR4"')).toBe(
    'az login --service-principal -u app-id --password "[redacted]"',
  )
  expect(redact("pg_dump --password 'Xk9mQ2pL7zR4' db")).toBe("pg_dump --password '[redacted]' db")
  expect(redact('run --password="two words"')).toBe('run --password="[redacted]"')
  expect(redact('DB_PASSWORD=correct horse battery staple\nNEXT=1')).toBe(
    'DB_PASSWORD=[redacted]\nNEXT=1',
  )
  expect(redact('[db]\npassword = correct horse battery staple')).toBe(
    '[db]\npassword = [redacted]',
  )
})

test('redact hides a quoted secret however long, and one whose closing quote was cut off', () => {
  const long = 'LS0t'.repeat(1100)
  expect(redact(`"tls.key": "${long}",`)).toBe('"tls.key": "[redacted]",')
  expect(redact(`  "client-key-data": "${'LS0t'.repeat(500)} [line cut at 2,000 characters]`)).toBe(
    '  "client-key-data": "[redacted]',
  )
})

test('redact hides a PGP private key block, whole or cut short', () => {
  const pgp =
    '-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQVYBGVxyz\nAbCd==\n=Xk9m\n-----END PGP PRIVATE KEY BLOCK-----'
  expect(redact(`key:\n${pgp}\nend`)).toBe('key:\n[redacted]\nend')
  expect(redact('-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQVYBGVxyz')).toBe('[redacted]')
})

test('redact hides the values of kubeconfig, docker and other secret names', () => {
  expect(redact('    client-key-data: LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVk')).toBe(
    '    client-key-data: [redacted]',
  )
  expect(redact('{"auths": {"r.io": {"auth": "dXNlcjpwYXNzd29yZA=="}}}')).toBe(
    '{"auths": {"r.io": {"auth": "[redacted]"}}}',
  )
  expect(redact('DB_PASS=hunter2hunter2 MYSQL_PWD=hunter2hunter2')).toBe(
    'DB_PASS=[redacted] MYSQL_PWD=[redacted]',
  )
  expect(redact('SECRET_KEY_BASE=abcdef0123456789')).toBe('SECRET_KEY_BASE=[redacted]')
  expect(redact('password: correct horse battery staple')).toBe('password: [redacted]')
  expect(redact('bypass=everything compass=northwest')).toBe('bypass=everything compass=northwest')
})

test('redact hides the value of a secret-named setting, in shell, JSON and YAML', () => {
  expect(redact('export MY_API_KEY=hunter2hunter2 DB_PASSWORD="two words here" x=1')).toBe(
    'export MY_API_KEY=[redacted] DB_PASSWORD="[redacted]" x=1',
  )
  expect(redact('GH_TOKEN=abcdefgh123 AWS_SECRET=defdefdef;CREDENTIAL=ghighighi,next')).toBe(
    'GH_TOKEN=[redacted] AWS_SECRET=[redacted];CREDENTIAL=[redacted],next',
  )
  expect(redact('{"api_key": "abcdefgh1234", "name": "x"}')).toBe(
    '{"api_key": "[redacted]", "name": "x"}',
  )
  expect(redact('OPENAI_API_KEY: abcdefgh1234\npasswd: correcthorse')).toBe(
    'OPENAI_API_KEY: [redacted]\npasswd: [redacted]',
  )
  expect(redact('url?token=abcdefgh1234&page=2')).toBe('url?token=[redacted]&page=2')
  // A passphrase holds spaces: all of it goes, after `export ` as on a line of its own.
  expect(redact('export DB_PASSWORD=correct horse battery staple')).toBe(
    'export DB_PASSWORD=[redacted]',
  )
})

test("redact also hides containment's shapes: a webhook address and a password in a query string", () => {
  const hook = `https://hooks.slack.com/services/${'T0AB12CD3/B0AB12CD3/'}${'x'.repeat(24)}`
  expect(redact(`posted to ${hook}`)).toBe('posted to [redacted]')
  expect(redact('GET /login?user=ana&password=hunter22x')).toBe(
    'GET /login?user=ana&password=[redacted]',
  )
  // A template's placeholder in the same place names the value and is left.
  const template = `fetch(\`/api?token=${'$'}{token}\`)`
  expect(redact(template)).toBe(template)
})

test('redact leaves ordinary text alone', () => {
  const text = [
    'commit 3f786850e387550fdab836ed7e6dc881de23001b',
    'id 123e4567-e89b-12d3-a456-426614174000',
    'the skeleton of a task-runner-for-everything-and-more',
    'Bearer short',
    'x=1 PATH=/usr/bin',
    'monkey=banana tokenizer=bpe MAX_TOKENS=4096',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: code a model wrote, held as text
    'fetch(`/api?token=${token}&page=2`) password: {{ secrets.PASSWORD }}',
    'https://example.com/path:with@sign',
    `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==`,
  ].join('\n')
  expect(redact(text)).toBe(text)
})

test.each([
  'sortKey: (a, b) => a.name.localeCompare(b.name)',
  '  primaryKey: integer("id").primaryKey(),',
  'primaryKey: integer("id")',
  '    token: Token.Identifier,',
  '  auth: requireUser,',
  'const app = { headers: { auth: process.env.TOKEN } }',
  'pass: The test should pass when the user logs in and sees the dashboard',
  '| key: value pairs in a markdown table explaining the cache layout |',
  'git push -u origin:main',
  'const auth = createAuthMiddleware(options)',
  'const apiKey = getKeyFromVault()',
])('redact leaves the code or prose %j alone', (line) => {
  expect(redact(line)).toBe(line)
})

test('redact still hides YAML and config values to the end of the line, and every key shape', () => {
  expect(redact('  password: correct horse battery staple\n- api_key: abc def ghi jkl')).toBe(
    '  password: [redacted]\n- api_key: [redacted]',
  )
  expect(redact('  secret: hunter2hunter2\r\nnext: 1')).toBe('  secret: [redacted]\r\nnext: 1')
  expect(redact('log: using token: abcdefgh1234 now')).toBe('log: using token: [redacted] now')
  expect(redact('git push -u origin:main && curl -u admin:s3cretpass x')).toBe(
    'git push -u origin:main && curl -u admin:[redacted] x',
  )
  const cut = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk'
  expect(redact(cut)).toBe('[redacted]')
  expect(redact('Authorization: Basic dXNlcjpwYXNzd29yZA==')).toBe(
    'Authorization: Basic [redacted]',
  )
  expect(redact('t: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln')).toBe('t: [redacted]')
  expect(redact('machine x login me password hunter2hunter2')).toBe(
    'machine x login me password [redacted]',
  )
  expect(redact('run --password hunter2hunter2')).toBe('run --password [redacted]')
})

test.each([
  '-',
  'A',
  'KEY',
  'token',
  'password: ',
  'eyJ',
  'Ab1',
  '-----BEGIN RSA PRIVATE KEY-----',
  '-----BEGIN PGP PRIVATE KEY BLOCK-----\\n',
  '\npassword ',
  '--password "',
  'a_key: "x',
])('redact reads 1 MB of %j in linear time', (unit) => {
  // Each size is timed three times and the fastest run counts, so a pause from another process
  // on one run does not decide the test.
  const time = (size: number) => {
    const text = unit.repeat(Math.ceil(size / unit.length))
    return Math.min(
      ...[0, 1, 2].map(() => {
        const started = performance.now()
        redact(text)
        return performance.now() - started
      }),
    )
  }
  time(250_000)
  // Four times the text takes about four times as long; sixteen would be quadratic. A megabyte
  // takes under 100 ms at rest, and backtracking takes seconds to minutes, so the 1 s floor
  // leaves a busy machine room without hiding a pattern that is not linear.
  expect(time(1_000_000)).toBeLessThan(Math.max(1000, 8 * time(250_000)))
})

let home: string
let work: string
const KEY = 'sk-ant-api03-planted0123456789abcdefghij'

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-export-')))
  work = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-export-work-')))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

test('exportSession writes the trajectory with keys redacted and the home folder as ~', async () => {
  const session = await openSession({ home, cwd: work })
  await session.setModel('anthropic/claude-haiku-5-5')
  await session.beginTurn('fix it')
  const mine = join(homedir(), 'project', 'a.ts')
  await session.save({
    ...session.state,
    messages: [{ role: 'user', content: `use ${KEY} on ${mine}` }],
  })
  await session.event({ type: 'tool_end', output: `ANTHROPIC_API_KEY=${KEY}\n` })
  await session.event({ type: 'edits', files: { [mine]: 1, [KEY]: 2 } })
  await session.close()

  const path = await exportSession({ home, cwd: work, id: session.id })
  expect(path).toBe(join(work, `stellarator-${session.id}.json`))
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  const text = await readFile(path, 'utf8')
  expect(text).not.toContain('planted')
  const doc = JSON.parse(text)
  expect(doc).toMatchObject({
    format: 'stellarator-trajectory-1',
    id: session.id,
    model: 'anthropic/claude-haiku-5-5',
    turns: [{ n: 1, prompt: 'fix it' }],
    messages: [{ role: 'user', content: 'use [redacted] on ~/project/a.ts' }],
    events: [
      { type: 'tool_end', output: 'ANTHROPIC_API_KEY=[redacted]\n' },
      { type: 'edits', files: { '~/project/a.ts': 1, '[redacted]': 2 } },
    ],
  })

  await expect(exportSession({ home, cwd: work, id: session.id })).rejects.toThrow(path)
  expect(await readFile(path, 'utf8')).toBe(text)
})

test('exportSession masks the provider keys in use, whatever their shape, and leaves pictures out', async () => {
  const key = 'a-local-gateway-key-0123456789'
  vi.stubEnv('OPENAI_API_KEY', key)
  vi.stubEnv('ANTHROPIC_API_KEY', 'short')
  try {
    const session = await openSession({ home, cwd: work })
    const picture = `data:image/png;base64,${'A'.repeat(400)}`
    await session.save({
      ...session.state,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: `the key is ${key}, a short word` },
            { type: 'input_image', imageUrl: picture },
          ],
        },
      ],
    })
    await session.close()
    const text = await readFile(await exportSession({ home, cwd: work, id: session.id }), 'utf8')
    expect(text).not.toContain(key)
    expect(JSON.parse(text).messages[0].content).toEqual([
      { type: 'input_text', text: 'the key is [redacted], a short word' },
      { type: 'input_image', imageUrl: '[image, 300 bytes]' },
    ])
  } finally {
    vi.unstubAllEnvs()
  }
})

test('exportSession masks every secret variable in its environment, as the interface does', async () => {
  const value = 'plain-words-but-secret'
  vi.stubEnv('DEPLOY_SECRET', value)
  try {
    const session = await openSession({ home, cwd: work })
    await session.save({ ...session.state, messages: [{ role: 'user', content: `use ${value}` }] })
    await session.close()
    const text = await readFile(await exportSession({ home, cwd: work, id: session.id }), 'utf8')
    expect(text).not.toContain(value)
    expect(JSON.parse(text).messages[0].content).toBe('use [redacted]')
  } finally {
    vi.unstubAllEnvs()
  }
})

test('exportSession finds a session of another project, writes to --out, and refuses an unknown id', async () => {
  const session = await openSession({ home, cwd: '/some/other/project' })
  const out = join(work, 'out.json')
  expect(await exportSession({ home, cwd: work, id: session.id, out: 'out.json' })).toBe(out)
  expect(JSON.parse(await readFile(out, 'utf8'))).toMatchObject({
    id: session.id,
    model: null,
    turns: [],
    messages: [],
    events: [],
  })
  await expect(exportSession({ home, cwd: work, id: 'nope' })).rejects.toThrow(/No session nope/)
  await expect(exportSession({ home, cwd: work, id: '../x' })).rejects.toThrow(/not a session id/)
})

test('redact hides a password holding brackets, punctuation or dots, and keeps code that reads a key', () => {
  for (const secret of [
    'password: Xk9{mQ2!pL7z',
    'password: Xk9]mQ2!pL7z',
    'admin_password: N7#kq`Lp2x',
    'DB_PASSWORD=Xk9(mQ2!pL7z',
    'DB_PASSWORD=Xk9(mQ2pL7z',
    'secret: abcdefgh;',
    'api_key: hunter2hunter2,',
    'password: hunter2.example.com',
    // Token and password shapes that look like a member path, a call, a bracket or an entry.
    `DISCORD_TOKEN=${DISCORD_EXAMPLE}`,
    `token: ${DISCORD_EXAMPLE}`,
    'MAPBOX_SECRET_TOKEN=sk.eyJ1IjoiZXhhbXBsZSJ9.AbCdEf1234567890ghIJkl',
    'DOPPLER_TOKEN=dp.st.prd.Xk9mQ2pL7zR4aB3dE5fG7hJ9kLmN0pQrStUv',
    'DB_PASSWORD=Summer.Breeze2024',
    'password: Correct.Horse.Battery.Staple',
    'connecting user: admin, password: Tr0ub4dor3x, host: db',
    '{password: aB3dE5fG7hJ9k, user: admin}',
    'SecretAccessKey: wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYab,',
    'DB_PASSWORD=Pa55(w0rd)Xy',
    'DB_PASSWORD=[Xk9mQ2pL7z',
    'user: admin, password: Correct.Horse.Battery.Staple, host: db',
    'password: None of your business but Tr0ub4dor',
    'password = salt and pepper',
  ]) {
    expect(redact(secret), secret).toContain('[redacted]')
  }
  for (const code of [
    'const apiKey = process.env.OPENAI_API_KEY',
    'const apiKey = config.apiKey;',
    'this.secretKey = options.secretKey',
    'api_key = os.environ["OPENAI_API_KEY"]',
    'cacheKey: computeCacheKey(entry),',
    'auth: requireUser,',
    'token: Token.Identifier,',
    'primaryKey: integer("id").primaryKey(),',
    'token = None if anonymous else session_token',
    'key = lambda item: item.name',
    'password = user and user.password',
    'password = hashlib.sha256(raw).hexdigest()',
    'accessToken: session.accessTokenV2,',
    'token: lexer.next2(),',
    "primaryKey: ['userId2fa', 'orgId'],",
    'secret = await vault.read(name)',
  ]) {
    expect(redact(code), code).toBe(code)
  }
})

test('redact takes time in step with a long line: four times the characters, about four times as long', () => {
  // Timed three times each and the fastest counts, so a pause from another process does not decide it.
  const time = (n: number) => {
    const line = `key: ${'x'.repeat(n)}`
    let best = Number.POSITIVE_INFINITY
    for (let i = 0; i < 3; i++) {
      const started = performance.now()
      redact(line)
      best = Math.min(best, performance.now() - started)
    }
    return best
  }
  time(1_000)
  const short = time(25_000)
  const long = time(100_000)
  // Linear work takes a few ms here and quadratic takes seconds: the 1 s floor leaves a busy machine room.
  expect(long).toBeLessThan(Math.max(8 * short, 1000))
}, 120_000)
