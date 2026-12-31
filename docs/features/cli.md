# The command line

Board tasks: #597, #614.

`<id>` in a terminal manages the server: its boards, backups, updates, Sail and tasks. It works against a Cortex in the
cloud or on the same computer with the same commands, on any of the owner's computers, with or without a runner. Agents
use it too, for what MCP leaves out, and where there is a shell but no MCP.

Commands are defined once, and the command line and MCP are both made from that list
([ADR 0061](../decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md)). How to use it is in
[the guide](../guide/command-line.md).

Every MCP tool is made from a command, but for those of Sail's own runs and the hidden social network. Joining and
managing machines, devices, a project's settings, the board's settings, board files and moving the server aren't in the command
line yet.

## How it works

### The list

Each command is an entry in `packages/contracts/src/commands/`, made with `command(…)`:

| Field | Says |
| --- | --- |
| `name`, `group`, `summary`, `details`, `examples`, `keywords` | What it is called and what help says. `help <words>` searches all of them |
| `input` | Its arguments, a zod shape. `positionals` are those given by their place, `flags` how the rest are typed where the name alone doesn't say |
| `runs` | `cortex`, or `cli` for what is about this computer: signing in, profiles, `doctor`, `open`, `completion`, and the [desktop app](#the-desktop-app)'s |
| `right` | Who may run it at once ([Rights](#rights)) |
| `changes` | Whether it changes something, so it is kept in [the record](#the-record) |
| `board` | Whether it is about the server, one board, or the board its task is on |
| `cli`, `mcp` | Where it is offered. `mcp` has the tool's name and text, and [who is offered it](mcp.md#who-is-offered-what) |

What comes from that: the arguments the command line takes, its help and completion, the check of what Cortex is sent, and
the MCP tools (`registerCommandTools`). Each command that Cortex runs has one action in `apps/server/src/commands/actions/`:

- `run` does it and returns data, `text` makes the text from the data. `--json` prints the data, a terminal the text, and an MCP
  tool answers with the text.
- `ask` writes the question for one that can wait for a yes.
- `prepare` settles the arguments first, so that the question is about, and a yes runs, one exact thing: `backup restore`
  without `--commit` becomes the commit that is the latest now. What else the yes is for goes with the arguments (`Agreed` in
  `cortexBackup/restore.ts`), and is looked at again right before the change. What is certain to be refused after a yes is refused here, such as
  archiving the only board that runs.

- `toolResult` answers a tool with more than text: a task's image.

Tests hold the list together: each Cortex command has an action, each that can wait has a question, and each MCP tool has a
command.

### Tasks, plans and the rest of the board

| Group | Commands |
| --- | --- |
| The board | `overview` · `projects list`, `add` · `machines list` |
| Tasks | `tasks list`, `show`, `logbook`, `add`, `create`, `edit`, `move`, `close`, `note`, `attention`, `image`, `prompt`, `start`, `message`, `stop`, `merge`, `retry`, `approve` · `step` |
| Plans and epics | `plan show`, `set`, `edit`, `add` · `epics list`, `show`, `create` |
| Links, reviews, sessions | `links add`, `remove` · `review start`, `submit`, `resolve` · `sessions show` |
| Automations and suggestions | `automations show`, `draft`, `approve` · `suggestions list`, `show`, `write` |

They follow the same rules as the tools, as the same action answers. What differs in a terminal:

- **Which project.** `--project` takes a name, a repository's address or an id. Where a new task, epic or project names none, it is the
  repository of the folder you are in: the command line reads the folder's git remote and sends its address. A login in a repository's URL, the folder's or one that is
  typed, is never sent, and Cortex drops one from any caller (`withoutRepositoryLogins`).
  With several boards, a project two of them have is refused until `--board` says which.
- **Which board**, when there are several, is found as for [a tool](mcp.md#several-boards): by the task or the project. An
  automation goes to the board that has the projects in `--project`. An automation or a suggestion that names neither goes to
  the default board, where `automations show` and `suggestions show` read (`boardOf` in `commands/index.ts`). A command that a text says to type next
  names the board where there are several (`toType` in `commands/text.ts`).
- **A plan to change in a file** is `plan show 42 --markdown`, which `plan set` reads back, statuses and notes included
  (`planToMarkdown` beside `parsePlanMarkdown`). It leaves out the plan's context, whose own headings would be read as phases;
  `plan set` keeps the one there is.
- **Long text and JSON** can come from a file or, with `-`, from the standard input: `plan set 42 --file plan.md`,
  `tasks note 42 -`. Each command's help names its flag.
- **Images.** `step … --image <path>` sends screenshots along. `tasks show` lists a task's images with their ids, and `tasks image` saves one in the folder
  you are in, or where `--output` says, and never writes over a file.
- **`none`** clears what can be cleared: `tasks edit 42 --epic none`. A switch that can follow the board takes it too:
  `--auto-review`, `--auto-review=false`, `--auto-review none`.
- **`tasks approve` for several** says of each whether it was approved, and fails only when none was. The question says which may merge
  without the owner, into an epic's branch too (`mergesUnasked`).
- **What a refusal says to do next** names commands, not tools (`inCommands` in `commands/text.ts`).
- **A task added from a terminal needs approval** like any that isn't made on the board, the owner's too: an agent there could pass for
  them. Not on the computer a Cortex with `local` sign-in runs on, where whatever calls is the owner. For the same reason `tasks edit --check never` signs off nothing that reviewers asked.

### The one way in

| Route | What it does |
| --- | --- |
| `POST /api/commands` | Runs a command. The answer has the result, or the run that is still going or waits for a yes |
| `GET /api/commands/:id?wait=<s>` | How a run is doing, once it changes or after at most 25 seconds |
| `POST /api/commands/:id/answer` | The owner's yes or no, from a device that can manage Cortex |
| `DELETE /api/cli-key` | A computer ends its own key |

Rights, the yes and the record are in `createCommands` (`apps/server/src/commands/index.ts`) and nowhere else. The command
line decides nothing. The routes answer at every board's address, one that can't be opened too, so a command can say what is
wrong with it and bring it back. It sends a command and follows the run it gets back, across a restart of Cortex too, as `cortex update`
causes one.

A command longer than 20 seconds answers with its run, and one sent with `wait: false` (`--no-wait`) after a second. What it gave is kept for a day, so `requests wait <id>` shows it
after a lost connection. A restart of Cortex ends what was running as failed.

### Rights

| Right | The owner | An agent | For |
| --- | --- | --- | --- |
| `anyone` | At once | At once | Reading, what is easily put right, such as `boards create`, `backup run` and `sail pause`, and work on tasks, under each one's own checks: `tasks merge` still needs a finished review |
| `agentAsks` | At once | Waits for a yes | `boards archive`, `boards restore`, `sail resume`, `sail limits`, `cortex update`, `tasks stop` |
| `alwaysAsks` | Waits for a yes | Waits for a yes | What can't be taken back: `boards delete`, `backup restore`, `backup bring-back`; and what lets work start: `tasks approve`, `automations approve` |

Whose rights apply goes with how the call came. A computer's key and a browser are the owner. An agent's credential
(`client`), a call through a runner, and any call that names an agent have an agent's rights.

### The yes

A command that waits is a row in **Needs attention** and in the bell, with its number in the badge, and pops up once where
pop-ups are on. It is there only on a device that [can manage Cortex](cortex.md#who-can-manage-cortex), on any board. A
click opens the question: what happens, what it is about, the command as it was typed (`typedCommand`), and who asked.

- **What was asked is what runs.** The arguments are kept as `prepare` settled them, and the yes runs those. A restore
  runs from the commit, the repository and onto the board it was asked for. When one of those is another by then, or Cortex's
  settings would go back when the question didn't say so, it fails and says to ask again.
- **It names everything it is for**: each board and each task, however many. Only the record cuts lists short.
- **It lasts an hour**, then ends as expired. Who asked can take it back with `requests cancel`, or Ctrl-C while it waits.
- **The key must still be good.** A yes to a computer that was signed out since runs nothing.
- **At most 50 wait**, 10 for each device, so nothing can bury the owner in questions.
- **An agent sees only what agents ran with its own credential**: in `requests list`, `history`, the count in `status`, and when it follows
  or takes back one. Another's arguments may be about what it has nothing to do with. The owner sees every command.
- **The question says what the pages say** of the same thing: that Sail pauses when a board comes from the backup, or that Cortex's
  settings go back with its only board.

Pages read the waiting ones at `devices.changed`, the same event as a device's ask.

### The record

Every command that changes something and came in here is a row in `command_runs`, in the
[server's database](../architecture.md#the-servers-database): the command, its arguments with long texts and lists cut (`… and 3 more`) and no login in a URL, the board, who ran it, who
answered, and how it ended. `history` reads it. Rows are kept for a year, 5000 at most. Reading commands aren't kept, and
neither are MCP tools' calls, which are in the board's Logbook ([why](../decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md#the-record)).

### Signing in

`login <address>` gets this computer a key of its own: a device of the kind `cli`, named after the computer
([Devices](cortex.md#devices)). The command line makes a secret and shows Cortex only its SHA-256 hash. Then either:

- **With a browser here:** it opens `/auth/cli` and listens on `127.0.0.1` at a free port. The owner signs in as usual, reads
  which computer asks and allows it. The page sends a code back to that port.
- **Without one, or with `--code`:** it asks `/auth/cli/code` for a code such as `K7QM-2XPD`, which the owner types on that page
  on another device. It is good for ten minutes. The page says what the computer calls itself, which nothing has checked, and the
  address it asked from.

It then trades the secret, and the code the browser brought, at `/auth/cli/token` for the key. A code seen on the way opens nothing without the secret.

- **Only a browser that can manage Cortex can allow it**, as for any device. Another is told how to ask.
- **The code is never filled in from the address**, so a link somebody sends can't have it ready to allow.
- **Wrong codes count** against the caller's address, as failed sign-ins do, and so does asking for one.
- **The key opens** `/api/commands`, `/api/cli-key`, and `/api/session`, which says whose it is (`isCliPath`). It never can manage Cortex, so it can't
  say yes. It ends 90 days after its last use, or at once when it is signed out on
  [the Devices page](cortex.md#the-devices-page).
- **No key is given while the server moves**, or once it has. The code stays good for when that passes.
- **With `local` sign-in** no key is needed on that computer: `login` there only adds a profile.

### Profiles

A server the computer is signed in to is a profile, in `~/.<id>-cli/profiles.json`: its name, address, device and where the key is.
Commands go to the current one, which `profile use` changes. The key is in the system's keychain, through `secret-tool`
on Linux and `security` on macOS. Without one that answers, and on Windows, it is in the profiles file, which only the user can
read. `login` says which it was. Names are the same whatever their case, so none takes another's place by it.

`logout` and `profile remove` end the key on Cortex too. When Cortex can't be reached they say which device to sign out
on the board. Signing in again replaces the old key only once the new one is saved. Which profile that is, is read
again then: when two sign-ins are open at once, one that finds its name taken for another server isn't kept, and its key is ended.

### Where a command goes

`findTarget` (`apps/cli/src/target.ts`) takes the first of these:

1. What was named: `--profile`, `--server`, or `brandEnv("SERVER")` with the key in `brandEnv("KEY")`. That key is sent to
   that server only.
2. For an agent, this computer's runner.
3. The current profile.
4. This computer's Cortex, on its usual port, where no key is needed.
5. This computer's runner, with an agent's rights and a line that says so.

Else it says to sign in, and ends with 4. `doctor` shows what was chosen and tries it.

### Agents

The command line knows an agent by the variable its host sets (`AGENT_HARNESSES`, and T3 Code's), or by `--agent <name>`, which can give it
another name and never take its being an agent away. Its command goes
to the computer's runner, whose `/api/commands` passes it on over the machine's connection as the asks `runCommand` and
`followCommand` ([its connection](fleet.md#a-machine-that-connects-by-itself)). Cortex applies an agent's rights to whatever comes that way, so what a caller there says about itself changes
nothing. While the runner can't reach Cortex it answers 503 `UNAVAILABLE`, as a Cortex that is starting does. Without a runner the computer's key is used and the call names the agent, which has the same effect.

An agent runs as the user, so one that means to can hide the variable or read the key. What `alwaysAsks` stays out of its reach
([what this can't prove](../decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md#what-this-cant-prove)).

Agents are told of it in the server's instructions and the shipped skills: custom automations, suggested changes and
transcripts are [commands for them, not tools](mcp.md#tools-off-the-list), and they look with `<id> help <words>` when no tool does it, and never work around a command that waits.

### The desktop app

`app open` starts the app. The other `app` commands ask the one that runs, over a socket only its user can open
([Commands from a terminal](desktop.md#commands-from-a-terminal),
[ADR 0062](../decisions/0062-the-desktop-app-takes-commands-on-a-socket-of-the-user.md)). The command line itself asks Cortex nothing for them,
so it needs no sign-in of its own, they leave no row in the record, and an agent can run them too.

`app show` still needs **the app** to be signed in: the app reads the list of boards again and loads the board's page, both from Cortex and
with its own session. Signed out, it refuses. The others work without a session, but the theme and the look need a board on screen.

- **`askApp`** (`apps/cli/src/desktopApp.ts`) sends one line of JSON and checks the answer with `APP_RESULTS`. What it can't read
  is a version that differs, and it says so.
- **An app that doesn't run** ends the command with 1 and `NOT_RUNNING`. For `app status` it is an answer: `{"running": false}`, with 0.
- **`brandEnv("APP_HOME")`** names the folder of another app than the installed one: `<sandbox home>/app` for a sandbox's.
- **The lists of themes and settings** come from the app's page. The command line knows none, so a flag of `app look` is a
  field of its entry, and everything about what it takes is the page's to say.

### What it prints

What was asked for goes to the standard output, everything said about it to the standard error. With `--json` the output is the
data, `{"request": …}` for a command that hasn't ended, or `{"error": {"code", "message"}}`. The exit codes never change meaning:

| Code | Means |
| --- | --- |
| 0 | Done |
| 1 | It failed, or the owner said no |
| 2 | Wrong usage |
| 3 | Not over yet: it waits for a yes, or still runs. `requests wait <id>` goes on |
| 4 | Not signed in, or the server can't be reached |
| 130 | Stopped with Ctrl-C |

At a terminal it waits for as long as it takes. Without one it waits a minute and ends with 3, as an agent's shell cuts off
what takes longer. `--no-wait` doesn't wait for a yes, and for a command only a second, so that a quick one still says what came of it. A Cortex that goes away meanwhile is asked again every 3 seconds, 40 times
at most. Then it ends with 4 and says how to go on.

### Getting it

It is one bundled file, `cli.mjs`, built with the server's bundle and run by Node.

| Where | How it gets there |
| --- | --- |
| A computer with the headless server | `bin/<id>` and `lib/cli.mjs` are in every [server release](fleet.md#the-release). `install-runner.sh` links `~/.local/bin/<id>`, and the service does at each start (`linkCommandLine`), for one that updated itself from a version without it |
| A computer with neither runner nor app | `install-cli.sh`, a release file. It downloads the command line's own tarball, with its Node, checks it and links it. Where the headless server is installed it only links that one's |
| Arch Linux | The package's `/usr/bin/<id>`, run by the system's `nodejs` |
| Windows | `<id>-cli.mjs`, a release file, run with an installed Node |

- **A program of the user's own** at `~/.local/bin/<id>` is left alone, by the script and the service.
- **The .deb and .rpm keep `<id>` for the app**, which is what their link is made for. `install-cli.sh` adds the command line, and
  `~/.local/bin` usually comes first in the `PATH`.
- **Updating** one from `install-cli.sh` is running its line again. The others update with what they came with.
- **Versions may differ.** Cortex refuses a command or argument it doesn't know and says which side to update.

### Logs

`logs` shows the last lines Cortex wrote, 2000 at most since it started, with secrets masked (`logging.ts`). It doesn't
follow them.

## Decisions

- **The board asks, not the terminal.** An agent answers a terminal's question as easily as a person does.
- **A key per computer**, so losing one means signing out one.
- **Noun, then verb** (`boards archive`), with short words for the commonest (`status`, `login`, `step`). Borrowed from Railway's
  command line, as are signing in with a browser or a code and `--json`.
- **`login` isn't a command that asks on the board**, though it lets somebody in: the sign-in page is that question.
- **Archiving asks only for agents.** The owner can put a board back with one command.
- **On Arch the name went to the command line.** The app is started from the menu far more often than from a terminal, and
  `app open` starts it. The cost: whatever ran `<id>` to start the app has to run `/opt/<id>/<id>`.
- **Its own Node** in `install-cli.sh`'s tarball, about 45 MB, so a computer needs nothing but `curl` and `tar`.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| A folder linked to a server, as Railway does | One server serves every folder. A profile per server says enough |
| Adding the commands to `<id>-server` | That runs a server and is only where one is installed |
| Publishing it to npm | Another account and release to keep safe, for a tool that has to fit the server's version |
| A single executable per platform | Signing on macOS and Windows, for what a script and a Node already do |

Those of the list, the key and the yes are in
[ADR 0061](../decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md#alternatives-considered).

## Code map

| File | What it does |
| ---- | ------------ |
| `packages/contracts/src/commands/define.ts`, `index.ts` | What a command is, and the list; one file for each group beside them |
| `packages/contracts/src/commands/runs.ts`, `signIn.ts`, `typed.ts` | What is sent and kept; the sign-in; a command as it was typed |
| `apps/server/src/commands/index.ts` | Rights, the yes, running and the record |
| `apps/server/src/commands/actions/` | What each command does, its text and its question |
| `apps/server/src/commands/text.ts`, `projects.ts` | Tool names as commands in what a terminal reads; which project was meant |
| `apps/server/src/db/repos/commandRuns.ts` | The record's SQL |
| `apps/server/src/http/routes/commands.ts`, `cliSignIn.ts` | The routes on Cortex and on a runner; the sign-in pages |
| `apps/server/src/services/access/cliSignIn.ts` | Sign-ins that aren't finished |
| `apps/server/src/mcp/commandTools.ts` | The MCP tools made from the list |
| `apps/cli/src/args.ts`, `help.ts`, `completion.ts` | What is typed, help and completion, from the list |
| `apps/cli/src/target.ts`, `client.ts`, `follow.ts` | Where a command goes, sending it, and waiting for its end |
| `apps/cli/src/profiles.ts`, `keychain.ts`, `signIn.ts` | The servers it is signed in to, the keys, and signing in |
| `apps/cli/src/onThisComputer.ts` | The commands with `runs: "cli"` |
| `apps/cli/src/desktopApp.ts` | Starting the desktop app, asking it, and the text of its answers |
| `apps/web/src/components/commands/`, `state/commandAsks.ts` | The rows and the window that ask for the yes |
| `packages/contracts/src/fleet/cliInstall.ts`, `apps/server/src/osService/commandLine.ts` | `install-cli.sh`; the service's link |
