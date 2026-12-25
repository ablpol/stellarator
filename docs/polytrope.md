# Polytrope

Stellarator works with any model you have a key for. Signed in to a [Polytrope](https://polytrope.ai)
account it can also run on that account's balance, and talk to the agents you host there.

`stellarator login` (or `/login` in the interface; the first start offers it as one of its ways to
run models) signs this machine in to a Polytrope account with a code you enter in the app. It
opens the code's page in your browser where one can show it (an https address, not over ssh, and on
Linux with a display); the code is still typed by hand. Once signed in it names the account's email
and the machine (on macOS its computer name). With no `ANTHROPIC_API_KEY` set, the default model is
then `polytrope/anthropic/claude-haiku-5.5`, and in the interface a model that cannot run moves to it.
`--model polytrope/<model id>` runs a turn on the account's balance, `stellarator models` lists
the models it may use, `stellarator whoami` shows the account and balance, `stellarator agents` lists
your agents and `stellarator agent <name> "<message>"` (or `-` to read it from stdin, and `--` before a message
that starts with `-`) sends one a
message and follows its run. In a terminal you can approve or deny an agent's sends and posts whose
tool's own name (a connector's prefix left out) names a send or post, and Polytrope's note tools;
payments, deletions, credentials, the agent's questions, its memory, a tool that runs code or acts in
the browser, a tool with no known verb and a delegated agent's cards wait for you in the app. Your
answer is sent only if the card still reads as it was shown; a card that changed is shown again.
`stellarator login` refuses while the keychain holds an entry it cannot read (locked, or an unlock
prompt not answered), saves to the file when no keychain answers, and signs out the tokens it replaces.
`stellarator logout` signs out every token this machine holds for the server and removes them; when
Polytrope cannot be told, or the keychain cannot be read (its entry is then kept for a logout once it
is unlocked), it says so and exits 1, and the device can be signed out in Settings, Devices. Each
command takes `--help`. `STELLARATOR_POLYTROPE_URL` points at another server.

In the interface, `/agents` lists your hosted agents with their state, and enter puts `@name ` in the
input; the `@` finder lists them above the files when `@` starts the input. `@scout check the
overnight run` sends that message to the agent (by its id, or its name in any case) and follows its
run in the transcript: its reply as it streams and its tool calls as steps, keys masked and escape
sequences made inert like everything else. A send or post it asks for (the same ones `stellarator
agent` answers) shows as a card: `y` approves, `n` denies, through Polytrope's approval route, and only
while the card still reads as shown; there is no note to add, since Polytrope's route takes none. Other
cards and questions say to answer them in Polytrope. `esc` stops following and decides nothing: the run,
and any card, go on in Polytrope. In plain mode with piped input such a card is printed with "Answer it
in Polytrope or in a terminal.", nothing is decided and following stops. The interface never attaches to the agent's session. A name no agent
has, or not being signed in, leaves an `@` word as part of a message to the model. A name that is both a
file here and an agent is not guessed at: the message comes back, and `@./notes` names the file,
`@agent:notes` the agent (the finder offers it so).

The device token is kept in the system keychain (macOS Keychain, or `secret-tool` on Linux), or else
in `~/.stellarator/auth/credentials.json`, readable only by you (an older `credentials.json`
directly in `~/.stellarator` is moved there at the next sign-in or sign-out). A call cut off mid-stream (the model went quiet,
or the call ran past its 6-minute limit) is billed by Polytrope at what the provider charged for it (the
Usage page shows an upper bound until that is known, usually within minutes), and a call that fails
mid-stream is billed too, whatever its error; neither `--budget` nor the receipt counts them.

The sandbox hides `~/.stellarator/auth` (and the older `credentials.json`) from the agent's commands
as a whole; when that folder cannot be made, the sandbox does not run. **In Full access (`/permissions full`,
`--mode full`, or the older `--no-sandbox`), or for a command you let run outside the sandbox, a command can read
the token**, and use it to spend your
balance or approve your agents' pending cards. Sign out with `stellarator logout` when you are not
using it. Commands an agent runs (sandboxed, outside or in Full access) get `STELLARATOR_SESSION=1`,
under which every Polytrope command and the polytrope model refuse to run: a guard against accidents and naive prompt injections, not
security, since a command can unset it.

In the interface, `/model` lists the account's Polytrope models first, and a
`polytrope/<model id>` runs there as with `-p`: the same refusal lines, and the receipt's notes on
the markup and on a call a Polytrope restart cut off. On a Polytrope model the band at the foot shows
what is left of the balance (`$0.04 · $12.30 left`), or on a plan its meter (`plan 42% used`), with
the credits beside it when you chose to go on on them (`plan 88% used · $0.40 left`), read at start
and after each turn, with a warning once the credits cover fewer than 10 turns like the last one at
Polytrope's markup (never for $0 credits beside a plan); a spent balance or a reached monthly cap
names the top-up page and `/model`.
`/login` names the credential in use (and the server, when `STELLARATOR_POLYTROPE_URL` sets
another) and signs in with a code shown in its list, never in the transcript, history or session;
esc cancels at once. `/logout` signs out with `stellarator logout`'s lines and rules.
