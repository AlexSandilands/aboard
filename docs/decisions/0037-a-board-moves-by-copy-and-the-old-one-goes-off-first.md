# 0037 A board moves between a computer and Cortex as a new board, and the old one goes off before the new one comes on

Status: Accepted. Amended by [0043](0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md): a whole
Cortex moves to another one by one copy, with its devices and machines, and the old copy stays a week. Amended below
for migrating every board of an old board server into Cortex (#399); that amendment is superseded by
[0045](0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md): Cortex reads the old folder, or a board
file, instead. Retired in part with the board role in #401: what a move is, who allows it (`/auth/move` and the move key),
the order of a move each way, what happens when an answer is lost, what fits the other server, and the #399 amendment are
gone; old boards come in by 0045. What still holds, in moving a whole Cortex ([0043](0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md)) and in 0045: an archived
board is read-only and says where it went, the last one that runs included; a board is built apart and comes on the
list in one step; a copy goes in parts of at most 4 MB, each image checked by its SHA-256; and tasks brought from an
old board count as approved (`how: "moved"`).

Amends [0025](0025-cortex-cloud-server.md) (a cloud server restores only its own backups),
[0030](0030-the-owner-approves-what-others-add.md) (a task brought from another board keeps no approval) and
[0033](0033-a-server-holds-several-boards.md) (the last board that runs can't be archived).

## Context

A board lives on one server: a computer, or a [Cortex](0025-cortex-cloud-server.md) in the cloud. People start on a
computer and want their board in the cloud, where the assistant they talk to and their other machines reach it; or they
try Cortex and want the board back. A backup can't do it: Cortex refuses a computer's backup, whose projects have folders,
and a restore replaces a board rather than making one. Nothing turned the old copy off, so two boards with the same tasks
would both start agents and both take edits, and drift apart without anybody seeing.

Cortex can't reach a computer at home. A move needs the owner's yes, as a whole board's tasks start agents on the
owner's machines, and the yes has to be for that move only: whatever holds it can write a whole board into the owner's
Cortex.

## Decision

### What a move is

- **A move copies a board to a new board on the other server**, in either direction, and then turns the old one off. It
  never writes into a board that is there, or merges two.
- **The computer starts it and makes every call**, from a page of its own board (Settings › Integrations › Boards ›
  **Move board**), whichever way the board goes. Cortex answers.
- **The old copy is always turned off.** It stays as an archived, read-only board that says where it went, or is deleted
  when the owner switched **Delete the old board** on. It is deleted only after the new one is checked.
- **The owner can turn an archived copy back on**, after a warning that the two boards will no longer match. Sail is
  paused on it then.

### Who allows it

- **The owner allows each move in a browser**, the way the desktop app signs in
  ([0036](0036-the-desktop-app-signs-in-through-the-browser.md)): the computer's server makes a secret and opens Cortex's
  `/auth/move` with its hash, the server's port, a state, the computer's name, the board and the direction. Cortex asks
  its signed-in owner, and only a browser device may answer. The question names the computer, the board, the direction
  and whether the old copy is deleted. Moving from Cortex, the owner picks the Cortex board there.
- **A yes makes a code good once, for a minute**, sent to `http://127.0.0.1:<port>/` alone. The computer trades it with the
  secret for a **move key**: a credential for this one move, not a device. It opens only `/moves/<its move>/` and nothing
  of any board, and no other credential opens those paths: an agent's, a runner's, a connector's or a browser's.
- **The key copies for an hour**, then only finishes or cancels that move, for a week. Cortex keeps its hash, so a
  restart doesn't end a move.

### In what order

1. **Checks, on the side the board leaves.** A move is refused while anything runs for the board: a queued or running
   Sail run, an agent session or T3 Code thread at work, a run on a machine. The refusal names each task and where it
   runs. A task a machine holds is refused too, naming the machine: the owner takes it back first. Moving to Cortex,
   two projects of one repository are refused, archived ones included, and the refusal says how to combine them. A
   server too old for the other's board is refused, saying which one to update.
2. **The last backup.** Leaving a computer whose board is backed up to git, the backup runs once more; if it fails, the
   move stops there. The board is then archived, and an archived board isn't backed up.
3. **The old board goes off first.** It is archived, marked as moving, before anything is copied: read-only, with no
   timers, and nothing new starts on it. The check for work runs again as it is archived.
4. **The copy goes in parts** that are each sent again on a failure: the dump in pieces of at most 4 MB, then each image by
   itself with its SHA-256. Nothing of it is a board yet.
5. **The new board is built apart**, in a folder of its own that the list doesn't name, through the dump's schema
   version like any restore. Its row counts and references are checked, and every image against its hash.
6. **Then it comes on in one step**: put on the list and opened.

Moving to Cortex, the computer archives its board (3), sends it (4), Cortex builds it (5), and the computer's `commit`
puts it on Cortex's list (6). Moving from Cortex, the computer's `export` archives the Cortex board (3), the computer
fetches and builds it (4, 5), `commit` tells Cortex the move is done, and only then does the computer list its new board
(6). Either way the board that is leaving is off before the one arriving is on, so at no moment are both in charge.

### When an answer is lost

- **Both servers keep the move** in `server.sqlite`, with where it stands.
- **`commit` can be sent again**, and answers as the first did. Once Cortex has a move as committed, it refuses to cancel
  it; once cancelled, it refuses to commit it.
- **A move not committed within the hour is cancelled by Cortex**: the board it was building is removed, or the board it
  had archived to send is turned back on.
- **The computer asks Cortex where the move stands** whenever it tries again, and when it starts. It turns its own
  archived board back on only once Cortex says the move was cancelled; it lists the board it fetched only once Cortex says
  the move was committed. While Cortex can't be reached the computer waits, and says so on the move screen. The owner can
  still turn the old board back on by hand, with the warning.

### What fits the other server

- **Moving to Cortex**, a project keeps its repository and loses its folder. One without a repository address reads its
  folder's `origin` first; one with none at all is kept, and listed on the move screen, as agents can name it only by id.
- **Moving to a computer**, a project gets the folder a board on that computer has for the same repository, or none, to be
  chosen later.
- **On Cortex, moved tasks count as approved** (`how: "moved"`, by the owner's device that said yes), as the owner moved
  them. A task known to have come from an email still waits. Only a move does this; a restore by anyone still clears
  approvals.
- **The new board starts with Sail paused**, its backup off, and none of the other server's devices, machines, holds,
  Sail runs, notifications or settings that are about that server.

### The last board

- **A board that moves away may be the last one that runs on its server.** The server then runs with no active board,
  showing the moved one read-only with where it went, and the move screen offers **New board**. Deleting the old copy
  of the last board makes an empty board first, as a server needs one.

## Consequences

- An archived board's refusal names where it moved, so an agent that still writes to it learns where to go instead.
- The move key is the one credential on a cloud server that isn't a device. It can't be revoked under Devices; it ends
  with its move, which it can't outlast by more than a week.
- Two moves of one board can't run at once: the board is archived for the first.
- Tasks keep their ids and numbers, so a link to `?task=<uuid>` on the new server finds them.
- Moving back the other way is another move, which makes a third board.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Keep both copies running and sync them | They would have to merge, which boards can't (see backup.md, "one repo, a folder per machine") |
| Restore into a board that is there | Loses what that board had; a move should only ever add |
| The desktop app's session cookie for the copy | It is the owner's whole browser; a move needs a credential that can do one thing |
| Cortex pulls from the computer | Cortex can't reach a computer at home |
| Archive the old board only after the new one is on | The two are both in charge between the steps, and for good if the answer is lost |
| Take held tasks back as part of the move | Taking one back waits on its machine; refusing names it, and the owner takes it back as they do now |

## Amendment: migrating every board into Cortex (#399)

Superseded by [0045](0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md) (#410): Cortex reads the old
board server's folder, or a board file, and nothing of the old server runs. What a board keeps is as below; the
machines are no longer pointed, and the migration screen is gone.

When Cortex became the only server ([0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)), a computer
running the old board server has to bring its boards over once, keeping all their history. That is a **migration**: a
kind of move, with the rules above, except:

- **One yes moves every board that runs on the server**, one move each, run in turn. Cortex's trade makes a move and a
  key per board. A board that fails or is cancelled stops the rest, which run here again; the boards that moved stay.
- **It keeps what a move leaves behind on purpose**, as the owner and the place are the same: Sail's run history,
  notifications and the other history tables, this computer's settings that mean the same on a Cortex it runs tasks
  for, and approvals as they were.
- **It takes held tasks back** instead of refusing them, and **combines projects of one repository** instead of
  refusing them, in the dump before the board is built.
- **Tasks a machine numbered get board numbers**, the old one kept in `moved_from_json` so it still finds them.
- **It points the old server's machines at Cortex** with a join code from Cortex, sent over their connection; its keys
  stay until then, so the archived boards keep their machines connected while it does.
- **The old boards stay archived until the owner removes them** from the migration screen; there is no Delete the old
  board switch.

Projects are combined in the dump rather than by a project move after arrival
([0040](0040-a-project-moves-between-boards-whole-by-a-journal.md)), as both arrive on one board.
