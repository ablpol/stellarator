// Plain mode, for screen readers, logs and pipes: lines in, lines out. No cursor movement, no
// colour, no spinner; each finished item is printed once as words, and a card or a picker is a
// question answered on the next line.

import { createInterface } from 'node:readline'
import { type AskAnswer, autoText } from '../safety/ask.js'
import type { Crossing } from '../safety/containment.js'
import { isCommand, unknownCommand } from './commands.js'
import type { DiffLine } from './diff.js'
import { renderMarkdown } from './markdown.js'
import { type CardRequest, cardRows, type Item, type State, type Store, waitLine } from './store.js'
import { inert, stripInvisible } from './text.js'
import { CARD_WAIT_MS } from './view/keys.js'

const DIFF_LINES = 20
const SHELL_LINES = 40
const ANSWERS: Record<AskAnswer, string> = {
  once: 'y (once)',
  always: 'a (always for this project)',
  no: 'n (no)',
}
const KEYS: Record<string, AskAnswer> = {
  y: 'once',
  once: 'once',
  a: 'always',
  always: 'always',
  n: 'no',
  no: 'no',
}

/** Markdown with its marks taken off, unwrapped: the reader or the log decides the width. */
const plainText = (markdown: string) =>
  renderMarkdown(markdown, 100_000)
    .map((line) => line.map((span) => span.text).join(''))
    .join('\n')

const seconds = (ms: number) =>
  ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`

/** The words for each kind of card; the view's too. Kept here, since this file loads no Ink. */
export const KIND_LABEL: Record<CardRequest['kind'], string> = {
  write_outside: 'write',
  network_host: 'network',
  unsandboxed: 'no sandbox',
  read_secret: 'secret',
  mcp_server: 'mcp server',
  person_files: 'your files',
  git_repo: 'git',
  agent: 'agent',
  confirm: 'confirm',
}

/** What a hosted agent's answered card says was sent to Polytrope: it approves or denies, not allows. */
export const agentAnswer = (answer: AskAnswer) => (answer === 'no' ? 'denied' : 'approved')

/** The store's own question was answered yes or no, not allowed. */
export const confirmAnswer = (answer: AskAnswer) => (answer === 'no' ? 'no' : 'yes')

/** A diff line with its sign; a gap says how many unchanged lines it leaves out (never one). */
const diffLine = (l: DiffLine) =>
  l.kind === 'gap'
    ? `… ${l.skip.toLocaleString('en-US')} unchanged lines`
    : `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '} ${inert(l.text)}`

function capped(lines: string[], limit: number): string[] {
  return lines.length <= limit
    ? lines
    : [
        ...lines.slice(0, limit),
        `… ${lines.length - limit} more ${lines.length - limit === 1 ? 'line' : 'lines'}`,
      ]
}

/** An item as plain lines, or null when it is not printed (the person's own line, already on screen). */
export function plainItem(item: Item): string | null {
  switch (item.kind) {
    case 'user': {
      const who = item.from === undefined ? 'you' : `from ${inert(item.from)}`
      return `${item.steered ? (item.from === undefined ? 'steer' : `steer ${who}`) : who}: ${inert(item.text)}`
    }
    case 'text':
      return plainText(item.markdown)
    case 'step': {
      const { step } = item
      const result = step.result || (step.ok ? '' : 'failed')
      // As in the view: a step quicker than a second shows no time.
      const detail = [
        step.durationMs >= 1000 ? seconds(step.durationMs) : '',
        result,
        ...(step.crossings ?? []).map((c) => `${c.open ? 'went' : 'refused'} ${placeOf(c)}`),
      ].filter(Boolean)
      const lines = [
        `step: ${inert(step.name)} ${inert(step.summary.split('\n')[0] ?? '')}${detail.length ? ` (${detail.join(', ')})` : ''}`,
      ]
      if (step.diff)
        lines.push(
          ...capped(
            step.diff.lines.map((l) => `  ${diffLine(l)}`),
            DIFF_LINES,
          ),
        )
      return lines.join('\n')
    }
    case 'expanded': {
      const { step } = item
      const body = step.diff
        ? step.diff.lines.map(diffLine)
        : inert(step.output.replace(/\n+$/, '')).split('\n')
      return [
        `output of ${inert(step.name)} ${inert(step.summary.split('\n')[0] ?? '')}:`,
        ...body,
      ].join('\n')
    }
    case 'receipt':
      return inert(item.line)
    case 'notice': {
      const label = { info: '', ok: 'Done: ', warn: 'Warning: ', needsYou: 'Needs you: ' }[
        item.tone
      ]
      return label + inert(item.text)
    }
    case 'shell': {
      const out = inert(item.output.replace(/\n+$/, ''))
      return [
        `$ ${inert(item.command)}`,
        ...(out ? capped(out.split('\n'), SHELL_LINES) : []),
        (item.code === null ? 'stopped' : `exit ${item.code}`) +
          (item.kept ? ', kept from the agent' : ''),
      ].join('\n')
    }
    case 'thought':
      return `(thought for ${seconds(item.ms)})`
    case 'aside':
      return `btw: ${inert(item.question)}\n${plainText(item.text)}`
    case 'auto':
      return autoText(item)
    case 'card': {
      const { kind } = item.request
      const answer =
        kind === 'agent'
          ? agentAnswer(item.answer)
          : kind === 'confirm'
            ? confirmAnswer(item.answer)
            : item.answer
      return `Answered: ${KIND_LABEL[kind]}: ${inert(item.request.target ?? item.request.title)}: ${answer}${item.note ? `, saying: ${inert(item.note)}` : ''}`
    }
  }
}

/** `out to registry.npmjs.org`, or `outside the sandbox`. */
const placeOf = (c: Crossing) => (c.kind === 'host' ? `out to ${inert(c.to)}` : c.to)

/** The card's question, ending with the answers offered. */
function cardText(card: NonNullable<State['card']>): string {
  // The store's own question: its lines and its keys, and no words after n.
  if (card.kind === 'confirm')
    return [
      `Needs you: ${inert(card.title)}`,
      ...cardRows(card).map(inert),
      `${inert(card.keys)}: `,
    ].join('\n')
  const lines = [
    `Needs you: ${KIND_LABEL[card.kind]}: ${inert(card.title)}`,
    ...cardRows(card).map(inert),
  ]
  if (card.sources.length) lines.push(`After reading: ${card.sources.map(inert).join(', ')}`)
  // A hosted agent's card is approved or denied, with no words: Polytrope's route takes none.
  const agent = card.kind === 'agent'
  const options = card.options.map((o) =>
    agent ? (o === 'no' ? 'n (deny)' : 'y (approve)') : ANSWERS[o],
  )
  const last = options.pop()
  const instead = card.options.includes('no') && !agent ? '; or n and what to do instead' : ''
  lines.push(`Answer ${options.length ? `${options.join(', ')} or ${last}` : last}${instead}: `)
  return lines.join('\n')
}

/** Resolves once the store's state passes `test`. */
export function until(store: Store, test: (state: State) => boolean): Promise<void> {
  return new Promise((done) => {
    const check = () => {
      if (!test(store.get())) return
      stop()
      done()
    }
    const stop = store.subscribe(check)
    check()
  })
}

export async function runPlain(
  store: Store,
  io: { input: NodeJS.ReadableStream; write(text: string): void },
): Promise<void> {
  let printed = 0
  let card: State['card'] = null
  /** The showing of the card printed (`State.cardSeq`): an answer typed for it answers only it. */
  let cardSeq = 0
  /** Whether the session could be reached from another device when last printed. */
  let remote = false
  let picker: State['picker'] = null
  let waiting: State['waiting'] = null
  let wasBusy = false
  /** Lines typed here that the store will show back as `user` items: each is skipped once. */
  const typed: string[] = []
  /**
   * What the store gave back to the input (a queue behind a failed turn, a message that could not
   * start): there is no input box to put it in, so piped input has it printed and sent again at
   * the end. In a terminal the person reads 'Not sent' and types it again if they want it, so
   * nothing is sent behind their back. A rewound prompt, and a queue the person stopped, are only
   * printed: sending them again would redo what they undid.
   */
  const unsent: string[] = []
  const piped = !(io.input as { isTTY?: boolean }).isTTY
  /** True while a typed line is being submitted, so a command the store refused is told apart. */
  let submitting = false
  /** When the card showing was printed. */
  let cardAt = 0
  /** True while the prompt is the last thing written and nothing was typed after it. */
  let atPrompt = false

  // What arrives while the prompt waits starts a line of its own rather than following the "> ".
  const write = (text: string) => {
    io.write(atPrompt ? `\n${text}` : text)
    atPrompt = false
  }
  const prompt = () => {
    io.write('> ')
    atPrompt = true
  }
  const show = () => {
    const state = store.get()
    for (; printed < state.items.length; printed++) {
      const item = state.items[printed] as Item
      // A message from another device is never one typed here.
      if (item.kind === 'user' && !item.steered && item.from === undefined) {
        const at = typed.indexOf(item.text)
        if (at >= 0) {
          typed.splice(at, 1)
          continue
        }
      }
      const text = plainItem(item)
      if (text !== null) write(`${text}\n`)
    }
    // No spinner here: a wait is a line, once, so a silent minute has its reason.
    if (state.waiting && state.waiting !== waiting) {
      write(`Waiting: ${inert(waitLine(state.waiting, Date.now()))}\n`)
    }
    waiting = state.waiting
    if ((state.status.remote === true) !== remote) {
      remote = state.status.remote === true
      write(remote ? 'Remote on.\n' : 'Remote off.\n')
    }
    if (state.card && state.card !== card) {
      const seq = state.cardSeq
      cardSeq = seq
      if (piped && state.card.kind === 'confirm') {
        // Answered only by a key in a terminal: piped input was written before the card existed. It is a no.
        write(`Needs you: ${inert(state.card.title)}\n${inert(state.card.piped)}\n`)
        queueMicrotask(() => store.answer('no', undefined, seq))
      } else if (piped && state.card.kind === 'agent') {
        // A hosted agent's send or post is approved only by a deliberate y in a terminal: piped
        // input was written before the card existed. Nothing is decided; following stops, and the
        // card waits in Polytrope.
        const lines = [`Needs you: ${KIND_LABEL.agent}: ${inert(state.card.title)}`]
        if (state.card.command) lines.push(inert(state.card.command))
        write(`${lines.join('\n')}\nAnswer it in Polytrope or in a terminal.\n`)
        queueMicrotask(() => store.interrupt(false))
      } else {
        write(cardText(state.card))
        cardAt = Date.now()
      }
    }
    card = state.card
    if (state.picker?.input) {
      // Typing cannot be hidden here: the picker is closed unread.
      if (state.picker !== picker) {
        write(
          `${inert(state.picker.title)}\nA key cannot be typed here, where it would show. Run: stellarator login key <provider>\n`,
        )
        queueMicrotask(() => {
          store.pick(null)
          const now = store.get()
          if (!now.busy && !now.card && !now.picker && !now.exited) prompt()
        })
      }
    } else if (state.picker && state.picker !== picker) {
      // A detail of more than one line: the lines after the first are indented under the row.
      const rows = state.picker.rows.map((row, i) => {
        const at = `${i + 1}. `
        const detail = inert(row.detail).replaceAll('\n', `\n${' '.repeat(at.length)}`)
        return `${at}${inert(row.label)}${row.detail ? ` (${detail})` : ''}`
      })
      const body = (state.picker.body ?? []).map((line) => `${inert(line)}\n`).join('')
      write(
        `${inert(state.picker.title)}\n${body}${rows.join('\n')}\nType a number, or nothing to close: `,
      )
    }
    picker = state.picker
    if (wasBusy && !state.busy && !state.card && !state.picker && !state.exited) prompt()
    wasBusy = state.busy
    // Last, since taking it changes the state and comes back here.
    if (state.draft !== null) {
      const { rewound, stopped } = state
      const draft = store.takeDraft() ?? ''
      // The draft is what was typed, keys and all: it is printed masked, and kept whole to send.
      const shown = inert(store.mask(draft))
      // A command given back while it is submitted was refused (it held invisible characters):
      // it is for the person to check, never to run on its own.
      const refused = submitting && (draft.startsWith('!') || isCommand(draft))
      if (rewound) write(`Rewound; the prompt was: ${shown}\n`)
      else {
        write(`Not sent: ${shown}\n`)
        if (piped && !stopped && !refused) unsent.push(draft)
        // It never started, so the store shows it as the person's message only when it is sent
        // again: that line is printed then, so the log says it went after all.
        const at = typed.findIndex((line) => store.mask(line) === draft)
        if (at >= 0) typed.splice(at, 1)
      }
      // A line being submitted gets its prompt from the reader, once the store is done with it.
      if (!submitting && !state.busy && !state.card && !state.picker && !state.exited) prompt()
    }
  }
  const unsubscribe = store.subscribe(show)
  show()
  prompt()

  const lines = createInterface({ input: io.input, terminal: false })
  let pending = ''
  const ended = new Promise<void>((done) => {
    lines.on('close', done)
  })
  const exited = until(store, (state) => state.exited)

  // A terminal shows what the person types; piped input is written back after its prompt, so a log
  // reads as the session went: what was asked, and what was answered.
  lines.on('line', (raw) => {
    // A terminal has shown the line and its end already; piped input is echoed just below.
    atPrompt = false
    const state = store.get()
    // A line read while a turn runs is queued: it shows as the person's message when its turn
    // starts, not here, in the middle of the turn before.
    const queuing = state.busy && !state.card && !state.picker
    if (piped && !queuing) write(`${inert(store.mask(raw))}\n`)
    if (state.card) {
      // In a terminal, a line whose enter lands just after the card printed was typed for what came
      // before, as in the full-screen view: the card asks again. Piped input answering is the
      // person's own say, written before the run.
      if (!piped && Date.now() - cardAt < CARD_WAIT_MS) {
        // Printed again, the card is new on screen again: the wait starts over.
        cardAt = Date.now()
        write(cardText(state.card))
        return
      }
      // `n use pnpm`: no, and what to do instead. Only no takes words after it.
      const [word = '', ...rest] = raw.trim().split(/\s+/)
      const answer = KEYS[word.toLowerCase()]
      const note = rest.join(' ')
      const noted = answer === 'no' && state.card.kind !== 'agent' && state.card.kind !== 'confirm'
      if (answer && state.card.options.includes(answer) && (!note || noted)) {
        const { card } = state
        store.answer(answer, note ? raw.trim().slice(word.length).trim() : undefined, cardSeq)
        // A no to a card /allow opened starts no turn, whose end would bring the prompt back; a yes starts one at once.
        if (card.kind !== 'confirm' && card.permit !== undefined)
          setImmediate(() => {
            if (!store.get().busy && !store.get().card) prompt()
          })
      } else write(cardText(state.card))
      return
    }
    if (state.picker) {
      const n = Number(raw.trim())
      const row = Number.isInteger(n) ? state.picker.rows[n - 1] : undefined
      store.pick(row?.id ?? null)
      if (!store.get().busy && !store.get().card) prompt()
      return
    }
    // ctrl+o, then enter: the steps as a numbered list, to print one whole.
    if (raw.trim() === '\x0f') {
      store.expandStep()
      if (!store.get().picker && !state.busy) prompt()
      return
    }
    // A line ending in a backslash goes on to the next one.
    if (raw.endsWith('\\')) {
      pending += `${raw.slice(0, -1)}\n`
      return
    }
    const text = pending + raw
    pending = ''
    if (!text.trim()) {
      if (!state.busy) prompt()
      return
    }
    // A typo of a command is only refused: the line is on screen to retype, and nothing is sent.
    const refused = unknownCommand(text)
    if (refused) {
      store.notice('info', refused)
      if (!state.busy) prompt()
      return
    }
    // The store shows the message as sent, with what hides text taken out.
    const clean = stripInvisible(text).text
    // Given again, a line not sent is sent now, and not a second time at the end of the input.
    const given = unsent.indexOf(store.mask(clean))
    if (given >= 0) unsent.splice(given, 1)
    if (!queuing && !isCommand(clean) && !clean.startsWith('!')) typed.push(clean)
    submitting = true
    try {
      store.submit(text)
    } finally {
      submitting = false
    }
    if (!store.get().busy && !store.get().card && !store.get().picker) prompt()
  })

  // The end of the input: what was started is let finish, then the person has left.
  await Promise.race([ended, exited])
  lines.close()
  if (!store.get().exited) {
    // A line still waiting for the one after its backslash has no more coming: it is sent as it is.
    if (pending) store.submit(pending.slice(0, -1))
    // Nobody is left to answer a card, this one or a later one: each is answered no, as the person
    // leaving would, so the work ends instead of waiting for good.
    // A hosted agent's card is not denied for the person: following stops and it waits in Polytrope.
    const refuse = () => {
      const left = store.get().card
      if (left?.kind === 'agent') store.interrupt(false)
      else if (left) store.answer('no', undefined, store.get().cardSeq)
    }
    const stopRefusing = store.subscribe(refuse)
    refuse()
    const idle = () => until(store, (state) => !state.busy && state.queue.length === 0)
    await idle()
    // Once: what comes back from this is printed as not sent and left, so a turn that keeps
    // failing cannot go round for good.
    const again = unsent.splice(0).join('\n\n')
    if (again && !store.get().exited) {
      store.submit(again)
      await idle()
    }
    stopRefusing()
    await store.quit()
  }
  unsubscribe()
  if (printed > 0) io.write('\n')
}
