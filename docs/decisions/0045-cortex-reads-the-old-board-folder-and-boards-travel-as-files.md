# 0045 Cortex brings old boards in by reading their folder, and boards go between servers as files

Status: Accepted. Amended by [0050](0050-the-boards-of-a-server-share-one-set-of-settings.md): boards share their settings,
so one brought in sets them only when it is the first, and Sail pauses for every board.

Supersedes the amendment "Migrating every board into Cortex (#399)" of
[0037](0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md#amendment-migrating-every-board-into-cortex-399),
and with it the migration named under #399 in
[0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md). Keeps what that amendment kept: a board
arrives with all its history, projects of one repository are combined, and machines' numbers become the board's.

## Context

0041 made Cortex the only server. A computer that ran the old board server has to bring its boards over once, and #399
did that as a move: the old server, still running, drove one move per board into Cortex under one yes, archived each
board as it left, asked Cortex for join codes and told its machines to join.

That kept the board role running, and its server, its routes and its screen, in every version from then on, only so it
could hand its boards over. The steps between two running servers (the yes, keys, resume after a restart, a board that
fails half way, machines told over a connection that is closing) made it the largest and most fragile part of the
move code. And it only reached a Cortex the old server could reach: a Cortex in the cloud behind its own sign-in needed
the browser to carry the yes, and one with no address the computer reaches couldn't be used at all.

Two things made a simpler way possible. A Cortex on the same computer can read the old data folder itself: nothing of
the board role needs to run. And the dump the move sends (a board's database dump, its history beside it, its images)
already says everything about a board, so it can go in a file as well as over a connection.

The outline was decided on #410.

## Decision

### Reading the old folder

- **Cortex reads the old board server's folder** (`BOARD_HOME`, else `~/.<id>`) on the computer it runs on, from its
  Settings › Integrations › Boards. Nothing of the board role runs. The databases are copied into a folder of Cortex's
  and opened there with the current migrations, so an older schema is upgraded on the copy; the old folder is never
  written to. A folder whose server is running (a live `server.json`) or whose schema is newer than Cortex's is
  refused, with what to do.
- **Every board that opens comes at once, all or nothing**: a board that fails takes the ones built before it off the
  list again. A board a move already took to a Cortex is left out, and an archived board comes archived. The boards are
  built as #399 built them: with Sail's run history and the other history tables, approvals given kept (the old board
  had no gate, so the rest are approved as they arrive), projects of one repository combined, machines' numbers made
  the board's, and Sail paused.
- **Held tasks come as the board last knew them.** The machine isn't asked: what it changed since is named in the
  result, and stays on the machine.
- **Machines aren't contacted.** Each is listed with the command that joins it to Cortex again. Sail's worktrees with
  work not committed, and the runner's clones and worktrees with commits no remote has, are listed too, and stay
  where they are.
- **The old folder stays until the owner removes it**, by typing its path, once its boards are here. Removing it first
  shows what only the folder still has (a board that couldn't be read, one deleted on Cortex since, changes made on the
  old board after the bring, a worktree or clone with work not committed or not pushed), and is refused for one it
  didn't show. Its boards are brought once: again only after those on Cortex are deleted.

### Board files

- **A board file is one JSON header line, then each board's dump and images**, each piece with its length and SHA-256
  in the header (`BoardFileHeader`). Cortex exports one board, or every board, as a download; the owner imports one in
  the same section. It is uploaded in parts, so a file of gigabytes survives a dropped connection, and built as a
  brought folder is, except that every task keeps its approval as it was: a file from a Cortex may hold tasks waiting
  for the owner, and importing it doesn't approve them. Its projects' folders were on that server's machines, so they
  come with none, and the result names each to choose again. One file is imported once while its boards are here.
- **The old folder can be written to a file** by the desktop app's first run or `<id>-server old-boards export`, for a
  Cortex in the cloud or on another computer. That file also names the computer's runners, so the folders are set on
  this computer once it is one of Cortex's machines.
- **A folder waits for its runner.** A project's folder is set on the computer's runner when that runner is one of
  Cortex's machines and connected; until then it waits, and Cortex's sweep sets it once it is. A folder the runner
  refuses is named in the result.

### What goes

The live migration: the old server's migration screen and `<id>-server migrate`, its routes, the join codes Cortex
made for a migration's machines and the call that told a machine to join. Moving one board between a computer and
Cortex (0037) went with the board role in #401: a board comes in from its old folder or a board file, and a whole Cortex
moves by [0043](0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md).

## Consequences

- Bringing old boards in needs no running old server, no yes on the other side and no address between the two:
  a Cortex on this computer reads the folder, any other imports a file.
- The same files move boards between any two Cortexes, or back them up whole with their history.
- A board file holds every board's history and, from the old folder, this computer's T3 Code token: it is the
  owner's alone, and both its routes are owner-only.
- Machines join Cortex by hand, with a code from Add machine. A migration could point them; a folder that is only read
  can't, and a file has no connection to them.
- The board role's move code, a migration's included, went with the board role (#401).
