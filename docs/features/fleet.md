# Fleet

Board tasks: #179, #180, #181, #12, #182, #183, #184, #185, #188, in epic #178 (run tasks on another machine); #343,
#E3 and #401 in epic #357; #26 in epic #21.

The machines a [Cortex](cortex.md) works with are its **Fleet**; a single one is called a machine. Cortex has no
folders, terminals or agents of its own, so every task that runs code runs on one of them: a second computer, a
server, or this computer, whose runner is inside the local Cortex. A machine runs the same server as Cortex, started
in the **runner** role: it serves no board or web app, keeps no copy of the tasks it runs, and runs their agents.

This page covers the runner role, the release and the script that put the server on a machine with nothing
installed, the background service that keeps it running, how a machine joins with a code and opens its own connection
to Cortex, its status, logins, readiness and updates, each project's folder and checklist on it, and how a task runs
there: which machine a task runs on ([held tasks](#held-tasks)), the work Cortex sends with the task
([work on the machine](#work-on-the-machine)), [interactive work](#interactive-work) in the machine's own T3 Code and
in tmux there, and what an agent on the machine is offered ([tools on a machine](#tools-on-a-machine)).

What a user does is in the [guide](../guide/fleet.md).

## How it works

### The runner role

`<id>-server --runner` (or `brandEnv("ROLE")=runner`) starts the server in the runner role. `loadConfig` sets
`Config.role`, and a runner has no `webDist`, so nothing but the API, `/events` and `/mcp` is served: `/` is a 404.
Everything else is the same server: the same database and migrations, and the same `127.0.0.1` binding. `ServerRole` is
`runner | cortex` (`packages/contracts/src/schemas.ts`); `AnyServerRole` adds `board` only to read what an older
server says of itself. Each role has its own defaults, so a runner and the local Cortex share neither a database nor a
port:

| Setting                      | Cortex           | Runner           |
| ---------------------------- | ---------------- | ---------------- |
| Data dir, `brandEnv("HOME")` | `~/.<id>-cortex` | `~/.<id>-runner` |
| Port, `brandEnv("PORT")`     | 4319             | 4318             |

Either variable still overrides the default. This computer's runner runs inside the local Cortex's process on the
runner's data dir and port ([Cortex](cortex.md#this-computers-runner)).

`GET /api/health` reports the role:

```json
{ "ok": true, "id": "<id>", "version": "1.4.2", "role": "runner" }
```

The desktop shell and the sandbox wait for each server by its role.

### The release

The release has a tarball per platform, `<id>-server-<version>-<platform>.tar.gz` for `linux-x64`, `linux-arm64`
and `darwin-arm64`, with `SHA256SUMS-server.txt`. Each carries its own Node runtime, so the machine needs only
`curl` and `tar`:

```text
<id>-server-<version>-<platform>/
  bin/<id>-server      launcher (POSIX sh)
  bin/<id>             the command line's launcher (features/cli.md)
  lib/node             Node, pinned in apps/server/scripts/tarball.ts
  lib/server.mjs       the bundled server, the same file the desktop app runs
  lib/server.mjs.LEGAL.txt   the licences of the packages in it
  lib/cli.mjs          the command line
  lib/migrations/
  lib/web/             the built web app, for the service's Cortex
  lib/NODE-LICENSE
  LICENSE, NOTICE      the project's license and the third-party notices
  VERSION
```

Installing by hand:

```sh
curl -LO https://github.com/<owner>/<repo>/releases/download/v1.4.2/<id>-server-1.4.2-linux-x64.tar.gz
tar -xzf <id>-server-1.4.2-linux-x64.tar.gz
<id>-server-1.4.2-linux-x64/bin/<id>-server --runner
```

The launcher follows symlinks to itself to find `lib/`, so it can be linked from `~/.local/bin`. It runs
`lib/node lib/server.mjs` with the arguments it was given and the flags that keep its memory small
([Memory](../architecture.md#memory)), sets `NODE_NO_WARNINGS=1` unless set (node:sqlite warns
on every start), and passes the path it was started by as `brandEnv("LAUNCHER")`, which `service install` writes
into the service. While a new version of Cortex is on trial it also counts the starts and brings the old release back
([Cortex updating itself](cortex.md#cortex-updating-itself)).

`<id>-server --version` prints the version and `--help` the commands. Other arguments are refused.

`pnpm server:package [platform...]` builds the tarballs into `apps/server/release`, with the
[command line's own files](cli.md#getting-it) and `install-runner.sh` for that version beside them: it builds the web app, bundles the server (`apps/server/scripts/bundle.ts`), downloads Node
from nodejs.org into `node_modules/.cache/node-runtime`, checks it against the pinned SHA-256, and packs. The release
workflow's `server` job runs it ([releases](releases.md#the-workflow)). To bump Node, change `NODE_VERSION` and the
three checksums from that release's `SHASUMS256.txt`.

### Installing a runner

`install-runner.sh` puts a runner on a machine as a background service. With `--join` it joins the machine to a board too
([below](#one-line-that-installs-and-joins)); without, the machine joins afterwards [with a code](#joining-with-a-code). Each release carries its own, written by `runnerInstallScript(version)`
(`packages/contracts/src/fleet/runnerInstall.ts`), so the names in it come from the brand and the version from the release.
`runnerInstallCommand` writes the command, for the Add machine window with `--join`:

```sh
curl -fsSL https://github.com/<owner>/<repo>/releases/download/v1.4.2/install-runner.sh | sh
curl -fsSL https://github.com/<owner>/<repo>/releases/download/v1.4.2/install-runner.sh | sh -s -- --join https://board.example.com K7P4-9QXM
```

What it does without `--join`, on Linux x64 or arm64 and macOS arm64, needing `curl` and `tar`:

1. Takes the `PATH` of the user's login shell (`$SHELL -lic`). A command run over SSH gets a bare one, and the
   service keeps the `PATH` it is installed with, which is where `claude`, `codex`, `copilot`, `agy` and `gh` are found.
2. Stops when the runner already there is newer than the version asked for: a runner is never moved back.
3. Downloads the tarball for the machine's platform and `SHA256SUMS-server.txt` from the release, and stops unless
   the tarball's SHA-256 is the one listed. A release already unpacked is not downloaded again.
4. Unpacks it and links it:

   ```text
   ~/.local/share/<id>-server/
     releases/<id>-server-<version>-<platform>/
     current -> releases/<id>-server-<version>-<platform>
   ~/.local/bin/<id>-server -> ~/.local/share/<id>-server/current/bin/<id>-server
   ~/.local/bin/<id> -> ~/.local/share/<id>-server/current/bin/<id>
   ```

   The service runs `~/.local/bin/<id>-server`, so an update only repoints `current`. `<id>`
   is [the command line](cli.md#getting-it), and a program of the user's own by that name is left alone.

5. Runs `<id>-server service install`, with `brandEnv("PORT")` for `--port`.
6. Says to choose Add machine on the board and paste the line it shows.

Other options: `--version <v>` and `--base-url <url>` (the release files somewhere else, `file://` included). Nothing in
the script reads stdin, so it can be piped into `sh`. Running it again installs over what is there, which is also how a
runner is updated by hand.

#### One line that installs and joins

The line with `--join <address> <code>` is pasted on a computer in any state, so the script leaves the decisions to the
release it has just downloaded and checked, whose hidden command `join-here` makes them
(`apps/server/src/osService/joinHere.ts`):

1. `join-here --check <address>` says whether this computer may join, without the code and changing nothing. It exits
   with 0 to install, with 3 (`JOIN_ONLY_EXIT_CODE`) to only join, and with anything else to stop. When it stops, the
   script removes what it downloaded. To only join, it then runs `join-here --only <address> <code>`, which never
   installs, as this download is removed too: should the runner have ended since, it stops with the code unused.
2. The script links the release as above.
3. `join-here <address> <code>` checks again, installs the service unless its runner runs already, and uses the code
   last. A step that fails before that leaves the code good for another try.

**It never ends runs.** A running service on an older version isn't started again, for a code that may have expired at
that: its runner joins as it is, and Cortex [updates it](#updates) once its runs have ended, to the release the script
has put in place. One from before runners connected by themselves (no `GET /api/connection`) can't join first. It is
updated by the line when nothing runs on it, which shows as a process with no children (`pgrep -P`, looked at a few times
as the runner starts short commands too); otherwise the line stops and says to paste it again later. The same goes for
a running service whose runner doesn't answer, which may only be busy.

**Which folder, port and listening** are the installed service's, or the defaults it was left on, whatever the shell names
(`ofInstalledService`): it is the one service this computer has, so its connection is the one to look at, and the shell may
be set up for another runner. Only the script's own `--port` changes the port, passed on as `join-here --port <n>`. A running service whose file isn't found stops the line.

**Whose the runner is** goes by its process: the service holds its runner in its own, so the service's main pid is the
one in the runner's `server.json` (`runnerIsServices` in `osService/cli.ts`). That the service runs isn't enough: it
runs on with its runner switched off, and while the desktop app's runner is on the same data dir.

| The computer                                                          | What the line does                                                                                          |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Has nothing                                                           | Installs and joins                                                                                          |
| Has the service, on this version                                      | Only joins; the runner isn't restarted                                                                      |
| Has the service, on an older version                                  | Only joins; Cortex updates it once its runs have ended                                                      |
| Has it running, with a runner that doesn't answer                     | Starts it again, keeping its settings, and joins; when something may run on it, stops                      |
| Has it on a version too old to connect by itself                      | Updates it, keeping its settings (`withServiceSettings`), and joins; with runs going on, stops              |
| Has the service, on a newer version                                   | Keeps that version and joins                                                                                |
| Is a machine of this board already, at this address                   | Joins again as [the same machine](#joining-with-a-code)                                                     |
| Is one at another address, which still takes its credential           | With a runner running, stops: nothing needs doing, or its credential is revoked first to change the address |
| Is a machine of another board of this server                          | With a runner running, stops: it [works for every board there](#a-machine-for-several-boards) already       |
| Is either of those two, with no runner running                        | Installs or starts the service, which connects with the credential it has; the code isn't used              |
| Runs a runner that isn't the service's (the desktop app's)            | That one joins, unless it is too old to; nothing is installed or switched on beside it                      |
| Runs its own Cortex, or works for another server                      | Stops, and says how to end that first                                                                       |
| Can't have the service (no systemd session), or can't reach the board | Stops, and says why                                                                                         |
| Has runner data from a newer version, with no service of that version | Stops: [migrations only go forward](#updates)                                                               |

The script exits with an error when the machine hasn't joined. The version is the board's own (`version` in
`GET /api/fleet`, not the open page's, which may be from before an update), so a board run from source
has no line: its window shows the `connect` command only. `brandEnv("RELEASE_URL")` on the board puts `--base-url` in the line
(`releaseUrl` there). `installCommand` there is only for pages still open from before `version`.

### The service

A runner has to outlive the terminal that started it. `<id>-server service install` makes it a background service of
the user's, with no root needed.

**One process, two servers** ([ADR 0027](../decisions/0027-runners-connect-outward.md)). The service runs
`<id>-server --service` (`runService`, `osService/supervisor.ts`), which holds a `startServer` for each part
(`ServicePart`), with a data dir each:

| Part     | What it is                                        | Data dir, port, listening                                                                                                         | Unless switched |
| -------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `runner` | The runner, for a Cortex elsewhere                | `brandEnv("HOME")`, `brandEnv("PORT")`, `brandEnv("BIND")`                                                                        | on              |
| `cortex` | This computer's Cortex, with the runner inside it | `brandEnv("CORTEX_HOME")`, `brandEnv("CORTEX_PORT")`, `brandEnv("CORTEX_BIND")`; by default `~/.<id>-cortex` and 4319 on loopback | off             |

- **The runner's folder** is `HOME` only when it is a runner's, or empty while the default folder isn't a runner's;
  otherwise it is `~/.<id>-runner` (`serviceRunnerHome` in `config.ts`). A runner marks its folder as it opens its
  stores (`runner-role.json`, `markRunnerFolder`), joined or not, and `folderKind` (`boards/legacyFolder.ts`) counts
  that, its `service.json` or its connection as a runner's, but never over a board's: beside a list of boards, or a
  database from before Cortex with a board's tasks or projects, they make the folder `unclear`. A folder from before
  the mark is told by what a runner kept: a released runner gave each of its tasks a `working_copies` row and each
  project it worked in a `copied_projects` row, which a board server never wrote, and a paired one kept a board's token.
  Only the General project, which both made first, says neither: in `~/.<id>-runner` it is a runner's, in `~/.<id>` an
  old board's, and anywhere else `unclear` unless the owner names it as the runner's folder (`HOME` of a runner they
  start, or `RUNNER_HOME`). An `unclear` folder is left as it is: nothing opens it, a bring doesn't take it, and the
  refusal says which setting names another folder. So an old install's `HOME`, the board server's folder from before
  Cortex, is never opened as the runner's store, even a board with projects and no task yet, a released runner is never
  taken for an old board, unpaired or not, and the runner stays in its folder once the old one is removed. A runner
  refuses to run on an old board's folder or an unclear one, `RUNNER_HOME` included.
- **Switching.** `<id>-server service runner|cortex on|off` writes `service.json` in the runner's data dir
  (`osService/switches.ts`), which the service looks at every 2 seconds, so nothing restarts and the other part carries
  on. One switched off stops once its runs have ended; `--now` ends them. A file from before that names a `server` part
  has that switch dropped: the old board server's boards are read by this computer's Cortex ([board moves](board-moves.md)).
- **A part that can't start** is tried again every 15 seconds and leaves the other alone. One never starts on a data dir
  another server answers on (its `server.json`) or has locked (`in-use.lock`, `dataFolder.ts`), which one that is busy does too.
- **Never an older server on newer data.** The app updates by itself and the service by its runner, so the app can leave
  the data migrated further than the service knows. Cortex then doesn't start until the service is updated, and its log
  says so (`dataIsNewer`, which looks at every board and at the list of them).
- **This computer's Cortex** (`cortex`, [ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md))
  runs with `local` sign-in and this computer's runner inside it, on the runner's own data dir and port
  (`localCortexEnv` in contracts, `serviceConfigs().cortex`). So while it is switched on the `runner` part doesn't run on
  its own (`standaloneRunner`): its switch is kept but moot, and `status` says the runner is inside the local Cortex.
  Cortex waits for the runs of a runner the service still runs. It is updated from its own page
  ([Cortex updating itself](cortex.md#cortex-updating-itself)), and the runner inside it with it.
  `service install --cortex` switches it on before installing, which is what `<id>-server setup` does for
  [this computer](../guide/install.md#without-the-desktop-app).
- **Updates** restart the process, so one waits for Cortex's runs as well as the runner's. An update of Cortex goes on in the
  supervisor once Cortex has stopped, and at the next start: until it is decided, neither part starts on its own, and a switch
  waits (`updates/service.ts`).

A service installed before the parts runs `--runner`, the runner alone, and keeps working. Installing again moves it over.

| OS    | What it installs                                                  | Keeps running                                                        |
| ----- | ----------------------------------------------------------------- | -------------------------------------------------------------------- |
| Linux | a systemd user unit, `~/.config/systemd/user/<id>-runner.service` | after logout and across reboots, with linger on                      |
| macOS | a launchd agent, `~/Library/LaunchAgents/<id>.runner.plist`       | while the user is logged in at the Mac's desktop; it stops at logout |

Both run the launcher with `--service` and restart it after a crash but not after a clean stop. The service gets
`PATH` from the shell that installed it, so the runner finds `git`, `gh` and the agent CLIs, plus the variables in the
table above when set. A token is never written into the service file. A reinstall takes the variables of the shell it
runs in, so run it with the values used at install (or none, for the defaults). `status`, `uninstall`, the switches,
and `setup` read the ones the shell doesn't have from the installed service file (`withServiceSettings` in
`osService/installedService.ts`), so they find its runner from any shell.

`install`, on Linux: writes the unit, `systemctl --user daemon-reload`, `enable`, `restart` (so a reinstall
runs the new command), then turns on linger with `loginctl enable-linger <user>` if it is off. Without linger
systemd stops a user's services when their last session ends; when the user may not turn it on, install says so
and prints the `sudo` command. On macOS it boots out any loaded agent, waits until it is gone (`bootout` returns before), enables the label and
bootstraps the new one into `gui/<uid>`. launchd kills an agent 5 seconds after asking it to stop unless the plist says otherwise
(`ExitTimeOut`), so ours asks for 25, for a clean close of the database. Either way it then waits up to 20 seconds for each part that is switched on to answer on its data dir's
`server.json` and prints its URL, or says where the log is: `journalctl --user -u <id>-runner.service` on Linux,
`<data dir>/logs/runner.log` on macOS.

Install refuses, changing nothing, when a runner started by hand already answers on the data dir (the service
would fail to start behind it, while the wait found the other one), or, with the local Cortex switched on, a Cortex
started by hand answers on its port, and on a Mac where the user has no desktop
session: an SSH login alone has no `gui/<uid>` domain to load a LaunchAgent into, so log in at the Mac, or turn
on automatic login, first. If `systemctl` or `launchctl` fails, install undoes what it did: a first install
disables the unit and removes the file, a reinstall puts the previous file back and starts that service again.
`install --dry-run` prints the file and the commands without running them.

`uninstall` stops the service and removes the file; the data dirs stay, and so does linger, which other
services may rely on. `status` prints the file, systemd's or launchd's state, linger, and for each part whether it is
switched on and answers, and how far an update of Cortex is or how the last one ended; it exits 0 only when the service is
installed and what is switched on answers.

Windows has no service; `service` says to run `<id>-server --cortex` (this computer's Cortex) or
`<id>-server --runner` by hand.

#### The app's switch

The desktop app's **Keep this computer connected when the app is closed** ([desktop.md](desktop.md#when-the-app-is-closed),
[ADR 0058](../decisions/0058-one-switch-moves-this-computer-between-the-app-and-the-service.md)) installs and switches this same
service, through a command that isn't in the usage: `<id>-server keep-connected` (`osService/keepConnected.ts`), which the app runs
from its own bundle with its folders in the environment. The last line it prints is a `KeepConnectedReply`.

| Command                       | What it does                                                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `can-on <part>`, `can-off`    | Says why it can't be switched, or nothing                                                                                                          |
| `fetch <version>`             | Puts that [release](#the-release) in place, checked against its SHA-256, and links the user's command to it. One that is there and newer stays     |
| `on <part> <launcher>`        | `service install` with that part, run by the release's own launcher and with the `PATH` the user's terminal has. Puts the unit and switches back if it doesn't answer |
| `off`                         | Switches both parts off and disables the unit (on a Mac `launchctl disable`, then `bootout`: launchd loads whatever is in the folder at each login), which stays installed, and returns once no server has the folders. Goes on as it was if that fails  |
| `resume <part>`               | Starts the installed service again, when the app's own server didn't start after `off`                                                             |

It refuses a service that is installed for other folders, as that is another machine, and to switch off one whose runner listens on
another port than the app's, as the app then can't ask what runs there. Relative folders are made full first: the app's from where it was
started, the service's from the user's home, where systemd starts it. `fetch` stops when the installed release doesn't say its version,
as it may be newer. A step back that fails too is part of the reason it prints.

#### Holding new work

`PUT /api/hold` on the runner's own address holds new work off this machine for 30 seconds (`RUNNER_HOLD_MS`) and answers what
still runs (`RunnerHoldReply`: everything a stop would cut short, the agents among it, and whether the runner is updating itself). The app asks again to go on, and
`DELETE` ends it, so an app that died leaves nothing held. The runner says so to its Cortex at once in its heartbeat (`held`), and
Cortex sends it nothing new, as it does to its own runner while it [waits to update itself](cortex.md#cortex-updating-itself):
`heldForUpdate` on the machine, with the reason where a start is refused. Where this is the computer Cortex
itself is on, Cortex's own Sail makes nothing there either, a merge say; it still starts tasks on other machines. **Takes new work** isn't changed. A Cortex from before this
goes on sending work, and the app waits for that too.

### Logs

A running server, Cortex or runner, starts each line it writes with the time in ISO UTC
(`2026-11-29T08:15:30.123Z [git] …`), then a tag naming the part that wrote it (`[fleet]`, `[sail]`, `[git]`).
Where each one goes:

| Server                                   | Its log                                                                                                                           |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| The Cortex the desktop app starts        | `server.log` in the app's logs folder (`~/.config/<Name>/logs` on Linux), appended per boot; its runner's lines marked `[runner]` |
| The service, Linux                       | `journalctl --user -u <id>-runner.service` (journald adds its own time too), its lines marked `[runner]` and `[cortex]`           |
| The service, macOS                       | `<runner's data dir>/logs/runner.log`, marked the same way                                                                        |
| Started by hand (`--cortex`, `--runner`) | the terminal                                                                                                                      |

`installLogStamp` (`apps/server/src/logging.ts`) wraps the console when `runServer` starts a server, and only then:
`--version` (which self-update compares exactly) and the other one-shot commands print as they did. The runner inside
a Cortex's process is started inside `withLogPrefix("[runner]", …)` (`localRunner.ts`), an `AsyncLocalStorage` scope that
its timers, pollers and requests inherit, and so are the service's parts.

Secrets are kept out of the log as far as patterns can. Every string or error a stamped line carries goes through
`scrub`, as does `logInfo(log, tag, msg)` (`integrations/util.ts`), which modules use for their info lines: credentials
in a URL (`https://***@host`), a token in a link (`#token=***`, a T3 pairing link), bearer tokens, JWTs and GitHub or
API keys are masked. An object passed to the console is printed as it is, so log strings, not request or config
objects. Prompt text is never passed to a log. `info` is optional on a module's `Logger`, so a fake that only warns
still fits.

The PR poller's `[git] polled N of M PRs in R reads` is at debug, and written only when the number of PRs it polls
(M) changes: an idle runner polling the same PR every 20 seconds used to fill its journal with it.

#### Reading a machine's log

Each running server keeps the last 2000 lines it wrote in memory, masked. `GET /fleet/log` (`FLEET_LOG_PATH`, behind the `logs` capability) gives a runner's, over the machine's connection, for
[`logs --machine`](cli.md#logs) on the command line. The runner masks them itself, so what leaves it has no secret in it. This computer's runner shares its Cortex's process and log, so
for it that is Cortex's log, with the runner's own lines marked `[runner]`. A runner from before this is asked to update first.

#### What each side records

Each step of machine work is one `info` line, on both sides, so a run on a machine can be followed from the two logs
alone. A line is written when something changes (a connection goes up or down, a job starts or ends, a login
changes), never for a repeat of the same state. Tasks are named by `taskLabel`, jobs and runs by their kind, id and
task, never by their prompt; a span is `elapsed()` (`8s`, `12m 5s`, `4h 3m`).

| Side    | Tag         | Lines                                                                                                                                                                                     |
| ------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cortex  | `[fleet]`   | A task set to run on a machine, taken back, moved to another, handed back by itself, and what a machine kept of it (`sync.ts`)                                                            |
| Cortex  | `[fleet]`   | A machine's log that can't be read, once, and read again with how long it was down and how many rounds failed (`sync.ts` loop); a catch-up before a job is judged (`silence.ts`)          |
| Cortex  | `[fleet]`   | A job started and how it ended, with its time; its first failed try with the grace left, reached again, given up after the grace; a run read again after a restart (`remoteWork.ts`)      |
| Cortex  | `[fleet]`   | The connection's state when it changes (`link.ts`); the version a machine runs when it changes, and each update asked (`index.ts`)                                                        |
| Cortex  | `[fleet]`   | Cortex's settings and Sail's settings when they are sent                                                                                                                                  |
| Both    | `[sail]`    | Each Sail run started, and how it ended: status, time, session id, cost, error (`engine.ts`)                                                                                              |
| Runner  | `[fleet]`   | Cortex's first read of its log since the runner started, and its first after a gap of over two minutes (`<board> is back after 4h 3m`), never the reads between                           |
| Runner  | `[fleet]`   | A job started, done, failed with why or cancelled, with its time (`runnerWork.ts`); the settings and Sail's taken                                                                         |
| Both    | `[fleet]`   | A connection the machine opened: up, refused with why, down (`connections.ts`, `outward.ts`); on the runner each reason once, not every try                                               |
| Service | `[service]` | Each part of the [service](#the-service) started, switched off, waiting for its runs, or why it can't start, once (`supervisor.ts`)                                                       |
| Service | `[update]`  | An update of Cortex: copying, trying the new version, done, or going back and why (`updates/service.ts`)                                                                                  |
| Runner  | `[update]`  | A self-update waiting for runs, starting, downloading (or the release already there), checked and unpacked, made current (`selfUpdate.ts`), beside the warnings when it fails or restarts |
| Runner  | `[t3]`      | Cortex connecting the runner's T3 Code: the state it ends in, or why it failed (`runnerInteractive.ts`)                                                                                   |
| Runner  | `[logins]`  | The logins whose state changed since the last check, in one line (`gh ok → logged-out`), and a project's push check when its state changes (`logins.ts`)                                  |

### Identity

A machine is its `instanceId`: the random id in `<data dir>/instance-id` that every data dir gets on first start
(`apps/server/src/instance.ts`, also what the [backup repo](backup.md) tells machines apart by). It never changes
and nothing else identifies a runner: not its address, which moves, and not its name, which the user picks.

### The machine API

What Cortex says to a runner is under `/fleet/`, apart from Cortex's own API. The descriptor and the update request
stay under `/machine/`, where they were before the feature was called Fleet: they are what two servers with different
protocol versions still say to each other, so that the older one can be updated
([ADR 0024](../decisions/0024-sail-fleet-logbook.md)). Schemas and paths are in `packages/contracts/src/fleet/fleet.ts`,
`workingCopies.ts`, `machineJobs.ts`, `machineProjects.ts` and `machineSail.ts`.

Every call but the descriptor comes over the connection the runner opened ([below](#a-machine-that-connects-by-itself)):

| Route                           | What it does                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `GET /machine/descriptor`       | Who this server is. The only one the runner's listener answers                                                            |
| `GET /fleet/session`            | Which board the call came from, since when, and the descriptor                                                            |
| `DELETE /fleet/session`         | Cortex letting go of the machine: it stops connecting                                                                     |
| `GET /fleet/status`             | Version, platform, runs in flight, logins, readiness, checkouts, and where an update is ([below](#status-and-logins))     |
| `GET /fleet/log`                | The last lines the runner wrote, masked ([Reading a machine's log](#reading-a-machines-log))                              |
| `POST /machine/update`          | Cortex asking the runner to update to a version ([below](#updates))                                                       |
| `GET /fleet/changes`            | Cortex's read of the machine's log ([below](#the-change-log))                                                             |
| `POST /fleet/jobs`              | Cortex starting work: a run, a command, a script, or an operation with no task ([below](#work-on-the-machine))            |
| `GET /fleet/jobs/:id`           | Cortex reading a job until it ends; `DELETE` once it has the outcome, which also cancels a task-less job still going      |
| `POST /fleet/tasks/:id/code`    | What the task's code has there ([choosing the machine](#choosing-the-machine), `machine_status`)                          |
| `POST /fleet/tasks/:id/stop`    | Ends what works on the task there ([below](#stopping-a-running-task))                                                     |
| `POST /fleet/tasks/:id/give-up` | The task has left the machine: stop, push what is left, say what was done ([below](#the-old-machine-gives-up))            |
| `POST /fleet/tasks/:id/clean`   | A finished task: remove its worktrees that hold nothing to lose ([below](#handing-a-finished-task-back))                  |
| `POST /fleet/links/status`      | How the sessions and T3 Code threads started there are doing                                                              |
| `PUT /fleet/settings`           | Cortex's settings the machine works by, the providers in use and their CLI paths there ([ready for](#ready-for))          |
| `POST /fleet/providers`         | Its agent CLIs, their models, plan limits and the user's MCP servers ([plan limits](plan-limits.md#each-machines-report)) |
| `PUT /fleet/sail`               | Cortex's Sail settings and the machine's limits ([below](#sail-on-the-machine))                                           |
| `POST /fleet/transcript`        | A page of the transcript of a session that ran on the machine                                                             |
| `PUT /fleet/attachments/:id`    | An image pasted into a launch, for the session there ([images](#images))                                                  |
| `POST /fleet/t3`                | Cortex acting in the machine's T3 Code for a task ([below](#t3-code-on-the-machine))                                      |
| `POST /fleet/t3/connect`        | Connecting the machine's own T3 Code with a pairing link or token ([below](#connecting-it-from-the-board))                |
| `POST /fleet/sessions`          | A CLI session the machine starts in tmux for a task ([below](#terminals-on-the-machine))                                  |
| `POST /fleet/sessions/detached` | The launch dialog's options there, opening such a session again, and a session that plans several tasks                   |
| `GET /fleet/projects`           | Each project's folder there, and clones of a repository to suggest ([below](#projects-on-a-machine))                      |
| `PUT /fleet/projects/:id`       | Check a folder for a project's checkout there, and record it unless a dry run                                             |
| `DELETE /fleet/projects/:id`    | Forget a project the board no longer has ([below](#projects-on-a-machine))                                                |
| `POST /fleet/folders/remotes`   | Which of Cortex's folder projects' folders have a repository by now ([below](#projects-on-a-machine))                     |
| `GET /fleet/projects/:id/t3`    | Whether its T3 Code has the project's checkout ([below](#its-project-in-t3-code)); `POST` adds it                         |
| `DELETE /fleet/stores/:boardId` | A board the server deleted: its store there goes ([several boards](#a-machine-for-several-boards))                        |
| `POST /fleet/server-moved`      | Cortex moved to another address ([below](#when-the-server-moves))                                                         |

Every call about a task carries it (`CarriedTask`, `packages/contracts/src/fleet/carriedTask.ts`: the task's summary and its
project as the machine finds its folder), since the machine keeps no copy
([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)).

```json
{
  "id": "<id>",
  "instanceId": "bf549746-2379-4a1c-98c5-6cb10f70aafb",
  "name": "devbox",
  "version": "1.4.2",
  "protocolVersion": 3,
  "role": "runner",
  "capabilities": [
    "status",
    "update",
    "runs",
    "t3",
    "sessions",
    "checkouts",
    "…"
  ],
  "paired": true,
  "updatesWithApp": false
}
```

`name` is the machine name from Settings (the hostname unless changed). `protocolVersion` is
`MACHINE_PROTOCOL_VERSION`: Cortex and a runner exchange anything beyond the descriptor and the update request only
when `machineProtocolCompatible` says so, whatever their app versions. Raise it when a change would make an older peer
misread a newer one: 3 came with runners that run no Sail engine, whose `MachineSailConfig` a runner of 2 refuses, so
such a runner is told to update instead of syncing nothing; 5 came with limits that are only how many agents run at
once, whose settings a runner of 4 refuses. `targetBranch` among the capabilities says that a runner starts and reviews work
from a task's named [target branch](github-prs.md#target-branches): one without it would take the default branch, so it is sent
none of that work and the board says it needs an update (`machineWait`). `capabilities` lists what the runner can do (`CAPABILITIES` in `http/routes/fleetApi.ts`); Cortex
drops the ones it doesn't know, and checks one before a call a runner from before it would refuse. `paired` says the
runner works for a board now. `updatesWithApp` is true for the runner inside a Cortex
([Cortex](cortex.md#this-computers-runner)), which nobody else updates; a runner from before it leaves it out, which
reads as false. An older version's runner inside a board server cloned its projects by itself and leaves out
`checkouts`: Cortex says so as `clonesProjects` (`fleet/cortex/index.ts`), which the project folders, checks,
picking and the T3 Code line go by ([gone](#a-board-that-was-also-a-runner)).

The guard treats `/fleet/*` and `/machine/*` on a runner by its own rules ([architecture](../architecture.md#the-guard)):
a call that came over the connection is let in as the board it came from (`asConnected`, read with
`machinePairingOf(c)`); at the listener, everything but the descriptor is a 401, and the descriptor needs no `Origin`
at all and a `Host` that is an address, a local name or a `*.ts.net` name.

### The board's client

`fleet/cortex/fleetClient.ts` sends Cortex's requests to a machine, over the connection the machine opened
(`connection://<device id>`). Each call:

1. **Reads the descriptor** and stops unless it is a runner of ours with the expected instance id (`wrong-machine`)
   on a compatible protocol (`protocol-mismatch`). An answer is trusted for 30 seconds before it is asked again.
2. **Sends the request** over the connection, which is the credential. A machine that no longer works for this board
   is `revoked`.

`FleetClientError.reason` is what callers branch on. `request` takes `{ anyProtocol: true }` to skip the protocol
check, which only the update request uses.

### Connecting a machine

Cortex keeps its machines in the `fleet` table (`services/machines/fleet.ts`): the runner's instance id, a name, a prefix, its
route, and what it last said of itself (version, protocol version, platform, logins, when). Which machines a board
works with is in no backup. How each is reached right now is not stored; `fleet/cortex/` holds it in memory and
`GET /api/fleet` returns both together.

There is one way in: the machine [joins with a code](#joining-with-a-code) and opens the connection itself
([below](#a-machine-that-connects-by-itself)). The desktop app's **Use this computer** joins this computer the same way
([desktop](desktop.md)).

**The prefix** is one to three capitals or digits starting with a letter, suggested from the name (`devbox` → `D`,
then `DE`, …) and unique among the board's machines. It isn't a setting: a task's number shows it once the task has run
there ([where a task ran](#where-a-task-ran)). Machines of older versions numbered the tasks they made while their
board was away with it ([numbers given by a machine](#numbers-given-by-a-machine)), so once a task carries it
(`prefixFixed`) it can't change.

`DELETE /api/fleet/:id` tells the runner to stop connecting when it can be reached, revokes its credential, takes its
tasks back by force (each logs `released` with `forced: true`), ends the runs Cortex still has going there, and forgets
the machine. The runner stays installed: `<id>-server service uninstall` on the machine removes it.

A Cortex run from source has version `0.0.0`, which no release carries, so it asks for no updates and the add window
has no install command, unless `brandEnv("RELEASE_URL")` names a folder or server holding the release files (what
`pnpm server:package` writes into `apps/server/release`); the install command then downloads from there and passes
`--base-url`.

### The Cortex page

Settings › Cortex (`components/settings/cortex/`) is `GET /api/fleet` as one page for Cortex and every machine connected
to it. The top half, a **map** or a **list**, only picks what the settings below are for: Cortex itself, or one machine.
Only machines are on it, never browsers or phones, which are [devices](cortex.md#devices). The data is refetched on
`fleet.changed`, which the server publishes on every change to a machine or its connection, so nothing on the page
polls. Map or List is remembered per device (`useCortexPage`). Below 560 px the map's cards are too small to read, so the
page has the list only, with a **Map** button in its top bar that opens the [large map](#the-large-map).

**What a machine shows** (`machineView` in `machines.logic.ts`) is its name, an icon for its [kind](#status-and-logins)
and one line: Offline, Connecting…, Needs an update, Access revoked, what needs fixing (its one problem in a few words, or
"3 things to fix"), "2 agents running", Ready, or No new work. The view holds only that, so a report that changes none of
it redraws nothing.

**The agents running** (`agentsAtWork`, by contracts' `countAgents`) are those at work on the machine for every board,
however they run and whoever started them:

- its headless agents, as it reports them (`agentsInFlight`): its runs, and the operations that run an agent (`agent` in
  `MachineOperationSpec`: a review, a ticket import, a checklist's draft, a fix with agent). A clone, a check, a command or a script is none. A
  runner from before `agentsInFlight` is taken at its `runsInFlight`;
- the T3 Code threads and terminal sessions linked to the tasks it holds, on any provider (`linkedAgents`).

Each agent counts once. A run's own session or thread is that run. A session inside T3 Code is paired with a thread at work
on the same task and of the same CLI (the thread snapshot's `harness`, from T3's provider instance; one not known may be
any), one session to a thread. A session that only says it is open (Copilot CLI's, or a Codex one whose log doesn't say more) counts until it is closed in a
terminal. T3 Code keeps it open long after the conversation is over, so there it may be paired with a thread that isn't at
work too, and that pair is no agent; one left without a thread counts.

`runsInFlight` is what an [update](#updates) waits for, and no count of agents: it has every job, and a T3 Code run ends
once its thread has started. Each board keeps its part between reads (`fleet/cortex/agentsAtWork.ts`), reads it again
after a task or a run changed, and publishes `fleet.changed` on every board only when an agent there did. When a run, or an
operation that runs an agent, starts or ends, every board also asks the machine for its status at once, as each keeps its own copy of it. A list of the machines
takes the boards' parts once, however many machines there are.

**The map** (`CortexMap.tsx`) has Cortex in the middle, saying where it runs: on this computer, on another one, or in the
cloud (`cortexHome`, from `cortexOn` in the response and whether the browser is on that computer).

- **Layout** (`mapLayout.logic.ts`): up to eight machines are cards fanned out below Cortex, whose lines never cross and
  never run behind another card. From nine they are lights on rings, a constellation, and those that need something carry
  their name. Close in the lights are boxes, from where the closest two have room for theirs (`boxesAt`), and a line shows
  only from the last box in its way to its own (`clearStretches`), so none runs behind another.
- **Drawing.** Each machine is a DOM button, so it takes the pointer, the keyboard and a screen reader. The sky, the lines,
  the light on them and Cortex itself are one canvas (`useMapSky.ts`, and `drawCore.ts` in contracts, which the
  [sign-in pages and the desktop app's own](appearance.md#the-cortex-look) share). The canvas stops while the map is
  out of sight or wholly behind the large map's settings, and stands still with reduced motion. It draws 30 times a second
  while only its lights move, and every frame while the camera does. Clouds, still stars and orbits are a picture kept
  until the camera moves, and Cortex's glow is on the canvas too: an element that animates has the whole map put together
  again on every frame.
- **Pointing.** Lights are easier to hit than they are big, so far out the places to click them overlap: the closest light
  to the pointer is the one meant (`nearestSpot`). A name means its own machine, except right on another's light. Cortex's own name
  takes no clicks there, as lights can sit under it.
- **The camera** (`useMapCamera.ts`): dragging moves the map, and the wheel or a pinch zooms at the pointer until the
  lights become cards. The page scrolls as usual when the pointer is off the map. The camera writes each machine's
  position itself, outside React and without an inherited CSS variable, which would restyle everything inside every
  machine on each frame. Machines that come and go, also as agents start and stop under a filter, leave the zoom and place as they were. Another
  size, or lights that turn into cards or back, keeps the middle of the view, as far in as the new map goes (`cameraFor`). It starts over only when the user changes what is shown (`chosenOnMap`).
- **By keyboard** the map is one tab stop, always a machine that matches the search and filter: the arrows go from match
  to match, Enter picks, `+`, `-` and `0` zoom.

**Search and filters** (`MachineSearch.tsx`) show from nine machines, on the map and the list alike: a search over name,
note and system, then All, Working, Needs attention and Offline with their counts. On the map the machines that don't
match dim. The funnel, off at first, takes them off it instead.

**Above both** there can be a line (`PageLine.tsx`): a [move of the server](server-moves.md), or in the desktop app
[Use this computer](desktop.md#use-this-computer).

**Cortex's settings** (`CortexDetail.tsx`) are its address, the [time zone](cortex.md#time-zone) and
[Move server](server-moves.md).

**One machine's settings** (`MachineDetail.tsx`):

- **Status** (`MachineStatus.tsx`): how it is in one line, then only what needs the user ([Ready for](#ready-for)), its
  version when there is something to say of it ([updates](#updates)), and whether it may be a new install of a machine that
  is gone ([replacing](#replacing-a-machine)).
- **Settings**: Name; [Colour](#a-machines-colour); Note; **Takes new work** ([Yes, Only tasks I pick it for or No, for every board](#a-machine-for-several-boards)); **Agents at
  once**, once there are two machines or it has a number of its own ([limits](#sail-on-the-machine)); **Tasks its agents create**, which is its
  [trust](cortex.md#machine-trust), except on this computer's own runner; **Agents here can pass on your yes**
  ([a yes passed on](cortex.md#a-yes-passed-on)); **Share session history**
  ([transcripts](#sessions-usage-and-transcripts)); and **Can manage Cortex** for each desktop app signed in on that machine
  ([who can](cortex.md#who-can-manage-cortex)). The app says which runner it is beside and nothing checks it, so the row says
  that and names the device it changes. There is no row where no app is signed in.
- **This computer**, in the desktop app on Linux or a Mac and only on the machine it runs on: **Keep this computer connected when the app is
  closed** ([desktop.md](desktop.md#when-the-app-is-closed)). It is the app's, not the board's.
- **On this machine**: a line each for what is set elsewhere, its Providers and its [projects](#projects-on-a-machine), and
  its T3 Code, which opens the window that [connects it](#connecting-it-from-the-board).
- **Remove…** asks first, and says the runner stays installed and how to remove it. This computer's own runner has none: it
  is part of the server.

**Links to a machine** (`machineAnchor`, `server.fleet.machine.<id>`) open the page with that machine picked
(`pickedByTarget`). **Add machine** is the [join-code window](#joining-with-a-code).

The server's sentences are shown as they are (`error`, a login's `detail`), so what the user is told to do is written
once, where the cause is known.

#### A machine's colour

Every machine has a colour (`machines.color` in `server.sqlite`, `Machine.color`), the same on every board, so a card shows
which machine has its task. It is a hue, 0 to 359, and the theme sets the rest.

- **It gets one as it joins**: the first of the 12 swatches that no other machine has (`nextHue`, which boards use too), and
  after 12 they repeat. It keeps it when it joins again, and when [a new install takes its place](#replacing-a-machine).
- **The owner picks another** under **Colour** (`PATCH /api/fleet/:id`): a button with the machine's letter as its cards have it
  opens the swatches labels and boards have. Two machines
  may share one.
- **It shows** on [a card's number](board-layout.md#where-a-task-runs-on-the-card-and-panel) and on the "on Engine" label of
  Sail runs and usage (`MachineLabel`). Sessions and threads name their machine in plain words, as
  [the task's page](../reference/style.md) keeps colour for what needs you. A usage row keeps only the machine's name, so it is found by that,
  if only one machine has it.
- **Violet** stands for a machine the board no longer has. **Neutral** is any machine's mark until the machines have loaded. The map stays in one colour, so what needs attention stands out.

#### The large map

The expand button on the map opens it in a window of its own over Settings (`LargeMapWindow.tsx`), with exactly the Settings
window's place, size and corners (`AppWindowViewport` and `APP_WINDOW_FRAME_CLASS` in `AppRouteModal.tsx`), so on a phone it
fills the screen as Settings does. The app stays dimmed around it, and a press there closes the large map, not Settings.

- **It is the same map, moved.** `CortexPage.tsx` draws it into an element of its own, which `MapSlot` puts in the page or
  in the window. The picked machine, search, filter, zoom and place come along both ways: the layout is seen through
  a view the size of what holds it, and a zoom is relative to all of it fitting there (`homeFor`, `cameraFor`).
- **Picking** a machine or Cortex opens its settings in a panel over the map, and a machine that would be under the panel is moved
  clear of it. Closing the panel goes back to what was in view before, all of the map or a place in it, unless the user moved it since
  (`cameraBeside`). Below 720 px the panel covers the map (`settingsCoverAll`).
- **Escape** takes one layer a press (`nextLargeMap` in `largeMap.logic.ts`): the panel, then the large map, and only then
  Settings. In the search it clears that first.
- **Focus** stays inside, and goes back to the button that opened it.
- **A [move of the server](server-moves.md)** has its line there too, as one can be started from Cortex's settings in the
  panel.

### Routes

A machine's route (`MachineRoute`) is a single kind, `socket`: the connection the machine opens to Cortex, with the
credential (`deviceId`) it opens it with. It is made and replaced only by the machine connecting; nothing in the API
edits it.

`fleet/cortex/link.ts` is one machine's link, and `tunnel.ts` opens its route:

- The route is used once it answers **as the expected instance**; one that answers as another machine fails like one
  that doesn't answer.
- A route that fails waits before its next try: 2s, 4s, 8s, doubling up to 5 minutes.
- Every 30 seconds the route in use is checked.
- `POST /api/fleet/:id/check` tries it now, whatever its wait.

What a machine's `connection` says:

| Connection     | Meaning                                                              |
| -------------- | -------------------------------------------------------------------- |
| `connected`    | Connected, working for this board and on its protocol version        |
| `connecting`   | Not tried yet                                                        |
| `unreachable`  | The machine isn't connected now; it is tried again. `error` says why |
| `needs-update` | Connected, on another protocol version ([below](#updates))           |
| `revoked`      | Connected, but its credential was revoked: add it again              |

`routeStates` has the route's own state (`active`, `standby`, `connecting`, `failed` with its error and next try).
`integrations.fleet.request(id, path)` is how the rest of the server talks to a machine: over its connection, and only
while it is `connected`.

### A machine that connects by itself

A Cortex in the cloud can't reach a computer at home, and one behind a router can't be reached from elsewhere. So a
machine opens the connection itself ([ADR 0027](../decisions/0027-runners-connect-outward.md)), and Cortex sends its
calls back through it. It is the only way a machine is reached.

**Joining** takes [a code from the board](#joining-with-a-code). The credential the machine gets for it is an ordinary
[device](cortex.md#devices) of the kind `runner`.

`connect` (`cli/connect.ts`) asks the board who it is, refuses when the machine already works for another, and writes
`connection.json` (address, credential, the board's id and name) in the runner's data dir, readable by the user only
(`privateFile.ts`: mode 0600; on Windows a protected DACL with one entry, Full control for the SID of the user the
process runs as, taken from its token rather than looked up by name, set in one update by Windows PowerShell and read
back by SID. A new file gets it before it holds anything, and a write that can't set it fails and leaves the old file.
The first time a process reads a file, its DACL is set the same way in place: no inherited entry or one granted by name
survives, and the file isn't written again, so a read can't undo another process's write or `connect stop`. A failure
there is logged and tried again on the next read; the DACL is never made wider, though one that failed only at the
check read back may already be restricted. The runner keeps a connection it
couldn't save what the board's welcome said in memory, and warns). The runner looks at that file every 2 seconds, so it needs no restart. `connect status` says how the connection is and
`connect stop` ends it and forgets the credential. The
command works on the runner `HOME` and `PORT` name, else the one `RUNNER_HOME` and `RUNNER_PORT` do, else the installed
service's, else the default (`runnerCommandConfig` in `config.ts`), so what a command says to run next works from a bare
shell, and joining again there doesn't make a second machine; `setup` always connects the service's runner, which doesn't go by `RUNNER_HOME`.
What `connect` and `setup` tell the user to run next names the folder (`HOME` set to it) when the plain command, or the
service, would go to another runner (`connectCommand`), and an install to start the service again brings the settings it
has that the shell lacks, such as its port (`howToStart`). `connect status` and `connect stop` never make the folder or open the runner's database.

**A script** can make the credential itself (`POST /api/devices {"kind":"runner","name":"…"}`, or **Make a credential by
hand** on the [Sign-in & devices page](cortex.md#the-devices-page)) and pipe its `token` into `connect <address>`. The machine has
to join within [10 minutes](cortex.md#devices), or the credential ends. It is refused as an argument, which every user of
the computer can read.

**Addresses**: https to anywhere, plain http only to loopback or the tailnet (`addressKind`, `http/peers.ts`). A
Cortex at a LAN address therefore needs https in front of it.

**On the wire** (`packages/contracts/src/fleet/fleetConnection.ts`, `fleet/shared/socket.ts`). `GET /fleet/connect`
upgraded to a WebSocket, with the credential in `Authorization: Bearer`. A message is a head in JSON, its length
before it, and the raw body after it. A body over 128 MiB is refused and the call fails; the largest there are, a
session's transcript and a pasted image, stay far below it.

```text
 machine                                              Cortex
 GET /fleet/connect, Upgrade ─────────────────────►   device of the kind runner, not revoked
   ◄── request GET /machine/descriptor                who are you
 response ────────────────────────────────────────►   is the credential yours
   ◄── welcome {board, protocolVersion, asks}         (or refused {message})
   ◄── request GET /fleet/status, POST /fleet/jobs …
 response ────────────────────────────────────────►
 ask {id, board, method} ─────────────────────────►   an agent's tool call, an image, which task a number names
   ◄── answer {id, ok, error?}
 heartbeat {status: "ready", load}, every minute ─►
```

- **The runner answers through its own app** (`asConnected` in `http/guard.ts`), so no route exists twice. It serves
  `/fleet/*`, the descriptor and the update and nothing else (`servedOverConnection`), and before `welcome` the
  descriptor alone.
- **Both ends ping** every 30 seconds and drop a connection that doesn't answer. The runner opens another, after 2
  seconds and then twice as long each time up to 5 minutes; after a refusal it waits the 5 minutes at once. A machine
  that doesn't say who it is within 10 seconds is closed, not refused, so a slow handshake tries again on the usual
  wait.
- **The runner says it is there** once it is welcomed and every minute after (`heartbeat {status: "ready"}`,
  `HEARTBEAT_EVERY_MS`), with its load ([Any machine](#any-machine)). A ping is answered by the socket alone; this comes
  from the server, so one that hangs goes quiet. What follows when it stops is
  [disconnected machines](#disconnected-machines).
- **A credential belongs to the first machine that uses it** (`admit` and `joined` in `fleet/cortex/index.ts`).
  Refused: another machine with it, and a machine whose earlier credential still works, unless the new one came from a
  code. Revoked, it can be replaced by a new one, and the machine stays the same one with its tasks.
- **A new machine** is named after its credential, or after its host when it joined with a code, and gets a suggested
  prefix.
- **Cortex takes asks** ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)). Its `welcome`
  says `asks: true`, which the runner writes in `connection.json` (`cortex`), and the machine then sends
  `ask {id, board, method, chosen?}` with the params as its body; Cortex answers `answer {id, ok, error?}` with the result as the
  body, in any order. Cortex answers only on the connection in place, after `welcome`, with the credential still active,
  and only for a board that lists the machine (`boards/boardMachines.ts`, `fleetSync.ask`); board `null` is the one the
  machine knows the server by. Once that board is archived or deleted, `findTask` finds nothing
  there, so a task of another board is still that board's alone. Anything else for it is refused when the runner had Cortex choose the
  board (`chosen`), so a call never lands on another board when its own is archived on the way. A runner from before
  `chooseBoard` is answered by the only board that runs, and refused while several do or one couldn't be opened. Any other archived or deleted board finds nothing either, so its store left on the machine never holds up a number; one that couldn't be opened is still asked, and refuses. The methods are `callTool` ([tools on a machine](#tools-on-a-machine)), `attachment` (a
  task's image, for an agent there), `findTask` (which task a reference names, for
  [routing among boards](#a-machine-for-several-boards)), `chooseBoard` (which board a tool call is for,
  the same; the server answers it, for no board, and says it can with `choosesBoard: true` in `welcome`), `boards` (the server's boards in a line, null while it has one; the server's to answer too), `taskLinks` (a task's links now, for
  [stopping](#stopping-a-running-task) it), `callRunTool` and `findRunPr` for a run Cortex sent
  ([asking the board](#asking-the-board)), and `startCheck`, which a Start planned run Cortex sent asks as the last
  word before its agent launches: Cortex answers with Start planned's own rule (`startRefusalOf`, no second agent
  beside one still linked to the task and not known to be done, and Sail still wanting the start, [Sail](sail.md)),
  only for a run it sent that machine, and refuses one whose task was moved or taken from it since; `startGrant`,
  a job's [start lease](#the-start-lease); and `runCommand` and `followCommand`, a [command](cli.md#agents) an agent there runs in a
  terminal, and how it is doing, which the server answers for whichever board it is about. The [files](cli.md#files) of such a command go over HTTP with the machine's credential. The runner gives each ask a time limit (a minute, ten for the long tools) and
  fails every ask waiting on a socket that drops (`CortexUnreachableError`, `fleet/runner/cortexLink.ts`), noting
  since when Cortex is out of reach.

**Ending it.** `DELETE /api/devices/:id` revokes the credential and drops the connection at once; every send checks it
again (`services.devices.active`). Removing the machine from the Fleet tells the runner to forget the board, and revokes
its credential. `connect stop` on the machine ends that side only: the board still lists it. Agents at work on a machine
whose credential is revoked carry on there, and their calls answer `UNAVAILABLE`.

**One board per runner**: a runner that works for one server refuses to connect to another.

#### A board on the user's network

A Cortex with `local` sign-in listens on `127.0.0.1`, so a machine elsewhere can't connect to it.
`brandEnv("CORTEX_BIND")=private` makes it listen (however it is started: `localCortexEnv` sets `BIND` from it) on every interface, dropping a
connection unless both its ends are loopback, a private range or the tailnet (`acceptsPeer` in `http/peers.ts`).
Another computer then gets in only with a device's credential, or to `/fleet/join` (`http/publicGuard.ts`,
[Cortex](cortex.md#local-sign-in)).

A reverse proxy for https on Cortex's computer reaches it over loopback, so have it forward `/fleet/connect`,
`/fleet/join` and the paths of [command files](cli.md#files) (`/api/commands/files*`, `/api/commands/*/file`) **only** (under the board's `/b/<id>`, which the window's hint adds: `proxyPaths` in `joinMachine.logic.ts`). Without the last two a machine works, but its
agents can't import or export a board file. Cortex lets those through under the proxy's name and headers (`http/publicGuard.ts`). It
refuses anything else a proxy forwards with its own Host or forwarding headers, but one that sends neither (nginx's
plain `proxy_pass`) looks like this computer, whose callers are the owner ([Cortex](cortex.md#local-sign-in)).

The Add machine window says when other computers can't connect yet, and changes nothing (`joinAddress` in
`GET /api/fleet`: the tailnet address of a Cortex with `local` sign-in, or a cloud Cortex's public one, and whether it
listens there). A cloud Cortex's address is `fixed`; a local Cortex's is only filled in, and the window has a field to
enter another, such as an https proxy's, which the line then uses (`JoinMachinePart.tsx`).

#### When the server moves

When the Cortex a machine connects to [moves](server-moves.md), the old one calls `POST /fleet/server-moved {url}` over
the connection. The runner (`followServer` in `serverMoves/hosting.ts`) asks the new address who it is with its own
credential (`GET /fleet/connect`), and only if it answers as the same server, with the board the file names, rewrites
`connection.json` with the new address; the credential stays. A rollback sends it back the same way, and a machine that
reaches the new host only after the rollback is sent back when it connects there, for a week.

A machine in the background service can also be where the server goes: its runner answers
`GET /fleet/server-move` (its tailnet name from `tailscale status --json`, the service's Cortex port, what that Cortex's
data dir holds), starts the new Cortex for the move, relays the move's calls to it, and at the switch hands it to the
service, which runs that Cortex with the runner inside it from then on. After the week it deletes the old copy when the
new host asks (`DELETE /fleet/server-move/old`).

### Joining with a code

The user clicks **Add machine** and pastes the one line it shows on the machine
([above](#one-line-that-installs-and-joins)). It joins the way `connect` does, which is all a machine with the runner
needs ([ADR 0031](../decisions/0031-a-machine-joins-with-a-short-code.md)):

```text
$ <id>-server connect https://board.example.com K7P4-9QXM
This machine connects to desk from now on, as engine.
Connected.
```

Left out, the code is asked for, or read from standard input. Case and the dash don't matter.

```text
 Cortex                                           machine
 POST /api/fleet/join-codes  → code
                              GET  /fleet/join  ◄─── which board is this
                              POST /fleet/join  ◄─── {code, machine: {instanceId, name}}
 a `runner` device for that install ──────────────►  connection.json
                              GET  /fleet/connect ◄─ from here on as any machine
 joined, within 10 minutes: the install's older credentials are revoked
```

- **The code** (`services/machines/joinCodes.ts`) has eight characters, works once and for ten minutes. Only its hash is kept, in
  memory: a restart cancels it, and so does making another. Every code that doesn't work gets the same answer, and ten
  wrong ones in a minute from one address get none.
- **Who makes one**: the owner (the signed-in browser, or this computer with `local` sign-in). No tool does.

| Route                              | What                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `POST /api/fleet/join-codes`       | A new code. The only answer that has it                                                                |
| `GET /api/fleet/join-codes/:id`    | `waiting`, `taken` (swapped, not connected yet), `joined`, `expired` or `cancelled`, and which machine |
| `DELETE /api/fleet/join-codes/:id` | Cancels one nobody has used                                                                            |
| `GET /fleet/join`                  | Open to anyone: the product, the instance id and the protocol version                                  |
| `POST /fleet/join`                 | Open to anyone with a code, but never to a browser: an `Origin` is refused                             |

**A machine is its install**: the instance id in its data dir, not its name. The id is no secret (`GET /api/fleet`, the
runner's descriptor), so a code never takes the place of a machine whose credential still works unless the join shows
that credential (`connect` sends the one it has, only to the address `connection.json` saved it for: any address
can answer with the board's id), and never of [this computer's runner](cortex.md#this-computers-runner),
which only Cortex's own in-process code joins as (`joinCodes.take`). As it connects, a credential a code gave takes the
place of one that still works only if its join proved that one (`joinCodes.mayReplace`, from the device's `replaces`,
kept with the new credential so a restart or newer codes don't lose it): two codes swapped for one new
install before either connected can't displace each other. That runner is the owner under `local` sign-in by
the credential its `connection.json` names, not by its instance id (`services/machines/machineTrust.ts`).

| What joins                                 | What happens                                                                                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| An install the board knows                 | It gets its place back, with its name, prefix and tasks, once it shows the credential it has, or that one is revoked |
| Another install, with a name the board has | A machine of its own, "engine 2", which may [replace the old one](#replacing-a-machine)                           |

**The window** (`AddMachineDialog.tsx`, `JoinMachinePart.tsx`) makes the code as it opens and asks after it every 2
seconds (`state/joinCodes.ts`). It leads with the one line to paste (`joinCommands` in `joinMachine.logic.ts`), then the
code's countdown and **New code**; the `connect` command, the code alone (for `setup`, or `connect` when it asks), and
**Use this computer** for a machine with the desktop app are behind **Already installed?**. Closing it cancels a code nobody used. Once
somebody has used the code it says who is connecting and then who joined, with Remove for the wrong machine and Replace
for a new install of a lost one. It makes no code while other computers can't reach Cortex at the address
([a board on the user's network](#a-board-on-the-users-network)); the variable that sets the address is behind an
info. **Make a credential for your own script** makes a credential by hand.

`joinBoard` (`fleet/runner/join.ts`) is the machine's side without the command, for code to call: a Cortex joins
its own runner with it ([Cortex](cortex.md#this-computers-runner)).

### Replacing a machine

A wiped or reinstalled machine is a stranger to Cortex: it joins as "engine 2", beside an "engine" that never comes
back. `POST /api/fleet/:id/replace {machineId, instanceId}` puts it in the old one's place (`services/machines/replacements.ts`).
The window offers it once the machine has joined, and the machine's status later on. Only the user does it: the name is a
hint, as two computers can share one, so the confirmation asks whether the old install is gone.

**Refused**, with what to do, while the old machine isn't [disconnected](#disconnected-machines), and while the new one
holds tasks or has a run going: its own, one Cortex sent it, or a held task's whose agent went there (`sail.hasRunsOn`). `replaces.refusal` on the new machine in `GET /api/fleet` has the reason.

**The old record stays** and takes over the new install's id and connection, in one write. So everything that names it
stands: name, prefix, note, limits, the projects, tasks and automations set to run there, by name or in a [list](#several-machines)
(`withMachineReplaced`), a change to an automation that waits for a yes included, and approvals, unless the choice has changed since (`approveMachineReplaced`). Open pages hear of each project and task whose choice was rewritten. The old install's credentials are
revoked, and its runs end as Cortex last knew them, those of tasks whose agents went there included. Asked twice, the second does nothing.

**It keeps its place everywhere.** The record left is the live machine, so it is read, asked and listed like any other:
its agent CLIs, their models and plan limits, the settings Ask,
[board access](mcp.md#board-access) and [server moves](server-moves.md), which count it and tell it the new address.
`replacedAt` only says when the new install took the place; nothing may leave a machine out for it.
What a board kept of the old install's agent CLIs no longer counts, on any board, and the new one is read and sent the
board's skills as it connects.

**Its tasks stay with it** (`holds.comeBackReplaced`): no copy was lost, as there was none. A task that had started gets
Sail off and an attention request saying that work never pushed is gone and that it goes on from what was last pushed,
once its project is set up on the new install. Nothing starts by itself.

**What can't carry over** was only on the old disk: each project's folder, the agents' logins, T3 Code and work that was
never pushed.

### Status and logins

While a machine is connected Cortex reads `GET /fleet/status` on every check and keeps the answer:

```json
{
  "version": "1.4.2",
  "platform": "linux-x64",
  "runsInFlight": 0,
  "agentsInFlight": 0,
  "logins": [
    { "name": "claude", "state": "ok", "detail": null },
    {
      "name": "codex",
      "state": "missing",
      "detail": "`codex` isn't on the runner's PATH."
    },
    { "name": "gh", "state": "ok", "detail": null },
    {
      "name": "git",
      "state": "logged-out",
      "detail": "git has no way to push to GitHub. Run `gh auth setup-git` on the machine, or add an SSH key to GitHub."
    }
  ],
  "update": { "state": "idle", "targetVersion": null, "error": null },
  "selfUpdate": true,
  "t3": { "state": "connected", "detail": null },
  "pushes": [
    {
      "projectId": "<the board's id>",
      "title": "aboard",
      "transport": "https",
      "host": "github.com",
      "state": "failing",
      "detail": "HTTPS push to github.com has no credentials. Run `gh auth setup-git` on engine (gh is logged in), or use an SSH remote.",
      "command": "gh auth setup-git"
    }
  ],
  "os": { "id": "arch", "name": "Arch Linux", "packageManager": "pacman" },
  "readiness": [
    {
      "id": "tmux",
      "group": "cli",
      "state": "missing",
      "detail": "CLI sessions run in tmux there, so they keep going when the terminal closes.",
      "fix": { "command": "sudo pacman -S tmux", "where": "machine" }
    },
    {
      "id": "cli:claude-code",
      "group": "cli",
      "state": "ok",
      "detail": null,
      "fix": null
    }
  ],
  "sudo": "asks",
  "timeZone": "Europe/London",
  "checkouts": [
    {
      "projectId": "<the board's id>",
      "title": "aboard",
      "path": "~/Projects/aboard",
      "state": "ready"
    }
  ]
}
```

A runner needs its own logins; Cortex only reports what is missing. `fleet/runner/logins.ts` checks them on the
runner, with the service's `PATH`: a login that isn't `ok` at most once a minute, so signing in shows soon, and one that
is every five minutes (`LOGIN_OK_CACHE_MS`), as each check starts a program:

| Login    | How it is checked                                                                                                                                                                                              |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude` | `claude auth status` exits 0                                                                                                                                                                                   |
| `codex`  | `codex login status` exits 0                                                                                                                                                                                   |
| `gh`     | `gh auth status` exits 0                                                                                                                                                                                       |
| `git`    | git has a credential helper (gh's counts only while gh is logged in), or `ssh -T git@github.com` is greeted; replaced on the page by [each project's push](#pushing-from-each-project) once there are projects |

Each is `ok`, `logged-out`, `missing` (not on the `PATH`) or `unknown` (the check didn't finish), with a sentence
saying what to run. The git check is about GitHub only, where the board's pull requests are. The checks start
programs and one may reach for the network, so the status waits at most 4 seconds for them and otherwise answers
with what was last known (`unknown` the first time); the check carries on for the next read.

`t3` is the machine's own T3 Code ([below](#connecting-it-from-the-board)); a runner from before `t3Connect` leaves
it out, and a state Cortex doesn't know drops only that part, as an unknown login does. `timeZone` is the zone the
machine's clock goes by.

`kind` is what the machine is, for its icon: `laptop`, `desktop` or `server`. `fleet/runner/machineKind.ts` finds it once as
the runner starts, from the case the system reports (SMBIOS chassis type, on Linux and Windows) and whether it has a
battery (Linux and macOS). A virtual machine and Windows Server are servers; Linux inside Windows is a desktop.
Cortex keeps the last answer (`fleet.kind`), so an offline machine still shows as what it is. It is null when the runner
can't tell, and absent from an older one; either shows the server icon.

#### Pushing from each project

The `git` login above passes on any credential helper or SSH key, which says nothing about the URL an agent actually
pushes to: Engine had an SSH key GitHub accepted, but its checkout of the project pushes over HTTPS, where it had no
credentials. So once the runner has projects, `pushes` checks each one in its own checkout
([projects on a machine](#projects-on-a-machine)):

- The transport and host come from `git remote get-url --push origin`.
- The check is `git push --dry-run --no-verify origin HEAD:refs/heads/<brand id>-push-probe`: it asks the host for
  write access and sends nothing, and `--no-verify` keeps the project's pre-push hook out of it. `ls-remote` wouldn't
  do: reading a public repository needs no credentials.
- It runs in the agents' environment (`childEnvironment`) with every way of asking for a password off, since nobody
  sits at a runner: `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=true` (so `core.askpass` or `SSH_ASKPASS` never opens a
  window), `SSH_ASKPASS_REQUIRE=never`, `GCM_INTERACTIVE=never`, and `-o BatchMode=yes -o ConnectTimeout=10` appended
  to the user's own `GIT_SSH_COMMAND` (or the checkout's `core.sshCommand`). `GIT_ALLOW_PROTOCOL` allows what a clone
  does plus a local path, never `ext::`. It gives up after 20 seconds (`unknown`).
- `ok`, `failing` (with why and the fix in `detail`, and `command` when one command fixes it), `not-cloned` (no
  folder set up there yet), or `unknown` (being checked, which the page reads as "Checking"; didn't finish; its [folder didn't
  answer](#a-folder-that-doesnt-answer); or a checkout with no commit yet, which has nothing to push and says nothing about credentials). Any host reports its real result;
  only the `gh auth setup-git` / `gh auth login` fix is GitHub's, and it names no command when gh isn't installed.
  Other failures quote git's last line.
- It never slows the status: `/fleet/status` answers with the last result (`unknown` "Being checked." at first)
  and starts a check in the background when one is due. A pass is checked again after 10 minutes, anything else after
  a minute, so a fix the user makes shows within a minute. gh's login is read only when a push fails, for the fix text.
- Nothing is fixed: credentials on a machine are its user's. The `command` is what the page offers to copy (and what
  Claude Code can run when asked to try).

`pushes` is null when the runner has no projects, and from a runner before this check; Cortex keeps it in memory
like `t3`. Each project is a check of its own, and once one of them was actually tried (`ok` or `failing`) they
replace the `git` login, which until then is all there is, and a failing one puts
"Can't push" under the machine's name, with the projects in its status.

### Ready for

A machine runs three kinds of work, and each needs different things there. Its **Status**
(`cortex/MachineStatus.tsx`) checks them up front, so the first launch isn't where a missing piece shows: one line for how
it is (`statusSummary`) with **Check now**, then only what needs the user, each with its fix, and the checks that passed
behind a button. `machineProblems` says each thing once: a CLI that isn't installed fails its login and its sessions and is
one install, the pushes one command sets right are one problem, and a machine with no project folder yet says so. Each
provider on the Providers page is one verdict too, with what the machine found (path, version, MCP, models) behind
**Details**.

| Kind            | Unlocked by                                                                         |
| --------------- | ----------------------------------------------------------------------------------- |
| Headless runs   | Each provider's login, `gh`, and git push per project ([above](#status-and-logins)) |
| T3 Code threads | The machine's T3 Code connected, with a token that allows starting threads          |
| CLI sessions    | `tmux`, and each CLI on a login shell's PATH                                        |

`machineReadiness` (`packages/contracts/src/fleet/machineReadiness.ts`) builds the groups from what the machine reported.
A group is `ready`, `partial` (one provider's login or one CLI missing), `unavailable` (nothing of that kind can run:
no provider logged in; no tmux) or `unknown` (an older runner, or not read yet).

**Only providers in use are checked.** `configuredProviders(settings, automations)` keeps the providers added and on
that something would run on a machine: a hand-off target the menus show or a custom hand-off's, and each agent
automation on at the board or a project, resolved as `resolveOperationModel` would for a task on every tier and every
custom model a label picks (the board reviewer too, while headless review is on). One whose tools name the user's own
MCP servers counts each provider that has them on some machine. T3 Code counts for a T3 hand-off, or
an automation whose runner is `t3` or `auto`. Cortex computes it (`fleet/cortex/providersInUse.ts`), lists it in
`GET /api/fleet` (`providersInUse`) and sends it beside the settings as `configuredProviders` in `PUT /fleet/settings`,
since no setting holds it. A runner keeps it in memory; one that hasn't been sent it (since a restart) checks every
provider.

**What the runner checks** (`fleet/runner/readiness.ts`) is what a login session there would find. It runs the
one check script (`fleet/runner/checkScript.ts`) the way sshd runs a session's command: through the user's own
shell (`$SHELL -c "sh -lc '…'"`, the account's shell first), so the PATH that shell's startup files set (fish's
config.fish, zsh's .zshenv) reaches it, starting from only what sshd gives a session (`HOME`, `USER`, a plain `PATH`,
…). At most once a minute while something is missing and every five minutes while nothing is (`READY_CACHE_MS`), and
`/fleet/status` waits at most 4 seconds for it, as for the logins. The script puts the
folders installers use on `PATH` (`~/.local/bin`, `~/bin`, `~/.npm-global/bin`, `/opt/homebrew/bin`, `/usr/local/bin`)
and prints a `key=value` line per finding: `tmux`, each CLI in use, the OS (os-release's `ID` and `PRETTY_NAME`, or
macOS) and the first package manager found (pacman, apt-get, dnf, zypper, apk, brew), then `checked`. The status gains
`os` and `readiness` (items `{id, group, state, detail, fix}`: `tmux`, `cli:<harness>`, and
`t3:antigravity-links`), both read tolerantly: null from an older runner, an item Cortex can't read dropped. The last
is T3 Code's Antigravity skill links ([Antigravity in T3 Code](agent-sessions.md#antigravity-in-t3-code)): reported
only where T3 Code has an Antigravity profile, `failing` while a stray file blocks a link, and read afresh at each
status rather than kept (`liveItems`: a few `lstat`s), so a repair shows at once. A failing one makes the T3
Code threads group partial. On Windows nothing runs: tmux reads as missing, since sessions there can't hold one, and the
Cortex page doesn't count it as something to fix.

**Fix commands** come from one table, `installFix` (`packages/contracts/src/fleet/machineFixes.ts`): `sudo pacman -S tmux`,
`sudo apt install tmux`, `sudo dnf install tmux`, `sudo zypper install tmux`, `sudo apk add tmux`, `brew install tmux`
(gh is `github-cli` on pacman and apk), and npm for the CLIs (`npm install -g @openai/codex`). Antigravity's `agy` isn't
on npm, so its fix is the installer Google documents (`INSTALL_SCRIPTS`:
`curl -fsSL https://antigravity.google/cli/install.sh | bash`, which puts it in `~/.local/bin` without sudo; on Arch the
AUR's `antigravity-cli` has it too), run as `bash -o pipefail -c` so a failed download fails it. Cortex never calls the
download endpoint that script uses itself, and Windows gets no fix for it. agy has no login check: it has no command
that reports one, the same as Copilot CLI. A login that is out gives its own (`claude`, `codex login`, `gh auth login`,
`gh auth setup-git`). Each is shown with Copy. The user runs it, and Cortex checks again within a minute, unless it can
run it for them ([below](#fixing-from-the-board)).

#### Fixing from the board

Some of those commands Cortex can have the machine run (a **Fix**), and some an agent there can finish without sudo
(**Let Claude Code try**). Logins that open a browser or ask for a password, and anything that needs sudo, stay the user's,
shown only as the command to copy.

- **A fix id, never a command.** A row that has one carries `fixId` (`MachineFixId`: `install-tmux`, `install-gh`,
  `install-git`, `install-claude-code`, `install-codex`, `install-copilot-cli`, `install-antigravity`, `gh-setup-git`,
  `repair-t3-antigravity-links`).
  Cortex sends the id as a task-less job ([jobs without a task](#jobs-without-a-task)); the runner looks it up in the
  same table with its own OS (`fixPlan`) and runs only a command that starts with neither `sudo`, `su`, `doas`,
  `pkexec` nor `run0`: Homebrew installs, npm installs of the CLIs, Google's installer for agy, and
  `gh auth setup-git`. Anything else is refused on both sides with "run `…` yourself"; an id outside the list doesn't
  parse. A runner older than a fix refuses its id, saying to update that runner (`fixError`).
- **`fix-command`** (`fleet/runner/fixOperations.ts`) runs that argv in the user's login shell started as the
  readiness check starts it: from only what sshd gives a session (`loginShellEnvironment`), never the runner
  service's environment, so a CLI that only the service's `PATH` finds (an nvm prefix) doesn't pass here and stay
  missing on the page. With the installers' folders on `PATH`, stdin closed and nothing that prompts
  (`GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`, `SUDO_ASKPASS=/bin/false`, Homebrew's auto-update off).
  Then the runner forgets its readiness and login checks and runs the fix's check (`fixVerifyCommand`:
  `command -v tmux`, or gh's credential helper in git's config). The result is `{ok, exitCode, output, verified}`, with
  the end of the output, secrets taken out.
- **The T3 link repair** (`repair-t3-antigravity-links`) is the one fix that is no command. Its row ("T3 Code's
  Antigravity skill links are broken") offers only **Repair**, on any OS (the `IntxLNK` placeholders are a Windows
  thing), never the agent or a command to copy. Cortex sends it as its own operation, `t3.antigravity-links.repair`
  (`t3LinksRepairOperation`), which takes no arguments: the runner finds the stray files at T3 Code's fixed link paths
  itself, checks each again and deletes it ([how narrow it is](agent-sessions.md#antigravity-in-t3-code)). Its result
  is `{ok, exitCode: null, output, verified}`, with `verified` true when no broken link is left. `fix-command` and
  `fix-with-agent` refuse its id.
- **`fix-with-agent`** runs Claude Code (`claude -p`) in the user's home with Bash and the file tools, deny rules for
  the ways of writing those five commands the rules can see (`Bash(sudo *)`, `Bash(* sudo *)`, `Bash(*/sudo *)`,
  `Bash(*"sudo *)`, …), no MCP servers (`--strict-mcp-config`, so not the board's either), only the user's own
  settings, at most 30 turns and $1, and the same no-prompt environment. Its prompt names the item, the usual command
  (and that it needs sudo), what the failed Fix printed if there was one, the rules (no root, install under the home
  folder, put a folder on `PATH` in `~/.profile`) and the check that means done. The check runs again when it ends. It
  runs on Claude Code's default model, so it adds nothing to `OperationId`.
- **What keeps the agent from becoming root.** The deny rules match commands as written, so they are a guard rail.
  - **On Linux** the agent starts under `setpriv --no-new-privs` (util-linux): no setuid helper (sudo, su, doas,
    pkexec) can raise its privileges, whatever sudoers or doas.conf say. Without `setpriv` it doesn't start.
  - **Everywhere** it runs only where becoming root asks for a password, with nothing that could give one. The
    runner's readiness check (`SUDO_CHECK_SCRIPT`, through the login shell, stdin closed) says `passwordless` for
    `sudo -n true`, for `sudo -n -l` (which lists without a password only when some entry is NOPASSWD, as in
    `NOPASSWD: /usr/bin/apt`), for `doas -n true`, and for membership of the docker, lxd or incus-admin groups, whose
    sockets are root; `asks` otherwise, or `none` with neither sudo nor doas there. It is sent as `sudo` in
    `/fleet/status` and shown as `Machine.fixes.sudo`, and believed for 30 minutes, since a `sudo -n` that wants a
    password is logged as a failed attempt. `fix-with-agent` asks again just before it starts and refuses
    `passwordless`, and an answer it couldn't get.
  - Not covered: polkit rules that let this user act as root without authenticating (run0, systemctl) are rare on a
    machine nobody is logged in to, and aren't probed.
- **What is offered** is `fixOffer(machine, row, fixFailed)`: Fix where the plan is one Cortex may run; Fix with
  agent only where Fix can't do the item (it needs sudo, the package manager isn't known, or that Fix failed), never
  on Windows, with the machine's Claude Code logged in and sudo known to ask for a password (or not be there).
  Otherwise `agentOff` says why. `gh auth setup-git` is offered only once gh itself is logged in. Cortex checks the
  same before it sends anything (`fleet/cortex/fixes.ts`).
- **On the page** (`problemFix` in `cortex/machines.logic.ts`, `fixes.logic.ts`) each problem has one thing to do: the
  button that has the machine run its fix (Install Codex, Fix it, Repair), else the command to copy with **Let Claude Code
  try** under it where the agent is offered. After a Fix failed the agent comes first, as the same command would likely
  fail the same way. A running fix takes the button's place with Stop, and one that failed says so under the problem with
  its output. A login in a browser, or a runner without `prerequisiteFixes`, has only the command.
- **On Cortex**, `POST /api/fleet/:id/fixes {fix, mode: "command" | "agent"}` starts one and answers 202;
  `GET /api/fleet/:id/fixes` lists them (`MachineFixProgress`: running, done or failed, the output, whether the
  check passes); `DELETE /api/fleet/:id/fixes/:fix` cancels one still running (the job's processes are killed) or
  forgets one that ended. They are kept in memory, the last of each fix. A Fix that failed is remembered (with what it
  printed) until a Fix of that item works, or its result is dismissed, so the agent stays offered, and told it, after
  an agent's try fails too (`commandFailed` on each entry). A Fix whose command exits 0 while the check still fails
  (npm installing outside the login shell's `PATH`) counts as failed. When one ends Cortex reads the machine's status
  again, so the page shows the check's new answer at once.
- **Versions.** A runner says `prerequisiteFixes`; `Machine.fixes` is null for one that doesn't, and nothing is
  offered on it. In a sandbox, `PUT /api/demo/fleet/:id/fixes` sets what the list shows.

`POST /api/fleet/:id/readiness` reads the machine's status again (a read under 15 seconds old is reused), which the
page calls when the machine is opened and from Check now.

**Before a session is offered.** `cliSessionAvailability(machine, harness)` turns a CLI session off, with the reason,
only when a check says it can't open: Windows, tmux missing (all CLIs), or that CLI missing (that one). A machine that
isn't connected, a stale check or an older runner turns nothing off, and the launch's own check still runs. Where it
shows:

- The hand-off menu and Fix in → on a task that runs on a machine (`useTaskHandoffClis`, `SessionLaunchItems`) offer
  each provider added and shown; one that can't open stays in place, greyed, with the reason and an
  link to the machine's settings under it, and choosing it opens them. T3 Code threads stay offered as before.
- The launch options for such a task report the CLI with `available: false` and its `reason`, which the launch dialog
  shows.
- The Run on picker keeps the machine a choice, since its runs and threads still work, with "Connected · no CLI
  sessions until it's fixed"; the closed row badges it **No CLI sessions**.

In a sandbox, `PUT /api/demo/fleet/:id/report` lays a report over what a machine said (logins, pushes, T3 Code,
OS, readiness, fixes), so each state can be seen without a machine in it; `null` clears it.

### Updates

Cortex decides the version; a runner never updates by itself. After each check, a Cortex whose own version is newer
than the machine's sends `POST /machine/update {"version": "<Cortex's>", "now": false}`, and the runner
(`fleet/runner/selfUpdate.ts`):

1. waits while it has runs in flight, looking every 15 seconds (`waiting`). `"now": true`, from
   `POST /api/fleet/:id/update {"now": true}`, doesn't wait: the restart ends those runs;
2. downloads the tarball for its own platform and the checksums from that version's release, and checks the
   SHA-256 (`downloading`). The URL is built on the runner from the version; the request can't name one;
3. unpacks it beside the running release and runs its launcher with `--version`, which must print the version
   asked for;
4. moves `current` over to it in one rename, deletes releases older than the one it is leaving, and exits with
   code 75 (`restarting`). systemd (`Restart=on-failure`) and launchd (`KeepAlive` on a failed exit) start the
   runner again, now through `current` on the new release. It [always ends](#how-the-process-ends), whatever it was
   reading.

Steps 2 to 4 are `releaseInstall.ts`, which [Cortex's own update](cortex.md#cortex-updating-itself) uses too.

A failure anywhere before step 4 leaves the running version as it was and reports `failed` with the reason. Cortex
doesn't ask again by itself after a failure; `POST /api/fleet/:id/update` does. The exception is a release that isn't ready: when
its checksums, which [go up last](releases.md#the-servers-checksums-last), answered 404 (`failedBeforeReady`), Cortex asks again after
ten minutes (`UPDATE_AGAIN_MS`), for as long as that is why it fails. The answer to the request and
`GET /fleet/status` both carry where the update is (`MachineUpdateState`).

The runner inside a Cortex is never asked: it is part of Cortex and updates with it. Its descriptor says it updates with the
app it is part of, the machine's status says to update that app, and it answers 409 if asked anyway. On a protocol mismatch it is `needs-update`
like any machine, with nothing exchanged, until the app there is updated.

Only a runner the install script installed, running as its service, can do this: the script's layout is what gives
it a `current` to repoint, and `brandEnv("SERVICE")=1`, which `service install` sets, is how it knows something
will start it again. Any other answers 409, and its machine shows `selfUpdate: false`.

#### How the process ends

`process.exit` waits for Node's file threads, so one in a call that never returns (a dead network drive, a macOS pop-up
nobody answers) kept a process that had closed everything, and its service couldn't start the next one. Every way out of
`run.ts`, for Cortex as for a runner, therefore goes through `endProcess.ts`:

1. everything is closed, the databases included. A process that is to start again gives that 60 seconds, then ends
   without the rest; a stop is limited by whoever asked (launchd after 25 seconds, systemd after 90);
2. file calls and DNS lookups still going get 2 seconds. With none left, which is nearly always so at once, it is
   `process.exit` with the code;
3. with one left, the log says what, with the folder when it is one `folderReads.ts` waits for. The `exit` handlers run,
   and the process ends itself by a signal: SIGKILL for a failure or an update, which systemd and launchd start again as
   they do for the code, SIGTERM for a stop, a clean end to systemd. The first process of a container gets
   no signal from itself, so it becomes `sh -c "exit <code>"`.

An error nobody caught ends the same way, with no wait and nothing closed, as before. To launchd any signal is a failure: a service it
unloads (`service uninstall`, an install) stays down all the same, but one stopped with a plain `kill` while a read is stuck starts again.
A synchronous call that never returns holds the whole process, this included.

A machine **newer** than Cortex is left alone (`versionState: "newer"`): going back would run old code on a
database the newer version has migrated. Cortex is the one to update. Every way in holds to it: the install
script stops, before it downloads anything, when the runner already on the machine is newer than the version asked
for; `POST /api/fleet/:id/update` answers 409 for a newer machine, and a runner answers 409 to a version older than
its own.

**Insiders.** The runners follow Cortex, pre-releases included: a Cortex on `1.5.0-rc.1`
([Insiders](releases.md#insiders-pre-releases)) moves its machines to `1.5.0-rc.1` too, since a runner has no channel
of its own and Cortex and its runners stay on one version. Versions compare as semver (`compareReleaseVersions`,
and the install script's own check): `1.5.0-rc.2` before `1.5.0-rc.10`, and every rc before its release. So once
Cortex leaves Insiders, its runners stay on the rc with it until a normal release passes it, and then both move on.

**Protocol mismatch.** A machine whose `protocolVersion` Cortex can't talk to (`machineProtocolCompatible`)
keeps its connection and gets `needs-update`. Nothing is exchanged with it: its status isn't read,
`fleet.request` refuses, and Cortex refuses every ask from it (`asksTaken` in `connections.ts`), as a runner asks
nothing of a Cortex of another protocol (`outward.ts`). Its welcome still carries `asks`, which is also how a machine
knows its server is Cortex (`cortex` in its connection file), and a machine never forgets that on a welcome of another
protocol that leaves it out: so while it waits for its update it still keeps no task copies and tells its agents it
needs an update, not that it isn't connected. The one request still sent is the update, which is how the mismatch ends, so
**`UpdateMachineRequest` and `MachineUpdateState` must stay readable by every version**: add optional fields, never
change or remove one.

### Listening beyond loopback

A runner listens on `127.0.0.1` and needs nothing else: it opens its connection to Cortex, and the agents on its
machine reach it at loopback. `brandEnv("BIND")=private` is still read: the runner then listens on every interface,
IPv4 and IPv6, and drops a connection before anything is read unless both its ends are loopback, a private range or
the tailnet (`acceptsPeer` in `http/peers.ts`). Another computer gets only the descriptor: everything else under
`/fleet/` and `/machine/` comes over the connection, and every other route is refused to a peer that isn't loopback,
whatever `Host` it sends. `server.json` and the service still name `127.0.0.1`, so local tools and agents on the machine
are unaffected. A proxy on the machine that forwards to it is refused the same way when it adds a forwarding header
(`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`).

On Cortex it opens the paths machines join and connect at, for other computers on the user's network
([a board on the user's network](#a-board-on-the-users-network)).

### Held tasks

A machine keeps no copy of a task ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)). Cortex
is the one writer: every call an agent on the machine makes goes to it ([tools on a machine](#tools-on-a-machine)),
and every piece of work Cortex sends carries the task. A **hold** only records which machine a task runs on now:
Cortex's `task_holds` row (`services/machines/holds.ts`). The task's summary carries `hold: {machineId, machineName, since}`,
which the card and the panel show as `On <machine>` (the panel's chip and the card's number,
[below](#choosing-the-machine)), and `get_task` says `Held by:`.

```text
 Cortex                                                         runner
 holds.place: task_holds row, logged handed_over
 POST /fleet/jobs {project-run, carriedTask} ───────────────►  worktree from origin, the run's agent
   ◄── GET /fleet/jobs/:id: updates (session, thread), result
 the agent's tool calls ◄─────────────── ask {callTool} ───── agent on the machine (127.0.0.1/mcp)
 POST /fleet/tasks/:id/clean, holds.unplace ────────────────►  worktrees with nothing to lose removed
```

- **Placing it.** Starting a task, or a session or thread on it, records the hold (`fleetSync.handOver` →
  `holds.place`, logged `handed_over`), with nothing sent: no prepare, confirm or copy behind it. It is refused for an
  epic, a manual or archived task, a task its owner hasn't [approved](cortex.md#approval), a machine that doesn't work
  for this board, isn't connected or needs an update, and a project with no folder there ("choose its folder there under
  Settings › Projects"). Two hand-overs of one task at once are refused (`handingOver`).
- **An agent on a machine starting a task there takes it.** `move_task` passed on by a machine, of a code task no
  machine holds, from Backlog or Planned to In Progress or Review, places the task on that machine and moves it in one
  write (`fleetSync.moveFrom`): the work is there already. It starts nothing there and uses none of its slots. The
  project's or epic's default doesn't matter, nor Any machine or No machine on the task. A task whose own Run on names
  another machine isn't moved (CONFLICT): the agent is told to start it there with `start_task_thread` or ask the user.
  When the machine can't take the task (not approved, no folder for the project, takes no new work), the move goes
  through and the result says why the task is on no machine. A move to Done, and a call straight to Cortex, place
  nothing. The task is placed before it is moved, as a local review round opens only for a task on a machine.

### Tasks on a machine of Cortex

While a machine holds a task, Cortex still has the task and does everything to it; the machine does the work it is sent.

- **Edits apply on Cortex at once**, wherever they come from: the web app, an agent on any machine, a poller. Nothing
  is queued for the machine and nothing waits for it.
- **Work carries the task.** Every run of a held task goes as a `project-run` job with `carriedTask` (the task's
  summary), and sessions, T3 threads, terminals, stops and clean-ups carry a `CarriedTask`. The machine maps the project
  to its own folder (`workingCopies.carried`), makes the epic branch from what came, and starts the run with the
  runner the task asks for (T3 Code or headless; a terminal runner becomes headless). What a run records of the task,
  its session or thread, comes back in the job's updates (`agentSession`, `t3Thread`) or in the answer
  (`MachineSessionResult.session`, `CarriedThread`), and Cortex links it. In case that answer is lost, the machine also
  sends the link itself as a passed-on `link` call (`fleet/runner/carriedLinks.ts`), tried again while Cortex
  can't be reached (5 and 30 seconds, 2 and 10 minutes, then every half hour for a day) and dropped at Cortex's answer,
  a refusal too. `link` is idempotent, so a link that arrives both ways is one link, and whichever comes first, a thread
  Cortex links as a follow-up stays one (`links.add` sets the role on a thread linked before without it). A follow-up
  thread whose answer was lost is linked without the role, which `link` can't set. A thread that plans several tasks is
  linked as one both ways: the machine says so beside the call's arguments (`planning`), as it says a session's `tmux`.
- **Cortex's Sail runs every automation of the task** ([Sail on the machine](#sail-on-the-machine)).
- **The machine's limit holds them.** An agent run of a task on a machine, or set to run on one, starts only when the
  machine has a free slot: the engine asks `machineAgentsFull` for the machine `cloudPlacement.countsOn` names. The run
  counts toward that machine while it goes, by where the task is. `sail_runs.ran_on_id`, set as the run is recorded or
  sent (`sail.ranOn`, for a machine picked on Any machine) and kept when the task leaves the machine, says where it ran.
- **Review.** Cortex keeps a task's [review rounds](local-review.md#a-task-a-machine-holds): its watchdog nudges the
  task's T3 thread on the machine (`withMachineThreads` sends the message as a job), then runs the board reviewer there
  through the task-less operation `review.task` (`contracts/reviews/reviewJobs.ts`, `fleet/runner/reviewOperation.ts`),
  with the task's images and under the round's own job id, so a round sent again while it runs there joins it.
- **Its sessions' and threads' status is read from the machine.** Nothing on the machine links them, so after each read
  of its log Cortex asks for the status of the sessions and T3 threads linked to its tasks there
  (`POST /fleet/links/status`, `LinkStatusRequest`), read as the machine's own pollers read them
  (`agentSessions.statusOf`, `t3.threadStatus`), and stores each on its link. Two harnesses' sessions with one id are asked
  about in separate requests, as an older runner answers with the id alone, and a thread's status goes only to a link that
  names the runner's T3 Code environment, where the runner says which it is. When the machine can't say, nothing is judged
  that pass; when only its T3 Code can't, no task with a thread there is. Of a Planned task's, a quiet thread that a
  connected machine couldn't say anything of is stored as heard from nobody, and a session not known to be at work as
  `unknown` (`links.readFailed`), so [Start planned](sail.md#start-planned-tasks-which-agents-count) waits for the next read that can. Those of epics and of Backlog and Planned
  tasks are asked about too, by the machine their links name (`links.namingMachine`): no machine holds an epic, and such a
  task's agent may plan it on another machine than it will run on, or before any has it. An archived
  epic's, and those of a task that left these columns, only until they read quiet; one of an open task that was never read
  is asked about too, as it may have been planned and started before its chat was read. Once a machine is removed or replaced by a new install, nothing reads the old install's links again, so those of
  epics, Planned and held tasks that said an agent works become `unknown`, or `idle` for a thread (`holds.forgetInstall`).
  That `idle` is stored as heard from nobody (no `syncedAt`), as when a task leaves its machine, so Start planned goes on
  waiting for the thread until the machine, asked again as the task is Planned, says it is quiet. Its give-up report alone
  isn't enough: a thread that waits on its subagents isn't stopped, and the report doesn't say so. Nothing asks a machine
  that was removed or replaced, so there only unlinking the thread frees the task. What was quiet already keeps its last
  word. A session does so only on a Planned task, where one in an app that only said it is open becomes an `idle` heard
  from nobody, and goes on going by its thread, or `unknown` when no quiet thread there was read as late as it was.
- **Archiving, deleting and moving it** to another project happen at once, as for any task. An archived task is let
  go like a finished one ([below](#handing-a-finished-task-back)).

The server can't [move](server-moves.md) while a machine holds one of its tasks: the move names the machine, and the
owner takes the task back first.

### The change log

A runner still keeps an ordered log, `change_log`, which Cortex reads: what the machine's own Sail engine ran
(`run` entries), the notifications it raised (`notice`, with `{resolve}` for what it marked read), and `repo_pr`,
another person's pull request its Sail reviewed before [ADR 0044](../decisions/0044-cortex-decides-every-run-of-work-without-a-task.md).
On a machine of Cortex the engine is given no work of its own ([Sail on the machine](#sail-on-the-machine)), so the log
is mostly empty. Entries of the kinds a machine wrote of the copies it once kept (`state`, `created`, `released`) are
passed over.

Cortex reads it with `GET /fleet/changes?after=<last id applied>&wait=<ms>` (`fleet/cortex/sync.ts`), one loop per
connected machine. The runner holds the request open for `wait` (8 seconds; to
[the moment its other boards' end](#one-machine-many-boards)) while it has nothing to say, and answers the moment the
log grows. Each answer also says which revision of Cortex's Sail settings and of its settings
the runner has (`ChangesResponse.sail`, `settingsRevision`), so a Cortex that restarted, or a runner whose database was
replaced, is set right on the next round. `services/machines/holds.ts` `apply` takes one answer in one write:

- Entries are applied in id order, each once: the position (`fleet_sync.applied_log_id`) is written in the same
  transaction, and an entry at or before it is skipped. The runner drops entries once Cortex asks for what comes after
  them. `epoch` names the log, a random id made with the runner's database, so a replaced database starts again from
  the beginning.
- A `run` is kept under the same id with `machine_id` and `machine_name` set (`sail.keepFromMachine`); a `notice` is
  raised by Cortex's own switches and dedupe key; a `repo_pr` is kept as Cortex's
  ([other people's pull requests](cortex.md#other-peoples-pull-requests)).
- An entry Cortex can't read stops replay there. The loop then waits as for a machine it can't reach (2 seconds,
  doubling to 30) before asking again, and says so in the log once.

After each read that left nothing more to read, the loop runs the hand-back pass for that machine
([handing a finished task back](#handing-a-finished-task-back)).

### The log's format

Every entry carries the format it was written in (`CHANGE_LOG_FORMAT`, `packages/contracts/src/fleet/workingCopies.ts`;
format 3 is the one with the Sail and Logbook names). A runner can hold days of entries while Cortex updates itself, so
**Cortex reads every format ever written**:

- Raising `CHANGE_LOG_FORMAT` needs a function in `CHANGE_LOG_UPGRADERS` that turns the format before into the new
  one, and a new entry in `packages/contracts/src/fixtures/changeLogFormats.ts` with entries as the new format
  stores them. `readChangeLogEntry` runs the upgraders in a chain.
- A fixture is never edited or removed, and an upgrader is never removed. `workingCopies.test.ts` fails when a
  format has no fixture or no upgrader, and reads every fixture as the current format.
- A field added without raising the format must be optional: unknown fields are dropped when read.
- The other way round (a runner updated before Cortex) is refused, not guessed at: replay stops at the first entry in
  a format newer than Cortex knows, keeps its position, and carries on once Cortex is updated.

#### After a wake

When Cortex boots or wakes from suspend, anything that judges a held task waits until each machine's log has been read
since: the quiet-task, waiting-thread and unblocked [reminders](notifications.md), and an automation that looks over a
whole project (`judgesHeldTasks`, set on Orchestrate), whose project candidate is skipped unrecorded while any of its
tasks waits.

`fleet/cortex/freshness.ts` keeps, per machine, how the latest round of `pump` ended and when it began:
log read through, more to read, or the machine not reached. It also keeps when Cortex last woke: boot, or a gap of
more than two ticks between the Sail engine's passes. A machine's held tasks are judged again once the latest round
that began since the wake read its log through, or once every round has failed for two minutes (`OFFLINE_AFTER_MS`)
since the wake, or since the last round that reached the machine: an offline machine leaves nothing newer to wait for.
A round that began before the wake doesn't count. An entry Cortex can't read counts as read through, because replay
stays stuck there until a fix. The wait is usually one poll, a few seconds, and its end starts a pass of Sail.

### Choosing the machine

Where a task runs is a property of the task (`packages/contracts/src/fleet/runOn.ts`): its own `runOn` (a machine's id,
`any`, a [list of machines](#several-machines), `here` for no machine, or null to follow), then its epic's, then its
project's, then no machine. A machine the board no longer has counts as no choice; a list whose machines are all gone still is one. The server reads it in one place, `services/machines/runOn.ts` `taskRunsOn`; the web
app with `resolveRunOn` too (`components/task/runOn.logic.ts`).

- **Setting it.** `PUT /api/tasks/:id/run-on {runOn, handOver?, approving?}` (`tasks.setRunOn`, which logs `run_on`) and
  `PATCH /api/projects/:id {runOn}`. An agent sets it only to the machine the user named, or the several
  (`machine`, `machines` and `exceptMachines` on the [MCP tools](mcp.md#machines)), and that never hands over. A manual or archived task has none, and an unknown machine
  is refused. An epic has one for its tasks ([Any machine](#any-machine)), never `here`.
- **Only a machine with the project's folder.** A new choice of a machine known not to have the project's folder
  ([projects on a machine](#projects-on-a-machine)) is refused (CONFLICT): "<project> isn't set up on <machine>: set it
  up first", or "<project>'s folder on <machine> isn't there any more: set it up again first" for one that went
  `missing`. `machineChoice` in `services/projects.ts` reads it through `ServiceDeps.machineCheckout`
  (`machineProjects.state`, from the machine's last status in memory). A machine that can't say (`unknown`: one without
  `checkouts`, one not heard from since Cortex started) is allowed, and so is any machine for a project with no
  repository; the hand-over finds out. A project keyed by a folder on a machine
  ([projects by machine and folder](cortex.md#projects-by-machine-and-folder)) runs there only. A task an agent makes keeps the
  machines the user named without the folder, and waits for it (`notSetUp`). Re-saving the choice a
  task or project already has isn't checked.
- **Locked once a machine has it.** A task that a machine holds, or that is Done, keeps its Run on (CONFLICT,
  `runOnLocked`): it stays until it is finished, pulled back or [reassigned](#reassigning-a-task).
- **Started, but on no machine.** A card dragged to In Progress or Review by hand starts nothing, so no machine has the
  task. Its Run on stays open in the panel (`goesAtPick`), and picking a machine puts the task there at once, with the
  same checks as any hand-over: one that can't take it is refused with why, and nothing is saved. As the task goes
  now, only a machine can be picked, not the project's default, No machine, Any machine or a list. The pick is the owner's
  start of the task, so it [approves](cortex.md#approval) one that waits for it (`approving`): the text as it was
  when the menu opened (`approvingFrom`), so a change since is refused. Nobody else can make it, not even on the machine
  the project or epic runs on (`approvals.assertMayPlace`). Only a menu opened on such a task sends the pick as a start
  (`handOver`, `runOnPick`). One opened before the task started only saves the choice, so if the task starts meanwhile
  the pick is refused (CONFLICT) and nothing is approved or placed.
- **The pick only says where it will run** ([ADR 0029](../decisions/0029-a-cloud-boards-pick-only-says-where.md)).
  Before the start `launchOn.choose` only saves the pick, whatever state the machine is in, so an
  edit before the start never waits on a machine. The task goes to its machine when Sail starts it (`handOverFirst`)
  or when a session or thread is started on it from the board, Planned as well as Backlog
  (`handsOverAtLaunch(task, inCloud)`). Until then the machine can change freely; after that it is a reassign.
- **Handing over at start.** Cortex's runner is wrapped (`fleet/cortex/startOn.ts` `handOverFirst`,
  `handOverAtStart`): a Start planned run (or a Task sessions run Orchestrate asked for) of a task that resolves to a
  machine and isn't held records the hold as `sail` first, then sends the run to the machine with the task. On Any
  machine the machine is picked there ([below](#any-machine)). A machine that went away during the hand-over ends the
  run skipped with its key released (`MachineWaitError`), so Sail starts the task once the machine is back.
- **Handing over at launch** ([ADR 0020](../decisions/0020-code-location-and-session-location.md)). A thread or session
  started from the hand-off window, a custom hand-off or `start_task_thread`, on a task no machine holds that resolves to a machine hands
  the task there first (`fleet/cortex/launchOn.ts`, around `startT3Thread`, `startSession` and the custom
  hand-off launcher; `start_task_thread` goes through `launchTask`, which uses the same `around`, and asks
  `startsOn` first so it and `epic_overview` name the same machine). Before it hands over, `check` refuses with why: the
  machine isn't connected; the project's folder there is `not-set-up` or `missing`; for a CLI session, a runner without
  `detachedSessions`; for a T3 thread, a runner without `launchHandOver` or a T3 Code that can't start threads
  (`machineT3Unavailable`). One launch at a time hands a task over; a second meanwhile is refused. A launch that fails
  after that takes the task back and the error ends "#N was taken back from engine."; a thread or session the machine
  did start before the failure stays there. The dialog's options for such a task are the machine's: the CLI session's
  from `POST /fleet/sessions/detached`, and the T3 thread's from the machine's T3 Code by the board's project id
  (`POST /fleet/t3 {op: "projectOptions"}`).
- **A session on another machine than the one holding the task** (`moveCheck`, `moveThenLaunch`): the hand-off window's
  machine chip for a session that writes code (`sessionWritesCode`, `customHandoffWritesCode`) lists the machines, and
  the line under the strip (`moveStatus`) says what a pick would do. A task a machine holds is refused there: "Reassign
  it from the task's panel first", since that machine keeps no copy to read the task's code from, and a reassign stops
  it and has it push. The check also refuses a machine that can't take the task, a Sail run queued or running for it,
  and an agent at work on it where the code is. A session or thread of a started task linked on a machine it has since
  left (`leftBehind`) isn't its agent any more, and Open in terminal refuses it with why (`agentSessions.resume`,
  `movedAway`).
- **What the board shows.** The task panel's chip beside Status picks the machine before the task starts: a menu of
  the project's (or epic's) default, **No machine** ("Stays on the board until you choose one"), **Any machine**, **[Several machines…](#several-machines)**, then
  the machines under **Ready** with the project's folder there, **Needs setting up** (a **Set up…** button, with a reason only when there is one more specific) and
  **Can't be reached**, each with its note. Once held it is the hold ("On devbox", "devbox · offline") with Pull back
  and [Reassign](#reassigning-a-task) in its popover; the popover says whether a held task has started there
  (`heldSinceText`). On a started task no machine has, the menu lists the machines alone under "Goes there as soon as you
  pick", with one that can't take it now off and saying why (`canPlaceNow`, `placeOptions`); the hand-off window's strip,
  whose pick is only saved, doesn't offer it. The tooltip names the folder the task works in there: the project's checkout as the machine last
  reported it (`useMachineProjects`); nothing while it isn't known. The hand-off window has the same choice in the strip
  under the composer, and it saves onto the task. A card's number carries the machine's prefix (`D182`): outlined for
  a task that will start there, tinted while held, greyed and struck through while the machine can't be reached, and
  as history once it is back ([where a task ran](#where-a-task-ran)). From two machines on, or with a project on Any machine or a list, Settings › Projects has
  Runs on under Where it runs, grouped the same way. Each machine's state for the project comes from its Projects view (`useProjectCheckouts`), through
  `machineOptionOf` in contracts (`MachineOption`: `ready`, `not-set-up`, `unknown`, `unavailable`, `offline`), and
  `runOnOptions` / `runOnGroups` in `runOn.logic.ts`.
- **Setting up from the menu.** Picking a machine under Needs setting up opens the Set up dialog
  (`components/task/RunOnSetUp.tsx`) with a line saying what happens next; the choice is saved only once the folder is
  set, and Cancel keeps the old one. Until the machine's projects are read the dialog says it is asking; when they can't
  be, or don't have this project, it says why with **Try again** (`setUpProblem`, `SetUpWaiting`). The form itself, here and
  from a project's Folder row, does the same while the machine is away or its list can't be read again (`setUpBlocked`): what was typed stays, and nothing can
  be saved or cloned. Picking the current machine again drops a choice still waiting for a clone (`pickOutcome`). A clone takes a while, so the choice waits in memory (`PendingRunOn`, in the app
  shell) and is saved once the machine reports the folder ready; a clone that fails or is cancelled drops it with a
  toast. Closing the tab before then drops it too.
- **A machine that can't be reached** greys the chip and the card's prefix, and the panel says since when, with Try
  now (`POST /api/fleet/:id/check`). The agent there carries on, so this alone is no attention flag; after five
  minutes it is ([disconnected machines](#disconnected-machines)).
- **What agents see.** `get_task` says `Machine: devbox (…)` for a task that will start on one, `Held by: devbox (…)`
  once it runs there (and that it comes back by itself once finished, or when the user pulls it back), and
  `Ran on: devbox` once it is back. The choice is the user's: an agent sets the machine they name and never picks one
  ([Machines](mcp.md#machines)).

### Choosing a machine on Cortex

Cortex has no computer of its own, so every task of its board needs a machine: its own `runOn`, its epic's or its
project's. No machine owns a task before it starts; the pick only says where it will run
([ADR 0029](../decisions/0029-a-cloud-boards-pick-only-says-where.md)).

- **No machine and no default** (`needsMachine`): the card and the panel's Now say "Choose a machine", also with no machine connected, and the panel's Run on chip is
  unset; Start planned leaves the task in Planned. With Sail on for the task (its effective flag), the task
  [approved](cortex.md#approval), a repository on the project and a real choice to make (no machine, or more than one),
  it is also in Needs attention (`choose_machine`, computed in `services/summaries.ts`). With Sail off, or with one
  machine on the board, it isn't: the card says it once. A task whose [list](#several-machines) allows none of the board's
  machines is in it however many there are. The first and second machines to join (or come in from the
  server's list) publish the board's planned cards and their detail (`task.upserted`, `task.detail_changed`), an
  archived lane's left out, so open pages and panels follow, as removing one does. Its sidebar row is the badge alone, and in the panel
  it is a row of [Now](board-layout.md#now) that says why there is none (`machineNote`), with the flag's **×** while it stands.
- **The only machine needs no choosing.** With one machine connected, it is the choice of every project with a repository that has none, or whose
  machine has left (`followOnlyMachine` in `services/projects.ts`). It is saved as the project's own `runOn`, when the machine joins, when a project is made,
  when a project comes back with a task restored from a backup, and when a board opens or is restored (`placeProjects` in `boards/boardMachines.ts`), and the owner's approvals go with it. So a second machine moves nothing: projects stay on the
  first until the user changes **Runs on**, which Settings shows from two machines on (or with the project on Any machine or a list), and one made after that starts with no
  machine. With one machine that menu has no **No machine** (`projectRunOnOptions`), as the project would get the machine. When one of two
  leaves, its projects go to the one that is left. A project on Any machine or a list, one keyed by a folder on a machine and a task set to
  **No machine** stay as they are. Between several machines nothing picks one for the user.
- **A chosen machine is the only one that may run it.** There is no fallback to another. To let Cortex pick, the user
  chooses [Any machine](#any-machine) or [several](#several-machines) instead, for the task, its epic or its project.
- **Which automations run.** Start planned, Review PRs, Fix PRs, Merge ready PRs and Task sessions act on tasks a
  machine holds or can be given (`CLOUD_MACHINE_AUTOMATIONS` in `sail/placement.ts`). Orchestrate, custom automations
  and other people's pull requests run [on the project's machine](cortex.md#work-without-a-task).

### Waiting for a machine

`machineWait` in contracts says why a machine can't take a task of a project now, from what it last reported: it is
offline (or no longer works for the board), it needs an update first, the project isn't set up there, it is Cortex's own
computer and [Cortex is about to update itself](cortex.md#cortex-updating-itself), the board has no
provider switched on, or every provider the board uses is known not to work on it (`noProviderWorks`: a login out, a
CLI missing, T3 Code not connected). What the machine hasn't reported stops nothing. Null means it is ready. Free slots
are not part of it: a task that only waits for room is an ordinary Planned one (below). One function answers Sail, the
MCP tools (`fleet.waitFor`) and the web app, so they never disagree.

A task in Planned whose machine can't take it says "Waiting for <machine>" with the reason, on the chip, on the card
and to agents. Start planned checks before it hands over (`canTakeNow` in `startOn.ts`) and leaves the task alone,
with no failed run.

**Only as many as it has room for.** Start planned hands a machine no more flagged tasks than it can start
(`handsOverByRoom` in `startPlanned.ts`, `machineRoom` in `sail/capacity.ts`): its limit, less its runs and agents at work, the tasks it was
handed and hasn't started, and those on their way. The rest stay unheld, where they can be set to another machine, and
go as room frees.

### Any machine

A task can run on **Any machine** (`run_on = 'any'`, `ANY_MACHINE`): Cortex picks a ready machine with room as the
task goes, instead of the user naming one
([ADR 0039](../decisions/0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md)).

- **Where it is set.** On a task, on an epic and on a project, in the same Run on menus (`runOnOptions`). The task's
  own choice wins, then its epic's, then its project's (`resolveRunOn(task, project, known, epic)` in contracts). An
  epic's panel header has a **Run on** chip (`EpicRunOnChip` in `RunOn.tsx`), which takes a machine, Any
  machine or none and never hands anything over. Changing it updates the cards of its tasks that haven't started, and is
  part of what the owner approves ([approval](cortex.md#approval)). An agent passes on `"any"` with `machine` only when
  the user says so ([Machines](mcp.md#machines)). A project keyed by a folder on a machine refuses it.
- **When it picks.** Only as the task goes, never in Planned: when Start planned hands it over (`handOverFirst`,
  `canTakeNow` and `handOverAtStart` in `startOn.ts`, through `pickFor` in `fleet/cortex/picking.ts`), and when
  the user starts a session or thread on it from the board (`launchOn.around`, which picks once and hands over to that
  machine). Start planned counts the picks already made in the same pass (`picksFor` in `sail/placement.ts`), so two
  tasks don't both take a machine's last slot (`withinRoom`).
- **What it picks** (`pickMachine` in `packages/contracts/src/fleet/machinePick.ts`). The candidates are the board's machines
  that could take a pinned task now: ready by [`machineWait`](#waiting-for-a-machine), with the project set up, and a
  free slot by `machineRoom` and by what the machine said of itself. For Sail's start, a machine with as many agents as its limit allows (`machineAgentsFull`)
  is passed over too. A session the user starts isn't Sail's, so its pick leaves that out (`byHand`). What a machine said counts only
  its agents at work, so Cortex takes off it the tasks it handed the machine that haven't started and those it counted
  out for it this pass (`machineRoomOf`'s `pending`); otherwise a machine that says one free slot would win every task
  of a pass. It skips one whose fresh reading has its processor 95% busy or more, or 5% of its memory or less free. Of
  the rest it prefers, in order: always on over often offline; the most free slots; the most spare processor and
  memory; the name. A reading older than three minutes (`READING_STALE_AFTER_MS`), or none, loses ties and never skips
  a machine: its free slots are left out, and Cortex's room decides alone. The pick comes with its reason ("always on,
  unlike laptop (2 free slots)").
- **What a machine reports.** Its heartbeat carries `load` (`MachineLoad`): processor busy and count, free and total
  memory, read by `fleet/runner/load.ts`, and each board's store's free slots (`byBoard`): how many more agents that store
  could start now by its own limit and pause, less its agents at work, T3 threads and terminal
  sessions whose run ended included (`runnerWorkingAgents`, from its own runs and what it last read of their threads and
  sessions, a reading counting for ten minutes: Cortex asks again on every pass while it holds the task), within its turn of the machine's limit (`freeSlotsOnMachine` in `fleet/runner/share.ts`). Having no tasks, it
  can't tell a Done task's thread that still works from an open one's, so it counts both: that thread still uses the
  machine. Which threads' tasks are out for review, whose agents take no slot while they only wait
  ([Sail](sail.md#task-sessions)), Cortex tells it as it asks about them (`LinkStatusRequest.reviewing`). Cortex's own room (`machineWorkingAgents`) frees a Done task's slot, so the two can differ by such threads
  until they stop. They are keyed by board id, and `FIRST_STORE` for the store at the machine's own address. Each
  board keeps only its own store's (`ownReading`, by `addressOn`); with no store of the board there yet, it has none,
  and Cortex's room decides. Cortex keeps the last reading in memory with when it arrived, by its own clock
  (`integrations.fleet.reading`).
- **Always on.** `fleet/cortex/contact.ts` adds up, by Cortex's UTC day, how long each machine was heard from
  out of the time Cortex itself ran (`machine_uptime`, `fleet.noteUptime`). `alwaysOnFrom` counts a machine often
  offline when it was online for less than 22 of 24 hours on two of the last three days Cortex watched for at least
  12 hours. Until then it is always on.
- **The pick is not a choice.** It is kept in `machine_picks` (`services/machines/machinePicks.ts`): the machine, its name, the
  reason and when. The task's setting still says Any machine, and `taskRunsOn` answers the picked machine while the pick
  stands. Each pick is logged (`machine_picked`), and the [Logbook](mcp.md) says it in words.
- **The pick comes with the start.** Cortex starts the run on the machine itself, so a pick made by Start planned or by a
  session the user starts goes with the start: the machine never asks whether it may begin, and the pick never moves
  again. (ADR 0039 also planned a go-ahead the machine would ask for, and a re-pick of a task whose machine dropped out
  before it, which Cortex sending the start itself made unreachable; they were removed.) Only one start records a pick (`HandOverOptions.owned`, called
  once `handOver`'s guard is passed), so when Sail and the user start the task at once, the one that loses leaves the
  winner's pick as it is. A hand-over or launch that fails clears the pick (`machinePicks.failed`), so the next start
  picks again. A restart before the machine took the task drops each pick whose machine doesn't hold it
  (`machinePicks.recover`).
- **No machine to pick.** The task stays in Planned with no failed run, and goes once a machine can take it. The chip
  reads "Waiting for a machine" (short "Any") with each machine's reason in its title; `get_task` adds "It waits, as no
  machine can take it now: …"; the hand-off window's strip says "Any machine: none free". A start from the board is
  refused (CONFLICT) with "No machine can take #N now: <reason>" (`noMachine` in `integrations/cortex.ts`).
- **What the user sees.** Before it goes, the chip says Any machine, and the hand-off window's strip previews the pick
  ("Any machine: devbox", `GET /api/tasks/:id/machine-pick`, `useMachinePickPreview`, refreshed on `fleet.changed`, and read anew for each choice).
  The cards ask once for all of them, however many are in Planned (`GET /api/machine-picks`, `usePlannedPick`): the server
  reads each machine once and picks for each task from that (`pickerNow`), as it would for that task alone, and says
  which choice each pick was made by, so a card never shows the pick of a choice it no longer has. A card's closed
  hand-off menu asks for nothing of its own until the pointer or the focus is on it.
  The hand-off menu offers that machine's T3 Code and CLIs (`sessionMachine(placement, preview)`), or says why no
  machine can take it. Once picked, the chip says "Going to devbox", then the held chip, whose title says why Cortex
  picked it and whose choice Any machine was.

Work without a task (Orchestrate, custom automations, other people's pull requests) follows a project's Any machine too,
and can be set to it, or to a [list](#several-machines), on the Automations page: each run picks a machine with the same rule as it is recorded
([work without a task](cortex.md#work-without-a-task), ADR 0044).

### Many machines

With 50 machines, one of them says something about twice a second, and after an update they all come back at once. So
what follows each word of a machine may grow with their number, and never faster:

- **Ask about one machine, not for the list.** `fleet.machine(id)` and `fleet.isConnected(id)` answer for one;
  `fleet.list()` composes them all, so never look one up in it.
- **The records are kept as read** until something is written (`db/repos/fleet.ts`), so never change one you were given.
  That a machine checked in is written too, twice a minute for each. What goes by anything else of them asks for
  `allButSeen()`, which that doesn't move: which machine has a credential (`byDevice`), or may be another's new install (`candidate`).
- **A machine that only checked in tells nobody.** `heardFrom` publishes `fleet.changed` only when something shown of it
  or picked by is another than when it last answered, whatever changed it. The pages say when a machine was last heard from only once it is offline, which is an event.
- **What is on each machine is worked out once** for all of them (`plannedByMachine` in `sail/capacity.ts`), as is what a
  pick goes by of a machine whatever the task (`machineReads` in `fleet/cortex/picking.ts`) for all the picks of one request.
- **The pages read once for a burst** ([live sync](live-sync.md#web-app)).

### Several machines

Between one machine and Any machine is a list ([ADR 0054](../decisions/0054-a-task-can-run-on-some-machines-or-on-any-but-some.md)):
**Only these** ("engine or bridge") or **Any except these** ("Any but shuttle", a machine connected later included). It is
[Any machine](#any-machine) with fewer to choose from: everything there holds for a list, and only the candidates differ.

- **The value.** `run_on` holds `only:<id>,<id>` or `except:<id>,<id>`, the ids sorted (`machineListValue`,
  `machineListOf`). `isPickedByBoard` says whether the board picks the machine (Any machine or a list); don't compare with
  `ANY_MACHINE` for that. `resolveRunOn` gives the list beside `any`, for a task, an epic or a project, the first with a
  choice; lists never add up.
- **Every pick asks `fleet/cortex/pickAmong.ts`**, and so does a task's automation before it goes back to the machine the task ran on: `machinesFor` (the machines the list allows), `leftOut` (one that only takes
  tasks it is picked for, [below](#a-machine-for-several-boards)) and `noneFor` (why a list leaves none). That is a task's
  start and its preview, reviews and fixes of a task no machine holds, work without a task, reading tickets and trying a merge.
  A review or fix of a held task stays on the machine that holds it, on its list or not.
- **Saving one** (`machineChoice`, `listChoice` in `services/projects.ts`). Every machine has to be the board's. Only these
  with one machine is saved as that machine. It is refused (CONFLICT) when the project is known not to be set up on any of
  them; when it is on one, or one can't say, it is saved, and the pick skips the others with the reason. A project keyed by
  a folder on a machine refuses a list.
- **Machines that leave.** One that was removed is ignored, and the chooser says how many were. Only these with none left
  waits with "No machine left", and never falls to the epic's or project's choice (`emptyListReason`). With Sail on, a task
  whose list allows none of the board's machines is in Needs attention (`listAllowsNone`). One that was
  [replaced](#replacing-a-machine) is swapped in the list.
- **An automation's own machine** takes a list too: Orchestrate's in a project (`setOrchestrateMachine`) and a scheduled custom
  automation's (`setMachine`), and one an agent asks for with `draft_automation`. Each run goes to one of its machines, picked as it is
  recorded. Neither is refused while no project is set up on them, as one machine picked there isn't: the runs wait, and the page says why.
  In a [project that is a folder on a machine](cortex.md#projects-by-machine-and-folder) they go to that machine if the list
  allows it, and wait if it doesn't. One machine picked by itself, or Any machine, doesn't hold there: the folder's machine runs it.
- **Who may go outside it.** The owner can [reassign](#reassigning-a-task) a task to any machine. An agent on a machine the
  task's own list leaves out can't take the task by moving it (`moveFrom`), as with a task set to another machine; an epic's or
  project's list doesn't stop it.
- **[Approval](cortex.md#approval)** covers the list, and the pick changes nothing of it. An agent's change of the list takes it back.
- **What the user sees.** **Several machines…** in the Runs on menu of a task, an epic, a project, an automation and the hand-off window opens
  `SeveralMachinesDialog.tsx`, from two machines on or with a list saved before, with a row for each and what stands in its way (`severalRows`). Save is
  off, with why, while the ticks leave nothing to run on, or it is still being read whether the project is set up on any of them (`severalChoice`); an automation's saves
  either way (`unsetUp`). The chip, a project's row and the card say the list
  in a few words (`machineListText`: "engine, bridge or 2 more"), with every name in the title. A card names its task's own list or
  its epic's, not its project's (`cardListWords`). While none can take the task they say "Waiting for engine or bridge", with
  each machine's reason in the panel. The Logbook and agents get every name (`machineListPhrase`).

### A machine's note and its limit

A machine can have a **note** (`fleet.note`, up to 120 characters, e.g. "strong GPU"), edited in its settings on
[the Cortex page](#the-cortex-page). The Run on picker and `list_machines` show it. It is only words: nothing routes a task by it.

How many agents run at once on each machine (Sail's `maxConcurrent`) is Agent controls' number, unless the machine has its
own: **Agents at once** in its settings, and in the Run on picker. Both write the machine's Sail limits
(`PUT /api/sail/fleet/:id/limits`), which Cortex stores and sends to the machine with its
[Sail settings](#sail-on-the-machine). Two machines can differ: ten on a desktop, two on a small server. On a server
with several boards the number is for all of them together ([a machine for several
boards](#a-machine-for-several-boards)).

### Pulling a task back

`POST /api/tasks/:id/pull-back {force?}` (`fleetSync.pullBack`) is the user's way to take a started task off its
machine. It is refused (CONFLICT, naming the automation) while a run for the task is queued or going, unless `force`
for a machine that can't be reached; runs push their own branch. Otherwise it takes the task back as
[below](#taking-a-task-back) and sets the task to `here`, which the menu calls **No machine**: it stays on the board
until the user chooses where it runs next.

### Handing a finished task back

A finished task a machine holds is let go by itself, so it doesn't sit held for ever after its PR merged
(`fleetSync.handBackFinished`). Nothing about it shows but one Logbook line; there is no prompt, toast or confirm.

- **When.** After each read of the machine's log that left nothing more to read, the read loop runs a pass for that
  machine: not awaited, and one at a time per machine (a call during one does nothing). It runs only for a machine that
  is connected. First it tells the machine of tasks it lost while it was away ([the old machine gives
  up](#the-old-machine-gives-up)), then reads its sessions' and threads' status ([tasks on a machine](#tasks-on-a-machine-of-cortex)), 500 to
  a request until every one was asked about: when that fails, nothing is judged that pass. When only its T3 Code can't be
  asked (`threadsUnread`), no task with a thread there is judged, for a hand-back or for its merged work: one stored as
  idle may be at work by now. Such a task stays until T3 Code answers again, or you take it back. An answer for a task taken
  back or moved while it was asked brings nothing back, and neither does one for a task that gained an agent link on
  that machine since: a session started while the status was read, or while the machine cleaned up, keeps the hold until
  a later pass reads it too.
- **Which tasks.** Each task the machine holds that is archived, Done (`handBack: "done"`) or Done as won't do
  (`"wont_do"`), and that nothing still works on: no busy agent link (`agentAtWorkOn`), no Cortex run queued or going,
  and no run [given up on while the machine was away](#a-machine-that-couldnt-be-reached) still to be corrected.
- **How.** Cortex sends `POST /fleet/tasks/:id/clean` (`CleanTaskRequest`: the carried task, the head commits of its
  merged PRs as `mergedHeads`, and the worktrees of the runs that went to that machine, `sentTo` or `ranOn`: another
  machine's run may name the same path), then drops the hold (`holds.unplace`, logged `released` with `handedBack` and
  what was kept). A reply that comes late releases nothing: a task reopened while the machine cleaned up keeps its hold,
  and one taken back or moved meanwhile isn't released again (`holds.unplace` compares `holds.generation`). The machine (`runnerRelease.clean`) refuses (CONFLICT) while a job for the task
  runs there; a refusal is no failure, and the task is asked for again after `HAND_BACK_RETRY_MS` (2 minutes).
- **Cleaning up on the machine.** It removes each worktree of the task under its worktrees folder, never a project's
  checkout, through `removeWorktree` with the Sail and session branch prefixes: one with uncommitted changes is kept
  (`dirty`), and one whose branch has commits on no branch of `origin` too (`unpushed`), so a Won't do task's unpushed
  work is never lost, unless its tip is one of `mergedHeads` or behind one: a squash merge that deleted the PR's branch
  leaves its commits on no branch of `origin`, but they are in what merged, so such a worktree's branch is deleted by
  force (`mergedBranch`).
- **What it says.** The Logbook says "devbox handed this back: done", with ". Kept 1 worktree there with work not
  pushed: <path>" when it kept any. Where the task runs next is left alone: a reopened task starts where it, or its
  project, is set to.

### A merged PR on a task still on its machine

A Review task goes to Done once its PRs are finished, and is handed back then. One that stays open with a merged PR (In
Progress, or with another PR still open) would keep its merged worktree for its seven days: the machine's own sweep
can't see the merge, having no copy of the task. So the same pass, for each held task that isn't finished, has merged
PRs and nothing still working on it, sends the machine the same `POST /fleet/tasks/:id/clean` (`cleanMerged`), without
dropping the hold, and with `onlyMerged`: the machine removes only the worktrees whose tip is in what merged, and leaves
every other one alone, even one with nothing to lose, since it may be another open PR's that an idle agent comes back
to. It is
sent once per machine and set of merged heads; one that fails or is refused is asked again by a pass at least two
minutes later (`HAND_BACK_RETRY_MS`), not at every read of the machine's log. Only the server log says so.

### Archiving, deleting and moving a held task

These are done at once, as on any task: the machine keeps no copy, so nothing waits for it. An archived task is let go
by the next [hand-back pass](#handing-a-finished-task-back), which cleans up its worktrees there. A task moved to
another project goes on running where it runs; one moved to another board of the server, with its project or alone, is moved there without its
hold ([project moves](project-moves.md)).

### Where a task ran

A task keeps the last machine that held it (`tasks.ran_on_machine_id`, `_name`, `_prefix`; `TaskSummary.ranOn`),
written as the hold is placed and never cleared by a release. The card's number keeps the machine's letter as history
once nothing holds it (the web's `ran` placement: the letter in [the machine's colour](#a-machines-colour), faded, no pill), unless it is
about to start
on a machine, and the panel's chip reads "Ran on devbox" as plain text while the task can't be pointed elsewhere. The
name and prefix are copied, so the history reads the same after the machine is removed; a backup leaves out only the
machine's id, which means nothing on another server.

### Taking a task back

`DELETE /api/tasks/:id/hold` (`fleetSync.release`) ends the hold at once, logged `released` (with `forced: true` for
`{"force": true}`): nothing comes back from the machine, which kept no copy. The machine is then told to stop and push
what it has ([below](#the-old-machine-gives-up)), at once when it is connected, else as Cortex next reads its log; until
it has answered, the `lost_holds` row says so, and only a new [Any machine](#any-machine) pick keeps off it
(`holds.stillToTell`). Nothing else waits for it: the task goes on at once. Removing a machine takes back its tasks by
force, each logging its own `released`, before the machine is forgotten; nothing is heard from it after that.

### Disconnected machines

A machine Cortex hears nothing from for five minutes (`DISCONNECT_AFTER_MS`) is **disconnected**
([ADR 0028](../decisions/0028-a-lost-machines-tasks-are-reassigned-by-hand.md)). `fleet/cortex/contact.ts` keeps
when each was last heard from: its heartbeat, the answer to any call (the open read of its log ends every 8 seconds),
a check of its link. It looks every 15 seconds.

- **In memory.** A Cortex that starts has heard from nobody, so every machine gets the five minutes again. So it does
  when a look comes over a minute late: Cortex's own computer slept, not the machines.
- **What follows** (`services/machines/disconnects.ts`, one write): `fleet.disconnected_at` is set, and each unfinished task the
  machine holds gets a `machine_disconnected` attention reason ("devbox is disconnected", dismissed for as long as that
  disconnect lasts), Sail turned off for it, and a `machine_disconnected` Logbook entry. The row in the
  panel's [Now](board-layout.md#now) that says the machine can't be reached adds what the user can do, and that Sail is off while it is.
- **The task stays the machine's.** Nothing starts on it elsewhere, and nothing takes it over. The user waits,
  [reassigns it](#reassigning-a-task) or [takes it back](#taking-a-task-back), also one picked for it on Any machine,
  which was sent its start with the pick.
- **When it is heard from again** the flags go and `machine_reconnected` is logged. Sail stays off until the user
  turns it on.
- **No notification.** Contact is lost whenever a laptop sleeps, so there is the card's flag and no more.

### Reassigning a task

`POST /api/tasks/:id/reassign {machineId}` (`fleetSync.reassign`) moves a held task to another machine. In the panel it
is **Reassign to <machine>…** in the held chip's popover, with one entry per other machine (off with why, as in the
Run on menu) and a confirmation. Only the user does it: no tool and no automation, and Cortex holds everyone else to
that with `NEEDS_APPROVAL` (`assertMayReassign`, [Approval](cortex.md#approval)).

- **Refused**: a finished task, one no machine holds, the same machine, a hand-over already going, and a new machine
  that isn't connected or can't take the task (as for any hand-over: the project set up there, the machine working for
  this board).
- **The hold moves at once** (`holds.place` with `from`), logged `reassigned`, and the task runs on the new machine from
  then on. The old machine's loss is noted in the same write (`lost_holds`), and it is told to stop and push
  ([below](#the-old-machine-gives-up)): at once when it answers, which the reassign waits for, else once it is back.
- **The new machine starts from what is pushed.** A machine keeps no copy, so nothing is forked: the next run starts
  from the task's branches as origin has them.
- **Sail's flag isn't touched.** After a disconnect it is off, so the user turns it on, or starts a session, for the
  work to go on.

### Handover branches

A task reassigned by an older version may carry a **working branch** (`working_branch_json`, `WorkingBranch`): the fresh
branch a new machine pushed so that two machines never worked on one branch, where it was made from, and the branches
it replaced (`retired`). It travels in the task's summary, and agents still read it as `Branch:` in `get_task` and in
the hand-off prompt, with the old ones they must not push to; the hand-off dialogs
[offer it first](agent-handoff.md#the-tasks-branches) and leave the old ones out. Once its pull request has merged, with
none open from it, it is over (`activeWorkingBranch`). Nothing makes one now: a reassign goes on from what the old
machine pushed ([above](#reassigning-a-task)), and the Logbook's `branch_forked` entries are history.

### The old machine gives up

A machine that loses a task (taken back, pulled back, reassigned, or deleted meanwhile) is told with
`POST /fleet/tasks/:id/give-up`, carrying the task: at once when it is connected, else in the hand-back pass after
Cortex next reads its log (`holds.toGiveUp`). Asked again for the same loss, because its answer was lost, it stops and
pushes again and answers with what both tries did (`GaveUp`, by the same id), so a lost answer costs nothing. It keeps
that report in memory (`reports` in `runnerRelease.ts`): a later loss doesn't repeat one already answered, and a runner
restarted between the two asks no longer has it, so the Logbook then misses what the first try did. A machine that
refuses is asked again after `HAND_BACK_RETRY_MS`. Each give-up answers one loss, by its fence count (`fence`,
[the dispatch fence](#the-dispatch-fence)): a late reply to an earlier one leaves a later loss of the same task waiting
for its own, and on the machine a later loss waits for the one being given up, then stops again, as what started since
is its to stop. A task no longer on the board (deleted, or gone with a whole-board restore, `gone_holds`, kept in the
database until it answers) is given up by its id alone: what works on it there stops, nothing is pushed, and no report
is kept, as it has no Logbook. A task restored on its own replaces the one its machine held, which is told the same way
as a take-back. After a restore the give-up also carries the task's links from before it (`links`), which the machine
stops beside the task's own: the backup's copy may not name a session that runs there.

1. **What is going is [stopped](#stopping-a-running-task)** there.
2. **What wasn't pushed is** (`fleet/runner/leftovers.ts`): in each worktree made for the task, uncommitted work is
   committed as `wip: what <machine> had left`, and commits origin doesn't have go to the branch they were on. Past the
   project's hooks, which check finished work. Never by force, and never to the default or an integration branch. A
   branch started from another task's tracks that one; its work goes to its own name.
3. **What can't be pushed stays on the machine**, and is named with its folder and why: the branch on origin has
   other commits, a merge was half done, a worktree is on no branch, origin refuses. New files that look like a secret
   (`.env`, a key) or are over 5 MiB are never committed, also when the agent had staged them. A worktree somebody made
   by hand, and the project's own checkout, are the user's: work there is named, never committed.

Cortex writes the report down as `machine_gave_up` (`holds.gaveUp`): what was stopped, what couldn't be, each branch
with the commits pushed, and what was kept. With nothing to say, it writes nothing. Then it has the machine
[clean up](#handing-a-finished-task-back) the task's worktrees that hold nothing to lose, unless the task came back to
that machine meanwhile.

### Stopping a running task

`integrations/agents/stopTask.ts` ends what works on a task on this computer and answers what it stopped and what it couldn't
(`StoppedWork`). A give-up uses it, and `POST /fleet/tasks/:id/stop` alone, which leaves the task held
(`fleetSync.stopHeld` on Cortex). On Cortex a stop also ends a start still on its way to a machine
([the dispatch fence](#the-dispatch-fence)), and each machine Sail sent an agent to for the task while no machine held it
(`fleetSync.stopOn`, by the run's `sentTo` or `ranOn`) is asked too. The stop moves the task's fence count on first and
carries it, so what was sent before and reaches a machine after is refused there. A holder that can't be reached is
named in what was left when something else stopped; with nothing stopped, the stop is refused as before. The machine cancels the task's commands and scripts,
which carry its id, and a review of it, whose reviewer process the stop ends too. The connected app's `stop_task` calls it, once it has turned Sail off for the task
([cortex.md](cortex.md#what-the-app-is-offered)); no button does yet.

| What                                              | How it is stopped                                                           |
| ------------------------------------------------- | --------------------------------------------------------------------------- |
| A run Cortex sent, or the machine's own Sail run  | Its process is ended, and the run ends as stopped                           |
| A command, script or job                          | Cancelled                                                                   |
| A T3 Code thread in this machine's T3 Code        | Interrupted; the thread and its worktree stay                               |
| A CLI session in a worktree made for an agent     | Its process is ended ([agent sessions](agent-sessions.md#ending-a-session)) |
| A session in any other folder, or one an app runs | Left, and named: it may be the user's own                                   |

A stop Cortex sends comes with the task's links as Cortex has them then. A stop with none (a carried run told to stop,
whose thread is linked on Cortex only after the run was sent), or one that found runs going, also asks Cortex for the
task's links as they are now (the `taskLinks` ask, the stopper's `currentLinks`, for 10 seconds at most); while Cortex
can't say, it goes by what it has. Cortex links a run's session or thread only once it reads the run's update or the
machine's link call, so the stopper also keeps what each carried run reports through `onSession` and `onThread` and
stops that too, after the runs settle and again when a stopped run ends, however it ends. It stops this machine's
threads and sessions among all of these. Only a session linked as this machine's is ever stopped or cleaned up here: a session another
machine ran names a folder there, whatever is at that path here (`worktreesOf` in `runnerRelease.ts`).

### Projects on a machine

Each of the board's projects has one folder on each machine, which the user chooses there
([ADR 0019](../decisions/0019-user-chosen-checkout-per-machine.md)); a runner never clones on its own. A project
with no repository is a folder on one machine instead ([projects by machine and folder](cortex.md#projects-by-machine-and-folder)):
Cortex sends that folder with the project to its machine only (`CopiedProject.folder`), which adopts it
(`workingCopies.folderProject`), and no other machine is set up for it. The machine adopts it only as it would let the
user choose it (`projectFolderRefusal`): a full path (on Windows with its drive or share, never `\notes` or `C:notes`)
to a folder that is there, outside the runner's data dir, every board's store in it and its worktrees, and not a folder
that holds them (a filesystem root included). A job without a task for it (its checks, a checklist proposal, an
activity read, its icons, a review) carries that folder too (`folderTarget` in `fleet/shared/repositoryOf.ts`), so a machine that
has run none of its tasks adopts it first rather than refusing it as not set up. So do the launch dialogs' requests
(T3 Code's project options and a detached session's), where the folder Cortex sends wins over the machine's mapping,
so a folder the owner moved is followed. A git remote the folder has gained (`onMachine.remote`) changes none of this
until the project is keyed by it, which Cortex does once nothing works there ([adding a folder](cortex.md#adding-a-folder)):
the folder is then its checkout here like any other. So that a remote is noticed without a call that names the folder,
Cortex sends the folders of its folder projects here after each status (`noticeRemotes` in `fleet/cortex/index.ts`), and
the runner answers the address of each one's `origin`, or that it is no main checkout of a repository, which clears an
address noticed before. One it can't look at (a drive that isn't mounted, or doesn't answer within five seconds for all of them) is left out, and keeps what was noticed. Cortex
names them because the runner has no record of a project it never ran anything for. The runner records each folder in its mapping
of the board's projects (`copied_projects.checkout`, as resolved when chosen) and that record is the truth. Cortex
reads what the runner reports, `checkouts` in `/fleet/status` beside `pushes`, live in memory, and keeps a copy too.

**The board's map** (`project_folders`, migration 097; `services/machines/projectFolders.ts`; [ADR 0047](../decisions/0047-machines-are-the-source-of-truth-for-their-activity.md)) holds what Cortex last knew of each
project's folder on each machine: the path as the machine reports it (with `~`), the repository, `ready` or `missing`,
and when it was last said (`seen_at`). It is what placement and the web read while a machine isn't heard from, so a
project set up on a machine that is offline still shows its folder, "as engine last said", and a task still goes
there when it comes back. It is filled from:

- each report (`projectFolders.report` from `reached()` in `fleet/cortex/index.ts`): rows the report no longer
  lists are dropped, the rest updated, and nothing written unless something changed or the row is ten minutes old;
- a set-up or a clone from the board (`machineProjects.set` and `startClone`, `projectFolders.chosen`), at once, with
  `seen_at` empty until the machine's next report lists it;
- a project keyed by a folder on a machine: its key (`projects.machine_id`, `machine_folder`, which stay: they are the
  folder as agents name it and its unique index) is also that machine's row, written whenever the key changes
  (`keepKeyFolder` in `services/projects.ts`) and never dropped by a report. 097 copied the existing keys in.

`machineProjects.state` and `view` read the live report first and the map when there is none; `view` then says when
(`seenAt`). A machine's rows go with it (`ON DELETE CASCADE`) and move with its replacement (`NAMES_A_MACHINE`); a
project's go with it, and stay behind on a [project move](project-moves.md) (the new project is set up afresh; a
folder project's key is written as its machine's row on the other board, `loadInto`). The map
is in no backup, as the machines say it again ([Backup](backup.md)).

| State        | Means                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------- |
| `ready`      | The folder the user chose is there, or hasn't answered since the runner started ([below](#a-folder-that-doesnt-answer)) |
| `missing`    | It was chosen and isn't there any more                                                        |
| `not-set-up` | None was chosen, including a project the runner cloned by itself before ADR 0019              |
| `unknown`    | Cortex's only: no report from the machine nor row in the map, or a runner without `checkouts` |

#### A folder that doesn't answer

A folder on a network drive that stopped answering keeps every call on it waiting, and a synchronous one (`existsSync`,
`realpathSync`, starting git in it) would hold the whole runner, its timers and its connection included. So where the
configured folders are and whether they are there is looked up by `folderLooks.ts`, with a time limit, and kept in memory
as last seen:

- An error is an answer: a folder that isn't there is `missing`. Only silence keeps what was last seen, and a folder that never
  answered since the runner started reads `ready`, as `missing` would have the user choose it again. There is no state of its
  own for it, so an older Cortex reads the report as before.
- The looks go one folder at a time, in turn with the searches below (`inTurn`), two seconds for a list, and folders that were
  silent last time go last. While a look that was given up on hasn't come back, nothing else is looked at: the others keep what was
  last seen too, and are answered at once. That is the price of holding one of Node's four file threads, not all.
- Another project's folder that doesn't answer is compared by where it was last seen, else by its path as written: whose folder
  one is (`folderProject`, `setCheckout`), which T3 Code project is the checkout's, and which board's store an agent's
  folder is of. No git is started in it.
- The machine's folder remotes come within five seconds, git included: a folder whose git waits for a drive elsewhere (its git
  folder or a config there) is left out, and that git is stopped.
- The folder that work is for must answer itself. It is opened first (`openProjectFolder`, below), and until it opens the work is
  refused with "… didn't open in time; check the drive it is on, then try again" (`FolderSilentError`). That goes for the folder an
  agent's call names (`namedFolder`) and the T3 Code project a thread is launched in, which may be another clone, too. A give-up then stops the
  task's work here and fails, so Cortex asks again rather than taking the folder for empty.
- Two folders may be opening at once, and one that is silent keeps its place. So the folders of one network drive share a place
  (`driveOf` in `folderDrives.ts`), told by its server or mount without asking the drive: on Linux from the system's list of mounts,
  on Windows by the drive letter or server, on macOS by the volume. Finding the drive follows links, which may not answer either, so it is part of
  the opening: it has a place and the same time limit. Two silent drives at once still hold back work in every project. On macOS one is
  enough for the folders macOS asks about: only one of the two may wait for a pop-up (below), and a silent volume can't be told from one
  that waits for an answer, so a silent `/Volumes/NAS` holds back `/Volumes/External` and `~/Documents` too. Folders macOS
  doesn't ask about go on.
- Looking a folder up takes time, so what allows a job is checked again after it: a job Cortex sent twice starts once, a
  stop that came meanwhile ends it, and of two projects that ask for one folder at once the second is refused.

The same goes for the runner's own hourly clean-up (`sail/cleanup.ts`), which starts no git in a checkout that doesn't answer and
keeps the worktrees made from it, as removing one starts git in its checkout (`repositoryOfWorktree`); a task's clean-up is refused
then, and asked again. It goes too for the folders of a task's sessions when it is stopped, given up, asked about or cleaned up after (`ownFolder`): one in the
project's own folder is looked up, and only one in the runner's worktrees folder with no link on the way to it is read as it is
(`plain`), as a checkout may hold a link to such a drive. Written as in the worktrees folder but behind a link that doesn't answer,
a session's folder has a give-up and a clean-up fail and be asked again, and a stop leave the session and say so. The worktree of a T3
Code thread, and any other that git lists for the task's branch, is opened before git starts in it: a give-up fails while it doesn't
open, before it pushes anything, and a question about the task's code says that what it holds is unknown.

The reads inside a run or an operation that has started are as they were: a drive that dies in the middle of one can still hold the runner.

**Setting one up** (`fleet/cortex/projects.ts` on Cortex, `projectFolders.ts` on the runner):

- `GET /fleet/projects?remote=host/owner/repo` answers the runner's checkouts and, with `remote`, the clones of
  it under the home folder of the user it runs as: a breadth-first walk at most four folders deep, 4,000 folders and
  two seconds, eight answers, that skips hidden folders, symlinks and `node_modules`-like ones, reads `origin` from
  `.git/config` without running git, and doesn't descend into a repository. On macOS it leaves out the home folder's own
  Desktop, Documents, Downloads, Movies, Music, Pictures and Public (`macAsksAbout` in `folderReads.ts`): reading one makes macOS
  show a pop-up, and the read waits until somebody answers it. The answer comes at two seconds even when a folder never
  answers, with what was found, and all searches on the runner read one folder at a time (`inTurn`), so a stuck one holds one
  of Node's four file threads, not all.
- A folder the user chose (the check below, a clone's destination, the folder picker) may be one macOS asks about: the pop-up is
  right then. It is first opened without holding the runner (`createFolderGate`, five seconds, at most two at once), and only
  then read. One that doesn't open is refused with "~/Desktop didn't open. macOS may be asking for permission on that Mac's
  screen: answer it there, then try again". Of the two, only one may wait for a pop-up (all folders under one pop-up count as
  one), so the folders macOS doesn't ask about still open; a folder refused because another is in the way names that one.
- Work in a project's folder (an operation such as its checks or icons, a Sail run, a command or script, a CLI session) opens it
  through the same gate first (`openProjectFolder`), as macOS may ask again about one set up before the runner updated.
- `PUT /fleet/projects/:id {project, path, dryRun}` checks the folder and, unless `dryRun`, records it. The folder
  must be absolute once `~` is expanded, is resolved through symlinks, may not be inside the runner's data dir or
  worktrees nor hold them, and must be the top of a main checkout (not bare, not a linked worktree, not a folder
  inside a repository) whose `origin` (its first URL, as configured, not as an `insteadOf` rewrite sends it)
  names the same `host/owner/repo`. The runner's project it records the folder on, made or brought back from the archive, must have
  that folder's own key (`folderKey`) and no other board project, or it is refused and nothing is brought back: the
  projects table keys folders more loosely (`a\b` as `a/b` off Windows). Each refusal is a sentence the dialog shows
  as it is.
- A clone is the task-less operation `project.clone` ([jobs without a task](#jobs-without-a-task)): into a folder
  that doesn't exist or is empty, outside the runner's own, from a URL that names the same repository over https,
  ssh or git (nothing git would read as an option or a command), with prompts off. git's progress lines reach
  Cortex at most once a second, and a clone that fails or is cancelled leaves nothing behind. Cortex then sets
  the clone with the `PUT`. The URLs it offers are the project's own repository over https and ssh, the one other
  projects on the machine already push over (`pushes`) first.
- Cortex sends what it calls the machine (`machineName`) with a set-up, so the runner's sentences name it as the user
  does.

**Picking the folder.** Cortex has no disk of the user's, so its folder pickers ask the machine: the web picks a
machine first (`MachinePicker`: this computer in the desktop app, offline machines disabled with "Offline since …"),
then browses it (`FolderBrowser` in `components/machines/`, over `GET /api/fleet/:id/fs/browse?path=`, the owner's at
a browser), which is the task-less operation `fs.browse` (scope `machine`, capability `fsBrowse`, 15 seconds): the
folders only, no files, of `path` (from the home folder when relative or absent, `~` expanded), hidden ones left out, in name order,
with the `repository` that `path` itself is the top of a main checkout of (`checkoutRepository`, read with git's own
config reader, as the check of a checkout does; null for any other folder, absent from an older runner). Each folder listed says whether it is in a git repository (`git`)
and, at the top of a checkout, its `repository`, read from its files without starting git; an older runner leaves both out. Those
are read one at a time, sharing the search's turn (`inTurn`), for three seconds at most and links last, so a folder that never
answers costs the rest only their marks. A folder macOS would ask about, also behind a link, isn't looked in (`asksBeyond`). The
Set up dialog, a project's Folder row (machine and folder for a project keyed by one) and the palette's "add a folder
as a project" (Add project's **Local folder**, only on the board's own computer: [Cortex](cortex.md#in-the-web-app)) and the [setup guide](setup-guide.md#the-steps) all use it; what is chosen goes to the map as above.

**Its images** for the icon picker are the operation `project.icons` (scope `project`, capability `projectIcons`, 30
seconds; `GET /api/projects/:id/icon-candidates?machine=`, the owner's at a browser): the candidates
`projectIcons.ts` finds in the project's folder there, each with its bytes as a data URL, at most 512 KiB each, 4 MiB
and 40 in all. The picker picks a machine first (one where the project is set up and there), then the image, which it
resizes and saves inline with the project, so the icon shows with every machine offline.

**Forgetting one** (`machineProjects.forget`, `DELETE /fleet/projects/:id?machineName=`): when the board no longer has
a project, because it was deleted or moved to another board of the server ([Project moves](project-moves.md#machines)),
it asks each machine whose report lists it to forget it. The runner (`workingCopies.forgetProject`) drops the mapping,
so the folder stops being that board's store's and a call naming only the folder goes to the board that has it now.
It answers 204 for a project it never had. Cortex never throws for it: the sentence is logged, or shown on the move's
result; a runner too old for the route answers 404, read as "update it". Cortex looks again on `project.deleted` and on
each machine report (`fleet.changed`): a project a report still lists and the board doesn't have is asked for again,
at most every ten minutes per machine and project.

**A hand-over** needs it: Cortex refuses a project with a repository and no folder there ("App isn't set up on engine:
choose its folder there under Settings › Projects"). A project with no repository needs no folder.

**Versions.** A runner says `checkouts` among its capabilities. An older version's runner inside a board server
([gone](#a-board-that-was-also-a-runner)) doesn't, clones a project the first time into its data dir, and refuses
`/fleet/projects`; Cortex shows its Projects as nothing to choose.

### A project's checklist

What a project needs on a machine beyond the machine's own tools ([Ready for](#ready-for)) depends on its stack: a
pnpm version, a Node version, a Rust toolchain. Engine had no pnpm, and the agent on #198 fell back to
`npx -y pnpm@11.10.0`. So each project has a checklist of **checks**, which an agent on a machine proposes once from
its checkout of the repository and Cortex then runs on every machine the project is set up on, with no agent
([ADR 0021](../decisions/0021-project-checks-are-typed-and-accepted.md)).

```text
 Cortex                                                         runner
 the user sets the project's folder up on a machine
   └─ no checklist yet: remoteWork.taskless(project.checklist, prompt, model) ──► an agent reads the checkout
        ◄── its rows, the stack it read, what it used, the verify step ──────────  (read-only, locked down)
   rows held to the rules ─────────────────────────────────────────────────────► drafts on the project
 the user accepts each draft (PUT /api/projects/:id/checklist)
 every 10 minutes, on demand, after an edit, when a folder is set
   └─ remoteWork.taskless(project.checks, accepted checks) ──────► each program found on a login shell's PATH,
        ◄── what each run showed                                  run without a shell, 15 seconds each
   judged against the checklist as it is now (evaluateCheck)
```

**A check** (`ProjectCheck` in `packages/contracts/src/projectChecks.ts`) is typed, never a command line:

| Field                  | Means                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `label`                | What it checks, in a few words ("pnpm 11")                                               |
| `program`              | A bare name on the PATH (`CHECK_PROGRAM`): no folder, so nothing from the checkout runs  |
| `args`                 | Up to 8 plain arguments (`CHECK_ARG`: letters, digits and `. _ : = @ + , -`, so no path) |
| `expect.exitCode`      | The exit code it must end with                                                           |
| `expect.minVersion`    | The lowest version the first `x.y.z` it prints may be ("24", "11.2"); null for none      |
| `expect.stdoutMatches` | A regular expression what it printed must match (stdout, else stderr); null for none     |
| `fix`                  | Text the user copies to fix it, shown only while it doesn't pass; Cortex never runs it   |
| `accepted`             | False for the agent's drafts, which never run                                            |

Beyond its shape, a check **only asks a tool for its version or a package manager for one setting** (`checkRefusal`,
an allowlist by program and arguments): `<program> --version` or `-version`, `<program> version` for `go`, `docker`,
`deno`, `helm`, `kubectl`, `terraform`, `dotnet` and `npm`, and `<npm|pnpm|yarn|bun> config get <name>`; never no
arguments or `-v`. Every schema a check passes through holds it (the agent's answer, the save route, the stored list),
and so does `project.checks` on the machine ([ADR 0021](../decisions/0021-project-checks-are-typed-and-accepted.md)
says why). A stored list keeps its other checks when one no longer passes (`readChecklist`).

The checklist (`projects.checklist_json`, migration 065) holds up to 20 checks, whether it is on, when an agent last
proposed checks, the **stack fingerprint** it read then, the machine whose checkout that was (`proposedOn`), the
repository's [verify step](#the-verify-step) as that proposal found it, and the step's last run on a merged branch
(`lastVerify`). It is written only through the REST routes;
`projects.update` doesn't take it and no MCP tool writes it, since what runs on the user's machines is theirs to choose.

**Proposing checks** needs a checkout, which Cortex doesn't have, so it is the task-less operation
`project.checklist` ([jobs without a task](#jobs-without-a-task), behind the `checklistProposals` capability) on a
connected machine where the project is set up and an agent is signed in (`operationMachine`, the machine just set up
first). Cortex writes the prompt (`checklistPrompt` in `integrations/projectChecklist.ts`) and resolves the
`projectChecklist` operation's model (the light tier; it has no setting); the machine
(`fleet/runner/checklistOperation.ts`, on `runAgentOperation`) takes the stack fingerprint of its checkout and runs its own
CLI there, read-only, isolated and under the untrusted lockdown, since a repository's files are text anyone with commit
access wrote, with a $0.25 budget and four minutes (the operation six). It answers the agent's rows unjudged, the
fingerprint, the run's token usage and cost, and the verify step. Cortex records the cost as the run `checklist` (Usage
and Stats show it as Project checklists). It starts by itself the first time a project with no checklist is set up on a
machine (`projectChecks.checkoutSet`, from Set up, a folder [added as its repository's project](cortex.md#adding-a-folder) and after a clone, but not when a folder project is keyed by its repository; a checklist that only holds a base merge's
`lastVerify`, never proposed or edited, counts as none: `listedChecklist`), one run per project at a time, so a second folder
set meanwhile sends none; and again only on Propose again (`POST /api/projects/:id/checklist/generate`, which answers
409 with why when no machine can take it now). While it runs, `generation.machine` names the machine. Its answer is
read row by row against the same rules as the user's checks: a row that breaks them
is dropped and counted (`generation.dropped`), and a run whose every row broke them fails with that. A proposal keeps at
most 10 checks (`PROJECT_PROPOSAL_MAX`), and the list at most 20; what doesn't fit is counted apart
(`generation.capped`), and the page says both. What is kept goes in as drafts (`proposeChecks`): the user's accepted
checks stay, the drafts from before go, and a proposal that repeats an accepted check is left out.

#### The verify step

A version-only checklist proves the tools are there, not that a branch builds. That proof is the repository's own
**verify step**: a file its owner commits at `verifyFilePath()` (in contracts `brand.ts`: `.<product id>/verify.json`)
holding `RepoVerifyStep` (`packages/contracts/src/repoVerify.ts`): `command`, the program and its arguments, run in
the repository's root with no shell, and `timeoutMinutes` (20 unless it says, 60 at most). The schema is strict, so a
misspelt key makes the file invalid rather than quietly the default, and an invalid file is never read as "no verify
step". A machine never reads it through a symbolic link (the file or its folder: one is an invalid file), and an
invalid file's reason never quotes it, as that reason goes to Cortex; Cortex holds what a machine reports of it to
the contract's bounds (`VERIFY_TAIL_MAX`, `VERIFY_ERROR_MAX`, the file's own limits on the command). Cortex never sends
a command line: a machine reads the file from the commit it works on
([ADR 0047](../decisions/0047-machines-are-the-source-of-truth-for-their-activity.md) says why the command is in the repository).

The checklist proposal reports it. When the checkout has the file, the machine sends what it read (`verifyFile`: the
step, or why it isn't one) and nothing is suggested. When it hasn't, the agent may suggest one from package.json's
scripts, a Makefile, a justfile or the CI workflows (`suggestedVerify`: the command, its timeout and why), held to
`RepoVerifyStep`; one that isn't is dropped. The prompt tells it the command runs in a fresh worktree with nothing
installed and no shell, so it asks for one that installs the dependencies itself (a repository script, a target that
installs first, or a tool that fetches as it builds; the script named itself rather than through a target, so the base
merge check pins it) and to suggest none rather than a bare `pnpm check`, which would
fail every base merge's check and so cost a fresh review each time. A suggestion only reaches the user as a file to copy and commit: neither
the agent nor Cortex writes it into the repository.

Once committed, it is a gate on Review PRs keeping a verdict across a base merge
([sail.md](../guide/sail.md#review-prs)): the machine running `pr.base-merge-check` reads the file at the PR's merged head, not
the checkout's branch, and runs its command in a throwaway worktree of that head (`runVerifyStep` in
`fleet/runner/baseMergeOperation.ts`). It reads the file from git, never the worktree's disk, and also as it is on the base
branch being merged in (`origin/<base>`, the base the check is given). Both sides list every entry at the path ignoring
case, folder included (`entriesIgnoringCase`), because a Mac's or Windows' disk reads `.ABOARD/verify.json` as the
verify file too, and compare them by mode, blob id and spelling (`verifyFileChange`). When they differ (the PR added,
removed, changed or respelt the file, or the head holds two spellings), it runs nothing and answers `verifyChanged`
with the file (`verifyChangedFile`): the PR changes the verify step, so it can't vouch for itself, and Review PRs gives
the head a fresh full review. The same goes for a file the command names directly: the program, or an argument that is
a path in the repository (`namedRepoPaths`), which the PR's own changes touch (`git diff --name-only
origin/<base>...<reviewed head>`, compared ignoring case): "the PR changes `scripts/verify.sh`, which the verify step
runs". A file the step reaches only indirectly (a script another script calls, a `package.json` script, a Makefile
recipe, a file behind a link) isn't compared: the review whose verdict is kept judged the PR's diff, those files
included, and an edit in the merge always gets a fresh review
([ADR 0047](../decisions/0047-machines-are-the-source-of-truth-for-their-activity.md#the-repositorys-verify-step)). So
the verify file should name the script that does the checking itself. The step only counts once the owner has
committed it to the base. The program is found as a check's is, or inside the worktree when it has a path; it runs
with no shell, `CI=1` and the file's timeout, and the end of what it printed comes back (`VerifyRun`, cut at
`VERIFY_TAIL_MAX`). The worktree has nothing installed, so the command installs what it needs. Each run is recorded on
the checklist as `lastVerify` (`recordLastVerify`: when, which machine, which PR and branch, the run), and the checklist
section shows it: the step as that merged head had it, where it was found ("at PR #7's merged head on desk"), and the
last run, passed or failed, with the end of its output when it failed. A last run newer than the proposal is what the
section reads the step from; otherwise the proposal's ("in desk's checkout").

**Running them** is the task-less operation `project.checks` ([jobs without a task](#jobs-without-a-task)), scoped to
the project, so it runs in its checkout there, and answers the checkout's stack fingerprint with the results. The runner finds each program on the PATH a login shell has (the
readiness check's shell, with `EXTRA_PATH` in front; `createLoginPath`, read at most once a minute; the server's own
on Windows, with `PATHEXT`), runs it with no shell and 15 seconds at most, one after another, and sends back whether it
was found, its exit code, the start of its stdout (2,000 characters) and the end of what it printed. A Windows `.cmd`
or `.bat` (npm's and corepack's shims) runs through `cmd.exe /d /c`, which the argument rules keep from reading
anything as syntax. Nothing a check runs may install: corepack's download, its prompt and its auto-pin are off
(`COREPACK_ENABLE_NETWORK=0`, `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, `COREPACK_ENABLE_AUTO_PIN=0`), and so are update
notifiers. With them off, `pnpm --version` in a project that pins a pnpm corepack hasn't got fails, which is the
answer: that pnpm isn't there.

**Judging** happens on Cortex (`evaluateCheck`), against the checklist as it is now: `missing` (not on the PATH),
`failing` (another exit code, a lower version, output that doesn't match), `unknown` (no answer within 15 seconds,
or not run since it was accepted or its program or arguments changed), else `ok`, each with a sentence. A changed
expectation reads at once; a changed program reads "Not checked yet" until it runs again, which a save starts. The
version and the regular expression are looked for in stdout first, then in the end of what it printed, stderr
included, since some tools report there (`java -version`).

**The schedule** (`fleet/cortex/projectChecks.ts`) looks every minute, with background work on, for a
project with accepted checks and a machine where its folder is `ready` (or, for a project with no repository, the
machine its folder is on) and connected, last tried over 10 minutes ago.
`POST /api/projects/:id/checklist/run` runs them now, and so do every save, a folder just set and a machine's Check now
(`POST /api/fleet/:id/project-checks`, every project on that machine). Asked again while a run is going there, Cortex
runs once more when it ends, with the checklist as it is then. `runNow` says for each machine whether a run started, by what
`taskless` would refuse: one that waits for an update, or hasn't said yet what it can do, starts none, and its `error` says why. Results are kept in memory, like the checkouts, and
each run publishes `fleet.changed`. A runner from before #228 refuses the operation ("doesn't know the operation
\"project.checks\"; update it"), which shows as the machine's `error` for the project.

**Out of date.** The fingerprint (`integrations/git/stackFingerprint.ts`) is a hash of which lockfiles the checkout has
(by name: their contents change with every dependency bump), the contents of its version files (`.nvmrc`,
`.tool-versions`, `mise.toml`, `rust-toolchain.toml`, …) and CI workflows, and package.json's `packageManager`,
`engines` and `volta`, and go.mod's `go` and `toolchain` lines. The proposal takes it in the checkout the agent reads,
and every `project.checks` run in the checkout it runs in. When a run finished since the proposal reports another
fingerprint (the proposing machine's when it has reported, else any set-up machine's), the view says the checklist
may be out of date (`stale`). Propose again clears it. Nothing proposes checks again by itself.

| Route                                       | Does                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET /api/projects/:id/checklist`           | `ProjectChecklistView`: the checklist, the agent's run, `stale`, each machine's rows |
| `PUT /api/projects/:id/checklist`           | The user's whole list (`SetProjectChecklistInput`); a check without an id is new     |
| `POST /api/projects/:id/checklist/generate` | Propose again: an agent on a machine reads the repository (202; 409 with no machine) |
| `POST /api/projects/:id/checklist/run`      | Runs the accepted checks on each machine now                                         |

`GET /api/fleet/:id/projects` gives each project's rows on that machine as `checks` (null while the checklist is
off or has no accepted check, or the folder isn't set up there).

**Where it shows.** Settings › Projects › **Checks** (`ProjectChecklistSection.tsx`, for a project with
a repository or a folder on a machine). Until there is a check it is one row, with Write my own and Suggest checks. After that: Propose checks (Propose again once there is a list) and the on/off switch, the agent's run and which
machine's checkout it read when ("Proposed by an agent from engine's checkout 3 hours ago"), and the out-of-date
callout, then the checks, drafts dashed with Accept / Edit / Discard, accepted ones with a badge per machine, then the
verify step: the committed one, why the file isn't one, or the suggestion with Copy file, the path to commit it at and
the line saying it gates keeping a review verdict after a base merge. On [the Cortex page](#the-cortex-page), a machine's
Projects line says how many are set up and how many checks fail (`countFailingChecks`), which its status says too, and leads to the project's settings.

### Work on the machine

Cortex decides every run and sends it to the machine as a job that carries the task
([tasks on a machine](#tasks-on-a-machine-of-cortex)):

```text
 Cortex                                                   runner
 engine: a run of a task on a machine
   └─ remoteWork.runner ──POST /fleet/jobs {project-run, carriedTask}──► jobs: started in the background
        │ ◄──GET /fleet/jobs/:id?after&wait── updates (session, thread, model), then the result
        ▼
   Cortex's run row                                   createSailRunner: worktree, push guard, run tokens, CLI
```

**Jobs.** `POST /fleet/jobs` takes `{id, kind, …}` and answers at once; the work goes on in the background
(`fleet/runner/jobs.ts`). Cortex reads `GET /fleet/jobs/:id?after=<seq>&wait=<ms>`, held open up to 8 seconds
while nothing is new, until the job is `done` or `failed`, then deletes it. The same id sent twice starts one job. Jobs
are in memory, and a run's outcome is also in the runner's record of the run (below):

- A runner that restarted while a job was going answers that it was cut short, and Cortex fails the run with
  "<machine> restarted while this was going". A run's job can't be cancelled; one
  [without a task](#jobs-without-a-task) can.
- A runner that stops ends the operations it is running (the ones that can be cancelled) and kills the git each has
  going (`stoppableGit`), so they start no more. It waits up to 2 seconds for them to end before it closes its database
  (`MachineJobs.close`). That is a limit, not a promise: a program that takes longer to die, or a step that can't be
  stopped halfway, can still hold a folder for a moment after it.
- A machine Cortex can't reach is asked again (2 seconds, doubling to 30) until it has been silent for 15 minutes (5 for
  a command or a script), counted from its last answer and not from when the job began: a connection that drops late in
  a long run costs nothing. The silence is Cortex's own awake time (`fleet/cortex/silence.ts`): the waits
  between tries plus what each failed request took, at most its timeout. A Cortex that slept for hours mid-job hasn't
  heard hours of silence. While the machine's link is still making its first try (`connecting`: Cortex just booted,
  a machine just added) the tries don't count towards the 15 minutes, only towards a bound of 30 minutes
  (`COMING_UP_MAX_MS`). The run's own timeout is kept on the machine, which stops the agent.
- Once a run's job has ended there, Cortex reads the machine's log through (`catchUp`, with the same awake-time
  budget) before handing the outcome to the automation.
- A run given up on because its machine couldn't be reached is read again once it can be
  ([below](#a-machine-that-couldnt-be-reached)).
- A Cortex that restarts mid-run reads the job again ([after a restart](#after-a-restart)) rather than failing the
  run. It is never redone: a second agent would work on the same branch beside the first.

| Kind             | What runs                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `project-run`    | An agent run: the `RunnerRequest` Cortex's runner would have taken, with `carriedTask` for a task's |
| `project-shell`  | A custom automation's command, in the project's folder on the machine                               |
| `project-script` | A custom automation's script, the same way                                                          |
| `operation`      | An operation with no task ([below](#jobs-without-a-task))                                           |

The `project-*` kinds (`machineProjectJobs.ts` in contracts, behind the `projectWork` capability) name the project
(`CopiedProject`), and a machine where it isn't set up refuses them. A `project-run` is named by its run, which the
runner records, so Cortex reads it again after a restart.

**Runs.** Cortex's runner is wrapped (`remoteWork.runner`): a run sent to a machine (`run.sentTo`, work without a task)
or whose task a machine holds goes there, a nudge into the task's T3 thread too ([nudges](#t3-code-threads-from-sail)):
Cortex runs no agent, so its own runner only refuses. Cortex's own defaults (the timeout) are resolved here and
travel in the run's options; a terminal runner becomes headless. On the machine `runnerWork` hands it to the machine's runner (`createMachineRunner`) and on to the same `createSailRunner`, so the
worktree is under the runner's data dir (`<data dir>/worktrees`), with the push guard and, for a run that has them,
run tools minted and served by the runner itself. Three things differ from a run on the user's own computer:

- It runs in the machine's own T3 Code only when it can ([below](#t3-code-threads-from-sail)), else headless:
  an automation set to T3 Code still runs, and its detail says why ("Ran headless on devbox: its T3 Code isn't
  connected.").
- It starts from origin's copy of its base, after a fetch: the default branch, the epic's integration branch
  (`prBase`) or the base the automation named, and a T3 thread's worktree the same way (`startFromOrigin`; a base that
  is already a remote ref needs none). Nothing names `origin/main`.
- The agent gets the runner's own MCP endpoint (`http://127.0.0.1:<runner port>/mcp`) in place of the CLI's own
  registration ([The board's own server](sail.md#the-boards-own-server)), which passes every call on to Cortex
  ([tools on a machine](#tools-on-a-machine)).

The runner keeps the run in its own `sail_runs` under Cortex's id while it goes (`sail.adopt`), so it counts in
`runsInFlight` (with the commands and scripts going, which an update would cut short just the same), its session's
status follows it, and the worktree cleanup finds it later. It logs nothing on the task and flags nothing: Cortex's
run does.

**Cortex's settings.** A runner's own settings were never set by anyone, so Cortex sends the ones a machine works by
(`MACHINE_SETTING_KEYS`): auto-review, the round limit, the board reviewer, the built-in review skill,
the operation models, tiers and profiles, which providers are on, and ticket systems. They go with
`PUT /fleet/settings` before a run and on each round of the log when they changed, one at a time per machine, so an
older send can't land after a newer one. Each send carries a `revision`, a hash of what the machine keeps and runs by:
the settings, the CLI paths set for it from Cortex and Share session history (not the providers in use, which it holds
only until a restart). The runner keeps it in `runner_state` and reports it with every answer to the log read
(`ChangesResponse.settingsRevision`): a machine that reports another one, or none, is sent them again. A send whose
answer is lost counts as unsent, so the next round sends what is current then, even when that is what was sent before
it. A refusal is said, never taken as sent: the CLI path setter shows the machine as unanswered. Which CLI paths a
machine runs by has one source, `remoteWork.clisCurrent`: it forgets them before any send that could change them, learns
them from an answer that took them, and from a refusal only when they were known before it. A provider read whose paths
aren't known, or changed while it ran, isn't kept, and the settings Ask is refused until they are. Where each CLI is
(`cliPath`) stays the machine's own unless one is set for it from Cortex. What Cortex keeps of a machine's models,
limits and MCP servers is kept by the CLI paths it was read with, so a changed path reads them again, and an answer that
arrives after a newer Rescan's doesn't replace it. On the machine, the MCP server lists are kept a minute by provider,
CLI and folder, and a Rescan reads them again.

#### The dispatch fence

Between deciding a run and the agent starting there is time: Cortex sends the settings, then POSTs the job, which it
tries again for up to 15 minutes while the machine can't be reached, and the machine readies the task's branch first.
The start is checked at set points on both sides, not continuously: on Cortex before each try and last as each try's
request is written; on the machine when a job's handler starts, for every job (an operation is also checked as it
arrives), and for a run once more right before it is handed to the machine's runner. A change that comes after the last of those (or that the machine hasn't heard of yet,
below) doesn't end it:

- **Cortex** (`dispatchFence` in `remoteWork.ts`) checks the start on each try of the POST, the first and every
  retry: before it, after sending the settings, and last as the request is written (`beforeWrite`, through
  `fleet.request` down to the connection), after the machine's own check, which reads its descriptor again every 30
  seconds and can take a while. A stop also ends the wait between tries at once. It ends as stopped
  (`RunAbandonedError`, a skipped run) once one of these holds, a stop, a deletion or a lost hold being asked first, since
  those spend Start planned's entry where the others may give it back:
  - the task was [stopped](#stopping-a-running-task): Cortex's own stopper wraps the sending, so Stop finds a start
    still on its way and ends it there, beside asking the holder;
  - the run isn't wanted any more: what the automation asks (`stillWanted`, Start planned's task still startable), and
    for every Sail run that the automation is still on where it was recorded, not paused or put in Preview;
  - its task was approved when it set out and needs approval now;
  - its task's title, description, plan or project changed since it set out (`approvals.contentNow`), approved again
    or not: what it carries is the task as it was, which nobody approved. After this and the one above, Start planned
    starts the task afresh, as it is by then, once it is approved ([Sail](sail.md#automations));
  - the task was stopped since, here or by another process on the same database (`holds.stoppedFence`);
  - for a run sent to the task's holder, the task isn't held there under the same hold any more: taken back, pulled
    back, reassigned or handed over again (`holds.generation` and the fence count, which every hold placed or ended
    moves on).
- **Settings first.** A machine that answers `PUT /fleet/settings` with a refusal (anything but a 404, from a version
  that takes none) gets no run: the run fails saying so, rather than starting on the settings it had. A machine not
  reached with them is a failed try, asked again like the POST: no start goes before its settings have.
- **Fence counts.** Cortex keeps a count per task (`task_fences`) that every hold placed or ended and every stop moves
  on (`holds.fence`, `holds.stopped`); it outlives restarts, the task itself and restores, so it never goes back and
  never ties, as clocks can. A task's job carries the count when it set out (`fence`); a give-up carries the count at
  the loss, and a stop the count at the stop.
- **The runner** keeps the highest count it was told for each task (`revoked_fences`, `holds.revoke`), before it does
  anything else with the give-up or stop, and refuses a job of the task with a lower one (`overtaken` in
  `runnerWork.ts`), however late or often it was sent, also when the stop got there first. Every job is checked as its
  handler starts (a project job is registered first, so its POST is answered as running and it ends there); an
  operation is checked as it arrives too, before it is registered, and again once its folder was looked up; and a run once more right before it is handed to the machine's runner (`runner.start`), with nothing
  awaited between that check and the call. What the runner does after that (picking T3 Code or headless, readying
  the worktree, starting the process or thread) is checked by [the start lease](#the-start-lease): a stop once it
  started stops the run that started. It registers a run's preparation with
  its stopper (`guard`), so a stop or give-up while it fetches the integration branch, or waits its turn to, ends it and
  makes no branch, and at that last check
  compares the task's stop count with what it was when the job arrived (a job with a count goes by its count instead).
- **Only older work.** A stop or give-up at a count ends only what was sent below it, and work with no count (the
  machine's own): a run, command or script sent at that count or later is a newer placement's (the task handed back
  meanwhile), and goes on. While such work is there, a late give-up stops only the links it carried, not the ones Cortex
  has now, and doesn't push the newer runs' worktrees or their branches: by their jobs while known (`jobs.sentSince`), and
  by the count each run Cortex sent was kept with (`sail.adopt`'s `fence`, `sail_runs.fence`) once its job is forgotten.
- **Catching up.** A board whose counts went back (a new file, an import onto one) would send counts a machine already
  refuses. So before a start of a task goes to a machine, Cortex reads what that machine refuses below (`GET
  /fleet/fences`, `FenceFloors`, once per machine per process) and raises that task's counts, and no other's, to at
  least that (`holds.catchUp`), the stop count too: what was sent under a lower count is as good as stopped there. A
  machine that can't be read yet is read again before each try, and the job is built on each try after that read, so
  what is written carries the count it was checked against. One from before the counts (a 404) refuses nothing by
  them. The raise and what it is compared with happen in one transaction: when the task's count or stop count had moved
  on from the start's own while the machine was asked (a stop, a hold placed or ended), the raise still happens but the
  start doesn't take it, and ends at its next check. `FENCE_LIMIT` (2³¹) is the import limit: a machine's count is
  taken on trust, so the board catches up to one no higher than that; one above it is passed over and logged, and
  changes nothing: the board's own count stays where it was. The machine refuses only a count strictly lower than
  the one it reported, so it refuses what the board sends of that task until the board's count reaches that one, which
  fails closed. The
  board's own stops and placements count on past it, one at a time, so they never tie, and they are kept as they are
  when the board opens again. Past `FENCE_COUNT_MAX` (the largest whole number the database and JavaScript both count
  exactly, less one) the board moves no count on: a stop there stops what it can without one, and a start of the task
  is sent nowhere. Only a count past that, which no board writes (one from a build before the limits), is brought
  back to `FENCE_LIMIT` as the board opens.
- **Bound before it waits.** A start binds what it is checked against (approval, content, holder and hold, the stop
  count) before anything is awaited, the read above included, and a review before it reads the task to send. The only
  thing that may move its count afterwards is the catch-up's raise of its own task (`reconcile`); anything else that
  changed meanwhile ends it at the next check.
- **Stop always runs.** A stop whose count can't be moved on still stops what it can, here and on the machines.

A reassigned task goes on from what the old machine pushed: with the fence, the old machine refuses what was on its way
to it once it has been told, and the give-up stops what had started there.

A count refuses only what the machine heard of. One that isn't told (its link down or only looking open, or removed)
is held back by [the start lease](#the-start-lease) instead.

**Commands and scripts.** A custom automation's shell or script action is a job: it runs in the machine's folder for
the project, as the user the runner runs as, with the values in its environment. The run's summary ends in
`on <machine>`. One of a task is registered with Cortex's stopper too, and fenced as a run is: a stop of its task sends
no further try of it. Every one, with a task or without, asks on each try whether its automation is still on where its
run was recorded, not paused or put in Preview (the action's `stillWanted`), as a run does.

**A task's review.** The board reviewer's run for a task on a machine goes as an operation (below), but it is the task's
work: Cortex's stopper holds it while it is on its way, it is fenced on every try as a run is (`taskless` with
`taskId`), and it carries the task's count, which the machine checks when it comes and again right before the reviewer
starts. A stop while it is on its way, or a stop that reaches the machine first, means it never starts.

#### The start lease

The fence refuses what a machine was told of. The start lease ([ADR 0048](../decisions/0048-the-start-lease.md))
holds back what it wasn't: a machine starts a task's work only under a grant Cortex gave it over the connection open
now, for the task's count now, asked less than `START_GRANT_MS` (2 minutes) before. So a machine that can't be reached,
whose link only looks open, or that was removed, stops starting the task's work within that time, whatever reached it
earlier.

```text
 Cortex                                                       runner
 welcome {epoch: 12} ─────────────────────────────────────►  the connection's number
 POST /fleet/fences {fences: owed losses} ────────────────►  holds.revoke each, before any grant
 POST /fleet/jobs {taskId, fence: 5, …} ──────────────────►  the job, at count 5
                         ◄── ask startGrant {taskId, fence: 5, jobId, runId} (before a worktree, a process, a thread)
 holds.grantStart: count 5 is the task's now, held here or by nobody, no move waiting
   ── {granted: true} ────────────────────────────────────►  holds while epoch 12 is open and the ask is < 2 min old
```

- **Connection numbers.** Cortex numbers each connection it accepts (`epoch` in the welcome), on a count kept in the
  server's settings (`storedEpochs`, `fleetConnectionEpoch`), so numbers keep rising across restarts and are shared by
  every board on the server. The runner keeps the number of the connection open now (`outward.epoch()`, null while
  none is), and stamps each job with the connection it came over.
- **A grant.** A job of a task (a run, a command or script, an operation such as a review, a project job) asks
  `startGrant` with its task, the count it was sent at, its job and its run (`fleet/runner/startLease.ts`). Cortex
  answers only over the machine's live connection, only once that connection has been told what the machine lost
  (below), and grants when: the count is the task's count now (nothing placed, taken back, moved or stopped since), the
  task isn't held by another machine, a Sail run Cortex keeps was sent to this machine, and no
  machine the task moved from may still start it. It writes the grant down (`start_grants`: task, machine, count and
  when) and the runner keeps when it _asked_, on the wall clock and the monotonic one.
- **How long it holds.** A grant holds while the connection it was asked over is still the open one, and its age is
  in `[0, START_GRANT_MS)` on both clocks: the wall clock goes on while the computer sleeps, which the monotonic one
  doesn't see; the monotonic one never goes back, which the wall clock can. A backward jump refuses, never extends. An
  answer that comes late counts from the ask, so it never stretches the grant. A new connection needs a new grant.
- **Where it is checked.** Before each step that starts something: before a run readies anything (its integration
  branch's fetch and push, each asked for again once its turn in the repository comes, and its skills), before the worktree is made, after it and its fetch, after waiting for T3 Code,
  on every try of a launch until T3 Code has answered with a thread, right before the agent's process is created
  (after its tools, MCP setup and provider discovery: the executor's `beforeStart`, kept by a no-tools run's fallback
  too, and an ACP driver's `beforeSpawn`), right before T3 Code's `launchThread` call, before a nudge goes into a thread
  and again as it goes (`sendToThread`'s `beforeSend`, once T3 Code's connection is open), as a failed workspace's
  preparation is retried (`prepared-run.retry`: no agent ran on the failed one, so the retry is a start of its own),
  before an operation runs and before each program it runs (`operationExec`), before a command runs, and before a
  script runs and again once its file is written. A refusal before the process or thread starts removes the worktree
  it made, as does any failure of the last checks at the process. An operation's refusal comes back as a stopped run,
  not a failed one. A job cancelled while its grant is asked (a stop, an operation's timeout) starts nothing, though
  the answer grants it. A grant older than half its time is asked again at each check; with Cortex out of reach the one it
  has goes on until it runs out, unless a loss or stop of the task came while it asked.
- **With Start planned's last word.** Where Start planned asks Cortex once more (`startCheck`, or `startRefusalOf` on a
  board starting its own), the lease is asked first, since it may renew or wait out a move, then the rule, then the
  lease once more without asking (`stillHolds`, the lease's `holds()`), so neither answer is stale when the start goes.
  When the rule couldn't be asked because the link dropped, the run ends as the lease's refusal, stopped, not failed.
- **Every job of a task has one.** A job Cortex sent with a task and its count gets a lease whether or not the runner
  works for a Cortex as its handler starts: one that forgot the board since (told it was removed, or `connect stop`)
  has nobody to grant it, so it refuses.
- **A refusal for now.** Cortex answers a move still waiting (below) with `retryAt`: the runner asks again then, at
  most every 15 seconds, for up to 10 minutes. Any other refusal ends the run as stopped, with Cortex's reason.
- **Revocations before renewal.** After the welcome, Cortex sends the machine every loss it is owed
  (`fleetSync.owed`: each give-up still to tell, with its count; each stop sent to it that it hasn't kept, written down
  as it is sent (`owed_stops`, by task and machine) and dropped once the machine answers it or takes the batch, so a stop
  that didn't reach it is told though the task's run ended here meanwhile; and the count of the last stop of each task
  it holds or runs a Sail run of) as `POST /fleet/fences`, and grants nothing over that
  connection until the machine has answered it (`revoked`, tried again every 10 seconds). The machine refuses each task
  below its count at once, before its give-up is sent with the sync pass. Whether the connection is still the live one is
  asked of `MachineConnections` per device, which every board on the server shares, at each grant.
- **A move waits for the old holder.** A reassign, take-back, pull-back or a move's release places the task at once, as
  before, but no start of it on another machine is granted while the machine it left may still
  start: one with an unexpired grant at an older count. That ends when the old machine answers its give-up or a stop
  (`holds.acknowledged`, which drops its grants below the count it now keeps), when it hands a finished task back
  (its clean-up is refused while a job of the task, or a start the user asked for, is there, so the grant it had when asked was for one that is over:
  `holds.cleanedUp`), or when its last grant runs out
  (`START_GRANT_MS` plus 10 seconds of slack from when Cortex answered it). Cortex times a grant it gave on its
  monotonic clock too, and counts it running until it has run out on both, so its wall clock jumping forward doesn't
  end one early while the machine's own clocks count it young. That reading is kept for the whole server, so a grant
  whose task went to another board keeps it; one given before a restart has only the wall clock to go by.
  A grant that came with a task from another board is carried (`start_grants.carried`): the machine asked it of
  that board's store, so what it answers this board (a give-up, a stop, a clean-up) doesn't end it; it runs out.
  Renewal at the old count is refused.
  Meanwhile the task's card and panel say so in one line (`TaskSummary.moving`, `MovingLine`): "Moving to laptop when
  engine answers, or at 10:42", or "Waiting for engine to let it go, or until 10:42" when no machine holds it. The
  board drops it when the old machine answers; the browser's own clock, when the time passes. What the user starts on
  the new machine (a T3 Code thread from the dialog or a hand-off, a message into a thread, a terminal session, one
  reopened) Cortex refuses meanwhile itself, saying for how long (`holds.movingTo`, `notMoving` in `remoteWork.ts`).
- **What the user starts has a lease too.** Such a start goes to the machine with the task's count, read as its holder
  is chosen and before anything is awaited (its images sent, the task carried), so a take-back or stop meanwhile
  refuses it (`fence` on `/fleet/t3`'s start, launch and message, `/fleet/sessions` and a detached session's `open`).
  As a job's, it is caught up with the count the machine refuses below first (a board file restored with lower counts:
  `catchUpFirst`, `reconcile`), and checked once more right before it is sent (`userStart` in `remoteWork.ts`). The
  machine holds
  it to a start lease as a job's: asked as the request arrives, which writes the grant down so a move of the task
  waits for it, then again before the worktree, right before T3 Code's launch or message call (`beforeLaunch`,
  `beforeSend`), and right before tmux starts a CLI or resumes an ended one (`startDetached`'s `beforeStart`, asked
  again before tmux is started plainly when a systemd scope couldn't be had). A refusal
  answers the dialog as a conflict, "Not started: …", and removes the worktree the session's request made, untouched
  since. From the request's arrival until it is answered the start counts as under way
  (`RunnerInteractive.startingFor`): the task's clean-up is refused meanwhile, as for a job, since its grant may still
  be used.
- **Removing a machine** revokes its credential at once. Its grants have no tie to the machine's row, so they outlive
  it and hold its tasks' new placements back until they run out: at any count, as removing it ends its runs without
  moving the count of a task nobody held, so another machine's next job of that task goes at the same one.
- **Unheld tasks.** A job of a task no machine holds (Any machine, a project that runs on a machine) is granted by the
  task's count, and a Sail run by where Cortex recorded sending it; a stop moves the count on, so its grants end.
  Work that belongs to no task (an operation without one, a clone, the activity report), or that plans several and hands
  none over ([interactive work](#interactive-work)), takes no grant: it has no
  placement to lose, and a job lives only as long as the runner's process.
- **Started counts as running.** Once the last check passed and the process was spawned, or T3 Code answered the
  launch with a thread, the run is running, whatever the agent does next: the job is registered, its stopper holds it,
  and a stop or give-up stops it. Cortex counts it running until the machine reports its end. A retry of a launch T3 Code
  has answered asks no grant: it re-sends the same command, which starts nothing new. A launch call whose answer was
  lost (T3 Code went away after it was sent) doesn't count yet: its retry asks the grant again before it re-sends the
  same command, since T3 Code may never have had it. Refused, the run ends as stopped, and a thread T3 Code did start
  from the lost call is left in T3 Code, linked to nothing. However such a run ends (refused, no longer wanted, or
  T3 Code gone for good), its error, which the run's summary on the board shows, names the launch's command
  (`sail-<run id>`) so the thread can be found, and the runner's server log says it too. That is the one window a lease can't close: the launch call
  itself.
- **What it doesn't do.** A grant stops starts, not work already started: an agent that started under one goes on
  until the give-up or a stop reaches its machine. So the old machine may still push for up to that long; a lease
  can't make pushes exclusive.

#### Jobs without a task

Some work on a machine belongs to no task: a project's clone (#202), a missing prerequisite's fix (#203), a project's
checks (#228), the board reviewer's run for a task's review round, the hourly activity report (`activity.read`:
commits and token usage, [stats.md](stats.md#commits)). It goes as a job of the kind `operation`, behind the
`tasklessJobs` capability:

```text
 Cortex                                                     runner
 remoteWork.taskless(machine, target, spec, args)
   ├─ checks: tasklessJobs, the scope, args against spec
   └──POST /fleet/jobs {kind: "operation", target, operation, args, timeoutMs}──►
                                                         runnerWork: the operation is registered here, the scope
                                                         is one it runs in, args parse, the folder exists
        ◄──GET /fleet/jobs/:id── updates, then the result   operation.run({args, cwd, exec, signal, update})
   (signal aborts) ──DELETE /fleet/jobs/:id──►          cancelled: its process tree is killed
```

- **Operations, never commands.** Cortex names an operation by its id with its arguments; the runner runs only the
  ones in `MACHINE_OPERATIONS` (`fleet/runner/operations.ts`), so Cortex (or whoever holds its side of the
  connection) can't run a command line there. Each operation's spec (`defineMachineOperation` in contracts: its id,
  the scopes it runs in, a zod schema of its arguments, its longest run) is shared: Cortex checks the arguments before
  sending, the runner again before running. A feature that needs one adds its spec and what it does. An id is lower-case
  words joined by dots and hyphens (`pr.base-merge-check`): a machine refuses any other as a job it can't read
  (`machineOperations.test.ts` checks them all).
- **Where it runs.** `{scope: "machine"}` runs in the home folder of the user the runner runs as. `{scope:
"project", projectId}` (the board's id) runs in the project's folder on the machine
  ([projects on a machine](#projects-on-a-machine)); a project it has no folder for is refused with a CONFLICT saying
  so. For a project keyed by a folder on that machine, the target carries the project with its folder
  (`folderTarget`), so a machine that hasn't run one of its tasks yet makes its copy there first, as carried work
  does.
- **Which machine.** When nobody named one, Cortex picks with `operationMachine` (`fleet/cortex/operationMachine.ts`):
  [Any machine](#any-machine)'s rules plus the operation's need (`tasklessJobs` and any capability of its own, a
  checkout for a project scope, a signed-in agent for one that runs an agent), with the machine that holds the task or
  that the user picked first whenever it can take it; with none it refuses with a CONFLICT naming why. Where the user
  picks, the web's `MachinePicker` (`components/machines/`) lists the board's machines with offline, out-of-date and
  caller-filtered ones disabled and their reason, starts on this computer in the desktop app (its runner's
  `instanceId`), else the first that can take the work, and says so in its place when none can. The server checks the
  pick again, as the machine may have gone since.
- **An agent.** An operation that runs an agent (the board reviewer's round, `review.task`) runs it with
  `runAgentOperation` (`fleet/runner/agentOperation.ts`): Cortex's prompt, provider, model and effort, on
  the machine's own CLI (its path from the machine's settings), in the operation's folder, under the request shape's
  lockdown (`requestLockdown`), keeping no session. Images Cortex sent go to a folder of the run's own that the agent
  may read, named in the prompt by their path there (`MACHINE_IMAGE_PREFIX<id>`), and removed when the run ends. The
  answer is checked against the job's schema and comes back with the tokens and cost the run reported, as Cortex has no
  session to read them from.
- **Timeout and cancel.** Each job runs for at most the shorter of what Cortex asks and its spec's time (an hour
  at most). Past it, or when Cortex cancels (`DELETE` while it runs), the job's signal aborts: what it started
  through `exec` is killed with its whole tree (SIGTERM, then SIGKILL 5 seconds on), and the job ends `failed`
  ("It was stopped after …") or `cancelled`. An operation that ignores its signal is given up on 10 seconds later.
  Cortex sends the `DELETE` again (2 seconds, doubling to 30) until the job has ended, since one can be lost or
  reach the machine before the job does; a call that was cancelled rejects even when the job finished first.
- **Output.** `exec` runs a program without a shell, with the server's environment less the server's own variables
  and inherited git config (`childEnvironment`). It keeps the last 8,000 characters of the interleaved output and
  the first 64,000 of stdout, with secrets taken out by the transcript redactor; an operation's error is redacted
  the same way.
- **The settings Ask** is one too, `settings.ask` (`ASK_SETTINGS_OPERATION` in contracts, scope `machine`, 90
  seconds): Cortex has no agent to put the question to, so `askSettings` sends it to the machine named, else the first
  connected one, and the machine runs its own Ask (`settingsAskOperation.ts`).
- **The board's skills** are two, behind the capability `skills`: `skills.sync` (scope `machine`, 60 seconds), the
  whole list of skills the machine should have and the agent apps to put them in, answered with what each has and what
  differs; and `skill.read` (15 seconds), one of the machine's own skills by name, for an export
  ([MCP](mcp.md#the-boards-skills)). A run of an automation that names a skill carries it in the run's request
  (`carriedSkills`), installed before the agent starts.
- **Board access** is one, `board.access`, behind the capability `boardAccess`: the board's MCP server put in one of the
  machine's agent CLIs, or taken out ([MCP](mcp.md#board-access)).
- **Imports** are two, behind the capability `imports`: `import.ticket` (6 minutes), a ticket read through the
  machine's own MCP servers, and `import.summarise` (3 minutes), a GitHub issue's summary with no tools, both on the
  machine's own CLI with Cortex's prompt ([issue-import.md](issue-import.md#on-a-machine)). A ticket system can name
  the machine; the `MachinePicker` takes it with `anyLabel` ("Any connected machine" as null), which keeps a choice
  whose machine is offline.
- **Folders and images** for the pickers on Cortex: `fs.browse` and `project.icons`
  (`fleet/runner/folderOperations.ts`, [projects on a machine](#projects-on-a-machine)).
- **Refusals.** Cortex refuses a machine without `tasklessJobs` (an older runner: "update it first") and one that
  hasn't answered yet, before sending anything. What the runner refuses (an operation its version doesn't know,
  arguments it can't take, a project it hasn't got) comes back as an AppError with the runner's code and sentence.
- Like every job, it is in memory: a runner that restarts has forgotten it, and Cortex's call fails with "it was
  cut short". There is no record to read it again from, so nothing re-attaches.

#### After a restart

`recover()` leaves a run that was going on a machine (`running`, sent there, not a nudge into a T3 thread) running,
with the detail "Re-attaching to <machine> after a board restart", and the server hands those to
`Integrations.reattach` (`fleet/cortex/reattach.ts`) once it is up. A queued run was never sent, and fails
and is flagged as before. Each run's job is read again by the run's id with `GET /fleet/jobs/:id?after=0`, never a
`POST`: a POST of an id the machine forgot would start a second agent. Everything the job recorded is applied again
from the start, and a machine that can't be reached is asked again as above.

A job that is gone from the runner's memory (the runner restarted or updated since, or the 6 hours a finished job is
kept are out) is answered from the runner's record of the run (`sail.adopted`, the row `runnerWork` keeps under
Cortex's id):

| On the runner                                    | It answers                                                                    | Cortex's run                                  |
| ------------------------------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------- |
| The job, going or ended                          | The job                                                                       | Ends as below                                 |
| A finished record, no job                        | `done` or `failed`, from the record                                           | Ends as below                                 |
| A record its own restart failed (or still going) | `failed`: "<machine> restarted while this run was going, so it was cut short" | Failed and flagged                            |
| No record                                        | `unknown` with `started: false`                                               | Nothing ran: retired as a hand retry, no flag |
| (an older runner) nothing                        | a plain `unknown`                                                             | Failed and flagged: it may have run           |

A run that never started is retired (`sail.retireUnstarted`, key `retried:<id>:<key>`), so the engine starts the
work again; unless a restart already cut the same work short, when it is flagged, as `recover` does. A machine that
stays unreachable past the grace period fails the run and flags it, and the run is read again once the machine is
reached ([below](#a-machine-that-couldnt-be-reached)).

Once a job's end is read (`done` or `failed`) Cortex reads that machine's log until it has no more, and only then
judges the run. Then the run ends through `sail.finish` and the engine's `runEnded` listener, and the job is deleted on
the machine.

The automation's `act`, which would have judged the answer, is gone after a restart, so each automation says how a
re-attached run that ended well ends (`afterRestart` on `Automation`):

| `afterRestart`   | Automations                              | A job that ended well                                                                |
| ---------------- | ---------------------------------------- | ------------------------------------------------------------------------------------ |
| a function       | Start planned                            | Succeeded, or failed and flagged if the task is still in Planned                     |
| `finish`         | A custom automation that starts an agent | Succeeded, with what the job recorded                                                |
| `flag` (default) | Everything else                          | Failed and flagged: "It finished on <machine>, but what it answered wasn't acted on" |

A job that failed fails the run and flags it, whatever the automation. The errors of a restart start with "The board
restarted", so they don't count toward an automation's auto-pause.

#### A machine that couldn't be reached

A run whose job Cortex gave up on, because the machine stayed silent past the grace period (or its link never
finished its first try), fails ("<machine> couldn't be reached, so what became of this is unknown"), and is flagged by
its automation. The job may well have finished there. So the run is marked with the machine's id
(`sail_runs.unreachable_machine_id`, migration 060: a fact on the run, not its text, and not found through the
task's hold, which a hand-back can end meanwhile), by `remoteWork` when the run's job was given up on and by the
reattacher when a re-attach ended unreachable.

Whenever a pass of the machine's link finds it connected (as it comes up, and on each check after, about every 30
seconds: `FleetDeps.onConnected`), `reattacher.correct` goes through that machine's marked runs, one pass per
machine at a time. With nothing marked it is one indexed lookup. For each run:

1. A run retried since, or made history by a later run of the same automation on its task (`isSupersededRun`),
   loses its mark and is left as it is: a late answer mustn't rewrite what stands now.
2. The run's job is read with `work.reattach` (GET only, never a POST), to its end if it is still going. A machine
   still out of reach keeps the mark for a later pass; one that can't say what became of the job (`unknown`,
   `never_started`) loses it.
3. The machine's log is read through (`catchUp`), and the run is judged as a re-attached one is (`afterRestart`):
   Start planned succeeds when its agent moved the task out of Planned.
4. `sail.correctOutcome` rewrites the run: status, summary, error and what the job recorded (cost, session). The
   flag stays only when the real outcome raises it. A run that succeeded has its inbox entry marked read and lifts
   the auto-pause its own failure caused ([auto-pause](sail.md)). One Logbook line says so ("Start planned
   finished after all, as engine said once it could be reached again: …"); nothing new is notified. Then the engine's
   `runEnded` listener and the job is deleted on the machine.

There is no age limit: a run job is answered from the runner's record of the run long after the job itself is gone
([after a restart](#after-a-restart)). A command or a script has no such record and isn't marked.

#### Sessions, usage and transcripts

A session's files are on the machine it ran on. A link made there says so: `ref.machine` is the runner's instance
id and name, set as Cortex links what the job or the machine answered, and by `link` passed on from the machine.

| What             | Where it is read                             | How Cortex gets it                                                                                      |
| ---------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Status and title | On the machine, as its own pollers read them | `POST /fleet/links/status` in each hand-back pass ([tasks on a machine](#tasks-on-a-machine-of-cortex)) |
| Token usage      | On the machine, by its own readers           | A run's with the job's result; linked sessions' and threads' in `activity.read`                         |
| Transcript       | On the runner, by session id and folder      | `POST /fleet/transcript`, when `get_session_transcript` asks                                            |

Cortex never reads or polls a session whose link names another machine. A T3 Code thread started on the machine is
the same: `ref.machine` on the thread, its status read the same way. Usage rows are stored with
`session_usage.machine_id` ([token usage](token-usage.md#on-a-connected-machine)). A transcript can still be read after
the task is taken back, for as long as the machine is connected.

`get_session_transcript` goes to Cortex from whichever machine the agent is on, so an agent on one machine reads a
session that ran on another; Cortex asks the machine the session ran on (`sessionTranscript` and
`readSessionTranscript` are `PARTLY` in `CLOUD_STANDS`, `remoteWork.transcript`). A link that names no machine can't
be read: Cortex has no sessions of its own, so it answers `NOT_FOUND` saying the link doesn't record the machine
(`noMachineRecorded`), whichever machine asks.

**Share session history** lets the owner keep a machine's sessions to itself. There are two switches, both on by
default, and a read is refused while either is off:

- **The board's**, on each machine's row on the Cortex page. It is the machine's for every board (`machines.share_sessions`
  in the server's database, `Machine.shareSessions`, set with `PATCH /api/fleet/:id`). Cortex sends it to the machine
  with its settings (`shareSessions` in `PUT /fleet/settings`), which keeps its own copy (`sessions_shared` in
  `runner_state`, so it holds across a restart). Whoever runs Cortex sets it, so it doesn't keep a machine's sessions
  from them. A machine that isn't on the server's list of machines (a second board's row for one that works for the
  first) can't be switched: `PATCH /api/fleet/:id` answers `CONFLICT` rather than leaving it sharing.
- **The machine's own**, which only its owner sets, on the machine: `<id>-server share-sessions on|off`
  (`cli/shareSessions.ts`; with no argument it prints both switches). It works on the same runner as `connect`
  (`runnerCommandConfig`), so with only `RUNNER_HOME` set it changes that runner's switch. It is a private file in the runner's data dir,
  `share-sessions.json` (`fleet/runner/sessionSharing.ts`), one for the machine and not per board, as
  `connection.json` is. No route, settings push or Fleet call writes it: the stores read it through
  `RunnerScope.sessionSharing`, which can only read. The runner reads it at every ask, so a change applies without a
  restart. With no file it is on; a file that can't be read counts as off and is logged.

Off, both sides refuse:

| Switch off        | Refused by                                                        | Says                                                                                     | `details`                         |
| ----------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------- |
| The board's       | Cortex before it asks; the machine's copy when asked              | `notSharingSessions`: "<machine> doesn't share its session history: … in Settings → Cortex."     | `{ sessions: "not-shared" }`      |
| The machine's own | Cortex, once the machine's status said so; the machine when asked | `keptOnMachine`: "<machine> doesn't share its session history: its owner switched … off" | `{ sessions: "kept-on-machine" }` |

The machine checks its own switch first, then its copy of the board's. Its refusal carries `details`, so Cortex says it
with its own name for the machine. Cortex learns the machine's own switch from its status (`sharesSessions` in
`GET /fleet/status`), keeps it in memory with the rest of the status and shows it as `Machine.machineSharesSessions`
(null until the machine has said); the Cortex page then says the switch is off on the machine and how its owner turns it
on. Cortex refuses before asking while that last status says off. A status is read every half minute, so for that long
after the owner turns it on again Cortex still refuses; the machine refuses on its own as soon as the owner turns it
off.

The switches keep transcripts from being read from elsewhere (`POST /fleet/transcript`), and a Dream run sent to the
machine reads its sessions that way too (`get_session_transcript`), so it is refused like anyone else. What they don't
stop is what the board shows about each session on its card: the hourly activity report (`activity.read`) sends their
token counts, and `POST /fleet/links/status` each linked session's status and title (Claude Code's name for it, which
can be its `ai-title` from the transcript, [agent-sessions.md](agent-sessions.md)). Never more of the transcript.

#### Images

A task's pasted images are Cortex's. An agent on the machine gets them by asking: `get_task` names each
`cortex-image:<id>` for a call passed on, and the runner fetches each (`attachment`) into `attachments/_fetched` in its
own data dir (`keepFetched`, swept after a day) and puts its path in the answer. `update_step(images)` there reads the
files on the machine and carries them along with the call (`files`), and Cortex stores them from what came
([tools on a machine](#tools-on-a-machine)). Images pasted into a launch for a task that runs on a machine are sent
first with `PUT /fleet/attachments/:id` (no task id), and claimed for the task once it starts
([attachments](attachments.md#on-a-connected-machine)). The board reviewer has no board tools to ask with, so its images come
inside the `review.task` operation instead ([local review](local-review.md#a-task-a-machine-holds)).

### Sail on the machine

Cortex runs every automation of every task ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md))
and decides every run of work without a task
([ADR 0044](../decisions/0044-cortex-decides-every-run-of-work-without-a-task.md)); each run that needs a machine goes
to it as a job, and what only acts on the board (Recurring tasks making a task) runs on Cortex. A runner starts no
engine of its own. `runsSail` says only that a machine takes Cortex's Sail settings (it lists the `sail` capability,
which every current runner does); one that doesn't needs an update. `cloudPlacement` (`sail/placement.ts`) says where
each run is sent (`sendsTo`) and which machine it counts on (`countsOn`).

A runner runs no Sail of its own: its engine is never started, and `runnerPlacement` gives it nothing to act on.
Cortex sends it only what holds the runs it sends there (`PUT /fleet/sail`, `MachineSailConfig`,
`fleet/cortex/sailSync.ts`, `cloudMachineConfig` in `services/sail.ts`): the engine settings with the machine's
limits laid in (and the totals on a server with several boards), Pause Sail and whether the approval gate is on. No
switches, custom automations or auto-pauses go: what a run needs of them, Cortex works out before it sends
it (a script's environment, say). Its limit is what its heartbeat's free slots are counted by
([Any machine](#any-machine)). Every run a runner keeps for its board (`sail.adopt`, a `machine:` key) is an agent's,
so it counts toward those slots whatever automation sent it: the runner knows none of the board's
custom automations by name. Each config is named by a `revision` (a hash of it), sent when it differs from what the
machine has, which every answer to the log read says (`ChangesResponse.sail`). Work without a task a machine still held
from before ADR 0044 (`sail_work`, legacy ownership, apart from the machines picked now in `sail_machines`) is
released once a log read ends without error or more pages with the machine on the current revision
(`sailSync.settled`), and then only work with no taskless run of it still queued or running there
(`workPlaces.release`).

**A limit per machine.** How many agents run at once can be each machine's (`SailLimits`). Only a number set for it is its
own (`OwnSailLimits`, `machines.sail_limits_json`): without one it follows Settings → Agent controls, which is
[every board's](sail.md#several-boards), and what is changed there. **Agents at once** in a machine's settings changes its
number for that machine only, and its reset puts it back on Agent controls' (`maxConcurrent: null`). `GET /api/sail/fleet`
says whether it is the machine's own (`ownLimits`). Cortex holds its runs to it (`machineAgentsFull`,
[tasks on a machine](#tasks-on-a-machine-of-cortex)). The agent defaults are shared.

**Pause Sail** is part of the config. `pauseDelivered` is false while a machine hasn't taken Cortex's current pause
state (null until it has answered since Cortex started); the Automations page's status line and the header's Resume button
name such machines.

**Worktrees** of the runs on a machine are cleaned up after seven days (`sail/cleanup.ts`), those of a finished
task when it is [handed back](#handing-a-finished-task-back), and those in a merged PR of a task still there
[when it merges](#a-merged-pr-on-a-task-still-on-its-machine). A run's Sail branch goes with its worktree: by force
(`git branch -D`) when it has no commits of its own, none on any branch of origin (`hasOwnCommits`, `deleteRunBranch`
in `sail/worktrees.ts`), else only once git sees it merged.

#### T3 Code threads from Sail

An automation set to T3 Code or Auto starts its run on the machine as a thread in the machine's own T3 Code, which
shows in the user's T3 app like any thread there, when all of these hold, checked in this order (`createT3Blocker` in
`runnerWork.ts`):

- the machine's T3 Code is `connected` ([its states](#connecting-it-from-the-board)), looked at again first when it
  isn't, since the cached status can be a minute stale and is empty just after a restart;
- it has the task's project, found as a launch finds it (`T3Integration.projectFor`: by folder, the stored one, then
  another clone, [its project in T3 Code](#its-project-in-t3-code));
- an agent in the thread can reach this runner's MCP server, which its prompt needs to read the task: a thread gets
  only the servers the user's CLI config there names, unlike a headless run, which is given the runner's own. So some
  CLI found on the machine must have an entry pointing at the runner (`agentMcpBlocker`, from the providers' check,
  cached a minute). Which CLI T3 Code will run isn't known before the launch, so any one counts.

Otherwise the run goes headless and its detail's first line says why, above what the run records itself:

| Detail                                                                                                                                                     | When                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Ran headless on engine: its T3 Code isn't connected.                                                                                                       | No token                                                  |
| Ran headless on engine: T3 Code isn't running there.                                                                                                       | Not found                                                 |
| Ran headless on engine: T3 Code is running there but isn't answering.                                                                                      | It didn't answer in time                                  |
| Ran headless on engine: its T3 Code connection can only read, so it can't start threads.                                                                   | A read-only pairing                                       |
| Ran headless on engine: its T3 Code refused the connection (…).                                                                                            | A token T3 refuses                                        |
| Ran headless on engine: its T3 Code has no project for App; add it under Settings › Cortex, in its Projects.                                                | The project isn't in T3 Code there                        |
| Ran headless on engine: none of its agents is connected to the board, so one in a T3 Code thread couldn't read its task; connect them under Settings › Providers. | No CLI there is registered with the runner's MCP endpoint |

Cortex says the same before a run finds out (`threadsBlocked` in `fleet/cortex/boardAccess.ts`): next to a machine that is
ready, in its Status on [the Cortex page](#the-cortex-page) and in `list_machines`, "T3 Code threads can't start there" with
the reason, and a button to where it is fixed. It goes by the machine's T3 state (`t3StateBlocker`) and by whether any agent
there has [board access](mcp.md#board-access), and says nothing while T3 Code is off as a provider or the machine hasn't
answered. A project missing from its T3 Code is left to the run, as it is about one project.

A T3 Code-only automation runs headless on a machine rather than fail, since the user may not run T3 Code there at all
and the work still gets done. A run that can only be headless (read-only, with tools or structured output) stays
headless without asking. The thread is linked with `ref.machine` like any the machine starts, and its status read from
the machine, so Start planned keeps its slot taken while the thread works, Review PRs waits on it
(`prAgentWait`), and Cortex counts it against the machine's limit (`machineAgentsFull`).

**Nudges.** Fix PRs' nudge and Review PRs' hand-off to the task's thread (`kind: "nudge"`) are runs like any other:
they go to the machine that holds the task, never to Cortex's own runner, and the job keeps its kind there
(`runnerWork`), so the machine's runner posts it into the task's thread (`implementingThread`) when that is in its own
T3 Code. A thread in another T3 Code than the machine's (the board's, from before the hand-over), or none, can't be
messaged from there, so the fix starts afresh from the PR's branch and the run's detail says so ("Started afresh on
engine: …"); the hand-off names no branch, so it isn't told. The review loop's nudge is a message, not a run: it goes
through Cortex's T3 integration, which sends it to the machine whose T3 Code has the thread (`withMachineThreads`,
[below](#t3-code-on-the-machine)).

### Interactive work

What the user starts from the board on a task that runs on a machine runs there too. Both kinds are synchronous
requests the dialog waits on, unlike jobs, carry the task, and need a capability a runner from before this lacks
(`t3`, `detachedSessions`): an older one is refused with "update it first".

**A session that plans several tasks** ([Plan tasks](agent-handoff.md#plan-tasks-several-tasks-at-once)) is the one start
that is for a project. It is an op `plan` of `POST /fleet/t3` and of `POST /fleet/sessions/detached`, behind the
capability `planningSessions`, and carries the project and the tasks' ids. It runs in the project's folder on the machine
the user picked, hands nothing over and has no start lease
([ADR 0064](../decisions/0064-a-planning-session-for-several-tasks-hands-nothing-over.md)). `plansSeveralTasks` on a machine
says whether its runner can, so the window greys one that needs an update.

#### T3 Code on the machine

A runner finds and talks to its own machine's T3 Code (`integrations/t3/t3.ts`, with the token set in the runner's
settings). Every thread it starts carries `ref.machine`, so Cortex knows whose T3 Code it is in. The thread link is
`t3code://threads/<that T3's environment id>/<thread>`, which opens in the user's T3 app wherever that environment is
connected.

On Cortex, `withMachineThreads` (`fleet/cortex/remoteT3.ts`) wraps its T3 integration, so everything that acts on
a task's thread reaches the right T3 Code without knowing there is a machine:

| On Cortex                                                                              | For a task on a machine                                                                                                  |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| The launch dialog's options, starting from it                                          | `POST /fleet/t3 {op: "options" \| "start"}`; the dialog's images are sent first, and claimed for the task once it starts |
| A custom hand-off's thread (`launchTaskThread`)                                        | `{op: "launch"}`                                                                                                         |
| Messaging a thread with `ref.machine` (nudges, the review loop, `message_task_thread`) | `{op: "message", linkId}` to the machine that holds the task                                                             |
| A thread's workspace, retrying its preparation                                         | Not known here: none, and "retry it there"                                                                               |
| The model pickers' T3 Code models (`GET /api/integrations/t3/models`), for no task     | `{op: "catalog"}` to the first machine whose T3 Code is connected (`machineT3Catalog`, capability `t3Catalog`)           |

A thread the machine starts comes back in the answer (`CarriedThread`), and Cortex links it (`linkCarried`), so the
link is on the board when the dialog's call returns. A refusal comes back as the machine's own sentence, prefixed
"On devbox:".

#### Connecting it from the board

A runner's T3 Code token is set from Cortex: a machine's settings on [the Cortex page](#the-cortex-page) have a **T3 Code**
line under **On this machine** with the state `/fleet/status` reports, and a **Connect…** beside the problem when it needs
one. Both open a window (`ConnectT3Dialog.tsx`) with a field for a pairing link (or token) made in T3 Code's environment for
that machine under Settings → Sharing & access, and the steps: the desktop app's environment for the machine (often an SSH one,
with no T3 app installed there), `t3 auth pairing create` on the machine as the alternative, and `t3 service install` to
keep a server running once the app that started it over SSH disconnects.

| State           | When                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------- |
| `connected`     | A token that works and allows starting threads, or isn't known not to                          |
| `read-only`     | A token that works but can't start threads                                                     |
| `not-connected` | No token                                                                                       |
| `not-running`   | T3 Code isn't found on the machine, or doesn't answer (its sentence is in `detail`)            |
| `error`         | T3 Code refuses the token (expired or revoked, or too few scopes); its sentence is in `detail` |

A T3 Code that runs but doesn't answer in time is `not-running` with `T3_NOT_ANSWERING` as its `detail`, not a state of its own,
so a Cortex from before it still reads the status (`t3Trouble`). The board then says **Not answering** instead of
**Not running**. One that answers the board's request with an error or something unknown has `t3OddAnswer` there, and reads
**Unexpected answer**. A refused connection is not running: a T3 Code that quit leaves its runtime file behind.

**Connect** posts to `POST /api/fleet/:id/t3/connect`, which `fleet.connectT3` sends straight to the machine
(`POST /fleet/t3/connect`), then reads the machine's status again at once, so the badge doesn't wait for the
half-minute check. The machine runs its own `t3.connect`, which exchanges a pairing link with its T3 Code, and answers
its T3 state and any warning (a read-only link). The link or token passes through Cortex and is never stored, logged or
returned there; the runner's answer is `no-store`. A refusal is the machine's sentence ("On devbox: T3 Code is not
running"); a runner without the `t3Connect` capability is asked to update first, and is sent nothing.

**What a connection allows is kept.** Whether a token can start threads is known only from the pairing exchange's
scopes, so `t3.connect` stores it beside the token (settings key `t3Access`: `operate`, `read-only`, or none for a
token pasted as it is), cleared whenever the token changes. That is what lets the status say `read-only`, so the board
doesn't offer a thread such a connection can't start. Like the token, it belongs to the machine and is never backed up.

An older version's runner inside a board server (`clonesProjects`) shared that board's connection, so it refuses the
connect, and says to connect T3 Code in that board's Settings instead.

A session that can't open on the machine offers this too ([agent sessions](agent-sessions.md#on-a-machine)): a T3
Code thread there when its T3 Code is connected, else connecting it, which opens this window.

#### Its project in T3 Code

A thread started on the machine goes in the project its T3 Code has for the project's checkout there, so it shows
in T3 Code like any thread the user started: same project, same worktrees. The runner finds that project, and adds
one only when the user asks (`fleet/runner/t3Projects.ts`):

1. **By folder**: a T3 project whose folder is the checkout (symlinks resolved).
2. **By the one stored**: the runner keeps its match in its mapping of the project (`t3ProjectId`,
   `projects.setT3Project`), and uses it while T3 Code still has it.
3. **By repository**: a T3 project whose folder's `origin` (as configured, as the checkout was checked) names the same
   `host/owner/repo`, another clone of it there. The thread then works in that clone.

Nothing else matches, so a project is never made twice. The folders get two seconds to be looked up, and one that didn't answer
is [where it was last seen](#a-folder-that-doesnt-answer), with no git started in it: when nothing matched then, the state is `unavailable`, with no Add, and a launch fails with the same sentence,
as the folder may be the one. Choosing another folder for the checkout forgets the stored
match.

| State           | Means                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------- |
| `in-t3`         | Found, with the T3 project's title and folder, and whether by folder or by repository       |
| `not-in-t3`     | None; `canAdd` unless the connection is read-only (its `detail` says so)                    |
| `gone`          | The stored one isn't in T3 Code any more (removed there); Add again                         |
| `not-connected` | The machine's T3 Code isn't running, connected or accepting the token: nothing can be told  |
| `unavailable`   | Cortex can't know: a runner without `t3Projects`, the checkout not set up, the machine away, a T3 project's folder not answering |

`GET /fleet/projects/:id/t3?remote=…` answers the state and stores a match; `POST` with the board's project adds
the checkout under the board's title with T3's `projects.mutate` (`project.create`, `T3Integration.createProject`),
which the `orchestration:operate` scope allows. It matches first, so a project made in T3 Code meanwhile is found, not
doubled. On Cortex they are `GET`/`POST /api/fleet/:id/projects/:projectId/t3` (`machineProjects.t3`, `addToT3`), and
`t3` never throws: an older runner or a failed call reads as `unavailable` with the reason.

**A launch** on the runner asks the same matcher first, in the same order (`createT3Integration`'s `findProject`), so
a thread goes where the card says even before anyone opens it. With none it is refused with where to add it ("App
isn't a project in T3 Code here yet; add it under Settings › Projects", or "was removed; add it
again" for a stored one), which Cortex shows as "On engine: …". The sentence names no machine: Cortex may call it
something else.

**On the board**, each set-up checkout in the project's settings has a line under its folder
(`CheckoutT3Line`): "In T3 Code on engine." (with the project and folder when matched by repository), "Not in T3 Code
on engine. Add", "Its project in T3 Code on engine was removed. Add again", or T3 Code's own state with Connect…,
which opens the machine's window for it. Its query is apart from the machines key, which a clone's progress
refetches every second, since each read lists T3's projects and runs git on the machine; it is read again when the
machine's T3 state changes.

**The hand-off menu** on a task a machine holds offers "New T3 Code thread on engine…" whatever Cortex's own T3
Code, off with the reason (`heldT3Entry`, `handoff/machineT3.logic.ts`) while the machine or its T3 Code can't be
reached or the project isn't in T3 Code there; the T3 launch window shows the same reason and keeps Start off. A state
not known yet leaves it on, and the window then shows what the machine answers.

#### Terminals on the machine

Cortex has no terminal to open a CLI session in, so the machine starts it itself, in a detached tmux session
([agent sessions](agent-sessions.md#started-by-a-cloud-board)). `POST /fleet/sessions {start, tmux, harness, …,
carried}` has the runner check that tmux and the CLI are there, make a worktree under its data dir from origin's copy of
the base (or use its folder for the project), start the CLI in tmux there (`detachedSessions.ts`: on Linux in a systemd
scope of its own, so a restart or update of the service doesn't take it down), and answer the session it made, which
Cortex links on the task with the machine named (`fleet/runner/runnerInteractive.ts`). The user attaches to it on
the machine. `POST /fleet/sessions/detached` answers the launch dialog's options there (`op: "options"`) and opens such
a session again (`op: "open"`).

A CLI that picks its own session id (Codex) links itself, so the machine can't record the session on a link it makes.
Cortex adds a `launch` token to the request and to the session's prompt; the machine keeps the terminal waiting under
it for an hour, and the `link` call from the session that passes the token is given that terminal, once, for the same
task and CLI (for a session that plans several, once for each of them). The runner asks Cortex which task the agent's reference names (`findTask`) and compares it; without a
token nothing is guessed, as the session's links are on Cortex.

### Tools on a machine

Agents on a runner call `127.0.0.1` and get the board's own tools, described as on Cortex. None runs on the machine
(`mcp/runnerTools.ts`, [ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)): every call is asked
of Cortex over the connection (`callTool`), whatever the tool, and Cortex runs it as `<agent> on <machine>` through
`createMachineToolCaller` with no allow-list, as the machine's device, with the trust the owner gave it
(`machineTrust.requester`: so its approval rules are the machine's, and this computer's runner's are the owner's under
`local` sign-in, [machine trust](cortex.md#machine-trust)). `approve_task` alone is listed only while the owner lets agents
there [pass on their yes](cortex.md#a-yes-passed-on), which every store is told (`passes_on_yes` in `runner_state`), and the call says
that it is (`offersApproval`), so that Cortex words its answers for it. On the
way:

- `workspacePath` and `moveToWorkspacePath` become Cortex's project (`projectId`/`repository`, `moveToProjectId`/
  `moveToRepository`): the project whose folder the user chose here, else the repository `origin` names, else a project
  of its own for that folder on this machine. The `origin` read for each folder goes beside the arguments too
  (`origins` on `CallToolParams`), so Cortex can tell the folder's own remote from a `repository` the agent named
  ([adding a folder](cortex.md#adding-a-folder)). `~` stands for this machine's home folder (`withHomeFolders`), for the board's choice
  too: an automation's prompt names a checkout as `~/…`.
- `images` on `update_step` are read here and carried along (`files`); Cortex stores them from what came, and refuses a
  path that didn't. `get_task`'s images are fetched here ([images](#images)).
- `link`: the runner drops a `tmux` the agent gave and sends the terminal it found for the session beside the
  arguments (`tmux` on `CallToolParams`), and resolves a bare T3 Code thread id in its own T3 Code; Cortex records the
  session or thread as on the calling machine. The terminal's launch token is taken only once Cortex has recorded the
  link, so a refused or lost call can be made again ([terminals on the machine](#terminals-on-the-machine)). Cortex
  takes a session's machine only from a call a machine passed on (`fromMachine` on `resolveLinkInput`); the REST route
  and its own agents still get `NEEDS_RUNNER`.
- `add_to_backlog`, `create_task`, `create_epic`: the first value in `links` that this machine's T3 Code reads as a
  thread goes as the new task's `t3Thread`, and Cortex records it as on the calling machine, as on `link`.
- The tools and fields Cortex offers are offered here too: `draft_automation` and `get_automation`, and `cameFrom` on
  the creating tools.
- The thread tools (`start_task_thread`, `message_task_thread`) go on: Cortex starts the thread or session on the
  machine the task runs on, which may be another one. `get_session_transcript` goes on: Cortex reads the session on the machine
  it ran on ([sessions, usage and transcripts](#sessions-usage-and-transcripts)). `start_review` goes on: Cortex
  opens rounds for a task that runs on a machine.
- A task the agent creates is Cortex's from the start, with Cortex's number.
- While the machine works for no Cortex, or Cortex stays away longer than [a short outage](#a-short-outage), the call
  answers `UNAVAILABLE` with Cortex's address and since when, and nothing is queued (`cortexLink.ts`). An ask that was
  sent and then lost its socket or ran out of time (`sent` on `CortexUnreachableError`) answers `UNAVAILABLE` saying the
  call may have been made (`answerLost`), so the agent reads again before it repeats a write. A refusal from Cortex
  comes back as Cortex worded it.

The server instructions end with `PASS_THROUGH_INSTRUCTIONS`, which says all this.

### A short outage

An agent's call waits while Cortex restarts or updates, and is made once Cortex is back (`askHeld` in
`fleet/runner/heldAsk.ts`, `ready` in `outward.ts`). The same goes for the question which board a call is for, and for
the tools of a run Cortex sent.

- **Not sent yet:** the call is held, and the runner tries to reconnect every 1.5 seconds instead of at its usual, ever
  longer intervals. All held calls share those tries, and go out in the order they came: one that
  takes longer to get ready (which board, which folder, which terminal) is waited for by the held calls after it, until
  it is sent, refused or cancelled (`inTurn`).
- **For the Cortex it was made for:** a call belongs to the connection the machine had when the call arrived. If the
  user connects the machine to another Cortex meanwhile, or to none, the call is refused, never sent to the new one,
  where `#12` is another task (`connection` in `outward.ts`).
- **Sent, and the answer lost:** never sent again, as a note or a task would be made twice. Only the reads (`READ_TOOLS`)
  and `link`, which change nothing the second time, are asked once more.
- **At most 45 seconds**, counted from when the agent made the call, whatever it asks on the way. Codex gives a tool
  call 60 seconds unless the user sets more, Claude Code gives an HTTP server 60 to begin its answer, and Antigravity
  gives 180. The answer is waited for until 55 seconds after the call, whichever tool it is and whatever was asked
  before it, so an agent hears that it was lost before it gives up. A server can't tell whether the user gave the agent
  more time, so a merge or a task made from a ticket has the same limit: it goes on on Cortex, and the agent is told to
  look. With under 5 seconds left, a call is refused instead of sent. The limit is for the whole call (`asAgentCall`),
  with what it does on this machine and at the git host: when it is over the agent is told either that nothing was
  changed or that the call may have been made, git on this machine is stopped (`namedFolder` asks it without holding the
  thread, or a slow disk would keep the refusal waiting too), and nothing more is sent for it, a CI
  rerun included (`aboutToChange`). A read still going at the git host ends by itself.
- **Only while Cortex has been away for under two minutes.** Later a call waits for one try, 3 seconds at most, and calls
  within 10 seconds of that try are refused at once.
- **Not once the agent has stopped waiting:** it hung up, or sent `notifications/cancelled`. The server has no sessions,
  so a cancelled call is known by its id and its client's name, and is left alone when two calls match.
- Not waited for: a Cortex that turned this machine's credential down or speaks another protocol. Connecting the
  machine to another Cortex ends every wait.

What the runner asks for its own work (`ask`) still fails at once, as that work has retries of its own. Agents on the
computer Cortex itself runs on aren't covered: their runner is inside Cortex and restarts with it, so their calls fail
to connect until it is back.

### Asking the board

A runner asks Cortex over its connection (`fleet/runner/bridgeChannel.ts`), at once
([Cortex takes asks](#a-machine-that-connects-by-itself)); while it can't, the question fails at once, unless it is an
agent's ([a short outage](#a-short-outage)). The same module
wakes Cortex's open read of the change log when an entry is appended.

An agent of a run Cortex sent (Orchestrate's look over a project, a custom automation) asks this way too. Its run tools
on the machine pass each board tool on with the run's id (`callRunTool`, `findRunPr`), and Cortex answers only for a run
it sent to that machine itself and that is still going ([Cortex](cortex.md#work-without-a-task)). A folder such a call
names goes as the board's project when it is one set up on the machine (`withBoardProjects`); any other goes as it was.

### Numbers given by a machine

A task's number never changes. Every task is made on Cortex, with Cortex's numbers, wherever its agent runs. Machines of
older versions numbered a task made while their board was away with the machine's prefix and their own counter: `#E7`.
Such numbers stay: the prefix and the number are two fields (`tasks.number_prefix`, `number`), unique together, so
sorting and lookups stay numeric; `taskLabel` (`packages/contracts/src/taskNumbers.ts`) is how every place prints one,
and `#E7`, `E7`, `e7` and the uuid all name the task wherever a task is referenced
([numbering](task-lifecycle.md#numbering)). A project move keeps each prefix's highest number (`machineCounters`).

### A machine for several boards

A server with [several boards](boards.md) has one list of machines, and each works for every board
([ADR 0038](../decisions/0038-a-machine-works-for-every-board-of-one-server.md)). Nobody joins again.

**The server's list.** What is the machine's (its name, note, route, credential, contact, limits) is in
`server.sqlite` (`machines`, `db/repos/serverMachines.ts`), written by whichever board changed it and copied to the
others (`boards/boardMachines.ts`). Each board keeps a row with the same id in its own `fleet` table, which its holds, its
log position and its runs point at, with its own prefix and what it last heard. One connection carries every board's
calls.

**A store for each board on the machine** (`fleet/runner/stores.ts`). The machine knows the server by the board it joined
with (`known_as`): that board calls it as before, and every other board under `/b/<board id>/`, which the runner's
front door gives to that board's store, `<runner data dir>/boards/<board id>/`, made by its first call. So a project's
folder mapping and its worktrees are one board's alone. What is the machine's is done once: logins, T3 Code, its name,
updates (which wait for every store's runs). A runner from before this (without `boards`) works for the board it joined
only; every other board says it needs an update. Before a board is deleted, each machine drops its store
(`DELETE /fleet/stores/:boardId`, `dropStores` in `boards/boardMachines.ts`); a machine offline then keeps it. A machine
refuses while work for the board goes on there, or while a worktree in the store has changes that aren't committed
(`uncommittedWork`), and its refusal keeps the board, with the machine's reason. Git removes the clean worktrees first,
so their branches stay. While the store is being removed it takes no call, the server's or an agent's (409, `answerBy` in
`fleet/runner/stores.ts`); one it took before is waited for, and it looks again for work after git is done, before the store
closes.

<a id="one-machine-many-boards"></a>**One machine, many boards.** A runner stays on all day, so an idle one must cost next to nothing, and no more with
five boards than with one. What a store reads of the computer it reads through `MachineReads`
(`integrations/machineReads.ts`), which `createRunnerStores` makes once and gives to every store:

| Shared by the stores | How |
| --- | --- |
| T3 Code's discovery and threads, the sessions' files | One timer per kind for all stores (`createSharedTimers`), so their polls fall in the same turn and join one read (`createJoinedReads`) |
| Usage | One sweep at a time (`createTurns`), and one memory of where each transcript is |
| CLI versions, `mcp list`, model lists | One cache, by the settings an answer depends on (`createSharedCache`) |
| Logins, prerequisites, who `gh` is signed in as | Checked for the machine, once |
| Installed skills | One sync at a time, and a file is read and hashed again only when its size or times change (`createSkillFolders`) |

It holds only what is true of the computer. Which threads, sessions and projects are a board's is in its own store,
which picks them out of the shared answer, so one board's never reach another. A read is joined only before it starts:
Cortex takes an answer to be as new as its question. Who asks after that gets a read of their own at once, never the wait
for a slow one.

Day to day it is Cortex that asks, each board by itself, how the sessions and threads of its tasks are doing
(`POST /fleet/links/status`). It does so after each read of the machine's log, so those that had nothing to say all end on
the same moment (`untilShared`), and the first board to ask waits a tenth of a second for the others (`createGathering`).
Asked about sessions alone, a runner leaves T3 Code be. A runner has no tasks, so it doesn't poll for pull requests.

A board that joins hangs its jobs on the timers, and one that leaves takes them off; the last stops the timer.

A runner also leaves out what only Cortex needs, such as the [model price list](token-usage.md#litellms-price-list).
`fleet/runner/idle.test.ts` runs one board and three through half an hour on a fake clock: what is read and started must be
the same for both and under a limit. A new poll or check of the computer belongs in `MachineReads`, and in that test.

**Takes new work.** A machine works for every board, a new one too. One setting on [the Cortex page](#the-cortex-page) says
what it takes from all of them (`PATCH /api/fleet/:id {takesWork}`, kept in `machines.takes_work`):

- **Yes** (`yes`), as a new machine has.
- **Only tasks I pick it for** (`picked`), for a laptop: [Any machine](#any-machine) and Any except these leave it out. Naming it
  picks it, on a task, an epic, a project or an automation, and so does listing it under [Only these](#several-machines)
  (`leftOut` in `pickAmong.ts`). The Runs on menu says under Any machine which ones it leaves out.
- **No** (`no`): it finishes what it holds and takes nothing new, and a task set to run there waits (the wait reason
  `not-taking-work`).

Which machine a project's tasks run on is the project's own Runs on.

**Limits.** The machine's limit is for all its boards together (`machines.sail_limits_json`; null follows Settings →
Agent controls, the same for every board). When the machine is full, boards take turns: while another board has work
waiting for it, a board takes no more than its share (`roomOnMachine` in `sail/limits.ts`). Waiting means a task that
board's Start planned would start now (`wouldStart`), so slots don't stay empty. The runner counts what its other stores
use (`fleet/runner/share.ts`), and the server what the other boards have taken of the machine (`boards/machineShare.ts`),
so Start planned and `machineAgentsFull` see all of it.

**Agents on the machine** keep one address. Which board a tool call at the unprefixed `/mcp` is for is Cortex's to say,
never the machine's guess (`chosenByCortex` in `fleet/runner/stores.ts`), as the machine may have no store of a board yet:
the runner asks (`chooseBoard`) with the tool, the `board` it names, the tasks it names, its `projectId`, its `repository`, its folder as the checkout's main folder
with its `origin` (`fleet/runner/namedFolder.ts`), so a git worktree anywhere counts as its repository, and the stores
that have that project or folder: the folder as it was named, so a worktree a store made is that board's though another
has the same checkout, and only when none has it, the main folder. A `board` (a name or id) wins over the rest, as on Cortex. The ask says that the machine's tools take it (`takesBoard`): the agent of a runner from before is asked for a task's id or a `projectId` in refusals instead. For a call that names no `board` and no task, Cortex (`chooseBoardForMachine` in `mcp/boardRouting.ts`) takes the one store whose
board runs. Otherwise it goes by [its own rules](mcp.md#several-boards): the tasks, the project, folder or repository, then the default
board for a read (or a tool that takes no project to name), and a refusal that names the boards for a change. It answers which store, which the runner makes if the
board has none there yet, and while there are several boards the line the result ends with (`Board: <name>`), or the refusal to
show. The runner keeps both for the request (`fleet/runner/agentBoards.ts`), and `mcp/runnerTools.ts` takes `board` off before
it passes the call on. Which boards there are is Cortex's to say too, as the stores here include those of boards that are gone:
the runner asks (`boards`) when an agent connects or lists the tools, waits up to 5 seconds, and goes by the last answer
while Cortex can't be reached. Only with several boards do its tools take `board` and its instructions name them. So a call finds its board also when the one the machine first joined is
gone, as after a [first run that brings old boards in](board-moves.md). A Cortex that doesn't say `choosesBoard`
isn't asked, and one from before `board` doesn't say in its answer that it went by it (`byBoard`): a call that names a `board`
is refused with either, never sent on without it, and so is a batch of tool calls by the latter, which may hold one. For any other call the runner then goes by its own stores alone, else the first (`routeAmongStores` in `fleet/runner/route.ts`),
where each store asks Cortex (`findTask`) which task a reference names. `/api/tasks/:ref` always goes that way. Cortex out of reach
answers `UNAVAILABLE`. Every argument that names a task counts (`TASK_ARGUMENTS` in
`http/toolCall.ts`, which Cortex's own board routing reads too): `task`, `tasks`, `epic`, `byTask`, `beforeTask`,
`afterTask` and the `blockedBy` lists. A number two boards share is refused with both ids, unless the call also names a project only one of them has, and a
folder two boards' projects share with both boards, never guessed: the agent passes `board`, or the project's `projectId`; so is a change by a number while a board couldn't be
opened, as it may be that board's, or while an archived board has the number too. An id needs only the board that has it. A batch of tool calls is refused too, as each may be for another board. The front door
runs the first store's guard before it looks, as that refusal names tasks. A run's own MCP address (`/b/<id>/mcp`) is its store's:
a call there that names another board is refused, and so is a batch of tool calls (`refusedAtBoard`). An address with two boards in it is no address, and paths are read decoded, as the stores' apps read them.

**Replacing** a machine on one board replaces it on every board (`SharedMachines.replace`): refused while the new install
holds tasks or has a run going for any board, and each other board then settles what the old install held for it as
the first did (`replacements.followed`). As it lets go of the new install's record, what names that one on the board, lists
and approvals too, first names the old one (`replacements.tookPlace`); an archived board does so when it is opened. The place answers to the server's id the new install joined with (`known_as`).

**A project that moves to another board** ([Moving a project](project-moves.md)) has its folder on each machine set up
for the other board's store by the server after the move (`carryFolders`), with the same check as choosing it in
the project's settings. A machine that can't be reached or refuses is listed in the move's result, and the folder is chosen
again there. The old board then asks each machine to forget the project ([projects on a machine](#projects-on-a-machine),
**Forgetting one**), so the folder is the new board's store's alone and a call that names only that folder goes there.

### A board that was also a runner

An older version's board could host a runner in its own process ([ADR 0017](../decisions/0017-board-hosts-a-runner.md),
retired by [0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)). What it kept stays in
`<board data dir>/runner`; bringing the old boards into Cortex ([board moves](board-moves.md)) reads only its instance id
there. Cortex still knows such a runner when one connects (`clonesProjects`, [above](#projects-on-a-machine)).

### Running a runner while developing

`pnpm sandbox` already runs this computer's runner inside the sandbox's Cortex, joined with a code as any runner is; its
port and data dir are `localRunner` in the `SANDBOX_READY` line. `pnpm sandbox --runner` adds a second runner, as a
remote machine would be: the runner role on its own free port, with its own data dir and user home under the sandbox's
temp folder, which the sandbox joins to the Cortex with a code (`connect <url> <code>`) once both answer. The
`SANDBOX_READY` line carries `runner: {url, port, home}`, and `pnpm sandbox stop` stops it with the rest
([sandbox skill](../../.claude/skills/sandbox/SKILL.md)). `--runner` can't be used with `--live` or `--stand-in`.

Add `--pollers --seed machine` to try work on it: the pollers (Sail's engine, the review watchdog, session status) are
otherwise off in a sandbox, and the seed gives Cortex a project with an agent automation and a script automation to
switch on. For an agent without a real one, set a stand-in script as the provider's CLI path in the runner's settings
(`PATCH <runner.url>/api/settings`). An agent on the runner is `POST <runner.url>/mcp`.

## Decisions

- **A task's code has one place, and a session on a task goes where the task runs**
  ([ADR 0020](../decisions/0020-code-location-and-session-location.md)). Sessions are classed by whether they write
  code (`sessionWritesCode`, `customHandoffWritesCode`); one that does on a task another machine holds is refused until
  the task is reassigned.
- **The pick only says where a task will run** ([ADR 0029](../decisions/0029-a-cloud-boards-pick-only-says-where.md));
  the task goes to its machine when it starts.
- **A list of machines is Any machine with fewer to choose from**
  ([ADR 0054](../decisions/0054-a-task-can-run-on-some-machines-or-on-any-but-some.md)), and it waits rather than go to a machine it leaves out.
- **A project's folder on a machine is the user's choice, never a clone the runner made by itself**
  ([ADR 0019](../decisions/0019-user-chosen-checkout-per-machine.md)), so the agents, T3 Code and the user work in the
  same checkout there. It replaced mapping projects by remote and cloning on demand.
- **A machine opens the connection, and Cortex's calls go one way over it**
  ([ADR 0027](../decisions/0027-runners-connect-outward.md)), so it works from a cloud server and through any router.
  The one thing a machine asks over it is its agents' calls ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)).
- **A machine joins with a short code** ([ADR 0031](../decisions/0031-a-machine-joins-with-a-short-code.md)), made by
  the owner and swapped once for a device credential; it is the only way in.
- **Machines keep no copy of a task** ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)).
  Cortex is the one writer, so there is nothing to replay, queue or reconcile, and a task moves between machines at
  once. The cost is that an agent on a machine can't change the board while Cortex is out of reach.
- **A lost machine's tasks wait for the user** ([ADR 0028](../decisions/0028-a-lost-machines-tasks-are-reassigned-by-hand.md)),
  who reassigns them; the old machine stops and pushes once it is back.
- **The same bundle in another role, not a second program.** Spawning agents, worktrees, session status and the
  usage readers already work in the server, so the runner gets them unchanged, and agents keep calling
  `127.0.0.1`. The cost is a runner carrying code it doesn't use, such as the board's routes.
- **A tarball with its own Node, not npm.** The desktop app's Electron can't run the server outside the app (its
  run-as-node fuse is off), and the server needs Node 24, which most servers don't have. A pinned runtime makes
  the machine need only `curl` and `tar`, at about 45 MB a platform.
- **One bundle for every platform.** The server is plain JavaScript with no native modules (`node:sqlite` is
  built in), so the tarballs differ only in the Node binary, and one Linux runner builds the macOS one too.
- **Pinned checksums.** The Node download is checked against SHA-256s in the script, not against a
  `SHASUMS256.txt` fetched alongside it, so a changed file on the mirror fails the build.
- **A user service, not a system one.** No root is needed to install, and the runner runs as the user whose
  `claude`, `gh` and git logins it needs. On Linux that needs linger; on macOS a LaunchAgent stops at logout,
  and a LaunchDaemon would need root and run outside the user's login keychain, so the stop is accepted and
  documented.
- **The launcher's own path in the service.** A service that names `<id>-server` through a stable symlink keeps
  working when the release behind the symlink changes, which updating a machine relies on.
- **The script is generated, not a file in the repo.** It needs the product's name, its env var prefix and the
  release URL, none of which may be hard-coded; `packaging/install-arch.sh` is a file and has a test holding its
  copies to `package.json` instead.
- **The instance id as identity, not a key pair.** Cortex needs to know which install answered, and an id answers
  that; the credential and the transport do the rest.
- **Route state in memory, not in the table.** It changes every few seconds and means nothing after a restart.
- **The runner exits to update; it doesn't restart its own service.** A failed exit code is what both service
  managers already restart on, so there is no `systemctl` or `launchctl` call to get wrong from inside the service
  being restarted.
- **The runner checks the download against the release's own checksums.** They come from the same place as the
  tarball, so this catches a broken download, not a compromised release; nothing Cortex could send would be
  from anywhere else.
- **No downgrades.** Migrations only go forward.
- **A job Cortex reads, not a request it holds open.** A run takes an hour and the connection may drop in between; a
  job that outlives the request, read in short polls, survives that.
- **Jobs in memory, outcomes in the run's record.** A runner's restart ends its agents anyway, so a stored job would
  only be a record of work that is gone. What a Cortex that restarted needs, how a run ended, the runner already keeps
  in the run it adopted, so a job gone from memory is answered from there.
- **A re-attached run ends by its automation's `afterRestart`, not by its `act`.** The action's code that would have
  judged the answer is gone with the process, and can't be entered again: the candidate isn't stored, and the guards
  at the top of `act` would refuse a run already going.
- **Cortex's settings are sent, not asked for.** A run needs them as it starts, on a machine whose own were never set.
- **A session link names its machine.** After the task is taken back the link is all that is left to say where the
  session's files are; the hold is gone by then.

## Alternatives considered

| Option                                                                 | Why not chosen                                                                                                                  |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Cloning each project on demand into the runner's data dir              | The user didn't choose the folder or know of it, and T3 Code there never saw it as their project (ADR 0019)                     |
| Adopting a runner's old `repos/*` clones as its checkouts              | Folders the user never picked; the user chose a clean start (ADR 0019)                                                          |
| Publish the server to npm                                              | Needs Node 24 and npm on the machine, and a global install per user                                                             |
| A single executable (Node SEA)                                         | Needs a build per platform on its own runner, and `migrations/` as embedded assets                                              |
| Run the server from the desktop app                                    | Electron's run-as-node fuse is off, and a headless server has no display for Electron                                           |
| A system-wide systemd unit                                             | Needs root, and runs as a user who has none of the agent logins                                                                 |
| Cortex reaching the machine (SSH, an address, a pairing code)          | Cortex in the cloud can't reach a computer at home; a connection the machine opens works everywhere (ADRs 0027, 0031)           |
| Machines keeping a working copy and a change log Cortex replays        | Two writers to reconcile, edits queued for an away machine, late updates to refuse; one writer has none of it (ADR 0042)        |
| Mutual TLS between Cortex and runner                                   | Certificates to issue, renew and trust on machines nobody administers; the transports in use already encrypt                    |
| The board sends the checksum with the update request                   | It would have to fetch the checksums for the runner's platform first, and it adds no trust: same source                         |
| Rolling back when the new release fails to start                       | Needs a launcher that outlives the server and a database snapshot, as T3 Code's has; the previous release stays on disk for now |
| Syncing every setting to the runner                                    | Most are about the user's own computer (terminal, CLI paths); only what work on a task reads is sent                            |
| Always running the release's tarball beside the desktop app            | A second updater, service and version to keep in step; it is the user's choice instead (ADR 0058)                               |
| Routing an agent by the MCP session it opened                          | The endpoint is stateless, and a T3 Code thread or a CLI session gives no hint of whose task it is beyond what it names         |

## Code map

| File                                                                                                 | What it does                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/run.ts`                                                                             | `runServer`: starts the server in the role it is given and stops it on a signal; `runService`, the same for the service                            |
| `apps/server/src/main.ts`                                                                            | Arguments: `--cortex`, `--runner`, `--service`, `--version`, `--help`, `service …`, `connect …`                                                    |
| `apps/server/src/logging.ts`                                                                         | The log stamp, the `[runner]` scope of a server in another's process, `scrub`                                                                      |
| `apps/server/src/config.ts`                                                                          | `role`, from `--runner` or `brandEnv("ROLE")`; a runner has no `webDist`; `bind`                                                                   |
| `apps/server/src/localRunner.ts`                                                                     | This computer's runner, inside the local Cortex's process                                                                                          |
| `apps/server/src/osService/cli.ts`                                                                   | `service install`, `uninstall`, `status`, `runner` and `cortex` `on` and `off`                                                                     |
| `apps/server/src/osService/keepConnected.ts` | `keep-connected`: the desktop app's switch between its own server and the service |
| `apps/server/src/osService/joinHere.ts`                                                              | `join-here`: what `install-runner.sh --join` leaves to the release it downloaded                                                                   |
| `apps/server/src/osService/supervisor.ts`, `switches.ts`                                             | The service's parts, and the file that switches them                                                                                               |
| `apps/server/src/osService/definitions.ts`                                                           | The systemd unit and launchd plist                                                                                                                 |
| `apps/server/src/osService/installedService.ts`                                                      | The installed service's file and the settings in it, for a shell that has none                                                                     |
| `apps/server/src/osService/commandLine.ts`                                                           | Links [the command line](cli.md#getting-it) at each start of the service                                                                           |
| `packages/contracts/src/fleet/machineService.ts`                                                     | The service's unit name, flag and switches, and `localCortexEnv`, which the desktop app reads too                                                  |
| `packages/contracts/src/fleet/runnerInstall.ts`                                                      | The release's file names and URL, the install command and script                                                                                   |
| `packages/contracts/src/fleet/fleetConnection.ts`                                                    | The connection a machine opens: its path, messages and what it may ask for                                                                         |
| `packages/contracts/src/fleet/fleetJoin.ts`, `apps/server/src/http/routes/fleetJoin.ts`              | Join codes and `/fleet/join`                                                                                                                       |
| `apps/server/src/services/machines/joinCodes.ts`                                                     | The codes, in memory                                                                                                                               |
| `apps/server/src/cli/connect.ts`                                                             | `connect <url> [code]`, `connect status`, `connect stop`                                                                                           |
| `apps/server/src/fleet/runner/join.ts`                                                | `joinBoard`: the machine's side of joining, for code to call                                                                                       |
| `apps/server/src/fleet/runner/outward.ts`, `connectionFile.ts`                        | The runner's end of the connection, and `connection.json`                                                                                          |
| `apps/server/src/cli/shareSessions.ts`, `fleet/runner/sessionSharing.ts`               | `share-sessions on\|off`: the machine's own Share session history switch, and `share-sessions.json`                                                |
| `apps/server/src/fleet/runner/cortexLink.ts`, `bridgeChannel.ts`                      | A runner asking its Cortex, and waking Cortex's read of its log                                                                                    |
| `apps/server/src/fleet/runner/carriedLinks.ts`                                        | The machine linking on Cortex what it started for a carried task, in case the answer that carried it was lost                                      |
| `apps/server/src/fleet/cortex/connections.ts`, `http/routes/fleetConnect.ts`          | Cortex's end: the machines connected now, and the path they connect at                                                                             |
| `apps/server/src/fleet/shared/socket.ts`                                              | Messages to bytes and back, and the pings                                                                                                          |
| `packages/contracts/src/fleet/fleet.ts`                                                           | The machine API's schemas and paths, `Machine`, `MachineRoute`, prefixes, `MACHINE_PROTOCOL_VERSION`                                               |
| `apps/server/src/http/routes/fleetApi.ts`                                                   | The runner's machine API and its capabilities                                                                                                      |
| `apps/server/src/http/guard.ts`                                                             | The runner's guard: the machine API only over the connection                                                                                       |
| `apps/server/src/http/peers.ts`                                                             | Loopback, tailnet, private or public; which connections a server listening beyond loopback takes                                                   |
| `apps/server/src/http/addresses.ts`                                                         | This machine's tailnet address, and the join address                                                                                               |
| `apps/server/src/fleet/cortex/fleetClient.ts`                                               | Cortex's client: id and protocol checks over the connection                                                                                        |
| `apps/server/src/services/machines/fleet.ts`                                                         | The machines as stored; prefixes                                                                                                                   |
| `apps/server/src/boards/boardMachines.ts`, `db/repos/serverMachines.ts`                          | The server's list of machines, which boards each works for, and its limits (ADR 0038)                                                              |
| `apps/server/src/fleet/runner/stores.ts`, `route.ts`, `share.ts`                                  | A store for each board on the runner, which store an agent's call is for, what the other stores use of the machine                                 |
| `apps/server/src/integrations/machineReads.ts`, `sharing.ts` | What a runner reads of its computer, once for all its stores; the shared timers, joined reads and turns under it (`fleet/runner/idle.test.ts` counts them) |
| `apps/server/src/fleet/cortex/index.ts`                                               | Admitting and placing a connecting machine, one link per machine, status and update requests, removing                                             |
| `apps/server/src/fleet/cortex/link.ts`, `tunnel.ts`                                   | The link's state, its waits and checks; opening the route                                                                                          |
| `apps/server/src/services/machines/replacements.ts`                                                  | A new install in the place of a lost machine                                                                                                       |
| `apps/server/src/fleet/runner/logins.ts`                                              | The runner's login and push checks                                                                                                                 |
| `packages/contracts/src/fleet/machineReadiness.ts`                                                | `configuredProviders`, the card's groups, `cliSessionAvailability`, `fixOffer`                                                                     |
| `packages/contracts/src/fleet/machineFixes.ts`                                                    | The fix table (`installFix`, `fixPlan`), fix ids, the `fix-command` and `fix-with-agent` specs, Cortex's API                                       |
| `apps/server/src/fleet/runner/fixOperations.ts`                                       | On a runner: running a fix's command, Claude Code's fix, their deny rules and prompt                                                               |
| `apps/server/src/fleet/cortex/fixes.ts`                                               | On Cortex: starting fixes, following them, checking they are offered                                                                               |
| `apps/server/src/fleet/runner/checkScript.ts`, `readiness.ts`                         | The one check script and its reading; the runner's check of tmux, the CLIs in use, the OS and sudo                                                 |
| `apps/server/src/fleet/cortex/providersInUse.ts`                                      | The providers in use, from the settings and Sail                                                                                                   |
| `apps/server/src/fleet/cortex/machineProviders.ts`                                    | On Cortex: reading, keeping and merging each machine's CLIs, models and plan limits; CLI paths per machine; the settings Ask                       |
| `apps/server/src/fleet/runner/settingsAskOperation.ts`                                | On a runner: the settings Ask as a task-less operation                                                                                             |
| `apps/server/src/fleet/runner/selfUpdate.ts`                                          | The runner updating itself                                                                                                                         |
| `apps/server/src/releaseInstall.ts`                                                   | Downloading, checking and switching to a release, for the runner's update and Cortex's                                                             |
| `apps/server/src/http/routes/fleet.ts`                                                      | `/api/fleet`                                                                                                                                       |
| `packages/contracts/src/fleet/carriedTask.ts`                                                     | `CarriedTask`: the task as a call to its machine carries it                                                                                        |
| `packages/contracts/src/fleet/workingCopies.ts`                                                   | The log entry formats, `readChangeLogEntry`, give-up, clean-up and code-state requests                                                             |
| `packages/contracts/src/taskNumbers.ts`                                                     | `taskLabel`, `parseTaskNumberRef`: a number with a machine's prefix                                                                                |
| `apps/server/src/services/machines/workingCopies.ts`                                                 | A runner's mapping of the board's projects, its change log, and the settings revision it took                                                      |
| `apps/server/src/services/machines/holds.ts`                                                         | Cortex's holds: placing and ending one, the machines still to tell, a replaced machine's tasks, applying log entries                               |
| `apps/server/src/fleet/cortex/sync.ts`                                                | Hand-over, release, pull-back, reassign, the log loop, answering asks, handing finished tasks back                                                 |
| `apps/server/src/fleet/shared/repositoryOf.ts`                                        | The project as a machine is sent it, and the carried task                                                                                          |
| `apps/server/src/fleet/runner/runnerRelease.ts`                                       | A runner giving a task up, cleaning up its worktrees, and reading its code state                                                                   |
| `apps/server/src/fleet/runner/leftovers.ts`                                           | On the old machine: committing and pushing what wasn't, and what it leaves alone                                                                   |
| `apps/server/src/integrations/git/codeState.ts`                                                 | What a task's code has that origin doesn't                                                                                                         |
| `apps/server/src/fleet/cortex/contact.ts`, `services/machines/disconnects.ts`                  | When a machine counts as disconnected, and what that does to its tasks                                                                             |
| `apps/server/src/integrations/agents/stopTask.ts`                                                  | Stopping what works on a task on this computer                                                                                                     |
| `apps/server/src/fleet/cortex/freshness.ts`                                           | Whether a machine's log has been read since a wake                                                                                                 |
| `apps/server/src/fleet/runner/checkouts.ts`, `projectFolders.ts`                      | On a runner: the board's projects' folders, checking a folder for a checkout, clone targets, suggestions                                           |
| `apps/server/src/fleet/cortex/projects.ts`                                            | On Cortex: each machine's Projects view, Set up and clones, browsing a machine's folders, a project's images                                       |
| `apps/server/src/fleet/cortex/folderProjects.ts`                                      | On Cortex: a folder added as a project, and keying folder projects by their repository                                                             |
| `apps/server/src/services/machines/projectFolders.ts`, `db/repos/projectFolders.ts`                  | On Cortex: the board's map of each project's folder on each machine                                                                                |
| `apps/server/src/fleet/runner/folderOperations.ts`                                    | On a runner: `fs.browse` and `project.icons`                                                                                                       |
| `apps/server/src/endProcess.ts` | How the server's process ends, also with a file call that never returns |
| `apps/server/src/fleet/runner/folderLooks.ts` | On a runner: where the configured folders are and whether they are there, with a time limit, and what was last seen of one that doesn't answer |
| `apps/server/src/fleet/runner/folderDrives.ts` | On a runner: which network drive a folder is on, told without asking that drive, so its folders share one place while it is silent |
| `apps/server/src/fleet/runner/folderReads.ts` | On a runner: reading folders that may never answer, one at a time and with a time limit; the ones macOS asks about |
| `packages/contracts/src/fleet/machineProjects.ts`                                                 | Checkouts on a machine: states, `/fleet/projects`, `project.clone`, Cortex's API                                                                   |
| `packages/contracts/src/projectChecks.ts`                                                   | A project's checklist: its checks and their rules, `project.checks`, `evaluateCheck`, the view                                                     |
| `apps/server/src/integrations/projectChecklist.ts`                                          | Cortex's side of a checklist proposal: the machine, the prompt, reading the rows                                                                   |
| `apps/server/src/fleet/runner/checklistOperation.ts`                                  | `project.checklist` on the machine: the agent reading the checkout, the verify file                                                                |
| `packages/contracts/src/repoVerify.ts`                                                      | The repository's verify step: `RepoVerifyStep`, reading and writing the file                                                                       |
| `packages/contracts/src/reviews/baseMergeCheck.ts`                                                  | `pr.base-merge-check`: how a PR's head moved, and its merged head's checks, for Review PRs                                                           |
| `apps/server/src/fleet/runner/baseMergeOperation.ts`                                  | `pr.base-merge-check` on the machine: a worktree of the merged head, the checks, the verify step                                                     |
| `apps/server/src/fleet/cortex/projectChecks.ts`                                       | On Cortex: running each project's checks on its machines, the schedule, judging, `stale`                                                           |
| `apps/server/src/integrations/git/stackFingerprint.ts`                                          | What a checklist was made from: lockfiles, version files, CI workflows                                                                             |
| `apps/web/src/components/settings/projects/ProjectChecklistSection.tsx`, `projectChecklist.logic.ts` | Project settings' checklist editor, and what of a project's checks needs the user                                                       |
| `apps/web/src/components/settings/projects/ProjectMachineFolderRow.tsx` | A project's folder on each machine, with the Set up dialog (`SetUpCheckoutDialog.tsx`) and its T3 Code line (`CheckoutT3Line.tsx`) |
| `apps/web/src/components/handoff/machineT3.logic.ts`, `useHeldT3Entry.ts`                   | The hand-off's T3 Code entry for a task on a machine: on, or off with why                                                                          |
| `apps/server/src/mcp/runnerTools.ts`                                                        | The tools on a runner: every call passed on to Cortex, what is refused, `PASS_THROUGH_INSTRUCTIONS`                                                |
| `packages/contracts/src/fleet/machineJobs.ts`, `machineProjectJobs.ts`, `machineOperations.ts`    | Jobs, task-less operations, the settings and transcript requests                                                                                   |
| `apps/server/src/fleet/cortex/remoteWork.ts`                                          | Cortex's side: sending runs, commands, scripts and operations, reading a run's job again, settings, launch images, code state, transcripts         |
| `apps/server/src/fleet/runner/runnerWork.ts`                                          | The runner's side: what each job kind does, answering a job gone from memory from its record; `createMachineRunner` and `createT3Blocker`          |
| `apps/server/src/fleet/cortex/silence.ts`                                             | Awake-time silence, and the catch-up before a job is judged                                                                                        |
| `apps/server/src/fleet/cortex/reattach.ts`                                            | After a restart or an outage: reading a run's job again on its machine and ending the run by how it ended                                          |
| `apps/server/src/fleet/runner/runnerInteractive.ts`, `detachedSessions.ts`            | The runner's side of interactive work: `POST /fleet/t3`, connecting its T3 Code, CLI sessions in detached tmux, the terminals waiting to be linked |
| `apps/server/src/integrations/remoteTerminal.ts`                                            | A session on a machine: its tmux session, its MCP endpoint, quoting for the login shell                                                            |
| `apps/server/src/fleet/cortex/remoteT3.ts`                                            | Cortex's T3 Code with a task's threads sent to its machine (`withMachineThreads`)                                                                  |
| `apps/server/src/fleet/runner/t3Projects.ts`                                          | A runner's checkout as a project in its T3 Code: matching it, adding it, a launch's fallback                                                       |
| `apps/server/src/fleet/runner/jobs.ts`                                                | A runner's jobs in memory, their timeout and cancel, and the errors that travel                                                                    |
| `apps/server/src/fleet/runner/operations.ts`                                          | The operations a task-less job may name, and the `exec` they run programs with                                                                     |
| `apps/server/src/fleet/runner/reviewOperation.ts`                                     | The board reviewer's run for a task's round, on its machine                                                                                        |
| `packages/contracts/src/fleet/machineSail.ts`                                                     | What Cortex sends a machine of its Sail, limits, the settings page's view of each machine                                                          |
| `apps/server/src/sail/placement.ts`                                                         | Which runs Cortex starts, where it sends each that needs a machine, and that a runner's engine (never started) acts on nothing                    |
| `apps/server/src/fleet/cortex/sailSync.ts`                                            | Cortex sending its Sail settings to each machine, and what each has taken                                                                          |
| `apps/server/src/services/machines/runnerSail.ts`                                                    | A runner taking Cortex's Sail settings                                                                                                             |
| `apps/server/src/http/routes/tasks.ts`                                                      | `POST` and `DELETE /api/tasks/:id/hold`, `POST …/pull-back`, `POST …/reassign`, `PUT …/run-on`                                                     |
| `packages/contracts/src/fleet/runOn.ts`                                                           | `RUN_HERE`, `ANY_MACHINE`, the lists (`machineListOf`, `machineListText`), `resolveRunOn`, `runOnLocked`, `goesAtPick`, `handsOverAtLaunch`, `needsMachine`                                        |
| `packages/contracts/src/fleet/machineWait.ts`                                                     | Why a machine can't take a project's task now                                                                                                      |
| `apps/server/src/services/machines/runOn.ts`                                                         | `taskRunsOn`: where a task runs, read on the server                                                                                                |
| `apps/server/src/fleet/cortex/agentsAtWork.ts` | A board's part of the agents at work on each machine |
| `apps/server/src/fleet/cortex/startOn.ts`                                             | Handing a task to its machine when Start planned starts it                                                                                         |
| `apps/server/src/fleet/cortex/launchOn.ts`                                            | Handing a task to its machine when a session starts on it, and a session on another machine (ADR 0020)                                             |
| `apps/server/src/fleet/cortex/workWait.ts`                                            | Where each run of work without a task goes                                                                                                         |
| `packages/contracts/src/fleet/machinePick.ts`                                                     | Any machine: the pick's rule and reason, the readings, always on (ADR 0039)                                                                        |
| `apps/server/src/fleet/cortex/picking.ts`                                             | The board's machines as candidates for a pick, and the pick for a task                                                                             |
| `apps/server/src/fleet/cortex/pickAmong.ts` | Which machines any pick may choose from: the list, and Takes new work |
| `apps/server/src/services/machines/machinePicks.ts`, `db/repos/machinePicks.ts`                      | The picks made, and one that no longer stands                                                                                                      |
| `apps/server/src/fleet/runner/load.ts`                                                            | A runner's processor and memory reading, sent with its heartbeat                                                                                   |
| `apps/server/src/db/repos/machineUptime.ts`                                                 | How long each machine was online each day, for always on                                                                                           |
| `apps/web/src/components/task/RunOn.tsx`, `runOn.logic.ts`                                  | The panel's chip, the hand-off window's control, the card's number, the offline note, the waiting marks                                         |
| `apps/web/src/components/task/SeveralMachinesDialog.tsx` | The chooser of several machines, for every Runs on menu |
| `apps/web/src/components/settings/projects/ProjectRunOnRow.tsx`                                      | Project settings › Runs on                                                                                                                         |
| `apps/web/src/components/settings/cortex/` | [The Cortex page](#the-cortex-page): the map (`CortexMap.tsx`, `mapLayout.logic.ts`, `useMapCamera.ts`, `useMapSky.ts`) and the large one (`LargeMapWindow.tsx`, `largeMap.logic.ts`), the list, search and filters, Cortex's settings and a machine's, and what each machine says (`machines.logic.ts`) |
| `apps/web/src/components/settings/fleet/` | The join-code window, replacing and removing a machine, the Set up dialog, this computer's line, and their logic |
| `apps/web/src/state/fleet.ts`, `joinCodes.ts`                                               | The machines query and its mutations, connecting a machine's T3 Code, the machine to bring into view; the join code                                |
| `apps/web/src/components/sessions/t3Offer.logic.ts`, `useT3OfferToast.ts`                   | A session error's offer: a T3 Code thread on the machine, or connecting its T3 Code                                                                |
| `apps/server/src/test/boardAndRunner.ts`, `machineSocket.ts`                                | Cortex and a runner for tests, over an in-memory socket                                                                                            |
| `apps/server/scripts/bundle.ts`                                                             | The bundle, then the tarballs with `--tarballs`                                                                                                    |
| `apps/server/scripts/tarball.ts`                                                            | The pinned Node, the launcher, the tarballs and their checksums                                                                                    |
| `apps/server/scripts/sandbox.ts`                                                            | `--runner`                                                                                                                                         |
| `apps/server/src/http/toolCall.ts`                                                          | What a tool call names, for the store or board it goes to                                                                                          |
| `.github/workflows/release.yml`                                                             | The `server` job                                                                                                                                   |
