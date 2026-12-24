# 0050 The boards of a server share one set of settings

Status: Accepted. Decided with the owner on 2026-12-24 (Alex). Amended by
[0051](0051-cortex-has-one-backup-for-all-its-boards.md): the backup is the server's, not each board's.

Changes [0033](0033-a-server-holds-several-boards.md), which made settings and Sail each board's own and had a new board
copy those of the one it was made from. Changes what
[0040](0040-a-project-moves-between-boards-whole-by-a-journal.md) copies with a project (custom automations no longer),
and what [0045](0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md) brings with a board (its settings
only when it is the first one in).

## Context

0033 made a board a database of its own, with everything in it. For tasks and projects that is right: work and personal
tasks are kept apart. For settings it was not. Which providers are on, which model reviews, the notification switches,
the keybindings and the skills say how one person works, on whichever board. Each had to be set again on every board, and
two boards drifted apart from the day the second was made. The new Settings pages also show settings of the whole server
(machines, devices, boards) beside a board's, with nothing to say which was which.

## Decision

### What is shared

| Whose | What |
| --- | --- |
| Every board's | Every key of `AppSettings` not listed below; Sail's engine, limits, Pause Sail, Improve prompts, dismissed hints and the projects an automation was last on in; its switches for every project; the custom automations; the skills |
| The board's | Projects, tasks, saved views, General, label colours, templates, recurring tasks, suggestions; a project's and an epic's own Sail switches; the backup settings and the machine's name (until the Backups page is rebuilt); instance ids and other bookkeeping |

`services/settingOwners.ts` lists every key with its owner. A key of `AppSettings` missing there doesn't compile, and a
test reads the source for any other key that is missing.

### Where it is

- **One copy, in `server.sqlite`.** `sail_settings`, `sail_custom` and `skills` have tables there with the columns of a
  board's, which a test compares, and settings are rows of its `settings`. Boards keep no copy, so there is nothing to
  keep in step.
- **Services don't know.** A board's repos send each call to the database that has the row (`withShared`,
  `services/sharedRepos.ts`). A runner, and a test of one board, has no server's database and keeps all of it in its own.
- **A write that touches both is one.** `core.write` opens the server's transaction with the board's, commits it right
  after the board's and rolls both back when anything throws. They are two files, so a power cut in the moment between
  the two commits can lose the shared half.
- **Every other open board follows the change** (`services/shared.ts`): it publishes the events its pages listen for
  (`settings.changed` is new), and settles what it has of its own, such as its projects' switches of an automation that
  was deleted. An archived board only publishes, and settles when it is restored.

### Sail is one thing

- **An automation that is on for every project is on for every board's projects**, a new board's included. A project or an
  epic can still have a switch of its own, which wins as before.
- **Pause Sail pauses every board.** Lifting it starts every board's schedules afresh, as switching an automation on does:
  nothing that happened before then is acted on. A board that didn't run at that moment does so when it next starts.
- **Each board still runs its own passes** over its own projects, so nothing runs twice.

### Going over to it

- **The first board's settings win**, archived or not. The first start on this version takes its settings, switches,
  automations and skills for all of them, once. There is no screen for boards that differ. The other boards' own stay in
  their databases, and nothing reads them. A first board that can't be read is passed over for the next.
- **A board brought in** sets the shared settings when it is the first one in: when it takes the untouched starter
  board's place, as a board of the released app does at the app's first run, or when that board is still untouched and
  nobody has set anything here yet.
  Otherwise it only adds the automations and skills whose names are free, the automations switched off on its own
  projects and epics too (on those of every board that brought the same one), so what the owner set is never replaced behind their back. Bringing boards in, an archived one alone
  too, pauses Sail for every board.

### Copies

- **A backup of a board and a board file carry the shared settings**, so either can be restored by itself.
- **Restoring a board replaces them only when it is the server's only board.** With another there, archived or not, they
  stay: a restore of one board must not change the others. The copy kept of what a restore replaced has them too.
- **Moving a project copies no automations and no skills**: the other board has the same ones. The project's own switches
  still arrive off, or in Preview.

## Consequences

- A new setting has to say whose it is. The default to reach for is shared; it is the board's only when it names the
  board's own projects or tasks.
- Two boards can no longer differ in how Sail works, apart from the switches of their projects. Someone who wants an
  automation on one board only gives it that board's projects.
- Going back to an older version needs a copy of the data from before: `server.sqlite` has a newer schema, which stops an
  older one's start, as any change to it does (0033).
- `server.sqlite` matters more. It is copied to the bucket and moved with the server as before; the git backup carries
  its settings inside each board's folder.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Shared settings with a board's own on top | A second place to look for every setting, and no one asked for a board that differs |
| Copy each change to every board's database | Copies that a crash, an archived board or a restore puts out of step |
| Ask which board's settings to keep | A screen for a choice made once, by the few who have two boards |
| Merge the boards' automations at the cutover | Automations that were off, or another board's alone, would act on projects they were never meant for |
