# Bringing boards into Cortex

Board tasks: #399, #410.

Boards come into a [Cortex](cortex.md) from the old board server a computer ran before Cortex was the only server
([ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)), or from a board file
another Cortex wrote. A single board no longer moves between servers: with no board server left, the old board moves
([ADR 0037](../decisions/0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md), #349) are gone, and only a whole
Cortex moves to another host ([Moving the server](server-moves.md)).

## Migrating into Cortex

A computer whose boards ran on the old board server brings **every** board into a Cortex once, keeping its history.
Nothing of the old server runs for it: Cortex reads its data folder, or a board file written from it
([ADR 0045](../decisions/0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)). There is no yes on the
other side, no key and no old copy to turn off.

The first start of this version, `pnpm dev` or `pnpm start` included, opens its own data dir (`~/.<id>-cortex`), never
the old folder: the old folder is only copied to be read, so it stays at the schema it had. While its boards aren't
here, each start logs where it is and where to bring them in (`BoardBringing.notice`).

### From the owner's side

- **Cortex on the same computer.** While the folder has something to do, **Settings › Boards** has a line above the
  list (`OldBoards.tsx`, `oldBoardsState`): how many boards and tasks it has (`GET /api/old-boards`), with **Bring them
  in…**. Its window lists each board with what it holds and what to know of it (projects that become one, held tasks,
  images with no file), says that Sail pauses where it does (`pausesSail`; asked as the window opens, as the owner comes back to it and on `sail.changed`, and said until the answer is in), and **Bring them in** builds them all
  (`POST /api/old-boards/bring`). A folder that can't be read, or is refused, has the reason on the line, with **Try
  again**.
- **Long lists fold.** The windows that bring boards in, a file's too, say how many first: held tasks are one line
  (`heldLists`), "12 tasks were held by engine", with what holds for all of them said once, and the tasks, by machine
  (its prefix tells two of one name apart),
  behind it in a box that scrolls (`FoldedList` in `settings/shell/`). A board's project folders to check
  and its other notes each fold past three, and the worktrees always do. Where **Dismiss** is on offer the folders don't fold
  (`boardLines`), as it tells the server that each of their lines was shown. What the owner asked of a held task, and every
  held task of a result kept from before they came as data, is a sentence, listed as notes that may need doing again.
- **What is left.** Once they are here the line says what is left to do (`oldBoardsLeft`), and **What's left…** opens the
  window again: each board with **Open** and what became of its folders, the machines to join again with their command,
  the GitHub repository the old boards were backed up to, which has to be connected again in Backups (`backups`, gone once
  Cortex has a backup), and Sail's worktrees with work not committed or pushed. The bring's own answer puts them there, so
  they aren't offered again when the folder can't be read after it; the window then says so, with **Try again**, and the
  folder can't be removed until it has been read. **Remove the old folder…** there deletes the folder
  for good, once its path is typed again (`POST /api/old-boards/remove`). Its dialog first lists what only the folder
  still has (`warnings`): a board that couldn't be read, one deleted on Cortex since it was brought, changes made on the
  old board after the bring (a database newer than the bring), and each of Sail's worktrees, or the old runner's
  clones in `repos`, with changes not committed or commits on branches no remote has, looked at again with git. The removal sends the warnings it showed, and one it didn't show refuses it, so
  the dialog shows that too.
- **The line goes once it is done with.** Once the folder is gone (removed here or by hand), the line stays only while something is left to do by hand
  (`leftByHand`): a held task's line, a machine to join again, a backup to connect again, or a folder the runner refused. Folders that wait for the
  runner don't count, as the sweep sets them. **Dismiss** ends it then (`POST /api/old-boards/dismiss`, refused while the
  folder is there), and `GET /api/old-boards` answers `found: false`, as it does when nothing is left. The page sends each
  board's folder lines as it showed them: one it didn't, a refusal the sweep wrote since, refuses the dismissal and then shows. Dismissed
  is for good: a folder that still waited then and that the runner refuses later is only in the server's log, and is
  chosen in Projects. A result kept by a version that didn't tell waiting folders from refused ones counts them all as
  left, until it is dismissed.
- The folder is read in full (below) only until its boards are brought, and that read is kept while its databases'
  sizes and times stay the same (`oldDatabasesStamp`): it copies and migrates every database and hashes every image.
  Once they are brought, the line shows what is left and reads no database.
- That read can take a while, so the line (`#server.boards.old`) shows that it is reading once that takes over half a
  second, and at once for a link to it, such as the first run's, which lands on it however late the report comes.
- **Cortex elsewhere.** The desktop app's first run offers **Export the old boards to a file…**, and
  `<id>-server setup elsewhere` offers to write one; `<id>-server old-boards export [file]` does it at a
  terminal. The owner imports the file on Cortex, under [Board files](#board-files). The app writes beside the file
  chosen and replaces it only once the new one is whole (`exportReplacing`), so a failed export keeps a file of that
  name as it was, and its page shows why.

`<id>-server old-boards` prints what the folder has, as the window shows it.

The folder is `BOARD_HOME`, else `~/.<id>`. This computer's Cortex (`<id>-server --cortex`, the desktop app's and the
background service's, `localCortexEnv`) passes the old board's `HOME` as `BOARD_HOME`; the sandbox passes a folder of
its own, so a sandbox never reads the real one. A Cortex reads no folder of its own (`BOARD_HOME` is its `HOME`).
Nor a runner's: the same `HOME` names the service's runner's folder when the service started there, so a folder with a
runner's mark or what a released runner kept, or one that can't be told, is refused before it is read, brought or
removed (`runnerEvidence`, in `oldFolderRefusal`), and the launcher's notice of boards to bring says nothing of it.
While removal would be refused, **What's left…** says why and its button is off (`report.refusal`, read again as the
window opens). Removal also refuses while a runner's folder is anywhere inside the old one, which a bring leaves alone: every folder
it would delete is looked through, links not followed (`runnersInside`, in `oldRemovalRefusal`). A runner's folder is
one a runner marked, or one with a runner's store: a database of this version, or one of a version before Cortex with
a runner's `working_copies` or `copied_projects` rows or a board's token. Only a board the old folder's list
(`server.sqlite`) names is let off, in its folder in `boards`, and then only of a token or this version: rows only a
runner wrote say a runner's there too. When a folder can't be looked through, a database in it (or its write-ahead log)
can't be copied or read, the list can't be read, or there are too many folders, it isn't removed from here either: a
database that is there and unread is never taken for none. The old board's own runner, of its version (`runner`), goes
with the folder, but what only it has is among the warnings to look at first: its changes to tasks it held that the
board they are for hasn't had (`change_log`), and the tasks it holds (`hostedRunnerWarning`, read from a copy with its
write-ahead log). A clean one goes with no word, and so does a link there (to a folder or a database), which removing
the folder leaves, with what it points to. Removal checks all of it again, and that warning, just before it deletes.

### A first run's bring

Cortex makes its starter board, **Main**, at its first start, before anything is brought, so a plain bring adds the
old default board beside it as "Main 2" and the app keeps opening on the empty one. When the owner ticks **Bring in my
old boards** on the desktop app's first run ([desktop](desktop.md#where-the-server-runs)), the app opens Settings at
`OLD_BOARDS_FIRST_RUN_PATH` (`?from=first-run`), where the window is open already, and **Bring them in** there sends `replaceStarter: true`
(`BringOldInput`).

- The starter board makes way only while it is **untouched** (`moving.untouchedStarter`): the only board, the first,
  running, still named Main and never renamed (`starterBoardFresh`, its id, set as this version makes it in an empty data
  dir and taken away by any rename, even back to Main, so a board made before or adopted from older data stays), never
  restored (a restore, live or offline, keeps the database it replaced beside it, which the deletion would take too), with no task
  ever numbered (its `task_number` counters, which a purge leaves), nothing in its logbook and no project but General.
  A board beside it would open in the brought boards' place, so then it stays.
- Then the boards are named as if it weren't there (`listStaged`'s `beside`), so the brought boards keep their own
  names and the old default board stays Main.
- Only after the brought boards are let go is the starter deleted, with its files (`moving.replaceStarter`, through
  `dropBoard`, the same path as deleting a board): its devices move to the new first board, the one the app opens.
  It goes only while it is still untouched, every other board is one the bring made and one of those runs. That is
  looked at in the host's queue, and again once the machines have dropped their stores of it, right before it closes,
  as writes to it don't wait for the queue. Otherwise, or when a machine refuses to drop its store, it stays and a
  brought board that took its name gets a free one, which the bring's result names. A failure after it closed opens it
  again, so the board that opens still answers.
- The commit keeps the starter's id (`oldBoardsStarter`) until it is settled, so a stop between the two, or an error
  while settling it, is finished at the next start (`undoBroken`), and two boards don't keep one name. Only the bring
  that set it clears it: an import meanwhile leaves it.
- Everything else on the starter board goes with it, and the settings, automations and skills of the
  first board brought take the place of the server's (`takeShared`), so the window says it makes way before the owner clicks.
- A bring started any other way, or one that fails, leaves the starter board as it was.
- A machine that joined the starter board, this computer's runner for one, keeps its connection and its first store, which
  has no board any more. Its agents' calls go to the boards brought: Cortex chooses for each
  ([fleet.md](fleet.md#a-machine-for-several-boards)).
- The page that asked was on the starter board, so on success it reloads Settings at no board's address, which opens
  the new first board, where the line says what is left.

### Reading the folder

`readOldFolder` (`oldBoards/folder.ts`) never writes to the old folder:

- It refuses while the old server runs (`server.json` names a live process), and when a database's schema is newer than
  Cortex's. The refusal says what to do: stop the server, or update Cortex.
- It copies `server.sqlite` and each board's `data.sqlite` (with their `-wal`) into a folder of its own, opens the
  copies with the current migrations, which upgrades an older schema on the copy, and dumps each board with its history
  (`dumpMigrationExtras`, and `THIS_COMPUTERS` of the settings). Images are read from the old folder as the board is
  built. A version from before the board list had one board, `data.sqlite` in the folder.
- A board an old board move already took to a Cortex (`movedTo`) is left out (`movedAlready`), and one that can't be
  opened is named (`unreadable`). An archived board comes, archived.
- A project with no repository stored gets the one its folder's `origin` names.

### What it keeps

| What                                                               | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sail's run history and auto-pauses                                 | `MIGRATION_TABLES`, carried beside the dump as `MigrationExtras`, upgraded with it and checked by row count and foreign key on arrival. Machine ids in them are cleared, as Cortex's machines have their own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Notifications, social posts, session requests, PR reviews, imports | The same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| This computer's settings                                           | `THIS_COMPUTERS` (T3 Code token and access, terminal, social feed), from the old folder only; a board exported from a Cortex carries none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Approvals                                                          | A task approved already keeps its approval (`keepApprovals: "approved"`); the rest are approved by the owner who brought them, as the old board had no gate. A file from another Cortex keeps every task's as it was, a task waiting for the owner included (`"exactly"`). A kept approval is sealed again as the board opens (`keptApproval`), as what it was sealed against names the other server's machines; one marked as changed since keeps its mark. A Trusted machine's approval is never kept: that machine isn't one of this server's, so no trust here could take it back. A file's `from` only says where it came from: it is the owner bringing it in who approves (`approvalsFor`), and anyone else would bring in only tasks waiting for the owner |
| Held tasks                                                         | Come as the board last knew them. The machine isn't asked: each is named with the machine and since when, as what it changed since isn't brought. What the owner asked of a held task that waited for it to come back (archive, delete, move it, or its project; `held_intents`, which `088_no_held_copies.sql` drops) isn't done: it is read before the copy is upgraded and named, each request once for each task it is done to and with where a move went, the project and its epic (`heldRequests`), to do again on Cortex. The tasks go as data (`HeldTask`: number, title, machine, day), the requests as sentences. A board file carries 1,000 of these notes, of 500 characters at most: a cut one ends in "…", and the last says how many more were left out (`heldInFile`). It has them twice: as data in `heldNotes`, and all as sentences in `held`, for a Cortex from before `heldNotes`                                                                          |
| Projects of one repository                                         | Combined on arrival: the project kept is the unarchived one with the most tasks, then the oldest; the other's tasks, Sail scopes and references follow it, and its own Sail switches go: the kept project's decide, or the board's it inherits. Tasks keep their numbers, as the board has one counter                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Tasks a machine numbered (`#E7`)                                   | Get the board's next free numbers. `moved_from_json` keeps the old number with `sameBoard: true`, so `#E7` still finds the task in the API, MCP and links (`byNumberRefAny`), and the task panel says **was #E7**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Linked sessions and T3 threads | Come with the machine they named, which this server doesn't have; a T3 thread's title comes as its link's label. Once a machine of that name connects (this computer's runner for one that named none), it is asked which of them it has, and those go to it ([agent sessions](agent-sessions.md#a-link-whose-machine-is-gone)) |
| Folders                                                            | Each folder but the General project's goes to this computer's runner on Cortex. See [Folders](#folders)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Settings, custom automations and skills | One set for [every board](boards.md#what-the-boards-share). The first board in (of several, one that isn't archived) sets them when it takes the untouched starter board's place, or when that board is still untouched and nobody has set anything here (`sharedIsSet`). Any other only adds the custom automations and skills whose names are free, those automations off, on its own projects and epics too (`addShared`). Boards of one server bring the same automations: one that this bring adds is off on each of them. It keeps where it was [last on](cortex.md#automations-agents-write) there, in projects or epics that came along or were gone already; one last on for every project is switched on in Settings. Its other settings stay in its database, unread |
| Sail | Paused, for every board of the server, when it is on (or in Preview) here or for one of the boards that come (`services/sailOn.ts`; switches for every project count from the server's database here, never from rows a board still has of them), also when only an archived board came, so nothing starts before the owner has looked it over. The pause is in the write that commits the bring, before any board is let go (`shareSettings` in `boards/host.ts`), so a bring that fails leaves Sail as it was. Off on both sides, or paused already, it is left alone, and the windows don't mention it: `GET /api/board-files` says which it is here, each old board and file header (`sail`) which it is there |

The boards are built in turn, all or nothing (`bringBoards`): a board that fails takes those built before it off the
list again. Until the whole bring is done its boards are held (`held` in `boards/host.ts`): on the store's list, so
their names and ids are taken, but on no list anything else reads (`records()`), counted as no board that runs, found by
no lookup (`contextOf`, `readable`, machines), answering no request, starting no work, and refused to every change from
outside (`recordOf`: archive, delete, rename, a project moved into it). Only the bring builds them: they are listed held
(`listStaged`, archived already for a board that came archived), kept, then let go (`release`), and only then are their
folders set, so nothing is done in a board that may go again. A stop part way can't take them off, so each board is
recorded as its folder is made, before it is built or listed, and again with the name it was listed by
(`boardsBringing` in `server.sqlite`'s settings, written before the first and gone in the same write as the result,
which also keeps every folder as waiting until it is set): the next start opens those boards held and takes them off
again (`undoBroken`, then `unlist`), as does the next bring or import before it starts, and the folder or file can be
brought again. One that can't be taken off stays held, the log names it, and a bring is refused until a start takes it
off. Nothing is brought in once the boards are read-only for a [move of the server](server-moves.md#images-first), checked before anything is written, and the server doesn't
move while a bring is under way. A board of a taken name gets the next free number (`Main 2`; `Main 3` when that is taken). The boards of a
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
checkout of the repository, say) is named in the result, to choose again on Cortex. An archived board is read-only
and has no machines, so its folders wait until it runs again, and the sweep leaves them alone meanwhile. What the result
says of each folder is kept with it (`oldBoardsBrought`), so Settings shows it after a reload too. A waiting folder keeps
its own sentence (`WaitingFolder.line`): the sweep takes it out of the result once the folder is set, and puts the reason
in its place when the runner refuses it.

## Board files

Board task: #410. Owner only:

- **Download as a file**, in a board's menu in Settings › Boards, downloads that board as a `.boards` file, and
  **Download everything** on the Backups page every board (`GET /api/board-files/export?board=`), with all its
  history and images. A board that can't be read is left out of a file of every board: the response names them in
  `x-boards-left-out` and the row says so before the download. Each board's dump is spooled to a private temp file
  before the file streams, so the boards aren't all held in memory at once; one board's dump is still made whole, as a
  string, while it is written to its spool.
- **Add from a file…** by New board reads the file's header line in the browser (`readBoardFileHeader`) and says which
  boards are in it before anything is uploaded; what isn't a board file, is cut short or was written by a newer version is
  refused there. **Add** uploads it in parts of `MOVE_PART_BYTES` (`POST /api/board-files`, then
  `PUT /api/board-files/<id>/parts/<n>`, each tried up to three times), then builds its boards
  (`POST /api/board-files/<id>/import`) as a bring from the folder does, except that a Cortex's file keeps every
  approval as it was, and its projects' folders, which were on that server's machines, come with none: the result
  names each, to choose again in Projects. An upload not imported is forgotten a day after its last part arrived,
  unless an import of it has started. **Cancel** stops an upload, until its last part is there: the boards are built then,
  whether or not the page still listens (`uploadParts`). One file is imported once
  while its boards are here (`boardFilesImported`). What came and is left to do is only in the import's answer, so the
  browser keeps it (`state/addedBoards.ts`): the window is on the Boards page again after its links led away, until
  **Done**. Each import is kept under its own key and followed across tabs, so one tab's result or **Done** doesn't
  touch another's. Where the browser can't store it, the window says to copy what is needed first, and has no **Open**,
  which loads another page.

From a terminal it is `boards export` and `boards import` ([files of commands](cli.md#files)), which put the file in the same place and read it with the same code.

The file is one header line of JSON (`BoardFileHeader`: format `boards`, version, id, where it came from, the computer
and its runners, the machines and worktrees, and each board's name, pieces, counts and whether Sail is on for it; files
from before the last two were written have neither, so show their size and count as on), then each board's dump, its
history and its images, each piece with its length and SHA-256 in the header. What the header says
is in a board (`counts`, `sail`) has to be so, as it is what the owner is shown before they add it. It is written as a stream; the old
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

Cross-cutting choices are in [ADR 0045](../decisions/0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md).

## Alternatives considered

| Option                                                                 | Why not chosen                                                                                                                                                                                                    |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The old board server moves each board into Cortex under one yes (#399) | It kept the board role running only to hand its boards over, and reached only a Cortex the old server could reach ([ADR 0045](../decisions/0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)) |

## Code map

| File                                                                                                                                 | What it does                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| [packages/contracts/src/moves/moves.ts](../../packages/contracts/src/moves/moves.ts)                                                 | What a board travels as: limits, images, the history beside the dump, what its projects become           |
| [packages/contracts/src/moves/oldBoards.ts](../../packages/contracts/src/moves/oldBoards.ts)                                         | Paths, what the old folder has, what a bring made, the board file's header and limits                    |
| [apps/server/src/oldBoards/folder.ts](../../apps/server/src/oldBoards/folder.ts)                                                     | Reading the old board server's folder from copies of its databases                                       |
| [apps/server/src/oldBoards/fit.ts](../../apps/server/src/oldBoards/fit.ts)                                                           | Combining projects, renumbering, fitting projects and approvals to Cortex                                |
| [apps/server/src/oldBoards/build.ts](../../apps/server/src/oldBoards/build.ts)                                                       | Hashing the images, building a board apart                                                               |
| [apps/server/src/oldBoards/bring.ts](../../apps/server/src/oldBoards/bring.ts)                                                       | Building the boards, all or nothing; setting their folders, or keeping them to wait; a first run's bring |
| [apps/server/src/oldBoards/file.ts](../../apps/server/src/oldBoards/file.ts)                                                         | Writing and reading a board file                                                                         |
| [apps/server/src/oldBoards/service.ts](../../apps/server/src/oldBoards/service.ts)                                                   | Cortex's side: the folder, bring, remove, dismiss, export, uploads, import, the sweep                             |
| [apps/server/src/oldBoards/cli.ts](../../apps/server/src/oldBoards/cli.ts)                                                           | `<id>-server old-boards` and `old-boards export`                                                         |
| [apps/server/src/boards/host.ts](../../apps/server/src/boards/host.ts)                                                               | A board built apart until it is whole, then listed (`moving.stage`, `listStaged`); the sweep             |
| [apps/server/src/http/routes/oldBoards.ts](../../apps/server/src/http/routes/oldBoards.ts)                                           | `/api/old-boards` and `/api/board-files`, owner only                                                     |
| [apps/server/src/oldBoards/oldBoards.test.ts](../../apps/server/src/oldBoards/oldBoards.test.ts)                                     | An old folder brought in with its history, refusals, a file out and in again                             |
| [apps/web/src/components/settings/boards/OldBoards.tsx](../../apps/web/src/components/settings/boards/OldBoards.tsx) | The line and windows of boards from before Cortex; `AddFromFile.tsx` beside it adds a board file                                          |
| [apps/web/src/state/boardFiles.ts](../../apps/web/src/state/boardFiles.ts)                                                           | Their queries, the upload in parts                                                                       |
