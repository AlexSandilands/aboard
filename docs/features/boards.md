# Boards

Board tasks: #E2, and #22 for the shared settings. Why it is built this way:
[ADR 0033](../decisions/0033-a-server-holds-several-boards.md) and
[ADR 0050](../decisions/0050-the-boards-of-a-server-share-one-set-of-settings.md).

Cortex, on a computer or in the cloud, holds as many boards as its owner makes. Each has its own projects, tasks and
numbers, notifications and images. The settings, Sail, the skills, the machines, sign-in, devices and the time zone are the
server's: one for all of its boards. With one board nothing shows that there could be more, apart from the **Boards** page
in Settings.

## How it works

### Files

| Where                                   | What                                                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<data dir>/server.sqlite`              | The list of boards, devices, machines (ADR 0038), [what the boards share](#what-the-boards-share) and the journal of [project moves](project-moves.md) |
| `<data dir>/data.sqlite`, and beside it | The first board: the one the server had before it could hold several                                                                             |
| `<data dir>/boards/<id>/`               | Every other board, with the same files                                                                                                           |

All of them are [backed up to GitHub](backup.md#the-backup-to-github) in one go, each in a folder of its own, and each has a
copy in a cloud server's [bucket](cortex.md#several-boards).

`server.sqlite` has migrations of its own, numbered by `PRAGMA user_version` (`db/serverDatabase.ts`). A newer version's
file stops the start, and so does a list that can't be read: starting without it would lose boards.

The first board's database keeps a copy of the devices and the settings of `SERVER_SETTINGS`, for a version from before this
(`boards/mirror.ts`). The copy also notes what it held, so the next start can tell what an older version changed.

A project moves from one board to another whole, with its tasks, and the board it leaves keeps a pointer per task
([Moving a project](project-moves.md), ADR 0040). Tasks can move without their project too, into one the other board has
([Moving single tasks](project-moves.md#moving-single-tasks), ADR 0059). These moves are the one thing that writes to two boards.

### What the boards share

One set of settings, for every board: the keys `SETTING_OWNERS` (`services/settingOwners.ts`) gives to `shared`, Sail's
switches for every project, the custom automations and the skills. They are in `server.sqlite` alone (`settings`,
`sail_settings`, `sail_custom`, `skills`), and no board keeps a copy. What names a board's own projects or tasks is the
board's: saved views, label colours, a project's and an epic's Sail switches.

- **Reading and writing.** Services use their board's repos as for a task. `withShared` (`services/sharedRepos.ts`), which
  `createContext` puts around the repos of a board with a server, sends each call to the database that has the row. A
  runner, and a test of one board, has one database, which holds all of it.
- **One transaction.** The first shared write in a `core.write` opens the server's beside the board's. It is
  committed right after the board's, and both are rolled back when anything throws.
- **The other boards follow.** What was written is noted (`SharedChange`), and after the commit the host has every other
  open board follow it (`tellOthers` in `boards/host.ts`, `services.shared.follow`): the board publishes
  [`settings.changed`](live-sync.md) and the other events its pages listen for, starts what was switched on from now, and
  drops what it kept of an automation or a skill that is gone. An archived board only publishes the same events
  (`core.announce`), and writes nothing.
- **A board that didn't run then** catches up when it starts (`catchUp`): the server counts each time something was switched
  on (`sailSwitches`), a board notes the count it followed (`sailFollowed`), and one that is behind starts its schedules
  afresh. Until it has caught up it notes nothing: the boards start one after another, and one tells the next of its own.
- **An archived board's** Settings page is read-only, the shared settings on it too. They are changed on any other board.

**The first start with shared settings** takes the first board's, archived or not, for all of them, once (`cutOver` in
`boards/takeShared.ts`, noted as `settingsShared`). The rows the boards have of their own stay in their databases, and
nothing reads them. A board [brought in](board-moves.md#what-it-keeps) replaces the shared settings when it takes the
untouched starter board's place, or when that board is still untouched and nobody has set anything here (`sharedIsSet`),
and otherwise only adds automations and skills.

### The boards of a running server

`boards/host.ts` (`openBoards`) is the only code that opens, starts and stops boards. A board is a context
(`createContext`), an app (`createApp`) and its own work (`boards/runtime.ts`). It knows of the others only through
`ctx.server` (`BoardScope` in `boards/types.ts`): its address and name, the server's devices and settings, whether it is
read-only, and the agents at work for the other boards. A runner, and a test of one board, have no `ctx.server`.

- **Archived**: opened with `PRAGMA query_only`, its services refuse every write, its timers aren't started and its routes
  refuse anything but a read. Pages can still read it. On Cortex only its images go on to the bucket (`startArchived`).
  Its machine links end with the runtime it had, for good: a round of a machine's log still on its way when it was
  archived finds no link and connects none again.
- **Failed**: its address answers why it couldn't be opened, and still lists the boards (`createClosedApp`). **Try again**
  opens it again. The server doesn't start when no board can be opened.
- **Deleted**: its folder goes at once, or at the next start if a file is in use. Its machines' credentials are revoked.
  Its copies in a cloud server's [bucket](cortex.md#several-boards) go after seven days.

`boards.changed` is published on every board when the list changes, and refetches Sail's overview and the custom
automations too, whose lines and requests name the other boards.

### Addresses

A board's pages are under its name, `/b/my-work/`, and everything a program calls is under its id, `/b/<id>/api`, `/mcp`,
`/events` and `/fleet`. Machines, agents, runs, a browser's storage keys and the folder on disk all have the id, so a rename breaks
none of them. `boards/front.ts` reads the board off a request's path and hands it to that board's app, which has the guard. Without one,
a request is the default board's: the first board, or the oldest active one once the first is archived. A board that
couldn't be opened is never the default while another opens, even archived: once a [move of the whole
server](server-moves.md) has archived every board that opens, one of those answers, so its pages say where the boards
went.

- **The name in an address** (`boardAddressNames` in contracts) is the board's in lower case without accents, anything else
  a dash: "My Work!" is `my-work`. One with no Latin letter or digit left has its id. Of two that come to the same, the older
  board has it and the other gets `-2`, so making a board never changes another's address. `path` on the boards list is this address.
- **An address is looked up by id first, then by name** (`atAddress`), as `personal` could be either. No board is given an
  address that is another's id, a deleted one's included: its old links say it is gone and never open another board.
- **A page at `/b/<id>/…` goes on to the name**, with the rest of the address kept (`boards/pages.ts`). So links with the
  id last, and **Copy link** and the prompts for agents have it (`boardUrl` in the web app, `pagePath` on the server).
- **A rename changes the address.** The old one then says there is no such board, and lists the others: nothing remembers old names, as
  another board can take one.
- **A name opens pages only.** `/b/my-work/api` and the like are a 404, for what the whole server answers (its boards, its
  devices) too, so nothing comes to depend on a name. Under a deleted board's id the list of boards still answers, for
  a page that was open.
- **Nobody learns a name without signing in.** The front runs before the guard, so it sends on by ids alone; going on to a
  name is behind it. What counts as a page goes by the decoded path (`opensPage`), as the guard reads it: `/%61uth` is the
  sign-in page, which is open to anybody.
- The first board's pages stay at `/`; `/b/<first>/…` redirects there. Archived, it is under its name like the others.
- `/?task=<uuid>` goes to the board that has the task. `/?task=12` goes to the first board, whose links look like that.
- A machine's `/fleet/connect` goes to the board its credential is for, and `/fleet/join` to the one that gave the code.

### Agents

Agents use one connection, `/mcp`, and each call finds its board from what it names, or from the `board` it passes, on
the server and through a machine's runner alike ([MCP](mcp.md#several-boards)). What a board starts itself stays on it: its runs get `/b/<id>/mcp`, and the prompt of a thread or
session it starts says which board it is about.

### The web app

The address says which board a page is on, so two tabs can be on two boards (`apps/web/src/lib/boardAddress.ts`). What it
has there is the router's base path (`boardBase`, `onBoard`). The id comes from the page itself, where the server writes it
(`<meta name="board">`, `http/webApp.ts`; Vite does the same), or else from the boards list, before anything else is
asked. It goes in front of every request (`toBoard`) and in the key of what the browser remembers about a board
(`boardStorageKey`). Going to another board loads the page anew.

Until a page at a name knows the id, it reads and keeps nothing of what is remembered about the board (`boardStorage`), as the
name can be another board's later. Once the list has said it (`onBoardFound`), the stores read again and the desktop app is
told which board is open.

The server's list decides what a page shows (`components/boards/boards.logic.ts`, read by `useThisBoard` in
`state/boards.ts`). A page stays with the board it was opened on: when that is at another address by now, as after a
rename or after archiving the first board, it goes on there. A rename changes the address in place (`stayOnBoard`), so nothing that is
being typed in another open page is lost; only between `/` and `/b/<name>/` is the page loaded anew.

- **The switcher** (`BoardSwitcher`) is the top bar's title while there is another board to go to: the open board's
  dot and name, cut off when long. With one board the title is "Board". Archived boards aren't in it, apart from the
  one that is open. It has no unread count: notifications, pop-ups and badges are delivered by a board's own open page.
- **An archived board** shows a banner with **Restore** and is read-only, like an offline one
  ([Live sync](live-sync.md#offline)): what it holds still reads, with its controls disabled, and the board's own
  add and lane actions (`EditingControls hideWhenArchived`) go rather than show disabled. The page writes nothing by
  itself: it doesn't fill in its time zone or mark an opened task's notifications read until the boards list says the
  board is open (`currentBoardTakesWrites`, `taskToMarkRead`), and a held task's offline note offers no Try now and no
  reassignment (`offlineNote`). What is the server's still works (`EditingControls ofServer`).
- **A board deleted under an open page:** the stream's error makes the page read the boards list again, which shows it
  closed.
- **A board that was deleted or couldn't be opened** shows `ClosedBoard` in place of the app, with the other boards. It
  hears no events, so the page asks for the list every five seconds and opens once the board does.

### The Boards page

**Settings → Boards** (`components/settings/boards/`) is one list (`ListRow` in `settings/shell/listRows.tsx`): the
boards that run, then the archived ones folded away, unless the page is on one. A row says how many tasks the board has
and when it was last used, or when it was archived (`boardFacts`). It has one button (`mainAction`: **Open**,
**Restore**, or **Try again** for a board that couldn't be opened, whose error is under its line), and the rest is in its
menu: **Name and colour…**, **Download as a file** ([board files](board-moves.md#board-files)), **Copy link** (by the
board's id, which is found nowhere else in the app), **Copy folder path**,
**Archive…** and **Delete…**, and **Open** for an archived board, to read it.

`boardActions` decides what a row offers and the server checks again. A refusal (agents at work, a name taken) shows in
the window that asked, which stays open while its request runs, as closed it would lose the answer. **Archive…** is
disabled on the last board that runs (one that couldn't be opened doesn't), and says why. A delete is typed, and the question says what goes and which copies
stay (`deleteText`).

**New board…** suggests the first colour no board has (`nextHue`), and opens the board it made. **Add from a
file…** beside it, and the line above the list for boards from before Cortex, are
[boards coming in](board-moves.md#from-the-owners-side).

A machine works for every board of the server ([a machine for several boards](fleet.md#a-machine-for-several-boards),
ADR 0038): its **Takes new work** setting and its limits are for all of them.

A board a move of the whole server archived ([Moving the server](server-moves.md)) carries `moved` (`{state, to, at}`)
on the list: its row says **Moving to** or **Moved to** in place of when it was archived. While the server moves, no board
can be turned on or made (`refuseWhileLeaving` in `boards/host.ts`): it would run here while the copy runs there.
Cancelling or rolling back the move turns them on. Once moved, **Turn back on…** warns that the two copies go their own
ways.

### The list's API

| Route                          |                                                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `GET /api/boards`              | Every board with its folder, address, task count, dates and state; `current` is the one asked              |
| `POST /api/boards`             | Makes an empty one. What the boards share is on it at once                            |
| `PATCH /api/boards/:id`        | Name and colour                                                                                            |
| `POST /api/boards/:id/archive` | Refused for the last active board and while agents are at work for it, whoever started them                |
| `POST /api/boards/:id/restore` | Also tries a board again that couldn't be opened                                                           |
| `DELETE /api/boards/:id`       | With its name typed, when it is archived or can't be opened, and no worktree of it has uncommitted changes |

All but the first are for the owner's browser (`ownerAtBrowser`) on a device that
[can manage Cortex](cortex.md#who-can-manage-cortex), or with [`local` sign-in](cortex.md#local-sign-in) a page of the server's
own. `BoardList.canManage` says so to the web app. No MCP tool does any of it.

`BoardList.serverMovedTo` is where the whole server went once its owner [finished the move](server-moves.md), while no board
runs here; `boards.changed` tells open pages. Until then each board's `moved` names the address already.

### Deleting

The board's whole folder goes, the worktrees its sessions ran in too, so one with changes that aren't committed is
refused (`uncommittedWork`): a session can go on after its board was archived. Each machine's store of the board is
checked the same way, and a machine's refusal keeps the board ([fleet](fleet.md#a-machine-for-several-boards)). Git
removes the others, so their
branches stay in the repository and can be checked out again. Files that are in use stay until the next
start, which removes only those (`files_left` in `server.sqlite`). The first board's are in the data dir itself, where an
older version makes a board of its own once the database is gone: that one is kept and taken onto the list, while the
deleted board's own database never is.

### What is done once

The sweep of temp folders, the price list, who `gh` is signed in as, the process's clock and the
limits on wrong join codes and failed sign-ins are the server's. The stall monitor is one board's, and another takes over
when that one is archived (`integrations/loopMonitor.ts`). `agentsFull` counts the agents at work on every board against each board's own limit, as they share a computer.
A change of time zone starts the schedules (recurring tasks) of every board again (`boards/zone.ts`); a
board that was archived meanwhile catches up when it is restored.

## Rules

- Module-level state is shared by every board: key it by `Services` or by board.
- Anything that leaves a board names it once there are several: `boardLabel` in `boards/label.ts`.
- A new setting says whose it is in `settingOwners.ts`, or it doesn't compile. It is shared unless it names a board's own
  projects or tasks. Another key of `settings` is listed there too: `SettingsRepo` takes no other (`SettingKey`).
- A column added to `sail_settings`, `sail_custom` or `skills` is added to the server's table as well, in
  `db/serverDatabase.ts`: a test compares the two.
- Write what is shared through `ctx.services`, never by a repo of `server.sqlite`: only then do the other boards hear of it.
- In the web app, use `onBoard` for an address the browser asks, `boardUrl` for one that leaves the page, `pagePath` to read
  the page's own, and `boardStorageKey` for what is remembered about the board rather than the user.
- An archived board refuses a change before it starts: the routes in `registerBoardRules`, every tool that isn't in
  `READ_TOOLS` in `guardArchivedBoard`. What writes past them is stopped by the database, after it acted elsewhere.
- Opening a board's database makes one that isn't there. Look first: a board whose file is missing says so.
- Only the routes named in `SERVERS_OWN` (`http/routes/boards.ts`) write for the server on an archived board.
- A board a move archived refuses with `movedRefusal` (contracts `boards.ts`), which says where it went.

## Tests

`boards/boards.test.ts`, `boards/shared.test.ts` and, for the shared settings, `boards/sharedSettings.test.ts` start whole
servers on temp data dirs (`test/boards.ts`), and `boards.logic.test.ts` covers what the web app makes of the list. `pnpm sandbox --boards` starts a server with a board to
switch to, an archived one and one that can't be opened, with `local` sign-in or with `--stand-in`.

## Code map

| File                                                   | What it does                                                                                          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `packages/contracts/src/boards.ts`                     | The board list's schemas, addresses, `movedRefusal`                                                   |
| `apps/server/src/boards/host.ts`                       | The server's boards: opening, starting, archiving, restoring and deleting them; the only module that does |
| `apps/server/src/boards/store.ts`                      | `server.sqlite`: the boards, the devices that may use them, the settings they share                   |
| `apps/server/src/boards/folders.ts`, `onDisk.ts`       | Where each board's files and the server's databases are in the data dir                               |
| `apps/server/src/boards/front.ts`                      | Which board a request is for, handed to that board's app                                              |
| `apps/server/src/boards/pages.ts`                      | A page at a board's id going on to its name                                                           |
| `apps/server/src/boards/runtime.ts`                    | What a board does by itself once the server listens, and what an archived one keeps doing             |
| `apps/server/src/boards/types.ts`                      | What a board knows of its server (`AppContext.server`)                                                |
| `apps/server/src/boards/boardMachines.ts`, `machineShare.ts` | The server's machines, each board's row of them, and one machine's limits across every board         |
| `apps/server/src/boards/mirror.ts`                     | The first board's copy of what is the server's, for older versions                                    |
| `apps/server/src/services/settingOwners.ts`            | Whose each setting is: every board's, the board's, the server's                                       |
| `apps/server/src/services/sharedRepos.ts`, `shared.ts` | A board's repos with what is shared read from the server's; following what another board changed      |
| `apps/server/src/boards/takeShared.ts`                 | The first board's settings becoming every board's, and those of a board brought in                    |
| `apps/server/src/boards/copySettings.ts`               | `COPIED_SETTINGS`, what a runner's store of a board takes from its first one                          |
| `apps/server/src/boards/label.ts`                      | `boardLabel`                                                                                          |
| `apps/server/src/boards/zone.ts`                       | The server's time zone, passed to each board's schedules                                              |
| `apps/server/src/boards/bucketCopies.ts`               | What of the bucket belongs to no board there: the list's copy, deleted boards' copies                 |
| `apps/server/src/http/routes/boards.ts`                | The list's API, `registerBoardRules`, `SERVERS_OWN`                                                   |
| `apps/server/src/mcp/boardRouting.ts`                  | Which board an agent's call goes to, and `guardArchivedBoard`                                         |
| `apps/web/src/state/boards.ts`, `lib/boardAddress.ts`  | The board list in the web app, `onBoard`, `boardUrl`, `pagePath`, `boardStorageKey`                   |
| `apps/web/src/components/boards/`                      | The archived and closed board screens, the board dot, `boards.logic.ts`                                |
