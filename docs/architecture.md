# How the code is laid out

A map for reading the source. About 22,000 lines of code in `src/`, with a test folder beside it
that mirrors it (`test/engine` tests `src/engine`, and so on).

## One turn, start to end

1. **`src/cli.ts`** reads the command line. With `-p` it runs one turn through `src/run.ts`;
   without it, it opens the interface in `src/tui/`.
2. **`src/run.ts`** puts the turn together: the system prompt (`src/prompt.ts`: the machine's
   facts and your `AGENTS.md` files), the session's folder (`src/session/`), the sandbox and its
   rules (`src/safety/`), the tools (`src/tools/`) and the model's adapter (`src/providers/`).
3. **`src/engine/loop.ts`** is the agent loop. It sends the conversation to the model, runs the
   tools the model calls, saves the state after every round, and stops at the answer, the budget,
   the deadline or the step limit.
4. Every tool call passes **`src/safety/`** before it touches the machine. What the sandbox refuses
   becomes a card for you to answer, or a refusal the model reads when nobody is there to ask.

## The folders

### `src/engine/`: the loop

| File | What it holds |
| --- | --- |
| `loop.ts` | The loop itself: requests, tool rounds, retries, steering, the finish check, and the verdict that sends a run with a time or a budget back to work when it judges its own report unfinished. |
| `context.ts` | Estimating tokens and trimming old tool output so a request fits the model. |
| `compact.ts` | Summarizing a long conversation, carrying your words and the newest round word for word. |
| `doom.ts` | Detecting a run that repeats itself. |
| `job.ts` | A run with a deadline: the clock the model is shown. |
| `tool.ts` | What a tool is: its schema, its call, its result. |
| `state.ts`, `saved-items.ts` | The conversation as it is saved and replayed. |
| `responses-api.ts`, `sse.ts` | The request to the model API and the stream read back. |
| `server-items.ts`, `shell-items.ts` | Reading tool output that a model API produced on its own side. |

### `src/providers/`: the models

The loop speaks one wire format. Each adapter turns that request into its API's and the answer back.

| File | What it holds |
| --- | --- |
| `anthropic.ts` | Anthropic's Messages API. |
| `openai-chat.ts` | Any OpenAI-compatible `/chat/completions` endpoint. |
| `polytrope.ts` | Polytrope's gateway, on your account's balance. |
| `routes.ts` | Every place a model can be reached, in one table: its key variable, the one address its key goes to, how a key is tried, and which key goes to which address. |
| `keep.ts` | Saving a key (checked first), and taking it back out, for the interface and `stellarator login key`. |
| `prices.ts` | Model prices, for `/cost` and `--budget`, and the default model, which follows the credential. |
| `shared.ts` | What the adapters share: refusals, waiting out a rate limit. |

### `src/tools/`: what the agent can do

| File | What it holds |
| --- | --- |
| `shell.ts` | `bash` and `bash_output`: commands, jobs that outlive their wait, their logs. |
| `files.ts` | `read`, `edit` and `write`. |
| `env.ts` | What the tools share, and the environment a command gets, with every secret left out. |

### `src/safety/`: the hold on every command

[SECURITY.md](../SECURITY.md) says what this protects and what it does not.

| File | What it holds |
| --- | --- |
| `sandbox.ts` | The sandbox: bubblewrap on Linux, Seatbelt on macOS. |
| `seccomp.ts` | The system-call filter the Linux sandbox installs. |
| `wsl.ts` | Whether this is WSL, its Windows drives, and a path at a drive's own spelling. |
| `proxy.ts` | The network proxy commands go through: registries and the hosts you allowed. |
| `containment.ts` | One per session: decides what runs, what asks, what is refused. |
| `hands.ts` | Keeping commands off files that hold your uncommitted work. |
| `policy.ts`, `programs.ts` | Which folders are projects, and which system programs Stellarator itself may run. |
| `ask.ts` | What a card asks. |
| `redact.ts` | Taking keys out of text before it is shown or saved. |

### `src/section/`: laps and races

What the Section shows, with no drawing in it. It runs no command itself: it is given a way to, which obeys the rules
of every command.

| File | What it holds |
| --- | --- |
| `checks.ts` | The checks a manifest names, whether a command runs one, and what its output holds open. |
| `laps.ts` | Laps, the folders round the rim, angles and distances, the shape of a run and its islands. Pure. |
| `follow.ts`, `steps.ts` | Follows a run and ends a lap when a check ran after a change. |
| `record.ts` | The laps in the session's log, and which of them stand after a rewind. |
| `race.ts`, `worktrees.ts` | `/race`: the lines, and the git worktrees they run in. |

### `src/session/`: what is kept on disk

| File | What it holds |
| --- | --- |
| `session.ts` | A folder per session: the conversation, the events, the copies `/rewind` restores. |
| `permissions.ts` | The answers you gave "always", and the repository the session trusts. |
| `sources.ts` | Where the session's context came from (files and addresses outside the project). |
| `crossings.ts` | A project's log of every time a command left the sandbox or was held, for `/wall`. |
| `redact.ts`, `export.ts` | Redacting what is saved, and `stellarator export`. |

### `src/polytrope/`: the Polytrope account

| File | What it holds |
| --- | --- |
| `account.ts`, `credentials.ts` | Signing in with a device code (the machine's name, the page opened in the browser), and keeping the token in the keychain. |
| `api.ts` | The calls to Polytrope's API. |
| `agents.ts` | Your hosted agents: sending a message, following a run, answering its cards. |
| `commands.ts` | `login`, `logout`, `whoami`, `models`, `agents`, `agent`. |

### `src/machines/`: the sealed protocol between your devices

| File | What it holds |
| --- | --- |
| `cpace.ts` | The password-keyed exchange (CPace) that pairs a new device with the six digits. |
| `noise.ts` | The handshake and the encryption of a channel between two devices (Noise KKpsk0). |
| `frames.ts` | Frames: the header, opening a channel between two devices, and splitting a message into frames and putting it back. |
| `keys.ts` | A device's key pair and proof, checking a list of devices, and the sealed letters that carry a new account key. |
| `pairing.ts` | A pairing's rounds: the code, the answers, the keys and the grant. |
| `messages.ts` | The messages a device sends a machine and a machine sends back. |
| `wire.ts` | The bodies of the Polytrope routes a machine calls. |
| `bytes.ts` | Base64, and the error the protocol throws. |

### `src/machine-service/`: `stellarator machine` and its service

| File | What it holds |
| --- | --- |
| `commands.ts` | `stellarator machine`: setup, start, status, folders, approve, unpair. |
| `config.ts` | The approved folders, kept in the machine's folder. |
| `keys.ts` | The machine's keys, kept in the keychain. |
| `pairing.ts` | This machine as the new device and as the approver of one. |
| `trust.ts` | Reading the list of devices and keeping the account key current. |
| `server.ts` | The machine's calls to Polytrope. |
| `link.ts` | The one outgoing connection, its frames and its backoff. |
| `service.ts` | The service: answers a device's messages from the sessions, from disk, or by starting one. |
| `socket.ts` | The lines between the service and the session processes. |
| `remote-view.ts` | A session's second view, which a device reads and steers it by. |
| `sessions.ts` | The sessions on disk the service lists, read only. |
| `served.ts` | A session the service started: its start, and leaving after ten idle minutes. |
| `children.ts` | The login shell's environment, and starting a session process. |
| `units.ts` | The launchd or systemd unit. |
| `self.ts` | How to run this program again. |

### `src/tui/`: the interface

| File | What it holds |
| --- | --- |
| `index.ts` | The entry: starts the full-screen view or plain mode. |
| `store.ts` | Everything on screen as one state, and how each event changes it. |
| `commands.ts` | The slash commands. |
| `turns.ts` | The record of turns: what each asked, did, changed and cost, kept with the session. |
| `view/` | The screen itself, in Ink: transcript, live region, input, cards, pickers, keys. |
| `view/wall.ts` | The wall and the field line: the columns every row is drawn in, and the wall as the sandbox really is. |
| `view/braille.ts`, `view/flux.ts` | Dots drawn in braille cells, and the small map in the header made of them. |
| `view/Chrome.ts`, `view/Screen.ts` | The header, the prompt's box, the keys and the band; and the screens that take the whole window. |
| `section.ts`, `view/SectionView.ts`, `view/section.ts` | The Section: what its keys do, its window, and the cross-section drawn in braille. |
| `plain.ts` | Plain mode, for screen readers, logs and pipes. |
| `editor.ts`, `external.ts`, `clipboard.ts` | The input's text and cursor, `ctrl+g`'s editor, pictures and `/copy`. |
| `markdown.ts`, `highlight.ts`, `diff.ts`, `text.ts`, `theme.ts` | Drawing replies, code and diffs. |
| `doctor.ts`, `review.ts`, `demo.ts` | `/doctor`, `/review` and `--demo`. |
| `files.ts`, `fuzzy.ts`, `git.ts` | The `@` finder and the branch in the band. |

## Outside `src/`

| Path | What it holds |
| --- | --- |
| `test/` | The tests, one folder per source folder. `test/injection.test.ts` runs hostile inputs against the real sandbox. |
| `release/` | Building the binaries, the installer, the npm packages. See [release/README.md](../release/README.md). |
| `.github/workflows/` | `test.yml` on every push; `release.yml` on a version tag, or on a push to `main` whose version has no tag yet (it tags it). |
