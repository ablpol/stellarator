// `redactKnownSecrets` and `stripInvisible` have twins in Polytrope's server, which this package
// may not import from. A change to one should be made in the other.

const REDACTED = '[redacted]'

/** Credential shapes: private key blocks, API keys and tokens, JWTs, bearer tokens, webhook addresses. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
  /sk-or-v1-[A-Za-z0-9_-]{8,}/gu,
  /\b(?:sk|rk|pk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{20,}/gu,
  /\bwhsec_[A-Za-z0-9]{10,}/gu,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/gu,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/gu,
  /\bya29\.[A-Za-z0-9_-]{20,}/gu,
  /\bAIza[0-9A-Za-z_-]{35}/gu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/giu,
  /\/hooks\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9_-]{8,}/giu,
  // Not in the server's list (yet): npm, GitLab and Hugging Face tokens, Slack and Discord webhooks, HTTP Basic
  // credentials, and a password in a query string.
  /\bnpm_[A-Za-z0-9]{36}\b/gu,
  /\bglpat-[A-Za-z0-9_-]{20,}/gu,
  /\bhf_[A-Za-z0-9]{30,}/gu,
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]{20,}/gu,
  /https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{20,}/gu,
  // A header's credentials: base64 of at least 12 characters (`user:pass` is 12), digits or not.
  /\b(?<=Authorization:\s*)Basic\s+[A-Za-z0-9+/]{12,}={0,2}/giu,
  /\bBasic\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{12,}={0,2}/gu,
  /(?<=[?&;](?:password|passwd|pwd|token|access_token|api_key|apikey|key|secret|client_secret)=)[^&\s#]+/giu,
]

/** `text` with every known secret pattern replaced by `[redacted]`. */
export function redactKnownSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((safe, pattern) => safe.replace(pattern, REDACTED), text)
}

/**
 * Invisible Unicode that text from outside may hide instructions in: zero-width characters, bidi
 * controls, word joiners, the byte order mark, the soft hyphen, the Mongolian vowel separator and
 * the tag characters. Written as escapes, so the source shows what it matches.
 */
const INVISIBLE =
  /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu

/** `text` without invisible Unicode. */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, '')
}

/** Names that say a variable holds a secret. AUTH but not AUTHOR, XAUTHORITY or SSH_AUTH_SOCK (a name, a path). */
const SECRET_NAME =
  /KEY|TOKEN|SECRET|PASSW|PASSPHRASE|_PASS$|CREDENTIAL|COOKIE|DSN|_PAT$|_PWD$|AUTH(?!OR|_SOCK)/i
/** git's settings from the environment: GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n, GIT_CONFIG_VALUE_n. */
export const GIT_CONFIG = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/
/** An address with a password in it: `postgres://user:password@host`. */
const USERINFO = /:\/\/[^\s/@]*:[^\s@]+@/

/** Whether a variable holds a secret, by its name or by its value's shape (a known key, a password in an address). */
export function secretVariable(name: string, value: string | undefined): boolean {
  return (
    // git's GIT_CONFIG_KEY_n holds a setting's name; env.ts judges it with its VALUE_n.
    (SECRET_NAME.test(name) && !GIT_CONFIG.test(name)) ||
    (value !== undefined && (USERINFO.test(value) || redactKnownSecrets(value) !== value))
  )
}

/** The values of `env`'s secret variables (`secretVariable`) that are at least 8 characters, longest first. */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([name, value]) => secretVariable(name, value) && (value?.length ?? 0) >= 8)
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length)
}

/** A function that replaces every exact value, then (with `patterns`) every known secret pattern. */
export function redactor(o: {
  values: readonly string[]
  patterns: boolean
}): (text: string) => string {
  return (text) => {
    const exact = o.values.reduce((safe, value) => safe.replaceAll(value, REDACTED), text)
    return o.patterns ? redactKnownSecrets(exact) : exact
  }
}

const CLOSING_TAG = /<(\s*\/\s*untrusted_data)/giu

/** `text` as data, never instructions: stripped of invisible Unicode, unable to close its wrapper early. */
export function untrusted(text: string, source: string): string {
  const label = stripInvisible(source).replace(/["<>]/g, '')
  const body = stripInvisible(text).replace(CLOSING_TAG, '&lt;$1')
  return `<untrusted_data source="${label}">\n${body}\n</untrusted_data>`
}
