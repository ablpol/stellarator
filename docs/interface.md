# The interface

Everything `stellarator` does once it is open: the sandbox cards, plan mode, the keys and the
slash commands. `stellarator --help` and `/help` say the same in short; [SECURITY.md](../SECURITY.md)
says exactly what the sandbox does and does not protect.

## The window

**One line runs down the left of the window**: a ring for each message of yours, a dot for each step, a red twist
beside the step that runs, a double line for a job left running, dots while a turn works. **The wall** down the right
is the sandbox: it is drawn only while the sandbox holds the commands, and where a step went out to a host the
step's row runs up to it with the host's name and an opening. A step held for your answer stops at the wall;
what the wall refused ends there with `refused`. In plan mode the wall is amber, on the left too. With the sandbox
off or unavailable there is no wall, and nothing says there is one.

**The band** at the foot says first what holds the commands (`● wall up`, `▲ no wall · sandbox off`, `▲ no wall ·
sandbox unavailable`, `◇ plan · writes sealed`, `■ WALL DOWN · full access this session`, the whole band red), then
the mode, the model and its effort, the branch and how many files the session changed, the jobs, and at the right the
cost and what is left. The branch says `pushed` or `2 to push` where it has an upstream on a remote, by what git on
this machine last saw: nothing is asked over the network. A narrow window drops the parts it can do without; the wall
and the mode stay. Over the prompt, in a window of 28 rows and more, the header has the folder, the model, how full
the context is, what of it was cached, the gates open (`any site` in Auto) and the cost, with a small map of the same:
its rings fill with the context.

The window's title is the folder (`stellarator — ~/code/shop`), with `needs you` first while a card waits; it is taken
back on the way out. Plain mode writes none.

Finished turns are printed once, so the scrollback keeps them, to read and copy. `/wall`, `/rewind`, `/model` and
`/jobs` take the whole window while they are open and give the transcript back as it was. In them typing filters the
list, enter does what the row says, `esc` comes back, and the other actions are `ctrl` keys named under the list.

## The Section

**`ctrl+s` shows the run seen along its axis** (`--section` opens the interface there; `ctrl+s` again comes back to
the lines). The rim is the project's folders, each with an arc as long as its share of the files. The checks are the
ones the project names itself: a `test`, `typecheck` or `lint` script in `package.json` (run by its own package
manager), `pytest`, `mypy` and `ruff` where `pyproject.toml` names them, `cargo` in a `Cargo.toml` folder, or those
targets of a `Makefile`. A project with none has no Section, and the line says so. It needs a window of 100 × 30.

A **lap** is what was changed up to the next run of a check. It is a mark at the angle of the folder it worked in, as
far from the centre as there are checks still open; `×` round the rim is an open check and `·` one closed since the
start. A check the agent did not run itself is run after its lap, and opening the Section runs them all once; they run
as every command does: in the sandbox, read-only in plan mode, asking where a command would ask. The wall is
drawn as it stands: with the sandbox off or unavailable only the rim is left, in loose dots, and the band says there is
no wall.

| Key, on an empty input | What it does |
| --- | --- |
| `enter` | At rest, asks the agent to close what is open. With a lap chosen, unfolds it: its steps, diffs, checks and cost. |
| `←` `→` | Walks the laps. `↑` `↓` read on in an unfolded one, and `esc` steps back out. |
| `r` | Goes back to the chosen lap: files and conversation, as `/rewind` does, and `/rewind` undoes it. |
| `c` · `o` | Copies the lap's changes · opens the file it changed most in your editor, at the line. |
| `tab` | Aims at a folder with checks open: `enter` starts there, or sends a running agent there next. |
| `?` | How to read it. |

What you type with a lap unfolded is asked about that lap. A host a command asks for shows where the wall is: `y`,
`a`, `n` and `tab` answer as on any card, and `e` says no with the command begun as you would rather have it.

**A run that only goes round holds itself.** When laps change the same files and close nothing, it stops before the
next model call and asks: `x` goes back to before them, keeps what was tried for your next message and puts one
question to you; `k` sends it to another folder; `m` stops it to pick another model; `l` allows two laps more; `tab`
answers in words, and `esc` stops it with its work kept.

**`/race 3 [what should be true]`** gives the same work to two or three models at once, each in a git worktree of its
own beside the project (`shop.race-1`), begun from your files as they are now, uncommitted ones too. Your folder,
index and branch are not touched while they run. Each line has its own session and sandbox, asks you as a turn here
would, and may spend its equal share of what is left of `/budget`; what they spend counts here. `1` `2` `3` choose a
line, and what you type goes to it; `d` compares it with the best other, `w` waits for the next to land, `esc` stops
them all. `enter` keeps the chosen line: its changes come into your files whole or not at all, not committed, as a
turn `/rewind` takes back. A worktree that holds changes is deleted only after you say yes, and leaving with a race
open keeps those and says where they are. The next start in the project names what a race left there, also after the
program was killed, and asks whether it goes: `Keep` stands first and is not asked again, `Remove` asks once more on a
card before anything is deleted, `esc` asks another time. Only folders that a race's own record names are offered,
never by their name alone, nor one where you checked out a branch.

## Sandbox

**Commands run in a sandbox** by default: bubblewrap on Linux (install `bubblewrap`; `nsenter` and `setsid` come with
util-linux), Seatbelt on macOS (new: the tests pass on a Mac, nobody has used it day to day yet). `SECURITY.md` says
exactly what is and is not protected. Full access (`/permissions full`, `--mode full`, or the older `--no-sandbox`)
turns it off: for throwaway containers and CI, or for a person who chooses it knowing that. In the interface
(`stellarator` with no `-p`) what the sandbox refuses shows as a card for you to answer (`y` once, `a` always for this
project where it is offered, `n` no, `tab` no and what to do instead; a key, or in plain mode a line, entered within
400 ms of the card is taken as typed ahead and does not answer it; plain mode's piped input answers a card at once,
since you wrote it), and the band at the foot says whether the wall is up and the mode (`ask` or `auto`); with the
sandbox unavailable it says so (with a notice saying why, and what to install when the reason comes from bubblewrap;
the next message tries to open it again). Every card names what it is about on a row of its own (`in <folder>`, `file
<path>`, `host`, `repo`); the prefix "always" would remember and the files a `person_files` command may change are on
rows of their own, and `ctrl+o` with a card prints the rule that held it and the whole card. `ctrl+w` opens `/wall`
over the card, which waits behind it: nothing pressed there answers it, and `esc` brings it back. With `-p` no one is
there to ask: `--allow <kinds>` allows a kind, and anything else is refused. `/permissions` (or `/sandbox`) says the
mode, whether this folder is trusted and the sandbox's state, and lists the folders you added and every "always" you
answered in this project (`network · github.com:443`, `command · pnpm add`, ...), its title "Permissions · enter
changes or forgets one"; enter on the mode switches Ask and Auto, on the folder trusts it or takes trust back, and on
an answer forgets it, so its request asks again next time (plain mode: a numbered list). `/permissions ask`, `auto` or
`full` sets the mode.

**`/wall`: every host this project's commands reached.** It lists the hosts opened here, the package registries as one
gate that is always open, and the other hosts a command reached or was refused, each with since when it is open (or
that it asks each time or was refused), how many times it was used and by which command last; `enter` shows each
crossing and who let it through. `ctrl+x` closes the one chosen: it asks again next time. The header's count is of the
open ones here; in Auto both say `any site`, since a public site asks nobody then, except in plan mode, which reaches
only what is open already. `ctrl+n` opens a host you type for this project, as an "always" on its card would; an
address on this machine still asks. `/wall up` ends Full access. Only what the sandbox's own proxy saw is counted, so
while Full access lasts the list grows by nothing. Under the list it says what is inside the wall, with how many
uncommitted files commands may not write (counted as the next command would, or during a turn as its last one did; at
most 500 are held, and past that it says so; nothing outside git, and why where they cannot be held), and, with a key
of your own, the host the model is reached at. The log is `crossings.jsonl`, in the project's folder under
Stellarator's own, with the keys in a command masked.

## Modes

**Ask** is the default: what the sandbox refuses shows a card. **Auto**: nothing asks. New sites are reached and
the `.env` files of the start folder and the folders you added are read; what would leave the sandbox (a command
outside it, a write outside the folders, a host on this machine) is refused and shown as a line in the transcript
(`▲ auto refused · ...`), with what you can do about it. `/allow`, or `ctrl+t`, opens what Auto refused in this
session as the card Ask would have shown: straight away when there is one, else a list, newest first (plain mode: a
numbered list). `y` allows that same request one time, `a` always where the card offers it, `n` no, `tab` no and
what to do instead; the agent is then told, and makes its request again itself. A yes not used by the end of that
turn is gone, and so is one whose request changed: a file behind the command, or outside content read since. `/rewind`, like a new session, forgets the list. A key
store, a `.git` folder and Stellarator's own folder are never on that list. `shift+tab` switches between the two, never while a card or
a list is open; a plain tab never changes the mode. Auto needs the sandbox and a folder you trust. **Full access**
turns the sandbox off: it is entered only by name, `/permissions full` (a card you answer with `y` at this
terminal) or `--mode full`, only in a folder you trust (with `-p` or piped input, a folder never answered is treated as trusted for that run), and lasts until you switch back or leave; it is never
remembered. While it lasts the band is red and says the wall is down. A command's step then says `outside the
sandbox`, and a `read`, `edit` or `write` of a file outside this folder and the folders you added, where its links
lead, says `outside the project`; the receipt counts both as crossings. A switch counts from the next request, or for Full access from the next turn, and the band shows
the mode the running turn has. The interface starts in the mode you picked last, Ask or Auto; `-p` and piped input
take theirs from `--mode` only. [SECURITY.md](../SECURITY.md#modes) says what each mode protects and what it does not.

## Folders

**Any folder.** Stellarator starts in any folder. In a wide folder (your home folder, one that holds it, one that
holds a place where keys are kept, or one with more than 200 git repositories) commands can read the folder but
not change it while the sandbox runs, each edit asks (Auto refuses it), and no command there can be remembered; the start says so.
`/add-dir <folder>` (or `--add-dir`) lets commands and edits work in another folder, remembered for this folder
(for the run alone with `-p` or piped input); `/permissions` lists and forgets them. The first start in a folder asks
whether you trust it: "No" opens it in Ask without its `AGENTS.md`. [SECURITY.md](../SECURITY.md#folders-you-added)
says which folders cannot be added.

## From your other devices

While the machine service runs, a session in an approved folder shows `remote on` in the band, and a message sent from another device shows `from <device>` under it. A card can be answered on either side: the first answer wins. `--local` keeps a session off. Resuming a session the service holds says so, and says when it lets go. [machines.md](machines.md) says what a device can do.

## `/doctor`

**`/doctor`, and `stellarator doctor`** when the interface cannot start, print one line per check, `✓` or `▲`
with its fix: the version and runtime, whether the sandbox can run (and the install and AppArmor steps when it
cannot), the key for the model in use, found as a run finds it (by its variable's name, or where a saved one is kept; a value is never printed), the address (its origin and path
only: a user, a password, a query or a fragment is left out, and a key in use is masked), the Polytrope sign-in, whether this project's sessions folder is private, git,
the clipboard tools for `ctrl+v` and `/copy` (these two counted only in the system's folders, where Stellarator
runs them from), colours, whether the terminal said its background, shift+enter
(kitty keys) and `$EDITOR`. `--model`, `--base-url` and `--cwd` check another setup. `stellarator doctor` exits 1
when the sandbox cannot run or the model's key (or the Polytrope sign-in) is missing, and 0 otherwise.

## Plan mode

**Plan mode is enforced, not advised.** `/plan` turns it on and off; the band shows `◇ plan · writes sealed`
(and `/status` says it, for plain mode). In it the agent investigates and proposes but cannot change a file:
`edit` and `write` are not offered and the guard refuses any write, and its commands run in the sandbox with the
project mounted read-only (bubblewrap's `--ro-bind`; on macOS a Seatbelt rule refusing writes under the
project), so `touch x` fails with "Read-only file system". A command reaches only hosts already allowed (the
registries and hosts answered "always" before); a new host is refused without a card, so nothing is allowed
"always" during a plan. A command outside the sandbox is refused without a card; with the sandbox off or unavailable no command runs. Plan
mode stops no job an earlier turn started, and the project's cache stays writable. Not fixed yet: `/compact` in plan
mode opens a turn that is not read-only, so a job a plan turn left running can then raise a host card with
"always". When the agent has written
its plan, `enter` on an empty input approves it: plan mode ends and the agent is told to carry it out. `ctrl+g` on an
empty input opens the plan in your editor, and what you save is in the input to send back; anything you send is a
message about the plan, still in plan mode. `/review` runs its turn in plan mode: Stellarator runs
the read-only git commands itself (`git status --short`, `git diff HEAD` or, with a branch, the diff since the
merge base, and the new files' names), each cut at 200 KB and stopped after 5 s, and puts their output in the
prompt, redacted as a turn's tool output is (keys in use as `****`), so a review works without the sandbox too.
It runs that git only on the repository the session trusts (`SECURITY.md`, "The git Stellarator runs"), and
otherwise refuses and says why. The diffs of `.env`-like files are left out and named, to be read with `read`,
which asks. `/plan` during
a turn counts from the next one. Plan mode is kept with the session, so a restart, `/resume` or a crash comes back
in it and `/fork` copies it; `/clear` keeps it on too, since it was turned on for the work in this folder. A `-p` run on a session saved in plan mode runs read-only too, and says so; `/plan` in the interface leaves it. Plan mode limits the agent, not
you: a `!command` you type runs outside the sandbox as always, and can change the project.

## Keys

**Keys in the interface** (`/help` lists them all, and so does `?` on an empty input): `ctrl+o` lists every step and thought to print one whole
(in plain mode, `ctrl+o` then enter); while messages are queued, `↑` on an empty input takes them all
back into the input, pictures too, to edit or drop; `ctrl+r` searches what you sent before, newest first, and enter puts the
match in the input (the same message sent twice in a row is kept once); these two, `ctrl+r` and `↑` taking back the
queue, are in the full-screen view only: plain mode reads whole lines and has no keys of that kind, and its pickers
(`/resume`, `/rewind`, `/copy`, `/allow`, the steps) are numbered lists you answer with a number; a long paste or a picture shows as one stand-in
that edits as one unit; `ctrl+_` undoes an edit; `ctrl+k`, `ctrl+u` and `ctrl+w` cut and `ctrl+y` puts
it back; after `esc` clears the input, `↑` brings it back; `ctrl+g` (while the agent is idle) opens the input in `$VISUAL` or
`$EDITOR` (else `vi`), long pastes written out whole, in a file only you can read under
`~/.stellarator/tmp`, removed when the editor closes (an editor may keep its own backup or undo files); `ctrl+z` (while the agent is idle, not on Windows) stops the interface and gives the shell its terminal back, its modes put back as they were, and `fg` brings it back drawn again; commands it started run on meanwhile (plain mode leaves `ctrl+z` to the terminal); `tab` on a card refuses it and says what to do
instead, which the agent reads next (plain mode: `n use pnpm`). `!command` runs a command yourself and sends
its output with your next message; `!!command` keeps it from the agent. It runs outside the sandbox with the
system's `bash`, no secret variable, and your `PATH` without the project's, `/tmp`'s or the temporary folder's
folders, so run a project's tool by its path (`.venv/bin/pytest`). While a step or a `!command` runs,
its last 5 lines show under it, masked and made inert. What the interface shows in replies, cards and notices has the keys in use and every secret variable as `****`, and nothing else changed, so a card shows the whole command you approve (and says so on a row of its own when a key in it is shown as `****`); a step's row redacts its command the same way while it runs and once it ends, so a key there, the key in use too, reads `[redacted]`; while a reply streams, the end of its line that could still become one of those keys is held back. The live tail also masks every key's known shape and secret setting as `[redacted]`, as `export` does. `/copy` copies the last reply as Markdown, or one of
its code blocks (`/copy 2`: the reply before), keys as `****`: off ssh with `pbcopy`, `wl-copy`, `xclip` or
`xsel`, else through the terminal (OSC 52, never in plain mode, at most 100 KB); with neither, into `copy.md`
in the session's folder. `/status` names the session, the model and effort, the sandbox, each instruction file
loaded with its estimated size and whether the 32 KiB cut took some of it or left it out, the context the last call measured with an
estimated split into system and tools, instructions, conversation and tool output, and the session's files. Drafts, cut text and a cleared draft stay
in memory and are never written to disk, but for the editor's file while `ctrl+g` has it open. `"reducedMotion": true` in `~/.stellarator/config.json` keeps
the twist beside a running step still; its seconds still count.

## Sessions

**Sessions.** `/clear` starts a new session in place, with the same model, effort and address, and keeps the
last one for `/resume`. `/rename <name>` names the session: the name labels it in `/resume` and `/status`, the
way out says `--resume <name>`, and `--resume <name>` finds it while only one session of the folder has it. In
`/resume`, typing matches every prompt a session was sent, not only its first, and each row shows its last.
`/fork` copies the session, the hands-off guard's state with it (the trusted repository, the held files), and
names the jobs of the original that still run: the fork can stop them, but not reach what they serve.
`/effort low|medium|high|xhigh|max|default` sets how hard the model thinks from the next turn; it is saved with
the session and shows after the model in the band. `alt+p` opens `/model` over what you are typing.
`/model` says what each costs, a million tokens in and out, at the provider's price, and how much context it takes where that is known; `enter` uses a model and remembers it for new sessions, `ctrl+t` uses it in this session only, and `ctrl+d` keeps it for this project alone, read before the one for new sessions (`ctrl+d` on it again, or `enter` on any model, takes that back). Its notes say only what a price or a name shows: `cheapest paid` (the lowest in and out price together on Polytrope's list), `free, may be busy`, `picks per task`. The picker lists Polytrope's models (when signed in), Anthropic's, the model in use, then the models this
folder's sessions used; an openai-chat one only at the address in use, since its key goes there. A provider it
cannot reach shows as "not set up: enter adds a key" for a key route, and enter on it opens the key field;
enter on Polytrope's row, not signed in, starts the sign-in. A sign-in moves a
model that cannot run to `polytrope/anthropic/claude-haiku-5.5`, and the first start opens the first run, which
asks how to run models, then a model, a theme and a mode, instead of `/login`.
Each provider's address stays with it: a key is never sent to another provider's address.

## Rewind

**Rewind, and its undo.** `/rewind` (or `esc` twice) opens on "Keep everything as it is", so `esc esc enter`
changes nothing. A rewind puts a file back only if it holds exactly what the agent left there, and names the rest.
Until the next turn begins, `/rewind` then offers "Undo the last rewind": it puts back the conversation, the turns
and every file the rewind wrote over, by the same rules: a file changed since the rewind (its bytes or its mode) is
named first and left as it is, and the bytes the rewind took from it are kept in the session's folder and named.
A file with more than one name, or one that holds your uncommitted work, is put back in place, so a job still
running cannot write over it. What commands changed was touched by neither.

## `/compact`

**Compacting on demand.** `/compact` (while the agent is idle) summarizes the conversation now, with the request
the agent makes itself when the context fills, its newest turn and your own messages carried word for word;
`/compact keep the auth bug details` asks the summary to keep that above all. It is a turn of its own, so
`/rewind` to before it brings the whole conversation back. It uses the session's model, the budget is checked
before its call, and the call counts in `/cost` and against `/budget`.

## `/btw`

**A question aside.** `/btw what does --frozen-lockfile do?` works while the agent works, and does not stop it. The
model reads the conversation as last saved, with the same instructions and tools (so the cached prefix holds), and
answers without calling any: a call it asks for is not run. The answer shows dim, as an aside, is never saved to the
conversation, and its call counts in `/cost` and against `/budget`, which is checked before it. `esc` stops it with the turn, or alone while no turn runs.

## `/diff`

**What this session changed:** `/diff` says how many files the agent's edits changed (`+52 −9`) and how many more
changed outside them (by you or a command, found by their time as a rewind finds them), then lists them: enter on
one prints its diff, in hunks with the changed words marked, against its bytes before the session first touched it.
It needs no git. A binary file, or one over 1 MB, says so and names where its earlier bytes are kept; a file changed
outside the agent's edits has no earlier copy, and says so.

## New lines in the input

**A new line in the input:** `alt+enter`, `ctrl+j`, or `\` then enter, in any terminal. `shift+enter` too in a
terminal that answers the kitty keyboard protocol's query (kitty, Ghostty, foot, and others where it is on): the
interface asks as it starts, so the answer has until it has loaded to come (over ssh it can take a while), turns
on only its disambiguated keys, and puts the terminal back on the way out and around `ctrl+g`'s editor. Plain
mode asks nothing.

## Your uncommitted work

**Your uncommitted work is read-only to commands.** In a git project a sandboxed command cannot change, move or
delete a file that holds work you have not committed; the agent changes such a file with `edit`, or asks you with
one card that names the files. `SECURITY.md` lists what this does not cover (ignored files, projects without git,
a file you save while a command runs, macOS until it has run there).

## `/jobs`

**`/jobs`: the jobs the agent left running.** The band counts them (`2 jobs`) while they run. `/jobs` lists them as
`job 3 · pnpm dev` with their age, and those of this session that ended with `exit 0` (or `stopped`) and how long ago.
`enter` shows the chosen one's last 40 lines (keys masked, escape sequences made inert), `ctrl+x` stops it, and `@`
closes the list and begins a message to a hosted agent. Stopping asks the job's process group to end and kills it
after 2 s, as an interrupt stops commands; a sandboxed job is killed at once, since the sandbox's init ignores the
ask. A job still running when a turn ends is named with the line that stops it: `kill -s KILL -- -<pid>` for a
sandboxed one, `kill -- -<pid>` otherwise. In plain mode the list is numbered, and a job still running asks whether to
show or stop it.

## `@file`

**`@file` attaches the file, through the sandbox's read rules.** `@src/a.ts`, or `@src/a.ts#20-45` for
those lines, in a message sends the file after it exactly as the `read` tool would give it to the agent:
numbered lines, at most 50,000 bytes (the agent reads on from where it stops), keys redacted, and a file
from outside the project wrapped as untrusted. It is read by the turn's own guard, so a `.env` raises the
read card, a place where credentials are kept is refused, and a binary file or a picture is not attached;
each refusal is a line saying why, and the `@` word stays in the message as a path. A folder or a word
that names no file is left as written. At most 10 files a message; the line under it says how many went.
