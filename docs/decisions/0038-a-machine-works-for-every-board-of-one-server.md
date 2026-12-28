# 0038 A machine works for every board of one server, with a store for each, and its owner manages the boards there

Status: Accepted. Since #401 a machine joins with a code and connects outward ([0027](0027-runners-connect-outward.md),
[0031](0031-a-machine-joins-with-a-short-code.md)), and keeps no copies ([0042](0042-runners-pass-every-call-through-to-cortex.md)): what it says of pairing, tunnels and
direct addresses, a board beside the runner, working copies and held tasks no longer applies. Managing the boards on a
machine was removed with the board role in #401: a machine has no boards of its own to manage, so the section "Managing
the boards on a machine" and the `manageBoards` capability are gone, and the title's last clause no longer holds. A slim
change log stays on purpose: Cortex still reads it for the notifications the machine raised and settings sync
([Fleet](../features/fleet.md#the-change-log)). A runner runs no Sail engine of its own any more
([0044](0044-cortex-decides-every-run-of-work-without-a-task.md)), so the runs and PR reviews it logs are only those
from before that, still read until they drain. Since #26 a
machine has one switch, Takes new work, and one set of limits, for every board: the switch and the ceilings per board
under "The server's machines" are gone, with `machine_boards`. Boards still take turns when the machine is full
([Fleet](../features/fleet.md#a-machine-for-several-boards)). Takes new work has a third setting since
[0054](0054-a-task-can-run-on-some-machines-or-on-any-but-some.md)

Amends [0015](0015-machine-api-auth.md) and [0027](0027-runners-connect-outward.md) (one board per runner becomes one
server per runner), [0017](0017-board-hosts-a-runner.md) (the hosted runner's one store, and the board it won't work for)
and [0033](0033-a-server-holds-several-boards.md) (a machine works for one board).

## Context

A server holds several boards (0033), but each machine still works for one of them: its credential names that board,
its runner keeps one store, and the board it was connected from is the only one that can send it work. Somebody with a
work board and a personal board on one Cortex wants both to use the computer at home, and one limit on what that
computer runs.

A runner keeps the tasks it holds in its own tables under the board's ids (0016), and knows them by number too, which
two boards can share. 0017 kept a hosted runner's tasks out of its board's tables for the reason 0033 gave each board a
database: one query that forgets a `board_id` shows another board's tasks.

The same person also has boards on the computers that are their machines (a desktop app, the service's local server),
and wants to see and tidy them from the Boards page of the server they sign in to.

## Decision

### One server per runner

- **A runner works for one server**, and for every board on it. Another server is refused, by pairing and by
  connecting, as another board was. A runner refuses a server any of whose boards runs beside it, as it refused the
  board beside it.
- **The runner knows the server by one id**: the instance id of the board it paired or connected with first. A new
  machine gets the server's own, which is the first board's instance id kept in `server.sqlite`, so it stays the same
  when that board is archived or deleted. Nobody pairs or connects again.
- **One credential per machine** (its token or its device), shared by every board on the server. The connection a
  machine opens is the server's, and every board sends over it. A tunnel or a direct address is used by each board's own
  link.

### A store per board on the runner

- **Each board has a store of its own on the runner**: a database and folders, as a board has on a server. The store of
  the board the runner knows the server by is the one it had, in its data dir; every other is in
  `<runner data dir>/boards/<board id>/`, by the id the server gives the board. One that can't be opened says why, and the others go on.
- **A call names its board by its address**, `/b/<board id>/…`, as a server's boards are addressed (0033). A
  call without one, which is what an older server sends, is the first store's.
- **What is the machine's is done once**: its identity, name, pairing, connection, logins, T3 Code, updates, skills and
  the clean-ups. An update waits for the runs of every store. Each store has its own working copies, change log, project
  folders, checks and Sail, and the board polls its own log.
- **An older runner keeps working for the board it knows the server by.** It has no `boards` capability, and the other
  boards show it as needing an update and send it nothing.
- **A store goes** once its board is deleted or archived and the store holds nothing that isn't on the board.

### The server's machines

- **The server keeps the machine**: identity, name, note, prefix, routes, credential, limits and the boards it works
  for, in `server.sqlite`. Each board keeps a row with the same id in its own `fleet` table, so its held tasks, its sync
  position and its project folders stay its own with their foreign keys.
- **A machine works for every board, a new one too, until the user unticks one.** An unticked board sends it no new
  work; what it holds there is finished and comes back as usual.
- **Limits are the machine's, with a ceiling per board.** Tasks at once, runs and spend a day count every board's work
  against the machine's number; a board's own number can only be lower. A board's own quiet hours replace the
  machine's. When the machine is full, boards take turns.

### Managing the boards on a machine

Removed: see Status.

- **A machine reports the boards on its computer** (the desktop app's or the service's local server), and the server
  keeps the last report, so a machine that is offline is still listed, with when it was last seen.
- **The owner may make, rename, recolour, archive, restore and delete them while the machine is online**, over new
  `/fleet/` calls with a `manageBoards` capability. The machine applies its own rules (agents at work, the last board,
  uncommitted worktrees) and checks the typed name of a board to delete itself.
- **Only the owner**: the signed-in browser on a cloud server, a page of the server on a computer. An agent's,
  connector's or runner's credential is refused, and no tool does it.
- A server that a machine connects to could already run commands there (`POST /fleet/jobs`), so this adds no power. The
  danger is a mistake, so every question names the machine.

## Consequences

- A call to a machine has to know which board it is for. `integrations.fleet.request` adds the address of its own board;
  a machine-wide call (status, update, the list of boards) needs none.
- Code that judges a machine's room (Start planned, `machineAgentHold`, the runner's engine) has to count every board's
  work, which goes through `ctx.server` on the server and through the runner's list of stores on the machine.
- Agents on the machine still have one address. A tool call's board is found from its task, folder or project, and a
  number two stores share is refused with both ids, as 0017 does for the board and its runner. _Changed since:_ every
  tool call is placed by Cortex, which the runner asks (`chooseBoard`). The runner's own stores can't tell a worktree
  outside every project's folder or a task of a board that has no store there yet, and falling back to the first store
  failed once its board was gone.
- Two boards may use one checkout the user chose for the same repository. Worktrees and branches carry their run's id,
  so they don't collide, but a call that names only that folder is unclear and is refused.
- Removing a machine removes it from every board, and settles each board's held tasks first.

## Alternatives considered

| Option                                         | Why not chosen                                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| One store on the runner with a board column    | A query that forgets it shows another board's tasks, the reason 0017 and 0033 give            |
| A credential and a connection per board        | Connecting each machine once per board, and limits that can't be shared                       |
| A machine per board, as now                    | Two boards can't share a computer's limit, and a second board means a second runner           |
| Managing the boards on a machine over its `/api` | 0027 keeps the server to `/fleet/`, where the machine decides what it answers                |
| Opening a remote board from the server         | The desktop app opens boards (#350); this is about keeping them tidy                          |
