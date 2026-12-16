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

Board tasks: #399, #410. A computer whose boards ran on the old board server (before Cortex was the only server,
[ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)) brings **every** board into a
Cortex once, keeping its history. Nothing of the old server runs for it: Cortex reads its data folder, or a board file
written from it ([ADR 0045](../decisions/0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)). It is
not a move: there is no yes on the other side, no key and no old copy to turn off.

### From the owner's side

- **Cortex on the same computer.** Cortex's **Settings › Integrations › Boards › Boards from before Cortex** shows what
  the folder has (`GET /api/old-boards`): each board, what each of its projects becomes, held tasks, the machines and
  Sail's worktrees with work not committed. **Bring them in** builds them all (`POST /api/old-boards/bring`). The result
  links each board, with its counts, and says what became of its folders. **Remove the old folder…** deletes the folder
  for good, once its path is typed again (`POST /api/old-boards/remove`). Its dialog first lists what only the folder
  still has (`warnings`): a board that couldn't be read, one deleted on Cortex since it was brought, changes made on the
  old board after the bring (a database newer than the bring), and each of Sail's worktrees, or the old runner's
  clones in `repos`, with changes not committed or commits on branches no remote has, looked at again with git. The removal sends the warnings it showed, and one it didn't show refuses it, so
  the dialog shows that too.
- The folder is read in full (below) only until its boards are brought, and that read is kept while its databases'
  sizes and times stay the same (`oldDatabasesStamp`): it copies and migrates every database and hashes every image.
  Once they are brought, the section shows what was brought and reads no database.
- **Cortex elsewhere.** The desktop app's first run offers **Export the old boards to a file…**, and
  `<id>-server setup cloud` / `elsewhere` offers to write one; `<id>-server old-boards export [file]` does it at a
  terminal. The owner imports the file on Cortex, under [Board files](#board-files).

`<id>-server old-boards` prints what the folder has, as the section shows it.

The folder is `BOARD_HOME`, else `~/.<id>`. The desktop app's and the background service's Cortex on this computer
(`localCortexEnv`) pass the old board's `HOME` as `BOARD_HOME`; the sandbox passes its own folder, so a sandbox never
reads the real one. A Cortex reads no folder of its own (`BOARD_HOME` is its `HOME`).

### Reading the folder

`readOldFolder` (`oldBoards/folder.ts`) never writes to the old folder:

- It refuses while the old server runs (`server.json` names a live process), and when a database's schema is newer than
  Cortex's. The refusal says what to do: stop the server, or update Cortex.
- It copies `server.sqlite` and each board's `data.sqlite` (with their `-wal`) into a folder of its own, opens the
  copies with the current migrations, which upgrades an older schema on the copy, and dumps each board with its history
  (`dumpMigrationExtras`, and `THIS_COMPUTERS` of the settings). Images are read from the old folder as the board is
  built. A version from before the board list had one board, `data.sqlite` in the folder.
- A board a move already took to a Cortex (`movedTo`) is left out (`movedAlready`), and one that can't be opened is
  named (`unreadable`). An archived board comes, archived.
- A project with no repository stored gets the one its folder's `origin` names.

### What it keeps that a move doesn't

| What                                                               | How                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sail's run history, digests and auto-pauses                        | `MIGRATION_TABLES`, carried beside the dump as `MigrationExtras`, upgraded with it and checked by row count and foreign key on arrival. Machine ids in them are cleared, as Cortex's machines have their own.                                                                                                                                                                                                                                               |
| Notifications, social posts, session requests, PR reviews, imports | The same                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| This computer's settings                                           | `THIS_COMPUTERS` (T3 Code token and access, terminal, social feed), from the old folder only; a board exported from a Cortex carries none                                                                                                                                                                                                                                                                                                                   |
| Approvals                                                          | A task approved already keeps its approval (`keepApprovals: "approved"`); the rest are approved by the owner who brought them, as the old board had no gate. A file from another Cortex keeps every task's as it was, a task waiting for the owner included (`"exactly"`). A kept approval is sealed again as the board opens (`keptApproval`), as what it was sealed against names the other server's machines; one marked as changed since keeps its mark |
| Held tasks                                                         | Come as the board last knew them. The machine isn't asked: each is named with the machine and since when, as what it changed since isn't brought                                                                                                                                                                                                                                                                                                            |
| Projects of one repository                                         | Combined on arrival, where a move refuses them: the project kept is the unarchived one with the most tasks, then the oldest; the other's tasks, Sail scopes and references follow it. Tasks keep their numbers, as the board has one counter                                                                                                                                                                                                                |
| Tasks a machine numbered (`#E7`)                                   | Get the board's next free numbers. `moved_from_json` keeps the old number with `sameBoard: true`, so `#E7` still finds the task in the API, MCP and links (`byNumberRefAny`), and the card says **was #E7**                                                                                                                                                                                                                                                 |
| Folders                                                            | Each folder but the General project's goes to this computer's runner on Cortex. See [Folders](#folders)                                                                                                                                                                                                                                                                                                                                                     |
| Sail                                                               | Paused on each board, so nothing starts before the owner has looked it over                                                                                                                                                                                                                                                                                                                                                                                 |

The boards are built in turn, all or nothing (`bringBoards`): a board that fails takes those built before it off the
list again. A board of a taken name gets the next free number (`Main 2`; `Main 3` when that is taken). The boards of a
folder are brought once: again only after those still on Cortex are deleted (`oldBoardsBrought` in `server.sqlite`'s
settings). One bring or import runs at a time.

### Machines

The old server's machines aren't contacted: a read folder has no connection to them. Each is listed with the command that
joins it to this Cortex again (`rejoinCommand`, with the address Cortex gives machines), run with a code from **Add
machine**. This computer's own runners (the background service's) aren't listed: they have the folders.

### Folders

A project's folder is set on the computer's runner that is one of Cortex's machines (`folderMachineOf`): the bring from
the folder uses this Cortex's own runner; a file from the old folder names the runners of the computer it was written on.
A project with no repository gets the folder as it is built (`fitForCortex`); one with a repository gets it as its
checkout once the board is on the list (`placeFolders`), when that runner is connected. Otherwise the folder waits
(`broughtFolders`), and Cortex's sweep sets it once the runner is there. A folder the runner refuses (it isn't a
checkout of the repository, say) is named in the result, to choose again on Cortex.

## Board files

Board task: #410. **Settings › Integrations › Boards › Board files**, on Cortex, owner only:

- **Export** downloads every board, or one, as a `.boards` file (`GET /api/board-files/export?board=`), with all its
  history and images. A board that can't be read is left out of a file of every board.
- **Import a board file** uploads one in parts of `MOVE_PART_BYTES` (`POST /api/board-files`, then
  `PUT /api/board-files/<id>/parts/<n>`, each tried up to three times), then builds its boards
  (`POST /api/board-files/<id>/import`) as a bring from the folder does, except that a Cortex's file keeps every
  approval as it was, and its projects' folders, which were on that server's machines, come with none: the result
  names each, to choose again in Projects. An upload not imported is forgotten after a day. One file is imported once
  while its boards are here (`boardFilesImported`).

The file is one header line of JSON (`BoardFileHeader`: format `boards`, version, id, where it came from, the computer
and its runners, the machines and worktrees, and each board's name, counts and pieces), then each board's dump, its
history and its images, each piece with its length and SHA-256 in the header. It is written as a stream; the old
folder's is written beside its path and renamed once complete. Writing it refuses, before a byte is written, a file
its import would refuse (more than 50 boards, a dump over 256 MB, more than 8 GB), and says which limit. Reading it
checks every piece before a board is built.
It holds every task on its boards, and from the old folder this computer's T3 Code token: the screen and the terminal
say to keep it private.

## Decisions

- **Projects of one repository are combined in the dump, not by a project move after arrival.** A project move
  ([0040](../decisions/0040-a-project-moves-between-boards-whole-by-a-journal.md)) is between two boards; here both
  projects arrive on one board, so combining them before it is built needs no second copy and leaves no half-combined
  board.
- **The screen is beside the boards, not under Board › Data.** The board that leaves is archived while it moves, and
  Board › Data is disabled on an archived board; the move's Cancel has to work there.
- **A held task refuses the move** rather than being taken back by it, as taking one back waits on its machine.
- **Deleting from Cortex is confirmed on Cortex.** The board is picked there, so the computer can't ask for its name.

Cross-cutting choices are in [ADR 0037](../decisions/0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md).

## Alternatives considered

See [ADR 0037](../decisions/0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md#alternatives-considered).

## Code map

| File                                                                                                                                 | What it does                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| [packages/contracts/src/moves.ts](../../packages/contracts/src/moves.ts)                                                             | Paths, limits, the manifest, the preview, the move as the screen shows it             |
| [apps/server/src/moves/computerSide.ts](../../apps/server/src/moves/computerSide.ts)                                                 | The computer's side: preview, start, the yes, driving each step, retry, cancel        |
| [apps/server/src/moves/cortexSide.ts](../../apps/server/src/moves/cortexSide.ts)                                                     | Cortex's side: the yes, the key, receiving and sending, build, commit, sweep          |
| [apps/server/src/moves/checks.ts](../../apps/server/src/moves/checks.ts)                                                             | The refusals                                                                          |
| [apps/server/src/moves/fit.ts](../../apps/server/src/moves/fit.ts)                                                                   | Fitting projects and approvals to the other server                                    |
| [apps/server/src/moves/parts.ts](../../apps/server/src/moves/parts.ts)                                                               | Cutting the dump into parts, checking images, building the board apart                |
| [apps/server/src/boards/host.ts](../../apps/server/src/boards/host.ts)                                                               | Archiving for a move, staging, listing, `tidyMoves`, the sweep                        |
| [apps/server/src/http/routes/moves.ts](../../apps/server/src/http/routes/moves.ts)                                                   | `/api/moves` on the computer; `/auth/move` and `/moves` on Cortex                     |
| [apps/server/src/db/repos/moves.ts](../../apps/server/src/db/repos/moves.ts)                                                         | The `moves` table in `server.sqlite`                                                  |
| [apps/web/src/components/settings/boards/MoveBoardSection.tsx](../../apps/web/src/components/settings/boards/MoveBoardSection.tsx)   | The move screen, its dialog and its progress                                          |
| [apps/web/src/components/boards/ArchivedBanner.tsx](../../apps/web/src/components/boards/ArchivedBanner.tsx)                         | The banner of an archived or moved board                                              |
| [apps/server/src/moves/moves.test.ts](../../apps/server/src/moves/moves.test.ts)                                                     | Two real servers on free ports: both ways, refusals, failures, restarts               |
| [packages/contracts/src/oldBoards.ts](../../packages/contracts/src/oldBoards.ts)                                                     | Paths, what the old folder has, what a bring made, the board file's header and limits |
| [apps/server/src/oldBoards/folder.ts](../../apps/server/src/oldBoards/folder.ts)                                                     | Reading the old board server's folder from copies of its databases                    |
| [apps/server/src/oldBoards/bring.ts](../../apps/server/src/oldBoards/bring.ts)                                                       | Building the boards, all or nothing; setting their folders, or keeping them to wait   |
| [apps/server/src/oldBoards/file.ts](../../apps/server/src/oldBoards/file.ts)                                                         | Writing and reading a board file                                                      |
| [apps/server/src/oldBoards/service.ts](../../apps/server/src/oldBoards/service.ts)                                                   | Cortex's side: the folder, bring, remove, export, uploads, import, the sweep          |
| [apps/server/src/oldBoards/cli.ts](../../apps/server/src/oldBoards/cli.ts)                                                           | `<id>-server old-boards` and `old-boards export`                                      |
| [apps/server/src/http/routes/oldBoards.ts](../../apps/server/src/http/routes/oldBoards.ts)                                           | `/api/old-boards` and `/api/board-files`, owner only                                  |
| [apps/server/src/oldBoards/oldBoards.test.ts](../../apps/server/src/oldBoards/oldBoards.test.ts)                                     | An old folder brought in with its history, refusals, a file out and in again          |
| [apps/web/src/components/settings/boards/BoardFilesSection.tsx](../../apps/web/src/components/settings/boards/BoardFilesSection.tsx) | Boards from before Cortex and Board files, in Settings › Boards                       |
| [apps/web/src/state/boardFiles.ts](../../apps/web/src/state/boardFiles.ts)                                                           | Their queries, the upload in parts                                                    |

## The move screen

The section and dialog are in `MoveBoardSection.tsx`, their words and choices in `moveBoard.logic.ts`. The page asks
`GET /api/moves/current` every 1.5 s until the move is over. A move that is over stays on the screen until **Dismiss**.
On Cortex the section only says that moves start on the computer.
