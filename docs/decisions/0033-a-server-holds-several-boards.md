# 0033 A server holds several boards, each a database and folder of its own

Status: Accepted. Amended by [0052](0052-cortex-has-one-backup-for-all-its-boards.md) (one backup for all boards) and
[0037](0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md): a board that moves
away is archived even when it is the last that runs. Amended by [0038](0038-a-machine-works-for-every-board-of-one-server.md):
a machine works for every board of one server. Amended by
[0050](0050-the-boards-of-a-server-share-one-set-of-settings.md): settings, Sail, custom automations and skills are the
server's, and a new board copies nothing. The hosted runner it puts beside the boards is gone
([0017](0017-board-hosts-a-runner.md), #401), and since moving one board went with the board role, a board is archived as
it moves away only when the whole Cortex moves ([0043](0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md)).
Since #579 a board's pages are at its name, which its id leads to ([Addresses](#addresses)).

Amends [0017](0017-board-hosts-a-runner.md) (which board a hosted runner sits beside, and whose setting switches it on),
[0025](0025-cortex-cloud-server.md) (one process held one board) and
[0026](0026-cortex-sign-in-and-devices.md) (where sign-in and devices are kept).

## Context

A server held one board. Somebody who wants work and personal tasks apart had to run a second server, with a second
port, a second sign-in and a second connection for every agent. People want as many boards as they like, on a computer
and in the cloud, behind one address.

Two shapes were possible: a `board_id` on every table of one database, or a database per board. Nearly every query,
setting, timer and event would need the first, and one that forgot it would show one board's tasks on another.

## Decision

### What is a board's

- **A board is a database and a folder.** Its tasks, settings, notifications, Sail, usage, machines, images and worktrees
  are its own, and it numbers its own tasks. No query has a board in it.
- **The board a server had stays where it is**, at `<data dir>/data.sqlite`. Every other board is in
  `<data dir>/boards/<id>/`, with the same files in it. An id is eight random letters and digits, and never changes.
- **A board runs as its own runtime** in the one process: its context, its HTTP app, its timers and its instance id
  (`apps/server/src/boards/`). One that can't open says why, and the others go on. The start fails only when none opens.
- **A new board copies the settings of the board it is made from**, but not whether Sail runs, its automations' switches,
  its backup, its instance id or anything that names a project or a task.

### What is the server's

- **The list of boards, the devices and the time zone** are in `<data dir>/server.sqlite`, which has migrations of its own.
  Devices are shared because a person signs in to a server, not to a board; the zone because it is the process's clock.
- **The hosted runner, the skill copies, the sweep of temp folders, the price list and `server.json`** are done once. The
  hosted runner's switch is the server's, and it sits beside every board.
- **One limit on agents at work.** Each board keeps its own limit for Sail, and counts the agents every board here has at
  work against it, so two boards never start twice what the computer can take.

### Versions from before this

- **The first board's database keeps a copy of the devices and the zone.** `server.sqlite` is what counts. Each change goes
  there first and is then written to the copy, and a start compares the two with what the last copy held: a device an older
  version added is taken in, one it revoked is revoked. Going back a version so loses no device and signs nobody out. It
  shows the first board alone, and the others wait in their folders.
- **No migration of a board's database belongs to this.** A `server.sqlite` from a newer version stops the start.

### Addresses

- **A board's address is `/b/<id>/`**, and everything a board serves is under it: the pages, `/api`, `/events`, `/mcp` and
  `/fleet`. The server takes the prefix off and hands the request to that board's app, after which nothing knows of it.
- **Its pages are at its name** (since #579), `/b/my-work/`, and a page at the id goes on there. Everything else has the
  id alone: a name changes, and what a machine, an agent or a browser has saved must not. The old name isn't kept after a rename, since
  another board can take it; a link that has to last has the id.
- **Addresses without a board are the default board's**: the first board, or the oldest active one once the first is
  archived. Old links, connected agents and registered MCP servers keep working.
- **Only the list of boards (`/api/boards`), sign-in, health and the web app's files are the server's.**
- **Agents have one connection.** At `/mcp` a call's board is found from what it names: a board, a task, a folder, a
  repository or a project. A read or a write that could mean two boards is refused with the boards listed, never
  guessed. A folder or repository no board knows goes to the default board.
- **What a board starts is tied to it.** Its runs, sessions and threads get the board's own address or its name.

### Archiving and deleting

- **An archived board is read-only and runs nothing.** Its database refuses writes, its timers are stopped, and it can
  still be opened and read.
- **Deleting needs its name typed, and only an archived board can be deleted.** A board with agents at work can't be
  archived, and one whose worktrees have uncommitted changes can't be deleted. Its folder goes at once, its copies in a bucket after seven days.
- **The last active board can't be archived.**
- **Making, changing and deleting boards is the owner's**, as devices are (0026): the signed-in owner on a cloud server, a
  browser on this computer otherwise. No tool does it.

### Machines

- **A machine works for one board**, as before. Its credential says which board it was made for, and only that board takes
  its connection.
- **Several boards on one machine is left open.** The credential belongs to the server and names its board beside it, so
  one can name several later, and the count of agents at work is asked for across boards, so a machine can share one
  limit the same way.

## Consequences

- Code in a board needs no idea of the others. What has to look across them goes through `ctx.server`
  (`apps/server/src/boards/types.ts`), which a lone board in a test has none of.
- New module-level state is shared by every board in the process. Key it by board, or by `Services`, as 0017 asks for a
  board and its runner.
- A new setting stays out of new boards unless `COPIED_SETTINGS` (`boards/copySettings.ts`) takes it in. What a backup
  exports is in it already.
- A task number means nothing without its board once there are several, so whatever leaves a board (a prompt, a reply, a
  notification) names it.
- Anything that copies "the database" (a backup, a move) has a list to copy: `server.sqlite` and one per board.
- Two boards may track the same repository. Nothing keeps their agents apart there beyond the worktrees each has.

## Alternatives considered

| Option                                        | Why not chosen                                                                                             |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| One database with a `board_id` on every table | A leak in every query that forgets it, and a board can't be copied, restored or deleted by itself          |
| A process and a port per board                | A sign-in, an address and an agent connection for each, which is what people have now                      |
| Moving the first board into `boards/` too     | An older version would start on an empty board                                                             |
| An MCP address per board only                 | Every agent app would need a registration per board, and could still write to the wrong one                |
| The board in a header or a cookie             | Two tabs on two boards would share it, and a link couldn't say which board it is for                       |
