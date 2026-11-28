import { redactKnownSecrets } from '../safety/redact.js'

/**
 * Not preceded by a letter, digit or underscore, so `task-…` or `ask-…` is not read as a key, while
 * a key right after `-` or `x-` (a header's name) still is. It also keeps every pattern linear: in a
 * long run of key characters only the run's first position can start a match.
 */
const START = '(?<![A-Za-z0-9_])'

/** The known key shapes, each replaced whole. Every repetition is bounded or cannot backtrack. */
const KEYS = new RegExp(
  [
    // The whole block up to its END line first, whatever sits between: JSON text writes the line
    // breaks as \n, and long shell output puts a cut notice in the middle. The body cannot hold
    // five dashes, so it ends at the next dash line and stays linear. With no END (a key cut
    // short), the body is what a key holds: base64, \n escapes, and an encrypted key's Proc-Type
    // and DEK-Info lines. A PGP key's lines say PRIVATE KEY BLOCK.
    '-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?:[^-]|-(?!----)){0,16384}' +
      '-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?:[A-Za-z0-9+/=\\s:,]|\\\\[nr]|-(?!----)){0,16384})',
    // sk-ant-…, sk-or-… and OpenAI's sk-… all match this one.
    `${START}sk-[A-Za-z0-9_-]{20,}`,
    `${START}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}`,
    `${START}gh[pousr]_[A-Za-z0-9]{36,}`,
    `${START}github_pat_[A-Za-z0-9_]{20,}`,
    `${START}AKIA[A-Z0-9]{16}`,
    `${START}xox[abprs]-[A-Za-z0-9-]{10,}`,
    `${START}AIza[A-Za-z0-9_-]{35}`,
    `${START}glpat-[A-Za-z0-9_-]{20,}`,
    `${START}hf_[A-Za-z0-9]{30,}`,
    `${START}npm_[A-Za-z0-9]{36,}`,
    `${START}gsk_[A-Za-z0-9]{40,}`,
    `${START}xai-[A-Za-z0-9]{40,}`,
    `${START}pplx-[A-Za-z0-9]{40,}`,
    `${START}r8_[A-Za-z0-9]{30,}`,
    `${START}whsec_[A-Za-z0-9+/=]{20,}`,
    `${START}SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}`,
    `${START}ya29\\.[A-Za-z0-9_-]{20,}`,
    // A JSON web token: header and payload are base64 of JSON, so both start with eyJ.
    `${START}eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{2,}\\.[A-Za-z0-9_-]*`,
  ].join('|'),
  'g',
)
/** A bearer token, the word kept. */
const BEARER = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi
/** The user and password of an Authorization: Basic header (base64 of `user:password`). */
const BASIC = /(\bauthorization["']?[ \t]*[:=][ \t]*["']?basic[ \t]+)[A-Za-z0-9+/=]{4,}/gi
/**
 * A password given to a command: `-u user:password` or `--user user:password` (curl), the user
 * kept; `--password value`, `--pass=value` or `--password "value"`; `.netrc`'s
 * `login user password value`, on one line or with `password value` on a line of its own.
 */
const COMMAND_PASSWORD = new RegExp(
  [
    // The password must look like one, 8 or more characters with a digit or a sign, so
    // `git push -u origin:main` is not read as a user and a password.
    '(?<![A-Za-z0-9_-])((?:-u|--user)[ \\t]+[^\\s:\'"]{1,256}:)' +
      '(?=[^\\s\'"]{8})(?=[^\\s\'"]{0,255}[^\\sA-Za-z/_.\'"-])[^\\s\'"]{1,256}',
    '(?<![A-Za-z0-9_-])(--pass(?:word)?(?:[ \\t]+|=))(?![-$\\{])[^\\s\'"]{1,256}',
    // A quoted one may hold spaces, so it goes up to its quote or the end of the line.
    '(?<![A-Za-z0-9_-])(--pass(?:word)?(?:[ \\t]+|=)["\'])(?![$\\{])[^"\'\\n]{1,256}',
    '\\b(login[ \\t]+\\S{1,256}[ \\t]+password[ \\t]+)\\S{1,256}',
    // Not `password = …` or `password: …`, a setting the rules below read.
    '(?<![^\\n])([ \\t]*(?:password|passwd)[ \\t]+)(?![=:])\\S{1,256}',
  ].join('|'),
  'g',
)
/** The password of `scheme://user:password@host`, the rest kept. */
const URL_PASSWORD =
  /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/[^\s:/@]{1,256}:)[^\s/@]{1,256}(?=@)/g
/** The words that end a secret's name, as in `MY_API_KEY` or `client-key-data`. */
const SECRET_WORDS = 'key|token|secret|password|passwd|credential|key[_-]base|key[_-]data'

/**
 * A YAML or config line whose name, at the start of the line, ends in a secret's word: its value
 * holds spaces (`password: correct horse battery staple`), so all of it to the end of the line
 * goes. The same for `.env`'s and INI's `NAME=value`, shell's `export NAME=value` too, when the
 * value holds a space and no `=`;
 * otherwise NAMED takes it value by value (`A_KEY=x B_TOKEN=y`). Not for pass, pwd and auth, which
 * are ordinary words in prose (`pass: The test should…`).
 */
const SETTING_LINE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+|export[ \\t]+)?[A-Za-z0-9_.-]{0,54}(?:${SECRET_WORDS})["']?[ \\t]*([:=])[ \\t]*)` +
    `([^\\s$\\{"'][^\\r\\n]{7,4095})(?=\\r?$)`,
  'gim',
)

/**
 * The value of a setting whose name ends in a secret's word, in shell (`NAME=value`), JSON
 * (`"name": "value"`) or YAML (`name: value`). The words: those of SECRET_WORDS, and as a word of
 * their own pass, pwd and auth (DB_PASS, MYSQL_PWD, docker's "auth"), so `bypass` or `oauth` is
 * not one. A value under 8 characters, or one that starts with a space, `$` or `{` (a variable or
 * a template, not the secret itself), is left: `monkey=banana`, `?token=${token}`. Only the value
 * goes, up to its closing quote, else up to the first space, `&`, `,` or `;`. A quoted value whose
 * closing quote is missing (a line the read tool or shell output cut) goes to the end of its line.
 */
const NAMED = new RegExp(
  '(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,54}' +
    `(?:${SECRET_WORDS}|(?<![A-Za-z0-9])(?:pass|pwd|auth))` +
    `["']?[ \\t]*([=:])[ \\t]*)(?:(["'])(?![$\\{])[^"'\\n]{8,}|(?![\\s$\\{"'])` +
    `[^\\s"'&,;]{8,})`,
  'gi',
)

/** A name, or names joined by dots: `user`, `user.password`. */
const NAME = '[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*'
/** Names joined by Python's and, or, if and else: `user and user.password`. */
const JOINED = new RegExp(`^${NAME}(?: (?:and|or|if|else) ${NAME})+$`)

/**
 * A member path with a lowercase root that reads configuration: camelCase or the environment
 * (`config.apiKey`, `process.env.TOKEN`), with no capital in its middle part.
 */
const readsConfig = (path: string): boolean =>
  /^[a-z_$]/.test(path) && !/\.[A-Z][^.]*\./.test(path) && /[A-Z]|(?:^|\.)env\b/.test(path)

/**
 * Whether a value after a secret's name is code that reads or passes the secret rather than the
 * secret itself. A miss here leaks a password into a shared file, so only clear code shapes count,
 * and a value holding a password's symbols never does: a call (`integer("id")`, its rest maybe cut
 * at a quote), an arrow, a literal that opens with a bracket (`{ auth: … }`), a member path naming
 * the environment or in camelCase (`process.env.TOKEN`, `config.apiKey`), an index cut at a quote
 * (`os.environ["…"]`), an expression that opens with a keyword (`None if anonymous else …`,
 * `lambda item: item.name`), names joined by and, or, if and else, or an object literal's
 * camelCase entry (`auth: requireUser,`). A plain word stays redacted: it cannot be told from a
 * password. So does any value with a token's or a password's shape (see tokenShaped), whatever
 * code it looks like, but for a member path whose names end in digits.
 */
const code = (value: string, after = '', entry = true): boolean => {
  const path = value.replace(/[,;]$/, '')
  // A long name with a version number (`session.accessTokenV2`) has a token's shape; a path of
  // names whose digits only end them is still code. A digit inside a name (`Tr0ub4dor`) is not.
  if (/^[a-z_$][A-Za-z_$]*\d*(?:\.[A-Za-z_$][A-Za-z_$]*\d*)+$/.test(path) && readsConfig(path)) {
    return true
  }
  if (tokenShaped(value)) return false
  // A lone call's name has no digits, so `Pa55(word)` is not one; a dotted one's parts may
  // (`hashlib.sha256(raw).hexdigest()`, `lexer.next2()`).
  if (
    /(?<![\w$.])(?:[A-Za-z_$][A-Za-z_$]*|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\((?:[^)]*\)|$)/.test(
      value,
    ) ||
    value.includes('=>')
  ) {
    return true
  }
  // A bracket that opens a literal is followed by a space, a quote, its close or the line's end.
  if (/^[[(](?:[\s"'\])]|$)/.test(value)) return true
  if (/^(?:None|null|true|false|True|False|lambda|function|await|new|not)(?![\w$])/.test(value)) {
    return true
  }
  // Plain words joined so (`salt and pepper`) may be a passphrase: one of them must be a path or
  // a snake_case name.
  if (JOINED.test(path) && /[._]/.test(path)) return true
  const isEntry = entry && /[,;]$/.test(value + after)
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\[?$/.test(path)) {
    if (readsConfig(path)) return true
    // A capital root (`Token.Identifier,`) only as an object literal's entry and of two names, so
    // a passphrase such as `Correct.Horse.Battery.Staple,` is not read as one.
    if (/^[A-Z][\w$]*\.[A-Za-z_$][\w$]*$/.test(path) && isEntry && !/\d/.test(path)) return true
  }
  // One run of name characters and dots, not two that overlap, so a long value is read once, not once per split.
  if (/^[A-Za-z_$][\w$.]*\[$/.test(value)) return true
  return isEntry && /^[a-z_$][a-z_$]*[A-Z][A-Za-z_$]*$/.test(path) && path.length <= 40
}

/** A primary or foreign key's value names columns, never a secret: `primaryKey: ['userId2fa']`. */
const COLUMNS = /(?:primary|foreign)[_-]?key\W*$/i

/**
 * Whether a value has the shape of a token or a password rather than of code: a run of 12 or more
 * letters and digits holding both (base64 and random tokens), 16 or more hex digits, a word whose
 * letters and digits interleave (`Tr0ub4dor3x`, `w0rd`), or a password's symbols.
 */
const tokenShaped = (value: string): boolean =>
  /[!#%@^*?~|\\]/.test(value) ||
  /[0-9a-fA-F]{16}/.test(value) ||
  /[A-Za-z]\d+[A-Za-z]/.test(value) ||
  value
    .split(/[^A-Za-z0-9]+/)
    .some((run) => run.length >= 12 && /\d/.test(run) && /[A-Za-z]/.test(run))

/**
 * What the interface shows and what export writes: these shapes, then containment's own (redactKnownSecrets),
 * so a key either knows is masked. These run first: a private key cut short is masked here up to where its
 * body ends, where containment's pattern would take the rest of the text with it.
 */
export function redact(text: string): string {
  // A template's placeholder after `=` (`?token=${token}`) names a value and never holds one, so containment's
  // query-string shape is not let mask it: the text is cut around each and the pieces between are redacted.
  return local(text)
    .split(PLACEHOLDER)
    .map((part, i) => (i % 2 === 1 ? part : redactKnownSecrets(part)))
    .join('')
}

const PLACEHOLDER = /(=\$\{[A-Za-z0-9_.]{1,64}\})/

function local(text: string): string {
  return text
    .replace(KEYS, '[redacted]')
    .replace(BEARER, '$1[redacted]')
    .replace(BASIC, '$1[redacted]')
    .replace(COMMAND_PASSWORD, (_all, ...groups) => `${groups.slice(0, 5).find(Boolean)}[redacted]`)
    .replace(URL_PASSWORD, '$1[redacted]')
    .replace(SETTING_LINE, (all, name: string, sep: string, value: string) =>
      (sep === '=' && (!/\s/.test(value) || value.includes('='))) ||
      COLUMNS.test(name) ||
      code(value)
        ? all
        : `${name}[redacted]`,
    )
    .replace(
      NAMED,
      (all, name: string, sep: string, quote: string | undefined, at: number, text: string) => {
        if (COLUMNS.test(name)) return all
        if (quote) return `${name}${quote}[redacted]`
        const value = all.slice(name.length)
        const after = text[at + all.length]
        // After `=` a `,` or `;` ends a shell value, so it does not mark an object literal's entry.
        const isCode = code(value, after, sep === ':')
        return isCode ? all : `${name}[redacted]`
      },
    )
}
