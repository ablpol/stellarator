// `--demo`: a scripted model in a small sample project, so the interface can be watched (and tested)
// with no key and no network. The scripts run the real tools on the real project: the checkout test
// fails, the edit fixes it, the test passes. Nothing here makes a request to anything: the tests run
// with node itself, not npm, whose update check would reach its registry.

import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isHarnessNote, isPersonMessage, textOf } from '../engine/context.js'
import type { ResponseEvent } from '../engine/responses-api.js'
import { LOST_TOOL_OUTPUT } from '../engine/saved-items.js'
import { eventStreamResponse, type Row, type Send } from '../providers/shared.js'
import type { AskAnswer, Asker, AskRequest } from '../safety/ask.js'
import { requestId } from '../safety/policy.js'
import { outsideRun } from '../safety/programs.js'

const FILES: Record<string, string> = {
  'package.json': `${JSON.stringify(
    { name: 'shop', private: true, type: 'module', scripts: { test: 'node --test' } },
    null,
    2,
  )}\n`,
  'src/checkout/total.js': `// The order's total in cents.
export function total(items) {
  return items.reduce((sum, item) => sum + item.price, 0)
}
`,
  'test/checkout.test.js': `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { total } from '../src/checkout/total.js'

test('an empty cart costs nothing', () => {
  assert.equal(total([]), 0)
})

test('one of each', () => {
  assert.equal(total([{ price: 250, qty: 1 }, { price: 100, qty: 1 }]), 350)
})

test('the quantity counts', () => {
  assert.equal(total([{ price: 250, qty: 2 }, { price: 100, qty: 3 }]), 800)
})
`,
  'AGENTS.md': `# shop

A small checkout. Run the tests with \`node --test\`. Prices are whole cents.
`,
}

/** Written with the sample project: a folder holding it is the demo's own, and may be opened again. */
const MARKER = '.stellarator-demo'

/**
 * The sample project, in `dir` when it is given and empty, else in a new temporary folder. A folder
 * that already holds the demo's project is used as it is, so a second process can open the same
 * session. Any other folder with files is refused: the script runs commands and edits files (in the
 * sandbox), and they are meant for the sample project, not for a person's own.
 */
export async function demoProject(dir?: string): Promise<string> {
  if (dir !== undefined) {
    const names = await readdir(dir)
    if (names.includes(MARKER)) return dir
    if (names.length > 0) {
      throw new Error(
        `${dir} is not empty and holds no demo project. The demo runs commands and edits files where it works, so give --cwd an empty folder, or leave it out.`,
      )
    }
  }
  const root = dir ?? (await mkdtemp(join(tmpdir(), 'stellarator-demo-')))
  // A folder of its own making is a throwaway: it goes when the process leaves. Keeping it would
  // not help --resume, which opens the sessions of the folder it is given, and a plain --demo makes
  // a new one each time. A person who wants to keep the project passes --cwd.
  if (dir === undefined) process.once('exit', () => rmSync(root, { recursive: true, force: true }))
  await writeFile(join(root, MARKER), '')
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), text)
  }
  // A repository makes the project look like one; without git the demo works the same.
  // The system's git, as every program Stellarator runs outside the sandbox.
  const git = outsideRun('git', root)
  if (git) {
    await new Promise<void>((done) =>
      execFile(git.file, ['init', '-q'], { cwd: root, env: git.env }, () => done()),
    )
  }
  return root
}

/** One answer of the script: text, then at most one call. Usage as a provider reports it. */
interface Answer {
  text?: string
  /** Paragraphs arrive whole (a long reply), else word by word. */
  byParagraph?: boolean
  call?: { name: string; args: Row }
  usage: [input: number, cached: number, output: number, usd: number]
}

const DELTA_MS = 30
/** The pause before a call appears, as a model takes a moment to write one. */
const CALL_MS = 350

/**
 * Calls of the checkout session, sized so its receipt reads 41.8k in, 88% cached · 1.2k out · $0.006.
 * Each request finds the one before it cached, as a provider's prompt cache does: the share rises.
 */
const CHECKOUT: Answer[] = [
  {
    text: "I'll run the tests first to see the failure.",
    call: { name: 'bash', args: { command: 'node --test' } },
    usage: [7600, 4000, 180, 0.0011],
  },
  {
    call: { name: 'read', args: { path: 'src/checkout/total.js' } },
    usage: [8100, 7600, 90, 0.0009],
  },
  {
    call: {
      name: 'edit',
      args: {
        path: 'src/checkout/total.js',
        old_string: '  return items.reduce((sum, item) => sum + item.price, 0)',
        new_string: '  return items.reduce((sum, item) => sum + item.price * item.qty, 0)',
      },
    },
    usage: [8400, 8100, 260, 0.0012],
  },
  {
    call: { name: 'bash', args: { command: 'node --test' } },
    usage: [8700, 8400, 110, 0.0011],
  },
  {
    text:
      'Fixed: the total ignored quantity, so a cart with two of anything came out short.\n\n' +
      '- `total()` now adds `item.price * item.qty` for each line\n' +
      '- all 3 tests pass with `node --test`',
    usage: [9000, 8700, 560, 0.0017],
  },
]

/** The sample test file with a first line saying how to run it and one test named better. */
const TIDIED = `// The checkout's tests: run them with node --test.
${FILES['test/checkout.test.js']?.replace("test('the quantity counts'", "test('the quantity multiplies the price'")}`

const SMALL = (step: number, out: number): Answer['usage'] => [
  3100 + 400 * step,
  2600 + 400 * step,
  out,
  0.0004,
]

const ANSWERED: Record<AskAnswer, string> = {
  once: 'Allowed once: raw.githubusercontent.com:443 for this one command. The demo fetches nothing, so no file was written.',
  always:
    'Allowed for this project: raw.githubusercontent.com:443 stays reachable for its commands. The demo fetches nothing, so no file was written.',
  no: 'Left the .gitignore out: you said no.',
}

/** The card the script hands the asker: a host no default list reaches without asking. */
export const DEMO_CARD: AskRequest = {
  id: requestId('network_host', 'raw.githubusercontent.com:443'),
  kind: 'network_host',
  title: 'Let a command of this session reach raw.githubusercontent.com:443.',
  command: 'curl -fsSLO https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore',
  target: 'raw.githubusercontent.com:443',
  sources: [],
  options: ['once', 'always', 'no'],
}

const LONG = [
  ...Array.from(
    { length: 60 },
    (_, i) => `Paragraph ${i + 1} of the long reply, here to fill the scrollback.`,
  ),
  '```ts\nexport function total(items: { price: number; qty: number }[]): number {\n  return items.reduce((sum, item) => sum + item.price * item.qty, 0)\n}\n```',
].join('\n\n')

/**
 * Where this turn is: the message that began it, the steers that came after, and how many calls
 * it has made. A person message right after a tool's result is a steer, unless that result is the
 * one the loop writes for a call a stopped process lost. `interrupted`: the last request was cut
 * off, so the messages at the end began a new turn, though they too follow a tool's result.
 * `begun`: where the previous request found its turn's start. A turn begun after an interrupt
 * looks like a steer to every later request, so its start is carried from request to request.
 */
function turnOf(
  input: Row[],
  interrupted: boolean,
  begun?: { at: number; text: string },
): { at: number; first: string; steers: string[]; calls: number; afterRefusal: boolean } {
  let start = -1
  for (const [i, item] of input.entries()) {
    if (!isPersonMessage(item)) continue
    const before = input.slice(0, i).findLast((x) => !isHarnessNote(x))
    const steer = before?.type === 'function_call_output' && before.output !== LOST_TOOL_OUTPUT
    if (!steer) start = i
  }
  const tail = input.findLastIndex((x) => !isPersonMessage(x) && !isHarnessNote(x)) + 1
  if (interrupted && tail < input.length) start = Math.max(start, tail)
  // Only while that message is still where it was: a rewind can take it out of the conversation.
  const then = begun && input[begun.at]
  if (begun && then && isPersonMessage(then) && textOf(then.content) === begun.text) {
    start = Math.max(start, begun.at)
  }
  const rest = input.slice(start + 1)
  const before = input.slice(0, Math.max(0, start)).findLast((x) => !isHarnessNote(x))
  return {
    // The turn says what to do instead of what the card was refused for (a note on the card).
    afterRefusal:
      before?.type === 'message' &&
      before.role === 'assistant' &&
      textOf(before.content) === ANSWERED.no,
    at: start,
    first: textOf(input[start]?.content) ?? '',
    steers: rest.filter(isPersonMessage).map((item) => textOf(item.content) ?? ''),
    calls: rest.filter((item) => item.type === 'function_call').length,
  }
}

async function script(
  turn: ReturnType<typeof turnOf>,
  asker: Asker,
  signal: AbortSignal,
): Promise<Answer> {
  const said = turn.first.toLowerCase()
  if (said.includes('checkout'))
    return CHECKOUT[Math.min(turn.calls, CHECKOUT.length - 1)] as Answer
  if (said.includes('gitignore')) {
    const answer = await asker.ask(DEMO_CARD, signal)
    return { text: ANSWERED[answer], usage: SMALL(0, 60) }
  }
  if (turn.afterRefusal) {
    const line =
      turn.first
        .trim()
        .split('\n')[0]
        ?.replace(/[.?!]$/, '') ?? ''
    return {
      text: `Going on as you said instead: ${line}. The demo changes nothing, so nothing ran.`,
      usage: SMALL(0, 40),
    }
  }
  if (said.includes('slow') && turn.calls < 2) {
    const word = turn.calls === 0 ? 'one' : 'two'
    return {
      call: { name: 'bash', args: { command: `sleep 2 && echo ${word}` } },
      usage: SMALL(turn.calls, 40),
    }
  }
  if (said.includes('slow')) {
    const quoted = turn.steers.map((text) => `\n\nYou said: ${text}`).join('')
    return { text: `Both commands ran: one, then two.${quoted}`, usage: SMALL(2, 50) }
  }
  if (said.includes('tidy') && turn.calls === 0) {
    return { call: { name: 'read', args: { path: 'test/checkout.test.js' } }, usage: SMALL(0, 30) }
  }
  if (said.includes('tidy') && turn.calls === 1) {
    return {
      call: { name: 'write', args: { path: 'test/checkout.test.js', content: TIDIED } },
      usage: SMALL(1, 220),
    }
  }
  if (said.includes('tidy')) {
    return {
      text: 'Tidied the tests: a first line saying how to run them, and a clearer name for the quantity test.',
      usage: SMALL(2, 40),
    }
  }
  if (said.includes('long')) return { text: LONG, byParagraph: true, usage: SMALL(0, 900) }
  const line =
    turn.first
      .split('\n')
      .find((text) => text.trim() !== '')
      ?.trim() ?? ''
  const stop = /[.?!]$/.test(line) ? '' : '.'
  return {
    text: `You wrote: ${line}${stop} This is the scripted demo model: try "fix the failing checkout test", "add a .gitignore for node", "tidy the tests", "slow" or "long".`,
    usage: SMALL(0, 45),
  }
}

let ids = 0
// Ids differ between processes too: a resumed session's conversation already holds the earlier ones.
const run = Date.now().toString(36)

/** An answer's frames as a provider streams them: its text in small deltas, then its call. */
async function* frames(answer: Answer, signal: AbortSignal): AsyncGenerator<ResponseEvent> {
  const n = `${run}_${++ids}`
  const output: Row[] = []
  if (answer.text) {
    const message = { type: 'message', id: `msg_demo_${n}`, role: 'assistant', status: 'completed' }
    yield { type: 'response.output_item.added', item: { ...message, content: [] } }
    const deltas = answer.byParagraph
      ? answer.text.split(/(?<=\n\n)/)
      : (answer.text.match(/\S+\s*/g) ?? [])
    for (const delta of deltas) {
      await sleep(DELTA_MS, undefined, { signal })
      yield { type: 'response.output_text.delta', item_id: message.id, delta }
    }
    output.push({
      ...message,
      content: [{ type: 'output_text', text: answer.text, annotations: [] }],
    })
  }
  if (answer.call) {
    await sleep(CALL_MS, undefined, { signal })
    const call = {
      type: 'function_call',
      id: `fc_demo_${n}`,
      call_id: `call_demo_${n}`,
      name: answer.call.name,
      arguments: JSON.stringify(answer.call.args),
      status: 'completed',
    }
    yield { type: 'response.output_item.added', item: call }
    output.push(call)
  }
  const [input, cached, out, usd] = answer.usage
  yield {
    type: 'response.completed',
    response: {
      id: `resp_demo_${n}`,
      status: 'completed',
      output,
      usage: {
        input_tokens: input,
        output_tokens: out,
        input_tokens_details: { cached_tokens: cached },
        cost: usd,
      },
    },
  }
}

/** The scripted model: it answers by the message that began the turn. `asker` shows its card. */
export function demoSend(asker: Asker): Send {
  // A request's signal also aborts when the person interrupts after its answer came, during a
  // tool: the next request then begins a new turn. A signal that ran out its time between turns
  // says the same, rightly.
  // The request is kept, not only its signal: a request's signal follows the caller's through a
  // controller the request holds, and once the request is collected an abort no longer reaches it.
  let last: Request | undefined
  let begun: { at: number; text: string } | undefined
  return async (request) => {
    const interrupted = last?.signal.aborted === true
    last = request
    const body = (await request.json()) as { input?: Row[] }
    const turn = turnOf(body.input ?? [], interrupted, begun)
    begun = { at: turn.at, text: turn.first }
    const answer = await script(turn, asker, request.signal)
    return eventStreamResponse(frames(answer, request.signal))
  }
}
