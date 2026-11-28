import { expect, test } from 'vitest'
import { childEnv } from '../../src/tools/env.js'

test('childEnv leaves out every variable whose name looks like a secret, in any case', () => {
  const env = childEnv({
    PATH: '/bin',
    HOME: '/home/me',
    ANTHROPIC_API_KEY: 'k',
    GITHUB_TOKEN: 't',
    aws_secret_access_key: 's',
    PGPASSWORD: 'p',
    GOOGLE_APPLICATION_CREDENTIALS: 'c',
    npm_config_authtoken: 'n',
  })
  expect(env).toEqual({ PATH: '/bin', HOME: '/home/me' })
})

test('childEnv leaves out credentials by more names and by the shape of the value (I3, F9)', () => {
  const ghp = `ghp_${'a'.repeat(36)}`
  const env = childEnv({
    PATH: '/bin',
    GITHUB_PAT: 'p',
    MYSQL_PWD: 'p',
    REDIS_PASS: 'p',
    SENTRY_DSN: 'https://k@o.ingest.sentry.io/1',
    DOCKER_AUTH_CONFIG: '{}',
    SESSION_COOKIE: 'c',
    DATABASE_URL: 'postgres://u:hunter2@db:5432/app',
    MONGODB_URI: 'mongodb+srv://u:pw@cluster/x',
    SOMETHING: ghp,
    LEGIT_URL: 'https://example.com/path@v1',
    // A path or a name, not a credential: kept.
    SSH_AUTH_SOCK: '/run/user/1/ssh',
    XAUTHORITY: '/home/me/.Xauthority',
    GIT_AUTHOR_NAME: 'Me',
    GIT_ASKPASS: '/usr/bin/askpass',
  })
  expect(env).toEqual({
    PATH: '/bin',
    LEGIT_URL: 'https://example.com/path@v1',
    SSH_AUTH_SOCK: '/run/user/1/ssh',
    XAUTHORITY: '/home/me/.Xauthority',
    GIT_AUTHOR_NAME: 'Me',
    GIT_ASKPASS: '/usr/bin/askpass',
  })
})

test("childEnv keeps git's GIT_CONFIG_COUNT/KEY_n/VALUE_n together, or drops them together (review of group 5)", () => {
  const group = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
  }
  expect(childEnv({ PATH: '/bin', ...group })).toEqual({ PATH: '/bin', ...group })
  const secret = {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
    GIT_CONFIG_KEY_1: 'http.extraHeader',
    GIT_CONFIG_VALUE_1: `Authorization: Bearer ${'t'.repeat(30)}`,
  }
  expect(childEnv({ PATH: '/bin', ...secret })).toEqual({ PATH: '/bin' })
})
