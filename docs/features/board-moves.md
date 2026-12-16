# Moving a board

Board task: #349.

A board lives on one server: a computer, or a [Cortex](cortex.md) in the cloud. Moving it copies the whole board,
images included, to a new board on the other server, in either direction, and turns the old copy off, so the two are
never both in charge. People start on a computer and want the board where their assistant app and other machines reach
it, or try Cortex and want the board back. The decision, and why it is made this way, is
[ADR 0037](../decisions/0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md).

## How it works

### From the owner's side

1. On the computer, **Settings › Integrations › Boards › Move board**, then **Move…**. The screen is a page of the
   computer's board whichever way the board goes, as Cortex can't reach a computer at home.
2. The dialog picks the way (**This board to Cortex** or **A board from Cortex**), takes Cortex's address (the last move's,
   else the desktop app's, is filled in), and shows what moves: tasks, projects and images, images with no file, projects with no repository, and
   anything that stands in the way now (below). **Delete the old board** is off by default; on, moving to Cortex, it asks
   for the board's name.
3. **Continue on Cortex** opens Cortex's question in the browser. Signed in as its owner, the owner says yes there (and,
   moving from Cortex, picks the board). The browser is sent back to the computer, which starts the copy.
4. The move screen follows it: each step, the parts copied, **Try again now** while Cortex can't be reached, **Cancel
   move** until the new board is being put on the list (the copy stops at its next part), and at the end a link to the new board, what became of the old
   one, **New local board…**, and what wasn't moved.

The old copy stays as an archived, read-only board. Its banner and its row on the Boards page say where it went; it can
be turned back on, after a warning that the two copies go their own ways from then, with Sail paused. With **Delete the
old board** on, it is deleted once the new one is checked, after its last backup.

### Refusals

A move is refused, naming what is in the way, while:

| Kind                | What                                                                                                                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `running`           | A queued or running Sail run, an agent session or T3 Code thread at work, a run on a machine, an agent at work without a task. Each task and where it runs.                                     |
| `held`              | A task a connected machine holds. The owner takes it back first.                                                                                                                                |
| `shared-repository` | Moving to Cortex, two projects of one repository, archived ones too, counting the address a folder's `origin` gives where none is stored. Move the tasks across, then delete the spare project. |
| `version`           | Cortex doesn't move boards, speaks another protocol, or reads an older schema than this board's. Says which side to update.                                                                     |
| `unreachable`       | Cortex doesn't answer.                                                                                                                                                                          |

Moving from Cortex, Cortex runs the same checks on its board when the computer asks it to export, and the move screen
lists what it names. A second move waits for the first to end, and an archived board is restored before it moves. The
board that is leaving can't be deleted, on either server, until its move is committed or cancelled (`leavingNow` in the
host).

The checks run for the preview, again at the start, and again as the leaving board is archived, so nothing starts in
between. A refused move changes nothing on either side. When the last backup of a board backed up to git fails, the move
stops there with "The last backup failed".

### The steps

The computer drives every call. Cortex keeps its side in its own `moves` row and answers.

| Stage        | Moving to Cortex                                                | Moving from Cortex                                                          |
| ------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `allowing`   | Waiting for the owner's yes, for ten minutes                    | The same                                                                    |
| `checking`   | The refusals again, and Cortex's hello                          | The same                                                                    |
| `backing-up` | The board's last git backup, when it has one                    | Nothing                                                                     |
| `archiving`  | The board here is archived, marked as moving                    | `POST /moves/<id>/export`: Cortex archives its board and gives the manifest |
| `copying`    | The dump in parts, then each image, `PUT` to Cortex             | The same, fetched with `GET`                                                |
| `building`   | `POST /moves/<id>/build`: Cortex builds the new board, unlisted | The computer builds it, unlisted                                            |
| `committing` | `POST /moves/<id>/commit`: Cortex lists the new board           | `commit`: Cortex marks its board moved, then the computer lists its own     |
| `finishing`  | The old board is marked moved, or deleted                       | The same, on Cortex                                                         |

`waiting` is any of these with Cortex out of reach: the computer tries again after 5 s, then 15 s, 30 s, 1 min, 2 min and
every 5 min, and **Try again now** tries at once. `done`, `failed` and `cancelled` are the ends.

A board being built sits in a folder of its own that the list doesn't name. Its row counts and references are checked,
and every image against its SHA-256, before it is listed. The parts wait in `<data dir>/moves/<move id>/` on the side
that receives them.

### What fits the other server

- **To Cortex**, a project keeps its repository and loses its folder, key and machine. One with no repository reads its
  folder's `origin` first. One with none at all becomes its folder on the computer's machine
  ([projects by machine and folder](cortex.md#projects-by-machine-and-folder)): the manifest lists the installs of the
  computer's runners (its board's own and its background service, `runners`), and Cortex takes whichever is one of its
  machines. With none of them there, the project is kept with no key, and listed in the preview, until the owner
  chooses its machine and folder or its repository in its settings. Cortex also runs `assertCloudDump` on what arrives.
- **To a computer**, a project gets the folder a board on that computer has for the same repository, or its own folder
  when its machine is one of this computer's runners (`folderMachines` in the manifest), unless two moved projects
  would share it; otherwise none, to be chosen later.
- **On Cortex, moved tasks count as approved** (`how: "moved"`, by the owner's device that said yes). A task whose origin
  says it came from an email still waits ([Approval](cortex.md#approval)).
- **The new board starts with Sail paused** and its backup off. Nothing in [NOT_MOVED](../../packages/contracts/src/moves.ts)
  travels: Sail's run history, notifications, machines, devices, sign-ins and the other server's own settings.
- Images with a row but no file can't be moved; the preview counts them and the move goes on without them.

### Who may do it

- On the computer, the `/api/moves` writes need an `Origin`, as only a page of this server sends one: curl and agents
  are refused with where the screen is.
- On Cortex, `GET /auth/move` asks the signed-in owner, and only a browser device answers. Its yes is a code good once,
  for a minute, sent only to `http://127.0.0.1:<port>/api/moves/allowed`. The computer trades it with its secret at
  `POST /auth/move/key` for a **move key**, which opens `/moves/<that move>/` and nothing else, copies for an hour, and
  finishes or cancels for a week. The cloud guard leaves `/moves/*` to that key (`isMoveApiPath`); no device's
  credential opens it.
- Agents are told by the [server instructions and the skill](mcp.md) that a moved board stays behind read-only. Every
  write to it is refused with `movedRefusal`: the address it went to, or that it is moving.

### When it fails

- **Before the commit**, a failed or cancelled move turns the old board back on and removes the board being built and its
  parts. The move screen says what went wrong; the owner fixes it and moves again. A cancel is checked between parts
  and before each call that changes something, so it stops a copy under way.
- **Every check that can fail runs before the old board is let go.** Cortex opens a board it built once before it says
  `built`; moving from Cortex, the computer opens its copy once before it sends `commit`. Should listing the copy still
  fail after Cortex let its board go, the computer keeps its files and tries again, as it does when Cortex can't be
  reached.
- **Cortex's export** records that it archived the board (`left`) before it does. If the export then fails, the board
  runs again; asked again, an export that already archived the board carries on.
- **When Cortex can't be told** that a move to it ended (`Couldn't settle the move with Cortex`), the board here stays
  archived as moving, as Cortex may have it; the screen says to look there and to turn this one back on if it isn't.
- **An answer lost** is asked again: `commit` answers as the first one did, and the computer asks Cortex where the move
  stands whenever it tries again or starts. It turns its own archived board back on only once Cortex says the move was
  cancelled, and lists a board it fetched only once Cortex says it was committed.
- **Cortex cancels a move not committed within the hour**, on a sweep every minute: the board it was building is removed,
  or the board it archived to send is turned back on.
- **A restart** on either side picks the move up where it was (`resume`). At start the host clears parts folders no move
  is using and boards being built for moves that ended (`tidyMoves`).
- **Turning the leaving board back on by hand** mid-move ends the move as failed, "You turned the board back on here",
  and stops a copy under way at its next part. It is refused once the commit was sent (`commitSent`), even when its
  answer was lost and the move waits: Cortex may run the board already, so the move settles first.
- **A yes after the ten minutes** fails that move, and a new move replaces every question still waiting, however old,
  so a tab left open can't start a second move.
- **The last board that runs** can move away: the server then shows it read-only, and the screen offers **New local
  board…**. Deleting the old copy of the last board makes an empty board first (`madeBoard`).

## Migrating into Cortex

Board task: #399. A computer whose boards ran on the old board server (before Cortex was the only server,
[ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)) moves **every** board into a
Cortex once, keeping its history. It is a kind of move (`kind: "migration"`), one per board, run one after the other
under one yes, and amends [ADR 0037](../decisions/0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md#amendment-migrating-every-board-into-cortex-399).

### From the owner's side

1. On the old board, **Settings › Integrations › Boards › Migrate into Cortex**, then **Migrate…** (or
   `<id>-server migrate <cortex-url>` at a terminal, below). The dialog takes Cortex's address and shows, for each board
   that runs here, what moves: its counts, what each project becomes, tasks a machine numbered, tasks taken back from
   their machines, and anything in the way. Archived boards, and any that can't be opened, stay here (boards already
   on Cortex aren't listed among them); one restored moves with the rest, or in a migration of its own afterwards,
   whose **Remove old data…** removes the earlier ones' old boards too, each once (`earlierMoveIds`). It also lists the
   machines and whether they can be told to join.
2. **Continue on Cortex** opens Cortex's question, which names every board. One yes moves them all.
3. The screen follows the migration: each board's move, **Try again now** while Cortex can't be reached, **Cancel**
   until a board is being put on Cortex's list, then the machines.
4. At the end it links each board on Cortex, says what became of each machine, with the `connect` command for any not
   reached, and offers **Point the machines again** and **Remove old data…**. Until the owner removes them, the old
   boards stay here, archived and read-only, saying where they went.

### What it keeps that a move doesn't

| What                                         | How                                                                                                                                                                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sail's run history, digests and auto-pauses   | `MIGRATION_TABLES`, carried beside the dump as `MigrationExtras`, upgraded with it and checked by row count and foreign key on arrival. Machine ids in them are cleared, as Cortex's machines have their own.                        |
| Notifications, social posts, session requests, PR reviews, imports | The same                                                                                                                                                                                              |
| This computer's settings                      | `THIS_COMPUTERS` (T3 Code token and access, terminal, social feed); nothing else of the server's settings is taken on arrival                                                                                                             |
| Approvals                                     | Kept as they were (`keepApprovals`); a task with none gets the move's, as a move does                                                                                                                                                      |
| Held tasks                                    | Taken back from their machines before the board is checked (`takeBackHeld`). One whose run is still on the machine stays held, and refuses the board as a move would                                                                       |
| Projects of one repository                    | Combined on arrival, where a move refuses them: the project kept is the unarchived one with the most tasks, then the oldest; the other's tasks, Sail scopes and references follow it. Tasks keep their numbers, as the board has one counter |
| Tasks a machine numbered (`#E7`)              | Get the board's next free numbers. `moved_from_json` keeps the old number with `sameBoard: true`, so `#E7` still finds the task in the API, MCP and links (`byNumberRefAny`), and the card says **was #E7**                              |
| Folders                                       | Each folder but the General project's travels in the manifest (`migration.checkouts`): on this computer's runner on Cortex, a repository's becomes its checkout and one with none becomes the project's folder. See [Folders](#folders) |

Running work still refuses, per board, before anything starts.

### Machines

Once every board is on Cortex, the old server asks Cortex for a join code (`POST /moves/<id>/join-code`, with a
committed move's key, kept for this until the migration is dismissed or the old data removed) for each machine it had,
and sends it with Cortex's address over the machine's connection (`POST /fleet/join-server`). The boards are archived by
then and their fleets stopped, so a connected machine is reached through the server's shared connections
(`requestMachine`), which a machine may also connect again through while the migration keeps them (`keepsMachines`, in
`fleetConnect` and the shared list's `leaving`). The address is the one Cortex gives machines (`machineUrl` in its
commit answer: its public address, or its tailnet one when it listens beyond this computer), else the one the owner
typed; one of this computer's own (loopback) is no use to another machine, so then none is pointed. This computer's own
runners (`runners`) are the exception: they reach Cortex as this computer does, at the typed address. Each is listed with why: Cortex answers on this computer only (`machineListens` false: start it
with `BIND=private` on a tailnet), or it listens but has no address to give (connect each to its network address). The machine joins as it would with `connect`,
writes its connection file and revokes the old server's credentials. Its state is `joined`, `already` (it was
Cortex's), `own` (this server's own runner), or `unreached` / `refused`, with the command to run on it. Machines that
joined in an earlier migration to the same Cortex are carried into the next one as they were and aren't tried again. Cortex makes these
codes for a day after the commit only: after that it refuses, and the owner adds machines in Machines.
While a migration is under way or done and not dismissed, its archived boards still let machines connect
(`keepsMachines`), so they can be reached.

### Folders

Cortex sets each folder on the computer's runner that is one of its machines (`folderMachineOf`): one of the manifest's
`runners`, else, when the computer says Cortex runs on it (`sameComputer`: the address it typed is loopback), Cortex's
own runner. A project with no repository gets the folder as it is built (`fitForCortex`); one with a repository gets it
as its checkout once the board is on the list (`placeFolders`). Usually no runner of the computer is one of Cortex's
machines yet when the boards arrive, as they join only after every board moved. Cortex keeps those folders
(`unplaced`). Once one of this computer's runners joined, the old server asks Cortex to set them
(`POST /moves/<id>/checkouts`, with the move's key). Cortex waits up to half a minute for that runner to connect and
say what it can do, sets the folders, and answers with what is left. The migration stays at `machines` until then, so
the screen and the terminal show the folders as they end up, and it can't be dismissed while the calls use its keys. A folder still not set is listed with the board's result (`checkouts`), on
the screen and at the terminal, to choose again on Cortex.

### When it fails

A board that fails or is cancelled ends the migration: the boards after it are cancelled with Cortex and run here again,
as a failed move's board does. The boards before it stay on Cortex, and the error says how many; **Remove old data…**
removes their old copies all the same (`oldBoards` lists them, this migration's and earlier ones'). A restart picks the
migration up where it was (`resume`): the board under way carries on, and the boards after it, which have changed nothing
yet, wait their turn rather than starting with the restart.

Each board has its hour to copy from when it starts (its first manifest), not from the yes; until then Cortex keeps its
move for as many hours as there are boards.

### At the terminal

`<id>-server migrate <cortex-url>` calls the running old board server's `/api/migration` as its page does, prints the
plan, asks before it starts (`--yes` where there is no terminal), and prints the address to allow it at. A browser on
this computer comes back by itself; one on another device ends on this computer's address, which it can't open, and that
address is pasted at the prompt. `status`, `cancel`, `machines` and `remove-old` do the rest;
`remove-old` asks first too, and without a terminal needs `--yes`.

## Decisions

- **Projects of one repository are combined in the dump, not by a project move after arrival.** A project move
  ([0040](../decisions/0040-a-project-moves-between-boards-whole-by-a-journal.md)) is between two boards; here both
  projects arrive on one board, so combining them before it is built needs no second copy and leaves no half-combined
  board.
- **The migration's state is a record in `server.sqlite`'s settings** (`migration`), beside its moves in `moves`, so the
  moves table didn't change.
- **The screen is beside the boards, not under Board › Data.** The board that leaves is archived while it moves, and
  Board › Data is disabled on an archived board; the move's Cancel has to work there.
- **A held task refuses the move** rather than being taken back by it, as taking one back waits on its machine.
- **Deleting from Cortex is confirmed on Cortex.** The board is picked there, so the computer can't ask for its name.

Cross-cutting choices are in [ADR 0037](../decisions/0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md).

## Alternatives considered

See [ADR 0037](../decisions/0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md#alternatives-considered).

## Code map

| File                                                                                                                               | What it does                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [packages/contracts/src/moves.ts](../../packages/contracts/src/moves.ts)                                                           | Paths, limits, the manifest, the preview, the move as the screen shows it      |
| [apps/server/src/moves/computerSide.ts](../../apps/server/src/moves/computerSide.ts)                                               | The computer's side: preview, start, the yes, driving each step, retry, cancel |
| [apps/server/src/moves/cortexSide.ts](../../apps/server/src/moves/cortexSide.ts)                                                   | Cortex's side: the yes, the key, receiving and sending, build, commit, sweep   |
| [apps/server/src/moves/checks.ts](../../apps/server/src/moves/checks.ts)                                                           | The refusals                                                                   |
| [apps/server/src/moves/fit.ts](../../apps/server/src/moves/fit.ts)                                                                 | Fitting projects and approvals to the other server                             |
| [apps/server/src/moves/parts.ts](../../apps/server/src/moves/parts.ts)                                                             | Cutting the dump into parts, checking images, building the board apart         |
| [apps/server/src/boards/host.ts](../../apps/server/src/boards/host.ts)                                                             | Archiving for a move, staging, listing, `tidyMoves`, the sweep                 |
| [apps/server/src/http/routes/moves.ts](../../apps/server/src/http/routes/moves.ts)                                                 | `/api/moves` on the computer; `/auth/move` and `/moves` on Cortex              |
| [apps/server/src/db/repos/moves.ts](../../apps/server/src/db/repos/moves.ts)                                                       | The `moves` table in `server.sqlite`                                           |
| [apps/web/src/components/settings/boards/MoveBoardSection.tsx](../../apps/web/src/components/settings/boards/MoveBoardSection.tsx) | The move screen, its dialog and its progress                                   |
| [apps/web/src/components/boards/ArchivedBanner.tsx](../../apps/web/src/components/boards/ArchivedBanner.tsx)                       | The banner of an archived or moved board                                       |
| [apps/server/src/moves/moves.test.ts](../../apps/server/src/moves/moves.test.ts)                                                   | Two real servers on free ports: both ways, refusals, failures, restarts        |
| [apps/server/src/moves/migration.ts](../../apps/server/src/moves/migration.ts)                                                     | The migration: preview, start, one move per board, machines, remove old data   |
| [apps/server/src/moves/migration.test.ts](../../apps/server/src/moves/migration.test.ts)                                           | Migrating two boards, history, renumbering, combining, machines, cancel        |
| [apps/server/src/serverMoves/joinServer.ts](../../apps/server/src/serverMoves/joinServer.ts)                                       | A machine told to join Cortex by the server it leaves                          |
| [apps/server/src/migrateCli.ts](../../apps/server/src/migrateCli.ts)                                                               | `<id>-server migrate`                                                          |
| [apps/web/src/components/settings/boards/MigrateSection.tsx](../../apps/web/src/components/settings/boards/MigrateSection.tsx)     | The migration screen, its dialog and its progress                              |

## The move screen

The section and dialog are in `MoveBoardSection.tsx`, their words and choices in `moveBoard.logic.ts`. The page asks
`GET /api/moves/current` every 1.5 s until the move is over. A move that is over stays on the screen until **Dismiss**.
On Cortex the section only says that moves start on the computer.
