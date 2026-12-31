# Moving the server

Board task: #398.

A [Cortex](cortex.md) holds every board, the devices and machines that reach it, and the server's own settings. Moving
the server copies all of it, as one copy, to another host: a machine that has joined it, or an empty Cortex the owner
installed somewhere else. The images go first, while everyone keeps working; then the old Cortex goes read-only, sends
the rest, the new one starts on the copy, and every machine is told the new address with the credential it already has,
so nothing joins again. The old copy stays archived for a week, with
**Move back**. People start with Cortex on their own computer (`local` sign-in) and want it on a machine that stays on
once a second one has joined. A single board doesn't move between servers any more
([Bringing boards into Cortex](board-moves.md)). The decision, and why it is made this way, is
[ADR 0043](../decisions/0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md).

## How it works

### From the owner's side

1. **Settings › Cortex › Move server**, on the Cortex that moves, signed in as its owner. When the Cortex runs on
   the owner's computer (`local` sign-in, or a runner inside it) and a joined machine could take it, the row
   says the boards stop when this computer sleeps and names the machines that could run them instead.
2. **Move…** opens the dialog. It says what moves (boards, tasks, devices, machines, images) and what is at work
   now, which doesn't stop the start ([Refusals](#refusals)), and offers two targets:
   - **A joined machine**: the machines of this server, the ones that can take it first, the rest saying why not (not
     connected, too old, not in the background service, a Cortex runs there already). The owner picks how they sign in
     there: **Passkey**, at `https://<tailnet name>` when the machine says its tailnet name; **Tailscale**, **OpenID
     Connect** and **WorkOS** are offered too, with their fields. Tailscale is never picked by itself: agents run there. `local` is never offered. The
     address field says what the machine needs first: for Tailscale sign-in, `tailscale serve --bg unix:<socket>` with
     the socket the machine names ([Tailscale](cortex.md#tailscale); not on Windows); for another sign-in at a `.ts.net`
     address, `tailscale serve --bg <port>`; otherwise an https proxy in front of the port.
   - **A Cortex you installed**: its address. **Continue on the new Cortex** opens its question, where its signed-in
     owner says yes; the browser comes back and the copy starts. It has to be empty.

   Both buttons ask again where a move stands first, and stop on a failed answer or a move under way. The server
   refuses a start too while a move waits for its owner's yes (`allowing`), unless the start names it in `replace`:
   another window can't cancel a move it never saw. One start runs at a time (a second, while the first waits for the
   new Cortex's hello, is refused), and the move it replaces ends only once the new target has answered, in the
   same write that adds the new one: a start that fails leaves the waiting move as it was. A move whose question
   has run out (`ALLOW_MS`) no longer counts as waiting. The owner's yes for a move that was replaced meanwhile finds
   it cancelled after the key exchange, and leaves it so (`allowed` checks the stage and state again before it saves).

3. From then on the move is a line at the top of [the Cortex page](fleet.md#the-cortex-page), above the map and the list
   (`MoveLine.tsx`, `moveHeadline`), and Move server is gone until it ends. The line says where the move stands, with a bar and the files and megabytes copied for each of the two parts:
   **Copying images … You can keep working**, then **Boards are read-only while the rest is copied**. Its button opens a
   window with the rest: what is in the way and **Try again** while the move is [on hold](#images-first), **Try again
   now** while the new host can't be reached, and **Cancel move** until the new host is asked to switch. After that, **Cancel move** while it **waits** takes the
   server back here, once the new host hasn't answered for five minutes after the switch and hasn't come up on the copy.
4. After the switch (**verifying**) the line offers **Check and finish…**, and the window shows the new address, each machine (took the new address, connected there or
   not, or why it didn't), the command that connects a machine that didn't follow, and, moving to passkeys, **Add a
   passkey there**, a one-time link good for 30 minutes; one that lapses unused before the owner has a passkey there is
   replaced by a new one. One that was used, or that a recovery code (`sign-in setup`) took the place of, is not, nor
   is one after the owner has a passkey there, signed in or not: holding the move key gives no new way in. The link
   shows only while it still works and the owner isn't signed in there; an owner with a passkey there signs in as usual. It lists what is still to check (a machine not connected
   there, the owner not signed in there yet), then **Finish the move** or **Roll back**.
5. Finished, the line on the old Cortex says where the server went and until when it keeps its copy. On the new host it
   says **Moved here from …**, with **Move back…** until then; after the week, for a copy left on a joined machine,
   **Delete the old copy**. The machine refuses that once a board of the copy was turned on again: one runs, or one
   the move archived lost its moved mark (a restore takes it off) or names somewhere else. What was done in it since is
   only there. A board archived before the move, which the move didn't archive, doesn't count. Once the server moved
   again from the copy, only the later move deletes it (`deleteOld` in `serverMoves/hosting.ts`).

### From a terminal

`cortex move preview`, `start`, `finish` and `rollback` ([the command line](cli.md#machines-devices-and-the-server)) go through the same `sender`. Trying again, cancelling, the
passkey link and a move that needs a sign-in secret are on the board only.

### Refusals

For every board at once (`moveRefusals` in `serverMoves/checks.ts`): anything running (agent sessions, Sail runs,
reviews, imports), here or on a machine, a project move and a bring under way. They count as the boards go read-only, not
when the owner starts the move, and put it [on hold](#images-first) then. A task merely placed on a machine (`task_holds`)
isn't in the way: the hold comes along in the board's database, and the machine follows the server. Once the boards are
read-only a server move runs alone: none of the others starts. This Cortex doesn't update from the start of a move. A
target is refused when it isn't empty (an installed Cortex with tasks,
projects beyond General, or machines), can't be reached, speaks another protocol, or is older than this server's
schemas; a machine is refused outside the background service or with a Cortex already running on its data.

### Images first

Pasted images are most of a server's files, and they don't change once pasted. So they go in a part of their own, before
anything is locked (`sendImages` in `sender.ts`):

- **It is only a head start.** The old Cortex lists the images as they are now, by SHA-256 (`listImages`), asks which
  the new host lacks (`POST /server-moves/<id>/images`) and sends those. The copy's own list is made after the lock, as
  before, and the new host answers it with what is still missing. An image added or changed meanwhile is sent then; one
  deleted isn't in that list, and the new host drops it (`keepOnly`).
- **The new host keeps parts by their file's hash**, so parts may come in any order and twice, and a file is the same one
  wherever a later list has it. An image counts as arrived only once all of it is there and has that hash.
- **Nothing is locked meanwhile.** Tasks, boards, devices and GitHub backups go on. `underWay()` holds from the start,
  `leaving()` and `devicesRefusal` only from the lock (`isLocked` in `journal.ts`).
- **The lock is one step** (`archiveAll`, through `leaveAll` in `boards/host.ts`): every board is checked and archived in
  one transaction, or none is.
- **Work still running puts the move on hold** (`on-hold`): the boards stay open, the images stay on the new host, and
  the page says what is at work, with **Try again** and **Cancel move**. Try again sends the images that are new since
  and tries the lock again. It never goes on by itself, as the boards would go read-only at a moment nobody chose. Each
  minute the old Cortex tells the new one it still waits (`POST /server-moves/<id>/wait`); after a day
  (`SERVER_MOVE_HOLD_MS`), or when the new host let go of it, the move fails and nothing changed here.
- **A new host too old for this** doesn't say `imagesFirst` in its hello. It gets every file after the lock, and work under
  way refuses the start or, if it began since, ends the move.

**Several files go at once** in both parts (`atOnce.ts`): 8, with at most 1 MB on their way while people work (a larger
image goes alone, in parts of 4 MB), and 16 MB once the boards are read-only. The calls to a joined machine go over the
same connection and wait behind it: 1 MB takes about 3 seconds at 3 Mbit/s. Each part has three tries. **Cancel move**
turns the boards back on at once, without waiting for what is on its way; the new host drops the copy after that. How far it is, is kept in memory
only: after a restart the new host says again what it lacks.

### How long it takes

Measured with `speed.test.ts` (`MEASURE_MOVE=1 pnpm --filter @repo/server test src/serverMoves/speed.test.ts`): two
Cortexes on one computer, 2,343 images (257 MB), 50 MB of databases, and 130 ms added to each request, about the way to
another continent and back.

|                                | One file at a time, all after the lock | Images first, 8 at once |
| ------------------------------ | -------------------------------------- | ----------------------- |
| The whole move                 | 330.7 s                                | 57.2 s                  |
| Of it, the boards are read-only | 330.2 s                                | 7.0 s                   |

It leaves out how fast the line is: 50 MB of databases take at least 40 s more at 10 Mbit/s, and those are read-only
time. Small files aren't bundled into one request, as the read-only time no longer depends on them.

### The steps

The old Cortex drives the move (`serverMoves/sender.ts`), one step at a time, saved in `server_moves` so a restart
carries on:

| Stage         | What happens                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `allowing`    | An installed Cortex: waiting for its owner's yes, ten minutes                                                                  |
| `starting`    | A machine: its runner starts a Cortex on the service's Cortex data dir with the chosen sign-in, holding the move key's hash    |
| `checking`    | Both sides say hello                                                                                                           |
| `images`      | The images go ahead, with every board open ([Images first](#images-first))                                                     |
| `on-hold`     | Something is at work here, so the boards stay open: the owner tries again, or cancels                                          |
| `archiving`   | Every board here is archived as moving, at once, after the refusals are checked                                                |
| `copying`     | The copy (`snapshot.ts`): each database by `VACUUM INTO`, `instance-id` files and images, each with its SHA-256, in 4 MB parts; only what the new host lacks is sent |
| `building`    | The new host puts the files together apart, checks every hash, opens and counts every database, seals the secrets again        |
| `switching`   | The new host leaves a switch marker and starts again; at start it moves its own data aside and the copy in                     |
| `confirming`  | The old one waits (five minutes at most) for the new one to answer as the moved server, then confirms with a return key        |
| `verifying`   | Machines re-pointed; the owner checks and finishes or rolls back                                                               |
| `done`        | The old copy stays archived until `keptUntil`, a week on                                                                       |
| `rolled-back` | The new host sent the machines back and went read-only; the old one turned its boards on again                                 |
| `failed`      | Before the switch: the old boards are on, again or still, and nothing was re-pointed                                           |
| `waiting`     | The new host can't be reached: asked again, less often each time                                                               |

A move that ends before the switch, failed or cancelled, records how it ends (`ending` in `journal.ts`) before the first
board runs again, then tells the new host (`abort` in `sender.ts`). A restart in between, on hold too, carries on ending
it: the boards may have changed since, so the copy made of them is never sent.

The new host (`serverMoves/receiver.ts`) keeps its own row: `allowed`, `built`, `switching`, `arrived` (running on the
copy, read-only until confirmed), `on`, `rolled-back`, `cancelled`. A move copies while the old Cortex keeps sending: the
owner's allow gives it an hour, each list, part, secrets or word that it still waits moves the deadline to half an hour on,
and a built copy waits two hours for the switch, as the owner may still be putting its address in front of it. A move
that runs out of time is cancelled there, and its copy deleted (`copyUntil`, `keepCopying` in `receiver.ts`).

### A joined machine as the target

The machine's runner hosts the new Cortex for the length of the copy (`serverMoves/hosting.ts`), the only time a runner
does. It answers `GET /fleet/server-move` (in the service, its platform, tailnet name, port, what its Cortex data dir
holds), starts the Cortex on `POST`, and passes the move API through `/fleet/server-move/relay/*`: the old Cortex reaches
it over the runner's connection, with the move key in `x-server-move-key` as the connection owns `authorization`. The
chosen sign-in is kept in `cortex-sign-in.json` in the runner's data dir (private), which the service's Cortex reads at
every start. When the runner starts again before the switch, an update say, the old Cortex has it start the new Cortex
again (`reach` in `sender.ts`), which goes on with what came so far. The request then has no provider's secrets, which the
old Cortex no longer has: the runner takes them from that file. At the switch the runner closes that Cortex and the service
runs its own Cortex on the copy, with the runner inside it.

A move that ends before the switch stops that Cortex: the old one asks for it (`DELETE`), and when it can't reach the
machine, the new Cortex says so itself once the move is cancelled there or ran out of time (`ended` in `ServerMoveHooks`).
The same server's next move to that machine doesn't wait for that: it takes the place of the one before.

That Cortex ends with the runner, so the runner keeps what it needs to clear up without it in `hosted-server-move.json`
(private) in its data dir (`hostedMove.ts`): the move, and the sign-in from before it. As it starts, and once a minute,
it reads how the move stands in the Cortex data, and once the move was cancelled or its time (`copyUntil`) ran out it
deletes what came and puts that sign-in back. From the commit on it touches nothing there. So a machine that was off when
the owner cancelled keeps neither the images nor a provider's secrets.

### Re-pointing

- **Machines**: `POST /fleet/server-moved {url}` over each connection. The runner checks the new address takes its
  credential as the same server (`GET /fleet/connect`, the product id, the board's instance id) before it writes the
  address into `connection.json`. While the server is leaving, its machines stay connected through its archived boards,
  so they can be told. A machine that was off is told when it comes back, within the week.
- **The desktop app**: when the Cortex it runs on this computer moves away, that Cortex stops (`stopHere`), tells the app
  the new address (or, run by the service, leaves it in `server-moved.json` for the app), and the service keeps only
  the runner. The app checks the address and switches to it as **Somewhere
  else** ([Desktop](desktop.md#where-the-server-runs)). An app that shows a Cortex on another computer isn't told: the banner
  over its boards offers **Switch this app to it** in place of its **Open the board there**
  ([Desktop](desktop.md#switching-from-a-page)). In a browser they link to the new address.
- **Connected apps** ([Connecting an app](cortex.md#connecting-an-app)): the new host's inbox says to connect them again
  at its `/mcp`, as their grants belong to the address.

### Roll back and Move back

**Roll back**, while verifying, asks the new host to send its machines back and go read-only, then turns the old boards
on. What changed on the new host in between is lost, and what came with the copy no longer opens it there. **Move back**, on the new host within the week, is another server
move the other way, allowed by the return key the old one gave at the confirm: to an installed Cortex's address
(`POST /server-moves/back`), or, when the old Cortex stopped on its computer, to that computer's runner, which starts it
again on the old copy (`backFrom`).

## Decisions

- **The section is the server's, beside Boards.** Every board is archived while the server moves, and the section's
  Finish and Roll back have to work there.
- **A new host refuses a roll back only before it changes anything.** It checks every board at once and either archives
  them all, recording `rolling-back` in the same transaction, or changes nothing and answers CONFLICT (work under way
  there, say), and the move goes back to verifying with the server as it was (`leaveAll` in `boards/host.ts`). Work that
  starts after the check finds its board archived. From `rolling-back` on it never refuses: it sends the machines back
  (over connections it keeps open while rolling back, `sendingBack`), shuts what came with the copy out (`shutOut`) and
  saves `rolled-back`, and a failure is answered as one (500), so the old host asks again rather than offer Finish; a
  restart or the sweep finishes it too (`finishRollback`). While it is `rolling-back` no board there is turned on, one
  archived before the move too, nor made or brought in (`refuseWhileRollingBack` in `boards/host.ts`, inside the board's
  turn): it would run there while the old host runs it again. Once rolled back the owner may turn one on there, knowing
  so, and a setup link made there counts only then.
- **A rolled-back host keeps taking machines for a week, to send them back.** A machine that followed the server there
  but was off, or still reconnecting, when the owner rolled back would otherwise stay on an archived host. Its
  connections stay open as while it moves (`sendingBack` in `receiver.ts`); it tries every 2 seconds for a minute after
  the rollback, then at each minute's sweep.
- **The old host takes its machines for the move's week after Finish too.** A machine that was off during the move
  connects to the archived boards when it comes back, and the minute's sweep sends it to the new address
  (`sendingOn` in `sender.ts`), matched by its id.
- **Once the confirm is sent, the old host never turns its boards back on by itself.** The new one may be running them
  already, with the answer lost on the way. It waits for it, and a confirm sent again keeps the newest return key. A
  refused confirm is tried again the same way. The new host never refuses once it has saved that it runs: its notice
  goes to a board that runs, as the first may be archived, and one that can't be written is only logged.
- **The owner can take the server back from a new host that went quiet.** Otherwise a host that never comes back after
  the switch leaves every board archived, with nothing to roll back to. **Cancel move** does it (`takeBack` in
  `sender.ts`), only five minutes after the switch, and only while the new host doesn't answer as the moved server; if it
  does, the move goes on instead. It first waits for an attempt already under way, which may be confirming the new host,
  and no attempt starts while it decides. If the new host comes up on its copy later, the owner stops it there: the failed move
  says so.
- **A roll back the new host never answers can be ended here.** It retries while the new host doesn't answer, and
  **Stop and run here** (the same `cancel`, `takeBack` in `sender.ts`) turns the boards on here and ends the move as
  failed, saying to stop the new host. Only while the new host doesn't answer: if it does, the roll back goes on. A new
  host that answers 401 or 404 knows neither the move nor its credential (rebuilt empty, say), which counts as not
  answering here.
- **A Cortex with a bucket switches by stopping.** Litestream runs above the server and watches the files the copy
  replaces, so the new host exits with the restart code instead of starting again in-process. The host starts the
  container again, and the image's entrypoint puts the copy in before Litestream opens anything. Litestream's state of
  the data in use goes aside with it, so the copy is backed up afresh.
- **Move back to a joined machine keeps that machine's sign-in.** The Cortex goes back onto its own data as it signed in
  there (`cortex-sign-in.json` in the runner's data dir); only without that file, a computer's own Cortex, is it `local`.
  A machine that keeps a copy a server left is offered to no other move.
- **The old host refuses changes to devices and passkeys from the lock on.** Its `server.sqlite` was copied as it was:
  a change there wouldn't reach the new host, and a credential revoked there would still work where the server runs. So
  while `leaving()` holds (the move from the lock on, its week after Finish, a rollback's week) the device and passkey routes answer a
  CONFLICT saying where to make the change (`devicesRefusal` in `serverMoves/index.ts`); reading them still works. Join
  codes need an open board, which the archived boards aren't. While the owner rolls back, a revoke goes through: the
  server is coming back here, and a lost laptop has to be shut out of it. The move keeps that (`revokedHere`, set only
  once a revoke was made, `ServerMoves.revoked`): a new host that refuses the roll back then doesn't send the move back
  to going on there, which would keep the credential working where the server runs; the roll back tries again until the
  new host lets it, or the owner ends it once it doesn't answer. Nothing sends a revoke on: see the next point.
- **A roll back shuts what came with the copy out of it.** The new host keeps the copy for the week, archived. As it
  makes the copy its own it notes the people's credentials that came in it (`copied`: every device but the machines',
  and the passkeys; `prepareStaged`), and its roll back revokes them all, with every passkey setup code, straight from
  the tables (`shutOut` in `receiver.ts`, after the move's state is checked, so a cancelled or stale key changes
  nothing). Only what was made on the new host still opens it there; the owner signs in there again to read the copy.
  With passkey sign-in that is a setup link from its sign-in command there: a rolled-back host refuses changes to its
  devices and passkeys, but a passkey added with a setup link made since (`devicesRefusal("setup")`), checked when the
  page asks and used up when the passkey is added; the links that came with the copy went at the roll back. So a credential revoked where the server runs again
  opens no copy a roll back left, after one roll back or several, and the move's key goes when the move ends, as
  nothing has to be sent after it. The machines' own credentials stay, as they open no board, and a machine that turns
  up in the week is sent back with them.
- **Moving back to a machine's own Cortex, its runner stays until Finish.** That Cortex answers at no https address of
  its own, so verify and Roll back reach it only through its runner, which the move re-points only at Finish
  (`viaRunner` in `senderCalls.ts`). The machine finds the copy it keeps by the return key, not the move's id, which differs
  when the server had gone to a Cortex at an address.
- **The copy keeps no passkey of another host name.** A passkey belongs to its host name (the RP ID), so the old
  host's can't sign in at a new one. Left in the copy, they would count as keys: the sign-in page would show no setup
  instructions, and the owner could remove the one passkey that works there. `prepareStaged` drops them when the host
  name changes, and keeps them at the same host, on another port alike.
- **A move's secrets stay out of the server's database.** A provider's secret for a machine's Cortex is kept in memory
  until that Cortex has started (a server that starts again before then asks for the move again), and a move that is
  over drops its key and the browser's secrets from its row. The database is backed up to the bucket. The copy sent
  has every move's key and secrets taken out (`withoutMoveSecrets` in `snapshot.ts`), and is deleted once the move ends:
  at Finish, at a roll back, and as the server starts again after a stop that left one; one that can't be removed is
  logged and tried again at each minute's sweep, which also takes the copy of a move that failed (`dropCopy` in
  `sender.ts`), so it never stops the server starting. A new host answers a roll back asked again with no more than its
  state.
- **The runner's relay passes the move API only**: the hello and a move's own calls, each with its key. It goes past
  the Cortex's guard, so anything else would open that Cortex to whoever reaches the runner's machine API.
- **The wizard checks the sign-in form**, but the new host decides: the address has to be https, and every way but
  passkeys needs the owner's email.

Cross-cutting choices are in
[ADR 0043](../decisions/0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md).

## Alternatives considered

See [ADR 0043](../decisions/0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md#alternatives-considered).

## Code map

| File                                                                                                                                         | What it does                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [packages/contracts/src/moves/serverMoves.ts](../../packages/contracts/src/moves/serverMoves.ts)                                                         | Paths, limits, the manifest, the sign-in, the move as the section shows it       |
| [apps/server/src/serverMoves/sender.ts](../../apps/server/src/serverMoves/sender.ts)                                                         | The old Cortex: preview, start, each step, retry, cancel, finish, roll back      |
| [apps/server/src/serverMoves/senderCalls.ts](../../apps/server/src/serverMoves/senderCalls.ts) | The old Cortex's calls to the new host, direct or through the machine's runner |
| [apps/server/src/serverMoves/atOnce.ts](../../apps/server/src/serverMoves/atOnce.ts) | Sending several parts at once, within a limit on what is on its way |
| [apps/server/src/serverMoves/journal.ts](../../apps/server/src/serverMoves/journal.ts) | What each side keeps in its `server_moves` row as the move goes |
| [apps/server/src/serverMoves/receiver.ts](../../apps/server/src/serverMoves/receiver.ts)                                                     | The new Cortex: the key, the files, build, switch, confirm, roll back            |
| [apps/server/src/serverMoves/snapshot.ts](../../apps/server/src/serverMoves/snapshot.ts)                                                     | The copy: files, hashes, parts                                                   |
| [apps/server/src/serverMoves/hosting.ts](../../apps/server/src/serverMoves/hosting.ts)                                                       | A joined machine's runner: hosting the new Cortex, the relay, following the move |
| [apps/server/src/serverMoves/hostedMove.ts](../../apps/server/src/serverMoves/hostedMove.ts) | What the runner keeps of the move it hosts, to clear up after a stop |
| [apps/server/src/serverMoves/signInFile.ts](../../apps/server/src/serverMoves/signInFile.ts)                                                 | The sign-in a moved Cortex starts with on a machine                              |
| [apps/server/src/http/routes/serverMoves.ts](../../apps/server/src/http/routes/serverMoves.ts)                                               | `/api/server-moves`, `/auth/server-move` and the keyed `/server-moves` API       |
| [apps/server/src/http/routes/serverMoveHosting.ts](../../apps/server/src/http/routes/serverMoveHosting.ts)                                   | The runner's `/fleet/server-move*` and `/fleet/server-moved`                     |
| [apps/server/src/db/repos/serverMoves.ts](../../apps/server/src/db/repos/serverMoves.ts)                                                     | The `server_moves` table in `server.sqlite`                                      |
| [apps/web/src/components/settings/serverMove/MoveServerSection.tsx](../../apps/web/src/components/settings/serverMove/MoveServerSection.tsx) | The Move server row and the dialog that starts a move |
| [apps/web/src/components/settings/serverMove/MoveLine.tsx](../../apps/web/src/components/settings/serverMove/MoveLine.tsx) | The line above the map and list, its window with every stage, Move back |
| [apps/server/src/serverMoves/serverMoves.test.ts](../../apps/server/src/serverMoves/serverMoves.test.ts)                                     | Real Cortexes and a runner on free ports: both targets, rollback, Move back      |
| [apps/server/src/serverMoves/imagesFirst.test.ts](../../apps/server/src/serverMoves/imagesFirst.test.ts) | The images ahead, on hold, cancels, restarts on either side, an older new host |
| [apps/server/src/serverMoves/speed.test.ts](../../apps/server/src/serverMoves/speed.test.ts) | Measures how long a move takes; runs only when asked to |
