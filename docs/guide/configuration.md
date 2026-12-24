# Configuration

The defaults work for most people; nothing here is required.

## Data

With **This computer** chosen at the [first run](install.md), Cortex keeps everything in `~/.aboard-cortex/`, and
this computer's runner, which runs its tasks, keeps its own in `~/.aboard-runner/`. `ABOARD_CORTEX_HOME` moves
Cortex's folder however you start it. The runner's folder depends on what starts it:

- **The app, `aboard-server --cortex` or `pnpm start`:** `ABOARD_RUNNER_HOME`. `ABOARD_HOME` there names the old
  board server's folder, to bring boards in from.
- **The [background service](fleet.md#a-board-on-a-machine-without-the-app):** `ABOARD_HOME`, kept from the shell that
  installed it. If it names the old board server's folder, the runner keeps a folder of its own and Cortex reads the old
  boards from there.
- **A Cortex started without `--cortex`, as in the [cloud](hosting.md), or a runner started with `--runner`:** `ABOARD_HOME`.

The browser and the
desktop app open the same Cortex, so you see the same boards however you open them. If you have
[several boards](boards.md), each has a folder of its own in there.

The board server from before Cortex kept its data in `~/.aboard/`. Cortex only reads it, to
[bring those boards in](install.md#bringing-your-old-boards-into-cortex).

## Network and ports

Cortex on this computer listens only on `127.0.0.1`, port 4319, and its runner on port 4318. Set `ABOARD_CORTEX_PORT`
and `ABOARD_RUNNER_PORT` to move them when the app, `--cortex` or `pnpm start` runs them; the background service's runner
takes `ABOARD_PORT` instead. `ABOARD_PORT` and `ABOARD_BIND` are also what a Cortex started without `--cortex`, or a runner
started with `--runner`, listens by. All environment variables
use the `ABOARD_` prefix. With `ABOARD_CORTEX_BIND=private` Cortex also listens on your network and tailnet, only for
[machines that connect to it](fleet.md#a-machine-that-connects-by-itself): a caller from another computer needs a
credential of its own, and the board's page opens on this computer alone. A [runner](fleet.md) on another machine
listens on port 4318 by default: [which address agents use](connect-agents.md).

Once a day the board downloads [LiteLLM](https://github.com/BerriAI/litellm)'s model price list from GitHub, to
estimate what agents' tokens would cost at API prices. Nothing about you or your board is sent. Turn it off in
**Settings → Models → Model prices**; estimates then use the prices built into the board. The last list fetched
is kept in `~/.aboard-cortex/model-prices.json`, so being offline still has prices.

## Who gets in

Cortex on this computer uses `local` sign-in: anything that calls it from this computer, you, the desktop app and your
agents, is let in as you, with no token, and nothing from another computer is. Cortex has no shared access token:
`ABOARD_TOKEN` is refused. A Cortex others reach signs you in another way, and gives each agent a credential of its own
([hosting guide](hosting.md#sign-in)).

## Backup and restore

Each board is one SQLite file in Cortex's data folder. Back it up under **Settings → Backups**, on each
board if you have [several](boards.md#backups):

- **GitHub**: **Connect…** backs the board up to a private repository of yours every hour, signing in with a deploy
  key the server makes, so it never uses your own git login or a token. The steps are in
  [Backing up to GitHub](hosting.md#backing-up-to-github). Use a private repository: task text, notes and links end up
  in its history for good. Several boards, and several servers, can share one repository: each writes into a folder of
  its own.
- **Bucket**: a copy of the whole server in S3-compatible storage, within seconds of each change. It is set where the
  server is started ([The bucket](hosting.md#the-bucket)).

The row says when neither is set up. Backing up to a folder on this machine only, with your own git, isn't available on
Cortex yet.

**Restore…** in the same section brings things back from any backup commit, while the board keeps running. Pick a
folder of the repository under **Machine** (this board's own by default) and a commit, then either:

- **Tasks**: the tasks missing from the board or changed since that backup. Tick the ones you want back; a
  changed task is replaced by the backup's version.
- **Whole board**: replaces the board with the backup, after you type RESTORE. The board as it was is copied
  beside the database first (`data.sqlite.before-restore-<time>`). This board's own setup (the backup's repository and key,
  Sail's pause) stays. With [several boards](boards.md), so do the settings, automations and skills, archived boards
  counted: they are every board's, and a backup of one brings them back only on a server with no other. The dialog says
  which it will be. Restoring another folder asks whether this is the same board on a new server, in which case
  this board takes that folder over and backs up into it, or a new board, which keeps backing up to its own folder.

### Working across machines

To take tasks over from another board or server that backs up to the same repository, open **Settings → Backups
→ Move tasks…** on the board they should go to, and pick the other one's folder (the list says how old its last
backup is: anything done there since isn't in it). The task list
starts on open work, newest first: done tasks, tasks archived there and ones that can't come over are hidden until
you change the filters above it. Search by number (`#57`) or title, narrow it to a project or status, and use
**Select all shown** to tick everything the filters show; tasks you ticked stay ticked when a filter hides them.
An epic's tasks are listed under it: tick the epic to bring it with all of its tasks that can come over (done ones
too), or tick tasks one by one. The list warns when a move would leave some of an epic's tasks behind (that
machine takes them out of the epic), and when tasks come without their epic, so they'd land outside any epic.
Tick the tasks and choose:

- **Move** (the default): the tasks come onto this board, and the other machine archives its copies at its next
  backup run. Their cards there say where they went ("Moved to laptop #57"). If one changed there after the backup
  you took it from, it's still archived and the inbox says so, so you can carry the change over by hand. A task an
  agent session or Sail run was working on at that backup can't be moved, only copied, and neither can one
  that machine already moved somewhere else: move it from there.
- **Copy**: the tasks come onto this board and stay on the other one too; the two copies then go their own ways.

Each task gets a number on this board and goes into the matching project: the same repo (by its `origin`), else
the same name, else the one you pick. Pull request and ticket links come along; T3 thread and agent session links
stay behind, since those sessions run on the other machine. A task already on this board can't come in again,
but moving one back to the machine it came from puts it back where it was, under its old number.

From the command line:

```sh
pnpm backup export                       # into <data dir>/backup (or --dir <folder>, --file board.json)
pnpm backup import <folder|file>         # restore a whole board; stop the server first
pnpm backup import <folder|file> --force # replace an existing board (the old file is kept beside it)
pnpm backup restore-task <folder|file> 42   # put task #42 back, with its plan and history
pnpm backup import <repo> --machine laptop  # a backup repo with several machines: pick one
pnpm backup export --board Personal      # with several boards: any of these on another board than the first
```

A folder can be a backup repo, one machine's folder in it, or an older backup with the board at its root.

A backup taken by an older version restores into a newer one. See
[docs/features/backup.md](../features/backup.md).

## Desktop app

The desktop app, for Windows and Linux, starts Cortex for you and keeps it running in the tray. Get it from the
[releases](https://github.com/AlexSandilands/aboard/releases) or, on Arch, the board's pacman repo (see the
[README](../../README.md#install)).

- Closing the window hides it to the tray; agents can still reach MCP. **Quit** from the tray stops the server the
  app started. One the Linux background service runs keeps running.
- The tray menu has **Copy MCP URL** (this computer's runner's `/mcp`, which agents here register), **Where the server runs…**, **Start at login** (starts
  hidden in the tray) and **Restart server**.
- If Cortex is already running on its port, the app uses it instead of starting a second one.
- Links to PRs, tickets and T3 Code threads open in your browser or T3 Code, not inside the app.
- Server logs are in `%APPDATA%\Aboard\logs\server.log` on Windows and `~/.config/Aboard/logs/server.log` on
  Linux.
- On Linux the tray icon needs a desktop with a system tray: KDE Plasma has one, GNOME needs the
  AppIndicator extension. **Start at login** adds the app to `~/.config/autostart`.

The installer isn't code-signed yet, so Windows SmartScreen warns the first time you run it.
