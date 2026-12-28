# 0040 A project moves to another board of its server whole, by a journal, and leaves only pointers

Status: Accepted. The digests it lists as the board's were removed in #E15. Amended by
[0050](0050-the-boards-of-a-server-share-one-set-of-settings.md): boards share their settings, automations and skills, so
a move copies no automations and no model falls back. Amended by
[0059](0059-tasks-move-to-another-board-without-their-project.md): single tasks move too, General's as well.

Amends [0033](0033-a-server-holds-several-boards.md) (a board's rows are its own, and no query has a board in it).

## Context

A server holds several boards (0033). People who made one board for everything want to split it, say into a personal
board and a work board, by taking a project and all its tasks to another board. The tasks have plans, reviews, a
Logbook, images, session links, Sail's history and approvals, and some of them block, or are closed by, tasks of other
projects.

**Move tasks…** ([backup](../features/backup.md#moving-tasks-between-machines)) already takes tasks from one board to
another through a git backup they share. It is made for two boards on two machines: it renumbers every task, archives a
copy on the old board, drops session links and lands only on each side's next backup run. Two boards of one server are
in one process, so a move can be at once and whole. But their databases are two SQLite files, and a transaction can't
span both: a crash between the two writes could leave the project on both boards, or on neither.

## Decision

### What a move is

- **A whole project, from one board of a server to another of the same server.** Between a computer and Cortex the
  project moves to a new board first, and that board moves with 0037. Single tasks don't move this way, and neither does
  General, since every board has its own.
- **Only the owner moves one**, from the project's settings: no tool does it. Moving it back is the
  undo.
- **It keeps every id**: the project's, the tasks' and the epics', the steps', links' and images'. So old addresses
  given by id find the task, and approvals stay valid (below).
- **It keeps every number that is free on the other board.** A number is taken there by a task, by the pointer of a
  task that moved away from it, or by having been handed out there before (up to the board's counter), since a purged
  task's number may still be named in a commit or a note there. A task whose number is taken gets the board's next one and remembers the old one
  (`tasks.moved_from_json`), which its task panel shows as "was #12 on Main". Text that mentions numbers isn't rewritten.
  A machine's number (`#E7`) is kept only where the prefix is the same machine's there, or nobody's.
- **A project already there.** When the other board has a project with the same id, the same folder, or (on Cortex) the
  same repository, the move needs the owner's yes to put the tasks into it, as two can't be there. That project keeps
  its own settings, and its tasks need approving again. With the same repository on a computer the owner may choose
  either.

### What goes and what stays

| Goes along | Copied if the other board lacks it | Stays |
| --- | --- | --- |
| The project and its settings, variables and checklist; its tasks, the archived and the deleted ones; their plans, links, labels, images, reviews and findings, dismissed flags, Logbook, notifications, imports and session requests; its templates and recurring tasks; its own and its epics' Sail switches, its Sail runs, pauses and machines; `repo_pr_reviews`; the usage of sessions and threads only its tasks link, with their cursors | Label colours its tasks use, templates a recurring task or task uses that belong to no project, and custom automations whose switch is on or in Preview for it | Everything of the board: settings, General, machines and their holds, the machine picked for a task on Any machine (the other board picks again) and their time online, devices, digests, drafts, suggestions, transfers, the social feed. Usage a session shares with a task that stays. |

- **Links to other projects are dropped**: blocks, blocked by and closed by. The preview lists them, and both tasks'
  Logbooks say so. A task that loses a blocker that isn't done has its Sail flag turned off, so it doesn't start early.
  Epics are within a project, so they move whole.
- **Nothing runs on arrival by itself.** Its recurring tasks and its own Sail switches are off on the other board, and
  the custom automations come in Preview. Tasks keep their Sail flags.
- **Approvals are as they were.** What a yes covers is the project's id and the task's machine (`services/approvals.ts`),
  and both are kept. Tasks put into another project lose theirs. A move never approves anything.
- **Models and skills** the other board doesn't have fall back to its defaults; the preview says which.

### What stays on the old board

- **A pointer for each task** (`moved_tasks`): its number and title, and the board and number it moved to. Old numbers
  and links lead there, following pointers when it moved on again. The number isn't given to another task. Pointers are
  in the board's backup.
- **Nothing else**: no read-only copy. Each board records its side of the move in `project_moves`.

### What stands in the way

The move is refused, saying why and naming the tasks: while anything runs for the project (a Sail run, an agent session,
a T3 thread), for General, when either board is archived or can't be opened, when a task's id is on the other board
already, and when a machine holds one of its tasks and can't be reached. Tasks a reachable machine holds are taken back
first, as archiving a board does.

### How a crash ends

The server's database has the journal (`project_moves` in `server.sqlite`): each move by id, its two boards and how far it
got. A move:

1. writes the journal and makes the project read-only on its board, for anything but the move;
2. takes back held tasks, and copies the images to the other board's folder;
3. in one transaction on the other board, writes every row and its own record of the move (`project_moves`, side `in`),
   and checks the foreign keys and row counts before it commits;
4. in one transaction on the old board, removes the project, writes the pointers and its record (side `out`);
5. removes the old board's images, and marks the journal done.

Steps 3 to 5 run without waiting on anything, so nothing else on the server writes in between. After a crash, the next
start reads each move the journal hasn't closed and asks the boards, not the journal, how far it got: with no `in` record
on the other board it is undone (the copied images go), with `in` and no `out` it is finished, and with both it is done.
A move the start can't settle keeps the project read-only on its old board, so nothing is added there that finishing it
would remove; and one whose old board has more of the project's tasks than the `in` record counts stays open rather than
remove them. The owner can always end such a move: deleting the copy on the other board (the project, or for tasks put into a
project there, just those tasks), or that board, and starting again leaves the project where it was. So a project is on exactly one board, and never lost.

## Consequences

- A table that holds a project's or a task's rows must be sorted into what moves and what stays: a test fails for one
  that isn't (`apps/server/src/projectMoves/tables.ts`).
- Anything that resolves a task by number or id on a board, for a person or an agent, also asks the board's pointers,
  and says where the task went.
- A backup from before a move still holds the project. Restoring it brings the tasks back on that board while the other
  board has them too; the restore says so first.
- Machines keep a store per board (0038). The project's folder there is chosen again on the other board, by the server
  for machines that can be reached.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Through the git backup, as **Move tasks…** | Renumbers everything, leaves archived copies, drops sessions, and lands on the next run of each side |
| `ATTACH` both databases and one transaction | In WAL mode SQLite keeps such a transaction atomic for each file, not across them |
| A read-only copy left behind | Two copies of a task drift, and searches find both |
| Rewriting `#12` in text to the new number | Text written elsewhere (PRs, commits, notes) would still say the old one, and the pointer covers both |
| Moving single tasks | Splits epics, blockers and templates from their project; Move tasks… covers the odd one. That is gone since, and [0059](0059-tasks-move-to-another-board-without-their-project.md) moves them |
