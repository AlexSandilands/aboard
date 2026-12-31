# 0061 One list of commands behind the CLI and MCP, and a yes on the board for the riskiest

Status: Accepted. Decided with the owner on 2026-12-31 (Alex), from the proposal of the day before (#597)

Amended with the owner on the same day (#611), when every other tool became a command: which commands may be tools, what
connected apps may do to the server, and which tools coding agents are listed ([below](#amended-every-tool-is-a-command)).

Changes three decisions:

- [0026](0026-cortex-sign-in-and-devices.md): a fifth kind of credential, `cli`, and what only the owner's browser could do
  can now be asked for from a terminal.
- [0030](0030-the-owner-approves-what-others-add.md): what decides how tasks are started may be changed by a
  command. An agent's change of it waits for the owner's yes.
- [0051](0051-one-permission-says-which-devices-manage-cortex.md): a device that can manage Cortex is no longer the only
  way to do what that covers. It is still the only one that says yes to a command that waits, and that lets a CLI in.

## Context

Much of what the board can do is only in the web app: backups, boards, updates, machines, settings. MCP leaves it out on
purpose, and the guard refuses it to every program, since an agent can be talked into things by what it reads. The owner
wants all of it in a terminal, for themselves on any of their computers and for agents, and wants MCP to be a part of the
same thing, not a second list that drifts from it.

So three questions: where a command is defined, whose key a terminal has, and what stands in for the browser that all of
this took until now.

## Decision

### One list

- **Each command is defined once**, in `packages/contracts/src/commands/`: its name, arguments, help, who may run it, and
  where it is offered (the CLI, and MCP for coding agents, for connected apps, for both or for neither). The CLI's help and
  completion, what the server takes and the MCP tools are all made from that.
- **The server has one action for each** (`apps/server/src/commands/`). It returns data, and a text is made from the data.
  `--json` prints the data, the terminal the text, and an MCP tool answers with the text.
- **The CLI has everything; MCP is a part of it.** A test fails for an MCP tool that no command stands behind.
- **One way in for the CLI**, `POST /api/commands`. Who may run what, the yes and the record are there and nowhere else. The
  CLI is a thin client which decides nothing.
- **An MCP tool runs the same action without that.** Only a command that never asks can be a tool, which a test holds, so
  there is no yes to skip (since [amended](#amended-every-tool-is-a-command)). MCP has its own checks of who calls and on which board.

### Three rights

| Right | The owner | An agent |
| --- | --- | --- |
| `anyone` | At once | At once |
| `agentAsks` | At once | Waits for a yes on the board |
| `alwaysAsks` | Waits for a yes on the board | Waits for a yes on the board |

`alwaysAsks` is for what can't be taken back or lets somebody in: deleting, restoring over what is there, revoking,
giving access, approving, and what agents are told. **No flag skips it**, and nothing on the CLI's side can.

### The yes

- **The board asks, the owner answers there**: in Needs attention, on a device that can manage Cortex (0051). An agent, a
  terminal or a connected app never can.
- **What was asked is what runs.** The arguments are kept as they were checked, shown in the question, and the server runs
  those. Nothing is sent again after the yes, so nothing can change in between. Where what they do depends on something else
  (the boards there are, the repository that is connected), that is kept too, and a yes to what has changed since is refused.
- **It lasts an hour**, and a restart ends what was running. The terminal waits for the answer, or gives a number to look
  it up by.

### Whose key

- **A computer gets a key of its own, of the new kind `cli`.** `login` opens the sign-in page; the owner signs in as always,
  reads which computer asks, and allows it on a device that can manage Cortex. A computer without a browser shows a
  code to type on that page on another.
- **It opens the commands and who it is, and nothing else**: no page, no route of the web app, no MCP. It never can manage
  Cortex, so it can't say yes.
- **It counts as the owner** for the rights above, not for approving a task: a task made with it still waits (0030).
- **It ends 90 days after its last use**, and at once when it is revoked on Sign-in & devices.
- **It is in the system's keychain** where there is one that answers, else in a file only the user can read.
- **With `local` sign-in no key is needed** on that computer, as nothing there needs one
  ([0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)).

### Agents

- **An agent's rights go with how the call came.** Through a runner, or with an agent's credential (`client`), it is always
  an agent's.
- **The CLI knows an agent by the variable its host sets.** It then goes through this computer's runner. Where there is none
  it uses the computer's key and says that an agent asks, so an agent's rights apply.

### The record

Every command that changes something and comes in through `POST /api/commands` or a machine's ask is kept, in the server's
database: which, with what, who, when, who said yes and how it ended. `history` reads it. Reading commands aren't kept.

**An MCP tool's call isn't**, though a command stands behind the tool. Agents mark steps thousands of times a month, and the
board's Logbook has each of those changes already, with who made it. Kept here too, they would push out what `history` is
for: what was done to the server.

### Amended: every tool is a command

- **A command that can wait for a yes may be a tool where something else stands for that yes**: the tool is offered to the owner's
  apps alone, or to whoever may pass on the owner's yes ([0056](0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md)), and
  it says to ask the user first (`askFirst`). `tasks approve`, `tasks stop` and `sail resume` are such. A test holds it.
- **A connected app may do some things to the server itself**: back up, pause Sail and let it go on, change how many agents run,
  look for a new version and install it, and add a board. It never can manage Cortex
  ([0051](0051-one-permission-says-which-devices-manage-cortex.md)); this is a named list beside that, chosen by the owner because an
  app they speak to has no shell. What changes a setting, restarts Cortex or messages an agent takes their spoken yes first, as a
  merge does ([0035](0035-any-mcp-app-connects-after-the-owners-sign-in.md)). Cortex can't check that yes. An app let in at
  one board's address gets none of it.
- **Coding agents are listed fewer tools.** What is used least is a command alone for them. A tool off the list still answers, so
  nothing that names one breaks.
- **What the owner can do at once in a terminal isn't always what they can do on the board.** A task added there still waits for a
  yes, since a key on a computer is within an agent's reach.

### Amended: settings

Decided with the owner on 31 December 2026 (#613), when settings, Sail's switches, projects and skills became commands.

- **An action may ask for more than its entry says, never for less.** `settings set` and `sail set` are one command each, for things that
  weigh differently: a setting that runs a program, or an automation the owner wrote, always waits.
- **What says nothing about who may change it always waits.** A new setting is listed by itself, and stays closed until somebody decides.
- **Skills always wait**, the owner's own change too, as does accepting a suggestion: both change what every agent is told.
- **An agent's change of a setting may go ahead on the owner's yes in the chat**, on a machine where the owner lets agents pass one on
  ([0056](0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md#amended-a-change-of-a-setting)). That is no flag that skips `alwaysAsks`: what always waits still does.

### Amended: secrets, files and lists that ask

From 1 January 2027 (#612), when machines, devices, keys, board files and moving the server became commands.

- **A command that only reads may ask too.** An agent's `devices list` and `boards export` wait for a yes: who can get in, and a copy of everything, aren't
  an agent's to take unasked. Such a run is on the record, and so is every command that gives a file.
- **A secret a command makes is given once**, to the terminal that asked, and is never written down: not in the record, nor in the result of the yes. It is kept in
  memory for ten minutes. A result that is kept for a day would be a list of live keys.
- **An agent shows a claim for such a secret, and for a file**, which only the answer to its own command had. Agents on a computer share its credential, and one could otherwise
  wait for another's yes and take what came of it. The owner's own terminals need none: no agent sees their requests.
- **What an agent may list only after a yes, no question or refusal tells it before.** The owner reads the whole question on the board.
- **A file goes beside the command.** Sending one gives no right and does nothing; the command that names it asks. The file is closed before the question is made, so the
  yes is for what is in it.
- **A machine's credential opens the paths of those files**, beside its connection ([0027](0027-runners-connect-outward.md)), and no command. A file of gigabytes would hold up everything else on
  the connection.

## What this can't prove

- **An agent runs as the user**, so one that means to can take the variable away, or read the key from the keychain or its
  file, and is the owner then. What stays out of its reach is what always asks. That is why this right holds for the owner too.
- **With `local` sign-in a program on that computer can pass for a page** of the board, so there the yes prevents mistakes and
  nothing more. That is so for everything only a page does there (0041).
- **The yes shows the arguments, not the reason.** Somebody who says yes without reading is not protected.

## Consequences

- A new command is one entry and one action. It reaches the CLI, its help, and MCP if it says so.
- Something added to the web app's routes isn't in the CLI until it has a command.
- The guard's lists stay as they are for every other path. `/api/commands` is a door beside them, so an action must never do
  more than its entry says. Its right is the only thing between an agent and what it does.
- Older versions of the CLI meet newer servers. The server refuses arguments it doesn't know, and the CLI says to update.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| The CLI calls the web app's routes | Its key would have to open them all, and rights would be per path instead of per command. Nothing could wait for a yes |
| The CLI speaks MCP | MCP answers with text only, and every command would have to be a tool, which costs each agent context |
| Asking in the terminal, as most CLIs do | An agent answers that as easily as a person |
| A passkey for each risky command | It needs the browser anyway, not every sign-in has passkeys, and the board's question also works from a phone |
| One key shared by all of the owner's computers | Losing one computer would mean signing in on all of them again |
| Refusing agents what always asks | The owner wants to ask an agent for a restore and say yes to it |
