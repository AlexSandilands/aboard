# The command line

Board tasks: #597, #612, #613, #614.

`<id>` in a terminal manages the server: its boards, backups, updates, settings, Sail and tasks. It works against a Cortex in the
cloud or on the same computer with the same commands, on any of the owner's computers, with or without a runner. Agents
use it too, for what MCP leaves out, and where there is a shell but no MCP.

Commands are defined once, and the command line and MCP are both made from that list
([ADR 0061](../decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md)). How to use it is in
[the guide](../guide/command-line.md).

Every MCP tool is made from a command, but for those of Sail's own runs and the hidden social network. What the board can do and
the command line can't is named with [each group](#machines-devices-and-the-server).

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
- `ask` writes the question for one that can wait for a yes. Its `texts` are what the yes is to when that is a text, such as a skill:
  the window shows it in full, or as a diff when there was one before.
- `right` asks for more than the entry says, never for less, where that depends on what is changed: `settings set` for some
  settings, `sail set` for an automation the owner wrote.
- `spokenYes` marks one that [a yes said in chat](#a-yes-said-in-chat) can cover.
- `prepare` settles the arguments first, so that the question is about, and a yes runs, one exact thing: `backup restore`
  without `--commit` becomes the commit that is the latest now. What else the yes is for goes with the arguments (`Agreed` in
  `cortexBackup/restore.ts`), and is looked at again right before the change. What is certain to be refused after a yes is refused here, such as
  archiving the only board that runs.

- `kept` gives the data without [the secret in it](#secrets-shown-once), and `file` [the file](#files) a command gives.
- `did` says what was done in the end, where that can be other than what was asked: the record and the owner's notice have it in place of
  the question's facts. `projects set` compares the project before and after, as a branch the new repository hasn't isn't set.
- `toolResult` answers a tool with more than text: a task's image.

Tests hold the list together: each Cortex command has an action, each that can wait has a question, and each MCP tool has a
command.

### Tasks, plans and automations

| Group | Commands |
| --- | --- |
| The board | `overview` · `projects list`, `add` · `machines list` · the [rest of `projects`](#projects-sail-and-settings) |
| Tasks | `tasks list`, `show`, `logbook`, `add`, `create`, `edit`, `move`, `close`, `note`, `attention`, `image`, `prompt`, `start`, `message`, `stop`, `merge`, `retry`, `approve` · `step` |
| Plans and epics | `plan show`, `set`, `edit`, `add` · `epics list`, `show`, `create` |
| Links, reviews, sessions | `links add`, `remove` · `review start`, `submit`, `resolve` · `sessions show` |
| Automations and suggestions | `automations show`, `draft`, `approve` · `suggestions list`, `show`, `write` · [the rest](#projects-sail-and-settings) |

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

### Projects, Sail and settings

| Group | At once | An agent's waits for a yes | Always waits for a yes |
| --- | --- | --- | --- |
| Projects | `projects branches`, `checks show`, `checks run` | `projects set`, `order`, `checks set` | `projects delete` |
| Sail | `sail status`, `pause`, `runs`, `retry`, `dismiss` | `sail resume`, `limits`, `set` | `sail set` for an automation of the owner's own, unless it only switches it off |
| Automations | `automations list`, `export` · `recurring list`, `add`, `edit`, `delete` | | `automations import`, `delete` |
| Settings | `settings list`, `get` · `models list` | `settings set`, `models set` | `settings set` for [some of them](#settings) |
| Skills | `skills list`, `show`, `sync` | `skills sync --overwrite` | `skills add`, `edit`, `remove` |
| Suggestions | `suggestions list`, `show`, `write` | `suggestions reject` | `suggestions accept` |
| Accounts | `providers list`, `rescan` · `github status` · `t3 status`, `add` | | `github disconnect` |
| Looking back | `notifications list`, `read` · `stats` · `usage` · `limits` · `labels list`, `colour` | | |

- **Skills always wait**, the owner's own change too: a skill decides what every agent does. Accepting a suggestion changes one, or an
  automation's prompt, so it waits as well. The question has the whole text, or what changes in it, and a yes to a text that was changed
  since fails.
- **`sail set`** is the switch and the settings of one automation, for every project, one project or one epic, as the
  [scopes](sail.md#switches-and-scopes) have them. The owner's own automations can run a script on their machine, so switching one on, or changing its
  settings, always waits. That is the one way back on from a terminal for one the owner switched off: `automations approve` refuses it.
  The yes is for what the automation runs then and on which machine, in the projects of every board where it is for all of them (`automationRequests.runsAs`): once either is another, it
  fails. The question says that a check script runs for real, in Preview too.
- **`automations import`** adds one in Preview, and says to switch it on with `automations approve`, which does so where it is in
  Preview: `sail set` with no project would switch it on in all of them.
  `automations export` leaves out projects and chosen tools.
- **`t3 add`** adds a board project to the T3 Code of each machine it is set up on. The other way round, T3 Code's projects onto the
  board, needs folders, which Cortex can't read.
- **Not here:** connecting GitHub or T3 Code, as that takes a sign-in or a token, which a command line would keep in a shell's history.

### Machines, devices and the server

| Group | At once | An agent's waits for a yes | Always waits for a yes |
| --- | --- | --- | --- |
| Machines | `machines list`, `show`, `check` | `machines rename`, `note`, `folder`, `clone`, `fix`, `update` | `machines add`, `trust`, `replace`, `remove` |
| Devices and keys | | `devices list`, `rename` · `passkeys list`, `rename` | `devices allow`, `sign-out` · `keys create`, `revoke` · `passkeys remove` |
| Boards | `boards list`, `show`, `create`, `rename` · `boards move preview` | `boards archive`, `restore`, `move`, `export` | `boards delete`, `import` |
| Backups | `backup status`, `run`, `boards`, `history`, `diff` | `backup key` | `backup connect`, `disconnect`, `restore`, `bring-back` |
| Cortex | `cortex version` · `cortex move preview` · `logs` | `cortex update`, `name`, `time-zone` | `cortex move start`, `finish`, `rollback` |

They call the services the pages call, so what those refuse is refused here in the same words, before anybody is asked where that can
be told.

- **A list of who is signed in asks first when an agent wants it.** `devices list` and `passkeys list` change nothing, but say who can get in.
  Until that yes an agent isn't told what is on them another way either: a refusal names nothing it didn't type (`secret` in `commands/named.ts`), and
  the question of a command about one is for the owner alone (`asksPrivately`). The agent reads only that it waits. It does learn whether a
  name it guessed is there, as a command for none is refused at once.
- **`machines trust`, `replace` and `remove`** say in the question what the page says: how the machine's agents are trusted now, and what
  tasks the machine holds.
- **`devices sign-out` and `keys revoke`** each end their own kind, and name the other when it is that one that is meant.
- **`machines add`** gives the line to paste on the new machine. Where Cortex knows no address another machine reaches it at, it asks for
  `--address`. `keys create` gives the key all the same, and says that only Cortex's own computer reaches the address with it.
- **`boards move`** takes a project whole, or tasks, by the rules of [the pages](project-moves.md). `boards move preview` is a command of its own,
  so that an agent can look without asking. A yes to moving tasks is for the project each was shown to go into, and one that would go elsewhere by
  then fails. The question names every task that goes, and all that changes for them: more than eight are a list below its facts.
- **`backup key`, then `backup connect`** are the two steps of [connecting a repository](backup.md#connecting-a-repository): the key is made
  and added on GitHub, then checked, and only a key that works is asked about. The question says when a repository is public, or may be. For the
  repository that is connected, they replace its key.
- **`cortex move`** starts, finishes and rolls back [a move of the server](server-moves.md), and `preview` says how far one is. The address where the
  owner allows a move to an installed Cortex is a secret shown once. A move to OpenID Connect or WorkOS sign-in needs a secret, so it is started on the board. So are trying
  one again and cancelling it, and the one-time link for the first passkey is only there.
- **`cortex name` and `cortex time-zone`** run at once for the owner. The same two as `settings set machine-name` and `time-zone` always wait, by the
  rule for [the Server pages' settings](#settings).

### Files

A board file can be gigabytes, so it goes beside a command's JSON (`http/routes/commands.ts`):

| Route | What it does |
| --- | --- |
| `POST /api/commands/files` | Starts sending a file |
| `PUT /api/commands/files/:id/parts/:n` | A part of it, in parts of `MOVE_PART_BYTES` |
| `GET /api/commands/:id/file` | The file a command gave |

- **`boards import` sends the file first**, and the command names it by the id it got. The question is read from the file itself, which takes no more
  parts from then on, so the yes is for exactly what was looked at. That is the file's header, so an import adds nothing when a board turns out to have another number of tasks or
  projects, or Sail on where it said off. A file is one request's alone. A no, a request that ends without a yes, or one refused before it could wait, deletes it.
- **Sending one does nothing by itself.** Only who sent a file can name it, and an agent with the owner's key is another than the owner. Three can be there at once for each, for two
  hours. Each needs three times its size on the disk: for itself, for what is unpacked, and for the boards made of that. One is refused when that isn't left
  beside what the others there still need, whoever sent them, and the import looks again before it unpacks.
- **`boards export` is an ordinary command** whose result says what is in the file. Whoever ran it fetches the file, once it is done and for an hour, an agent [by its claim](#secrets-shown-once). It has the boards the
  question named and no others: with `--all`, a yes is refused once the boards there are have changed. It is made as it is fetched, so it isn't on Cortex's disk meanwhile. It is saved where `--output` says, never over a file that is there. Until all of it has come it is beside that, as `.<name>.<random>.part`, so a terminal that is killed never leaves part of one under the name. It gets its name by a hard link, the one way that can't replace a file that came meanwhile, so a disk without them (a memory stick's) is refused, with the advice to save it on the computer's own disk and copy it. `requests wait <id> --output` fetches one whose terminal was closed.
- **Through a runner** the files go to Cortex over HTTP with the machine's credential, not over the machine's connection, whose frames are small. That credential opens these
  paths and no command: those still come over the connection, with the agent's name.

### Secrets shown once

A key from `keys create`, the line from `machines add` and the address where a move of the server is allowed are given once. The action's `kept` gives the data without
it, and that is what the record, the yes's result and any later look have. The whole of it is in Cortex's memory only, for ten minutes at most, and goes to the
terminal that asked: the same credential, and for an agent its claim too.

**The claim.** Agents on a computer share its credential and can list each other's requests, so neither says which of them ran a command. For a command that gives a
secret or a file, the answer to the agent that runs it has a random `claim`, that once, and Cortex keeps its SHA-256 (`claim_hash`). A look at the run, or a fetch of its
file, shows it in the `COMMAND_CLAIM_HEADER` header, which a runner passes on. Without it a look gets what was kept, and the file is refused. The command line prints it as
part of the id, `requests wait <id>.<claim>`, and as the `id` in `--json`. It stores it nowhere, as another agent could read that. No list, question or record has it.
A runner from before claims (without the `commandClaims` capability) would lose it, so Cortex refuses such a command from there, before it asks for a yes.

A restart of Cortex loses it, and the text then says to make another.
A terminal that ended or stopped waiting before the yes doesn't use it up. An answer that was already on its way does, and through a runner so does one whose
terminal has gone, as Cortex can't tell: end that key and make another.

### Settings

`settings list` is made from `AppSettings`, so a new setting is there by itself. `SETTINGS` in
`packages/contracts/src/commands/settingRights.ts` says what each is and who may change it. A test fails for one that has no entry
there, and until it has one a change always waits.

- **These always wait for a yes on the board**, since they run a program, let agents start agents, or let go of what can't be got back:
  `agent-t3-threads`, `providers`, `custom-handoffs`, `terminal`, `trash-retention-days`. So do those that take a device that
  [can manage Cortex](cortex.md#who-can-manage-cortex): `time-zone`, `machine-name`, `check-for-updates`, `setup-guide`.
- **The question and the result show the value before and after.** What is asked is about both: a yes to a setting that was changed
  since fails, and says to ask again. The value after is what the settings themselves would come to (`services.settings.preview`), and what
  they would refuse is refused before anybody is asked. Where changing one name in a setting changes what is beside it too, as
  `terminal.kind auto` drops the terminal's command, the question is about the first name that has all of it: `terminal`.
- **What a change leaves out of a setting stays**, for those the board merges a change into: `operation-models`, `model-tiers`,
  `handoff-menus`, `notifications` and `setup-guide`. A dotted name sends only that one thing, so that a switch nobody set goes on
  following its default. Any other setting is replaced whole.
- **`review-skill` and `plan-skill`** take a skill's name, never a part of one: the parts are put into prompts as they are.
- **A name has dashes**, and a dot for one thing inside a setting: `settings set notifications.switches.news off`. `none` clears
  what can be cleared, and a list comes as JSON or from a file.
- **The T3 token** is never taken or shown, only whether there is one.
- **A machine's settings aren't settings of the board.** `settings set` doesn't know the one that lets its agents pass on a yes.
- **`models set`** changes `operation-models` and `model-tiers` by the name of the work or the tier. An exact id counts first, then a name; one that
  several models have is refused, with their ids.

### The one way in

| Route | What it does |
| --- | --- |
| `POST /api/commands` | Runs a command. The answer has the result, or the run that is still going or waits for a yes |
| `GET /api/commands/:id?wait=<s>` | How a run is doing, once it changes or after at most 25 seconds |
| `/api/commands/files`, `GET /api/commands/:id/file` | [Files](#files), there and back |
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
| `agentAsks` | At once | Waits for a yes | `boards archive`, `boards export`, `sail resume`, `cortex update`, `tasks stop`, `machines fix`, `devices list`, and changes of [settings](#projects-sail-and-settings) |
| `alwaysAsks` | Waits for a yes | Waits for a yes | What can't be taken back: `boards delete`, `projects delete`, `backup restore`, `backup bring-back`; what lets work start: `tasks approve`, `automations approve`; what lets somebody in or out: `machines add`, `machines trust`, `keys create`, `devices sign-out`; where everything goes: `backup connect`, `cortex move start`; and what decides how every agent works: `skills edit`, `suggestions accept` |

Whose rights apply goes with how the call came. A computer's key and a browser are the owner. An agent's credential
(`client`), a call through a runner, and any call that names an agent have an agent's rights.

### The yes

A command that waits is a row in **Needs attention** and in the bell, with its number in the badge, and pops up once where
pop-ups are on. It is there only on a device that [can manage Cortex](cortex.md#who-can-manage-cortex), on any board. A
click opens the question: what happens, what it is about, the command as it was typed (`typedCommand`), and who asked.

- **What was asked is what runs.** The arguments are kept as `prepare` settled them, and the yes runs those. A restore
  runs from the commit, the repository and onto the board it was asked for. When one of those is another by then, or Cortex's
  settings would go back when the question didn't say so, it fails and says to ask again. So does deleting a project, a skill or an automation,
  or disconnecting GitHub, when that is another by then, or the project has other tasks.
- **It names everything it is for**: each board and each task, however many. Only the record cuts lists short.
- **It lasts an hour**, then ends as expired. Who asked can take it back with `requests cancel`, or Ctrl-C while it waits.
- **The key must still be good.** A yes to a computer that was signed out since runs nothing.
- **At most 50 wait**, 10 for each device, so nothing can bury the owner in questions.
- **An agent sees only what agents ran with its own credential**: in `requests list`, `history`, the count in `status`, and when it follows
  or takes back one. Another's arguments may be about what it has nothing to do with. The owner sees every command.
- **The question says what the pages say** of the same thing: that Sail pauses when a board comes from the backup, or that Cortex's
  settings go back with its only board.

#### A yes said in chat

An agent on a machine whose switch **Agents here can pass on your yes** is on can say with `--said-yes` that the owner told it to make
the change ([ADR 0056](../decisions/0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md)). The command then runs at once, and its
record names who passed the yes on.

- **It counts for a change of settings only:** `settings set`, `models set`, `sail set`, `projects set`, `projects order` and
  `projects checks set`, those with `spokenYes`. Not where the command always waits, nor for `sail resume`, `sail limits` or
  anything else.
- **It counts from that machine only.** Cortex reads the switch at each call, by the credential the call came with. From an agent with a key of its
  own, or where the switch is off, the command waits as it would without, and the terminal says why.
- **The switch itself** is changed on the board only, by the owner.
- **The owner is notified each time** (`yes_passed_on`). The bell cuts a notice short, so it starts with who passed it on and the
  `history <id>` that has the values before and after in full, to change it back. The values follow, a long one cut. An agent's `notifications read` leaves these unread.

Pages read the waiting ones at `devices.changed`, the same event as a device's ask.

### The record

Every command that changes something and came in here is a row in `command_runs`, in the
[server's database](../architecture.md#the-servers-database): the command, its arguments with long texts and lists cut (`… and 3 more`) and no login in a URL, the board, who ran it, who
answered, and how it ended. `history` reads it, and `history <id>` shows one with the texts its question was about, before and after; one that ran without a yes, such as the owner's own, had no question. Rows are kept for a year, 5000 at most. Reading commands are kept only when they wait for a yes or give a file, and
MCP tools' calls never are: those are in the board's Logbook ([why](../decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md#the-record)).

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
- **The key opens** `/api/commands` and what is under it, `/api/cli-key`, and `/api/session`, which says whose it is (`isCliPath`). It never can manage Cortex, so it can't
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
follow them. `logs --machine engine` shows those of a machine's runner, read over
[its connection](fleet.md#reading-a-machines-log).

## Decisions

- **The board asks, not the terminal.** An agent answers a terminal's question as easily as a person does.
- **A key per computer**, so losing one means signing out one.
- **Noun, then verb** (`boards archive`), with short words for the commonest (`status`, `login`, `step`). Borrowed from Railway's
  command line, as are signing in with a browser or a code and `--json`.
- **`login` isn't a command that asks on the board**, though it lets somebody in: the sign-in page is that question.
- **A setting nobody sorted always waits.** Forgetting to say who may change a new one must not open it.
- **Connecting a backup is two commands, not one that asks its way through.** An agent and a script have nobody to press Enter once the key is on GitHub.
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
| `packages/contracts/src/commands/settingRights.ts` | What each setting is, and who may change it |
| `apps/server/src/commands/text.ts`, `projects.ts` | Tool names as commands in what a terminal reads; which project was meant |
| `apps/server/src/commands/named.ts`, `sentFiles.ts` | The one thing a name means, or the ids to choose from; whose files a command line sends |
| `apps/server/src/fleet/commandRights.test.ts` | Holds every command that always asks to the yes, by each way in. A new one has to be added there |
| `apps/server/src/db/repos/commandRuns.ts` | The record's SQL |
| `apps/server/src/http/routes/commands.ts`, `cliSignIn.ts` | The routes on Cortex and on a runner; the sign-in pages |
| `apps/server/src/services/access/cliSignIn.ts` | Sign-ins that aren't finished |
| `apps/server/src/mcp/commandTools.ts` | The MCP tools made from the list |
| `apps/cli/src/args.ts`, `help.ts`, `completion.ts` | What is typed, help and completion, from the list |
| `apps/cli/src/target.ts`, `client.ts`, `follow.ts` | Where a command goes, sending it, and waiting for its end |
| `apps/cli/src/boardFile.ts` | Sending a board file in parts, and saving one |
| `apps/cli/src/profiles.ts`, `keychain.ts`, `signIn.ts` | The servers it is signed in to, the keys, and signing in |
| `apps/cli/src/onThisComputer.ts` | The commands with `runs: "cli"` |
| `apps/cli/src/desktopApp.ts` | Starting the desktop app, asking it, and the text of its answers |
| `apps/web/src/components/commands/`, `state/commandAsks.ts` | The rows and the window that ask for the yes |
| `packages/contracts/src/fleet/cliInstall.ts`, `apps/server/src/osService/commandLine.ts` | `install-cli.sh`; the service's link |
