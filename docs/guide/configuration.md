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

`aboard-server connect` and `aboard-server share-sessions` work on the runner in `ABOARD_HOME`, or in `ABOARD_RUNNER_HOME` when `ABOARD_HOME` isn't set. With neither set, they
work on the background service's.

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
estimate what agents' tokens would cost at API prices. Nothing about you or your board is sent. The last list fetched
is kept in `~/.aboard-cortex/model-prices.json`, so being offline still has prices; until there is one, estimates use
the prices built into the board.

Once a day (each hour while a new version's files aren't all there yet), and when you press **Check now**, Cortex also asks GitHub which versions of it are out, so that **Settings → Cortex** can say when there is a newer
one. The request says nothing about you, your boards or the version you run. Switch it off with **Check for new
versions** on that page. A Cortex that the desktop app runs doesn't ask, as the app looks for its own updates, and
neither does one built from source.

## Who gets in

Cortex on this computer uses `local` sign-in: anything that calls it from this computer, you, the desktop app and your
agents, is let in as you, with no token, and nothing from another computer is. Cortex has no shared access token:
`ABOARD_TOKEN` is refused. A Cortex others reach signs you in another way, and gives each agent a credential of its own
([hosting guide](hosting.md#sign-in)).

## Backup and restore

Each board is one SQLite file in Cortex's data folder, so back them up. **Settings → Backups** has one backup for all of
Cortex, every board and new ones included. It says first when the last backup worked, or what is wrong and what to do.

- **GitHub**: **Connect GitHub…** saves every board to a private repository of yours every hour, signing in with a key
  Cortex makes, so it never uses your own git login or a token. The steps are in
  [Backing up to GitHub](hosting.md#backing-up-to-github). Use a private repository: task text, notes and links end up
  in its history for good. Several servers can share one.
- **Storage bucket**: a copy of the whole server in S3-compatible storage, within seconds of each change. It is set where
  Cortex is [hosted](hosting.md#the-bucket).

Before this, each board had a backup of its own. At the update, the first board's repository becomes the one for all boards. If
that repository is public, or GitHub doesn't say whether it is private, Cortex sends nothing and the page says **Backups are
paused**. Make the repository private on GitHub, connect another one, or click **Back up anyway**.

If no backup to GitHub has worked for a day, you get a notification. If one board can't be read, the others are still backed
up, and the page names it.

**Download everything** gives you every board in one file, to keep yourself.

### Restore

**Restore…** brings things back while Cortex keeps running. Pick a board and one of its backups (**Show earlier ones** goes further back
than the latest 200), then either:

- **Some tasks**: the tasks deleted or changed since that backup. Tick the ones you want back; a changed task is replaced
  by the backup's version.
- **The whole board**: the board goes back to how it was then. How it is now is copied beside its database first
  (`data.sqlite.before-restore-<time>`). With [several boards](boards.md), archived ones counted, your settings,
  automations and skills stay, since they are every board's. With only one, they go back too. The window says which.

**Boards that aren't here.** When the repository has boards that aren't on this Cortex, deleted ones or another computer's,
you are asked whether to bring them back: right after connecting it, and in the Restore window later. Tick the ones you want.
Each is added as a board of its own, as it was last saved, and is backed up into a new folder from then on. Sail pauses on every
board, so nothing starts before you have looked. On a new Cortex they take the place of the empty board it starts with, and
replace its settings and automations with their own; the window says so first. Backups the app made before Cortex work too.

If each of your boards had a backup of its own before, the first board's repository is used for all of them now. The other
repositories stay on GitHub, and you can connect one again to bring boards back from it. Backups that never got to GitHub are kept
in `unpushed-backups` in the data folder, which [`pnpm backup import`](#exporting-and-importing-by-hand) can read.

### Exporting and importing by hand

From the command line:

```sh
pnpm backup export                       # into <data dir>/backup (or --dir <folder>, --file board.json)
pnpm backup import <folder|file>         # restore a whole board; stop the server first
pnpm backup import <folder|file> --force # replace an existing board (the old file is kept beside it)
pnpm backup restore-task <folder|file> 42   # put task #42 back, with its plan and history
pnpm backup import <repo> --machine laptop  # a backup repo with several folders: pick one
pnpm backup export --board Personal      # with several boards: any of these on another board than the first
```

A folder can be a backup repo, one board's folder in it, or an older backup with the board at its root.

A backup taken by an older version restores into a newer one. See
[docs/features/backup.md](../features/backup.md).

## Desktop app

The desktop app, for Windows, Macs with Apple silicon and Linux, starts Cortex for you and keeps it running in the tray. Get it from the
[releases](https://github.com/AlexSandilands/aboard/releases) or, on Arch, the board's pacman repo (see the
[README](../../README.md#install)).

- Closing the window hides it to the tray; agents can still reach MCP. **Quit** from the tray stops the server the
  app started. On a Mac or Linux you can have it [go on without the app](install.md#keep-this-computer-connected).
- The tray menu has **Copy MCP URL** (this computer's runner's `/mcp`, which agents here register), **Where the server runs…** (also
  **Change…** under **Settings › Cortex**), **Start at login** (starts hidden in the tray) and **Restart server**.
- If Cortex is already running on its port, the app uses it instead of starting a second one.
- Links to PRs, tickets and T3 Code threads open in your browser or T3 Code, not inside the app.
- Server logs are in `%APPDATA%\Aboard\logs\server.log` on Windows, `~/Library/Logs/Aboard/server.log` on a Mac and
  `~/.config/Aboard/logs/server.log` on Linux. `window.log` beside it says when the window crashed or stopped responding.
- On Linux the tray icon needs a desktop with a system tray: KDE Plasma has one, GNOME needs the
  AppIndicator extension. **Start at login** adds the app to `~/.config/autostart`.

The installer isn't code-signed yet, so Windows SmartScreen warns the first time you run it. A Mac has you
[allow the app](install.md#on-a-mac) first.
