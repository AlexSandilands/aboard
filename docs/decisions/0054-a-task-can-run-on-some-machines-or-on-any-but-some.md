# 0054 A task can run on some machines, or on any but some

Status: Accepted. Decided with the owner on 2026-12-27 (Alex). Two points that came up while building it, an agent on a
left-out machine and an automation's own machine, were settled with the owner on 2026-12-28.

Extends [0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md). Changes
[0038](0038-a-machine-works-for-every-board-of-one-server.md): **Takes new work** has three settings, not two.

## Context

Where a task runs was one machine or Any machine (0039), with nothing in between. A night of work for two computers, with
the laptop left out of it, could be set up only by naming one of the two for each task, or by switching the laptop off for
everything. The switch, Takes new work, also stopped the tasks the owner chose the laptop for, and nothing near Any machine
said that it existed.

## Decision

- **A list is Any machine with fewer to choose from.** **Only these** names the machines a task may run on, **Any except
  these** the ones it may not. The machines are filtered first, then the pick is the one of 0039. A machine connected later
  counts under Any except these, and not under Only these.
- **A task, an epic, a project and an automation's own machine take one**, and the first that has a choice wins, as before. Lists don't add up: a task's
  own replaces its project's.
- **It is stored where the choice was**, in `run_on`, as `only:<id>,<id>` or `except:<id>,<id>` with the ids sorted. So the
  same machines are always the same text, which is what an approval compares, and there is no migration. Only these with one
  machine is saved as that machine.
- **Takes new work is Yes, Only tasks I pick it for, or No.** Any machine and Any except these leave out a machine on the
  middle setting. Naming it, or listing it under Only these, is picking it. It holds for every board, and work without a
  task goes by it too.
- **A machine that was removed is ignored in a list.** Only these with none left waits and says so. It never falls back to
  the epic's or project's choice, unlike a single machine that was removed: the owner said which machines may run it, and
  the next choice down may be one they left out. A machine whose install is replaced is replaced in lists too.
- **Only these is refused only when the project is known not to be set up on any of them.** Otherwise the pick skips those
  that aren't, and says why. A new task an agent makes keeps them and waits, as losing the choice could start it elsewhere.
  An automation's own list isn't refused either: its runs wait, as with one machine picked there.
- **Reviews and fixes stay on the machine that holds the task.** For a task no machine holds, only its machines count.
- **The owner can move a task to a machine outside its list.** The list says where the board may send it.
- **An agent on a machine the task's own list leaves out can't take the task**, as with a task set to another machine. An
  epic's or a project's list doesn't stop it: that one says where tasks go by themselves, and the owner started the session
  there.
- **An agent sets a list only when the user named the machines**, and an approved task with another list needs approving
  again.
- **An automation's own machine takes a list too**, Orchestrate's in a project and a scheduled automation's: each run goes to
  one of its machines that has room. With no machine of its own it follows the project's choice, a list included. It was
  first built to take one machine or Any machine only, for no reason but the size of the change, and the owner wanted the
  same choice everywhere.
- **An automation's own list holds for a project that is a folder on a machine.** Its work can go nowhere else, so when the list
  leaves that machine out nothing runs there, and the page and the request for a yes say why. The same goes for the list a task
  or an epic keeps when it is moved to such a project. One machine picked by itself still
  gives way to the folder's, as before lists: it says where work goes, not where it may not.

## Consequences

- Code that picks a machine must ask `fleet/cortex/pickAmong.ts` which ones it may pick, or it reaches one the owner left out.
- `runOn === ANY_MACHINE` no longer says whether the board picks; `isPickedByBoard` does.
- A list with offline machines waits although others are free, and the wait names each machine's reason.
- Going back to an older version leaves tasks and automations whose list it can't read: it takes the list for a machine it
  doesn't know, so the next choice (the epic's or project's) decides. It reads the middle setting as No.
- The words are short on a card ("engine, bridge or 2 more"), so its title names every machine.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Only the middle setting of Takes new work | It covers a laptop, but not work for two of four machines |
| Groups of machines with a name | Something more to make and keep, for the few machines a person has |
| A table of machines for each task | Three places take a choice, and each would need the table, its backup and its approval |
| Lists that add up, a project's limits holding for its tasks | A task's choice wins everywhere else, and a task that waits would have two lists to explain |
| Fall back to the project's choice once every listed machine is gone | It could send the task to the one machine it was kept from |
