# Fleet

Board tasks: #179, #180, #181, #12, #182, #183, #184, #185, #188, in epic #178 (run tasks on another machine); #343 and #E3 in epic #357.

The machines a board connects to are its **Fleet**; a single one is called a machine. A task can be set to run on one
of them, a server or a second computer. That machine
runs the same server as the board, started in the **runner** role: it serves no board or web app, holds the
tasks sent to it, and runs their agents. This page covers what exists so far: the runner role, the release and the
script that put the server on a machine with nothing installed, the background service that keeps it running, how
a board and a runner come to trust each other (identity, pairing, tokens and the machine API), how a board
connects a machine (installing over SSH, routes, status, logins, updates and the Settings page that drives them),
and [held tasks](#held-tasks): handing a task to a machine, the change log the machine keeps and the board
replays, the board's own edits to a held task, the numbers a machine gives the tasks it makes, and
[work on the machine](#work-on-the-machine): the headless runs, review rounds and scripts of a held task, and how
the board shows the sessions and tokens of work it can't see, [interactive work](#interactive-work): T3 Code
threads in the machine's own T3 Code and CLI sessions opened over ssh in tmux there, and [Sail on the
machine](#sail-on-the-machine): the machine's own engine running the board's automations over the tasks it
holds, so a chain of tasks goes on while the board is off, [a machine that connects by
itself](#a-machine-that-connects-by-itself), to a board it can reach and that can't reach it, and [a board that is also a
runner](#a-board-that-is-also-a-runner): one install, a laptop say, with its own board that another board can run
tasks on.

What a user does is in the [guide](../guide/fleet.md).

## How it works

### The runner role

`<id>-server --runner` (or `brandEnv("ROLE")=runner`) starts the server in the runner role. `loadConfig` sets
`Config.role`, and a runner has no `webDist`, so nothing but the API, `/events` and `/mcp` is served: `/` is a 404.
Everything else is the same server: the same database and migrations, and by default the same `127.0.0.1` binding
([listening beyond loopback](#listening-beyond-loopback) is a runner's option). A
runner has its own defaults, so it can run on a machine that also has the desktop app without sharing its database
or locking it out of its port:

| Setting                       | Board     | Runner           |
| ----------------------------- | --------- | ---------------- |
| Data dir, `brandEnv("HOME")`  | `~/.<id>` | `~/.<id>-runner` |
| Port, `brandEnv("PORT")`      | 4317      | 4318             |

Either variable still overrides the default.

`GET /api/health` reports the role:

```json
{ "ok": true, "id": "<id>", "version": "1.4.2", "role": "runner" }
```

`Health.role` (`packages/contracts/src/schemas.ts`) defaults to `board` when missing, which is what servers from
before runners were. Clients that look for a board check it:

- the desktop shell attaches to a server on its port only when it is a board; a runner there counts as another app
  (`isOwnHealth`, [desktop](desktop.md#attach-or-spawn));
- the sandbox waits for each of its servers by role.

### The release

The release has a tarball per platform, `<id>-server-<version>-<platform>.tar.gz` for `linux-x64`, `linux-arm64`
and `darwin-arm64`, with `SHA256SUMS-server.txt`. Each carries its own Node runtime, so the machine needs only
`curl` and `tar`:

```text
<id>-server-<version>-<platform>/
  bin/<id>-server      launcher (POSIX sh)
  lib/node             Node, pinned in apps/server/scripts/tarball.ts
  lib/server.mjs       the bundled server, the same file the desktop app runs
  lib/migrations/
  lib/web/             the built web app, for the service's local server
  lib/NODE-LICENSE
  VERSION
```

Installing by hand:

```sh
curl -LO https://github.com/<owner>/<repo>/releases/download/v1.4.2/<id>-server-1.4.2-linux-x64.tar.gz
tar -xzf <id>-server-1.4.2-linux-x64.tar.gz
<id>-server-1.4.2-linux-x64/bin/<id>-server --runner
```

The launcher follows symlinks to itself to find `lib/`, so it can be linked from `~/.local/bin`. It runs
`lib/node lib/server.mjs` with the arguments it was given, sets `NODE_NO_WARNINGS=1` unless set (node:sqlite warns
on every start), and passes the path it was started by as `brandEnv("LAUNCHER")`, which `service install` writes
into the service.

`<id>-server --version` prints the version and `--help` the commands. Other arguments are refused.

`pnpm server:package [platform...]` builds the tarballs into `apps/server/release/`, with `install-runner.sh` for
that version beside them: it builds the web app, bundles the server
(`apps/server/scripts/bundle.ts`), downloads Node from nodejs.org into `node_modules/.cache/node-runtime`, checks it
against the pinned SHA-256, and packs. The release workflow's `server` job runs it
([releases](releases.md#the-workflow)). To bump Node, change `NODE_VERSION` and the three checksums from that
release's `SHASUMS256.txt`.

### Installing a runner

`install-runner.sh` puts a runner on a machine and prints a pairing code. Each release carries its own, written by
`runnerInstallScript(version)` (`packages/contracts/src/runnerInstall.ts`), so the names in it come from the brand
and the version from the release. Run by hand:

```sh
curl -fsSL https://github.com/<owner>/<repo>/releases/download/v1.4.2/install-runner.sh | sh
curl -fsSL …/install-runner.sh | sh -s -- --tailscale   # also reachable at the machine's Tailscale address
```

What it does, on Linux x64 or arm64 and macOS arm64, needing `curl` and `tar`:

1. Takes the `PATH` of the user's login shell (`$SHELL -lic`). A command run over SSH gets a bare one, and the
   service keeps the `PATH` it is installed with, which is where `claude`, `codex`, `copilot`, `agy` and `gh` are found.
2. Downloads the tarball for the machine's platform and `SHA256SUMS-server.txt` from the release, and stops unless
   the tarball's SHA-256 is the one listed. A release already unpacked is not downloaded again.
3. Unpacks it and links it:

   ```text
   ~/.local/share/<id>-server/
     releases/<id>-server-<version>-<platform>/
     current -> releases/<id>-server-<version>-<platform>
   ~/.local/bin/<id>-server -> ~/.local/share/<id>-server/current/bin/<id>-server
   ```

   The service runs `~/.local/bin/<id>-server`, so an update only repoints `current`.

4. Runs `<id>-server service install`, with `brandEnv("BIND")=private` for `--tailscale` and `brandEnv("PORT")` for
   `--port`.
5. Runs `<id>-server pair` and says what to type into the board.

Other options: `--version <v>`, `--base-url <url>` (the release files somewhere else, `file://` included) and
`--porcelain`, which the board's SSH install uses (reading stdout and stderr apart, so a warning the remote prints
can't land inside one of these lines or carry the code into the install's log): the script then prints `@@step <name>` as it starts each step and
ends with `@@pair ` and the JSON of `<id>-server pair --json` (the code, the runner's port, instance id and name, and
its Tailscale address when `--tailscale` found one). Nothing in the script reads stdin, so it can be piped into `sh`.
Running it again installs over what is there, which is also how a runner is updated by hand.

### The service

A runner has to outlive the SSH session or terminal that started it, and the board that talks to it.
`<id>-server service install` makes it a background service of the user's, with no root needed.

**One process, several servers** ([ADR 0027](../decisions/0027-runners-connect-outward.md)). The service runs
`<id>-server --service` (`runService`, `service/supervisor.ts`), which holds a `startServer` for each part, with a data
dir each:

| Part           | What it is                                         | Data dir, port, listening                                        | Unless switched |
| -------------- | -------------------------------------------------- | ---------------------------------------------------------------- | --------------- |
| `runner`       | The runner, for the board this machine works for   | `brandEnv("HOME")`, `brandEnv("PORT")`, `brandEnv("BIND")`       | on              |
| `server`       | The local server: a board for this machine's user  | `brandEnv("BOARD_HOME")`, `brandEnv("BOARD_PORT")`, `brandEnv("BOARD_BIND")`; by default `~/.<id>` and 4317 on loopback, as the desktop app's | off |
| `cortex`       | This computer's Cortex, with the runner inside it  | `brandEnv("CORTEX_HOME")`, `brandEnv("CORTEX_PORT")`, `brandEnv("CORTEX_BIND")`; by default `~/.<id>-cortex` and 4319 on loopback | off |

- **Switching.** `<id>-server service runner|server|cortex on|off` writes `service.json` in the runner's data dir
  (`service/switches.ts`), which the service looks at every 2 seconds, so nothing restarts and the other part carries
  on. One switched off stops once its runs have ended; `--now` ends them.
- **A part that can't start** is tried again every 15 seconds and leaves the other alone. One never starts on a data dir
  another server answers on (its `server.json`): while the desktop app runs its own server, the service's waits, and
  takes over when the app quits. From then on the app uses the service's ([desktop](desktop.md#attach-or-spawn)).
- **Never an older server on newer data.** The app updates by itself and the service by its runner, so the app can leave
  the data migrated further than the service knows. The local server then doesn't start until the service is updated,
  and its log says so (`unknownMigrations`).
- **The local server hosts no runner** while the service's is switched on, started or not. One it hosted before finishes
  its runs first, then makes way. The service's takes that place: the board's Settings show it, agents' calls about its
  tasks go to it ([one address for agents](#a-board-that-is-also-a-runner)), and the switch there is off limits. It keeps what a normal runner has: folders the user chose, its own T3 Code token, its own updates. A call that
  names only a folder goes to the runner when the folder is in its data dir (its runs' worktrees), else to the local
  server, as both may have the project's checkout.
- **The runner won't work for the local server beside it** (`RunnerHost.localBoard`): the tasks are on this machine
  already, and each would have one number on both.
- **Updates** restart the process, so one waits for the local server's runs as well as the runner's.
- **This computer's Cortex** (`cortex`, [ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)) runs with
  `local` sign-in and this computer's runner inside it, on the runner's own data dir and port (`localCortexEnv` in
  contracts, `serviceConfigs().cortex`). So while it is switched on the `runner` part doesn't run on its own
  (`standaloneRunner`): its switch is kept but moot, and `status` says the runner is inside the local Cortex. Cortex
  waits for the runs of a runner the service still runs, as the runner waits for a local server's. Nothing updates
  it by itself yet: the runner inside it is marked as inside Cortex, which updates with its app, so a reinstall (or
  the package manager) is how it moves on. `service install --cortex` switches it on before installing, which is
  what `<id>-server setup` does for [this computer](../guide/install.md#without-the-desktop-app).

A service installed before this runs `--runner`, the runner alone, and keeps working. Installing again moves it over;
`service server on` says so.

| OS    | What it installs                                                    | Keeps running                                             |
| ----- | ------------------------------------------------------------------- | --------------------------------------------------------- |
| Linux | a systemd user unit, `~/.config/systemd/user/<id>-runner.service`   | after logout and across reboots, with linger on           |
| macOS | a launchd agent, `~/Library/LaunchAgents/<id>.runner.plist`         | while the user is logged in at the Mac's desktop; it stops at logout |

Both run the launcher with `--service` and restart it after a crash but not after a clean stop. The service gets
`PATH` from the shell that installed it, so the runner finds `git`, `gh` and the agent CLIs, plus the variables in the
table above when set. A token is never written into the service file. `status`
and a reinstall find the runner through the same variables in the shell they run in, so run them with the values
used at install (or none, for the defaults).

`install`, on Linux: writes the unit, `systemctl --user daemon-reload`, `enable`, `restart` (so a reinstall
runs the new command), then turns on linger with `loginctl enable-linger <user>` if it is off. Without linger
systemd stops a user's services when their last session ends; when the user may not turn it on, install says so
and prints the `sudo` command. On macOS it boots out any loaded agent and bootstraps the new one into
`gui/<uid>`. Either way it then waits up to 20 seconds for each part that is switched on to answer on its data dir's
`server.json` and prints its URL, or says where the log is: `journalctl --user -u <id>-runner.service` on Linux,
`<data dir>/logs/runner.log` on macOS.

Install refuses, changing nothing, when a runner started by hand already answers on the data dir (the service
would fail to start behind it, while the wait found the other one), and on a Mac where the user has no desktop
session: an SSH login alone has no `gui/<uid>` domain to load a LaunchAgent into, so log in at the Mac, or turn
on automatic login, first. If `systemctl` or `launchctl` fails, install undoes what it did: a first install
disables the unit and removes the file, a reinstall puts the previous file back and starts that service again.
`install --dry-run` prints the file and the commands without running them.

`uninstall` stops the service and removes the file; the data dirs stay, and so does linger, which other
services may rely on. `status` prints the file, systemd's or launchd's state, linger, and for each part whether it is
switched on and answers; it exits 0 only when the service is installed and what is switched on answers.

Windows has no service; `service` says to run `<id>-server --cortex` (this computer's Cortex) or
`<id>-server --runner` by hand.

### Logs

A running server, board or runner, starts each line it writes with the time in ISO UTC
(`2026-11-29T08:15:30.123Z [git] …`), then a tag naming the part that wrote it (`[fleet]`, `[sail]`, `[git]`).
Where each one goes:

| Server                                   | Its log                                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| The desktop app's board                  | `server.log` in the app's logs folder (`~/.config/<Name>/logs` on Linux), appended per boot |
| A runner the desktop board hosts         | the same `server.log`, its lines marked `[runner]` after the time                         |
| The service, Linux                       | `journalctl --user -u <id>-runner.service` (journald adds its own time too), its lines marked `[runner]` and `[server]` after the time |
| The service, macOS                       | `<runner's data dir>/logs/runner.log`, marked the same way                                |
| Started by hand (`<id>-server`, `--runner`) | the terminal                                                                           |

`installLogStamp` (`apps/server/src/logging.ts`) wraps the console when `runServer` starts a server, and only then:
`--version` (which self-update compares exactly), `pair --json` (which the SSH install parses) and the other one-shot
commands print as they did. A hosted runner's server is started inside `withLogPrefix("[runner]", …)`, an
`AsyncLocalStorage` scope that its timers, pollers and requests inherit. A call the board routes into the runner's
store runs in the board's scope, so it isn't marked.

Secrets are kept out of the log as far as patterns can. Every string or error a stamped line carries goes through `scrub`, as does `logInfo(log, tag, msg)`
(`integrations/util.ts`), which modules use for their info lines: credentials in a URL (`https://***@host`), a token
in a link (`#token=***`, a T3 pairing link), bearer tokens, JWTs and GitHub or API keys are masked. An object passed to the console is printed as it is, so log
strings, not request or config objects. Prompt text is never
passed to a log. `info` is optional on a module's `Logger`, so a fake that only warns still fits.

The PR poller's `[git] polled N of M PRs in R reads` is at debug, and written only when the number of PRs it polls
(M) changes: an idle
runner polling the same PR every 20 seconds used to fill its journal with it.

#### What each side records

Each step of machine work is one `info` line, on both sides, so a run on a machine can be followed from the two logs
alone. A line is written when something changes (a route goes up or down, a job starts or ends, a login changes),
never for a repeat of the same state: the board's 8-second long polls and a route failing again for the same reason
write nothing. Tasks are named by `taskLabel`, jobs and runs by their kind, id and task, never by their prompt; a
span is `elapsed()` (`8s`, `12m 5s`, `4h 3m`).

| Side   | Tag            | Lines                                                                                                                                                                                                                                                                                                       |
| ------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Board  | `[fleet]`   | A hand-over and its log head, or why it failed; a take-back (by force: whether the machine was told), one not given back after its reads, a pull-back (`sync.ts`)                                                                                                                                           |
| Board  | `[fleet]`   | A machine's log that can't be read, once, and read again with how long it was down and how many rounds failed (`sync.ts` loop); a catch-up before a job is judged: entries from → to, count, time, failed tries (`silence.ts`)                                                                             |
| Board  | `[fleet]`   | A job started and how it ended, with its time; its first failed try with the grace left, reached again, given up after the grace; a run read again after a restart and its verdict (`remoteWork.ts`)                                                                                                       |
| Board  | `[fleet]`   | Each route opened (or answering but unpaired or needing an update), failed with why (on a new reason), dropped with why (an ssh tunnel that exited says what ssh said and its exit code), set aside for a better one (`link.ts`); the version a machine runs when it changes, and each update asked (`index.ts`) |
| Board  | `[fleet]`   | The board's settings, Sail's settings (revision, paused, pinned projects) and each image, when they are sent; a machine that says it lost Sail's settings                                                                                                                                        |
| Both   | `[sail]`  | Each Sail run started, and how it ended: status, time, session id, cost, error (`engine.ts`). A runner's own runs are its lines; on a hosted runner they carry `[runner]`                                                                                                                              |
| Runner | `[fleet]`   | A hand-over received: a project new here (its folder, and on a hosted runner how long its clone took), the task now held and its folder; a take-back given (`http/routes/fleetApi.ts`)                                                                                                                                       |
| Runner | `[fleet]`   | Each paired board's first poll since the runner started, and its first after a gap of over two minutes (`<board> is back after 4h 3m`), never the polls between                                                                                                                                           |
| Runner | `[fleet]`   | A job for the board started, done, failed with why or cancelled, with its time (`runnerWork.ts`); the board's settings and Sail's taken, and projects cloned for a pinned automation                                                                                                                  |
| Both   | `[fleet]`      | A connection the machine opened: up, refused with why, down (`connections.ts`, `outward.ts`); on the runner each reason once, not every try |
| Service | `[service]`   | Each part of the [service](#the-service) started, switched off, waiting for its runs, or why it can't start, once (`supervisor.ts`) |
| Runner | `[update]`     | A self-update waiting for runs, starting, downloading (or the release already there), checked and unpacked, made current (`selfUpdate.ts`), beside the warnings when it fails or restarts                                                                                                                  |
| Runner | `[t3]`         | The board connecting the runner's T3 Code: the state it ends in, or why it failed (`runnerInteractive.ts`)                                                                                                                                                                                                 |
| Runner | `[logins]`     | The logins whose state changed since the last check, in one line (`gh ok → logged-out`), and a project's push check when its state changes (`logins.ts`)                                                                                                                                                  |

### Identity

A machine is its `instanceId`: the random id in `<data dir>/instance-id` that every data dir gets on first start
(`apps/server/src/instance.ts`, also what the [backup repo](backup.md) tells machines apart by). It never changes
and nothing else identifies a runner: not its address, which moves, and not its name, which the user picks.

### The machine API

What a board says to a runner is under `/fleet/`, apart from the board's own API. The descriptor, pairing and the
update request stay under `/machine/`, where they were before the feature was called Fleet: they are what a board and
a runner with different protocol versions still say to each other, so that the older one can be updated
([ADR 0024](../decisions/0024-sail-fleet-logbook.md)). Schemas and paths are in `packages/contracts/src/fleet.ts`.

| Route                      | Token | What it does                                                                |
| -------------------------- | ----- | --------------------------------------------------------------------------- |
| `GET /fleet/connect`     | device | On a board: the connection a machine opens ([below](#a-machine-that-connects-by-itself)); a plain GET says who the board is |
| `GET /machine/descriptor`  | no    | Who this server is. Served by a board too, to its own machine only          |
| `POST /machine/pair`       | no    | Trades a pairing code for a token                                           |
| `GET /fleet/session`     | yes   | What the token is good for: the paired board, since when, and the descriptor |
| `DELETE /fleet/session`  | yes   | The board unpairing itself: its token stops working                         |
| `GET /fleet/status`      | yes   | Version, platform, runs in flight, logins, what a CLI session there would find, and where an update is ([below](#status-and-logins)) |
| `POST /machine/update`     | yes   | The board asking the runner to update to a version ([below](#updates))      |
| `POST /fleet/tasks`      | yes   | The board handing a task over ([held tasks](#held-tasks))                   |
| `DELETE /fleet/tasks/:id` | yes  | The board taking a task back                                                |
| `POST /fleet/tasks/:id/stop` | yes | Ends what works on a held task there; the task stays ([below](#stopping-a-running-task)) |
| `POST /fleet/tasks/:id/give-up` | yes | The task is leaving the machine without a release: stop, push what is left, say what was done ([below](#the-old-machine-gives-up)); `DELETE` when it stays after all |
| `GET /fleet/changes`     | yes   | The board's poll: the log entries it hasn't applied, and what the runner asks of it |
| `POST /fleet/edits`      | yes   | An edit made on the board to a task the runner holds                        |
| `POST /fleet/replies`    | yes   | The board's answer to something the runner asked                            |
| `POST /fleet/jobs`       | yes   | The board starting work on a held task: a run, a command, a script ([below](#work-on-the-machine)); or an operation with no task ([below](#jobs-without-a-task)) |
| `GET /fleet/jobs/:id`    | yes   | The board reading a job until it ends; `DELETE` once it has the outcome, which also cancels a task-less job still going |
| `PUT /fleet/settings`    | yes   | The board's settings the machine works by, and the providers in use there ([ready for](#ready-for)) |
| `POST /fleet/transcript` | yes   | A page of the transcript of a session that ran on the machine               |
| `PUT /fleet/attachments/:id` | yes | One of a held task's pasted images; `GET ?taskId=` one attached there, copied back ([images](#images)) |
| `POST /fleet/t3`         | yes   | The board acting in the machine's T3 Code for a held task ([below](#t3-code-on-the-machine)) |
| `POST /fleet/t3/connect` | yes   | The board connecting the machine's own T3 Code with a pairing link or token ([below](#connecting-it-from-the-board)) |
| `POST /fleet/sessions`   | yes   | The folder and link of a CLI session the board opens there over ssh ([below](#terminals-on-the-machine)) |
| `PUT /fleet/sail`   | yes   | The board's Sail, for the machine's own engine ([below](#sail-on-the-machine)) |
| `PUT /fleet/references`  | yes   | The tasks held ones point at, as the board has them now, and each held one's epic |
| `GET /fleet/projects`    | yes   | Each project's folder there, and clones of a repository to suggest ([below](#projects-on-a-machine)) |
| `PUT /fleet/projects/:id` | yes  | Check a folder for a project's checkout there, and record it unless a dry run |
| `DELETE /fleet/projects/:id` | yes | Forget a project the board no longer has (moved to another board, or deleted) ([below](#projects-on-a-machine)) |
| `GET /fleet/projects/:id/t3` | yes | Whether its T3 Code has the project's checkout ([below](#its-project-in-t3-code)) |
| `POST /fleet/projects/:id/t3` | yes | Add the checkout to its T3 Code, unless it has a project for it already |

```json
{
  "id": "<id>",
  "instanceId": "bf549746-2379-4a1c-98c5-6cb10f70aafb",
  "name": "devbox",
  "version": "1.4.2",
  "protocolVersion": 2,
  "role": "runner",
  "capabilities": ["pairing", "status", "update", "tasks", "runs", "sail"],
  "paired": false,
  "updatesWithApp": false
}
```

`name` is the machine name from Settings (the hostname unless changed). `protocolVersion` is
`MACHINE_PROTOCOL_VERSION`: a board and a runner exchange anything beyond the descriptor and pairing only when
`machineProtocolCompatible` says so, whatever their app versions. Raise it when a change would make an older peer
misread a newer one. `capabilities` lists what the runner can do; a board drops the ones it doesn't know.
`updatesWithApp` is true for a runner a board hosts ([below](#a-board-that-is-also-a-runner)), and for the runner inside a
Cortex on its own computer ([Cortex](cortex.md#this-computers-runner)), which no board updates; a runner from before it
leaves it out, which reads as false. Only a board's own runner also clones its projects and shares that board's T3
Code: it is the one that leaves out `checkouts`. The board says so as `clonesProjects` (`integrations/fleet/index.ts`),
which is what the project folders, checks, picking and the T3 Code line go by, never `updatesWithApp` alone.

The guard treats `/fleet/*` and `/machine/*` on a runner by its own rules ([architecture](../architecture.md#the-guard),
[ADR 0015](../decisions/0015-machine-api-auth.md)): no `Origin` at all, a `Host` that is an address, a local name
or a `*.ts.net` name, and a paired token on every route but the first two, which the guard checks before the route
runs. A route reads who called with `machinePairingOf(c)`. The token goes in `Authorization: Bearer` only, and opens
nothing outside those two. A call that arrives over a connection the runner opened has no token: the connection stands
in for it ([below](#a-machine-that-connects-by-itself)).

### Pairing

Pairing starts on the runner, with a login there:

```text
$ <id>-server pair
Pairing code for devbox: N5PA-RV5M-TS7J
It works once, within 10 minutes, and replaces any earlier code.
```

The command writes the code's hash into the runner's database (`fleet_pairing_codes`), whether or not the runner
is running; there is no request that makes a code. The code is 12 symbols from an alphabet without `0 O 1 I L`,
typed in any case with or without the dashes.

The board sends it to `POST /machine/pair` with its own instance id and name, and gets a token back, once:

```json
{ "token": "<token id>.<secret>", "tokenId": "MYu8FofG2L5j", "instanceId": "bf549746-…" }
```

- The runner keeps the token's id and the SHA-256 of its secret (`fleet_tokens`). The board keeps the token in
  `<data dir>/machine-tokens.json`, readable by the user only, keyed by the runner's instance id
  (`integrations/fleetSecrets.ts`). It is not a setting, so it is in no backup and no response to the browser.
- A wrong, used or expired code is a 400. After ten wrong codes in a minute from one address, that address is
  refused until the minute is over.
- **One board per runner.** A runner paired with one board answers another's code with a 409 and doesn't spend the
  code. The same board pairing again (it lost its file) replaces its old token.

On the runner, `<id>-server pair list` shows the paired board, when it paired and when its token was last used, and
`<id>-server pair revoke <id>` (or `--all`, which also cancels a code not yet used) ends it at once. `pair --json` makes a code and prints it as
one line of JSON with the runner's port, instance id and name, for the install script. The `pair`
commands use the runner's data dir, so run them with the `brandEnv("HOME")` the runner has, if any.

### The board's client

`integrations/fleetClient.ts` is the only code that sends a pairing code or a token to another machine. Given a
runner's instance id and one address for it, each call:

1. **Checks the address.** `https` goes anywhere. Plain `http` goes only to loopback (an SSH tunnel) or a
   Tailscale address, where the path is already encrypted; a host name is resolved and its addresses used, IPv4
   first and the next one when one doesn't answer, so what was checked is what is connected to. A LAN or public
   address over plain http is refused with nothing sent.
2. **Reads the descriptor** and stops unless it is a runner of ours with the expected instance id (`wrong-machine`)
   on a compatible protocol (`protocol-mismatch`). An answer is trusted for 30 seconds before it is asked again.
3. **Sends the request with the token.** A redirect is never followed and counts as "not a runner". A 401 means
   the runner dropped the token (`revoked`).

`pair(url, code)` does the same before sending the code, and stores the token only when the answer names the
machine the descriptor did. `FleetClientError.reason` is what callers branch on. `request` takes
`{ anyProtocol: true }` to skip the protocol check, which only the update request uses.

### Connecting a machine

A board keeps the machines it is connected to in the `fleet` table (`services/fleet.ts`): the runner's
instance id, a name, a prefix, its routes in order, and what it last said of itself (version, protocol version,
platform, logins, when). The table is in no backup: which machines a board reaches, and how, belongs to the machine
the board runs on. How each is reached right now is not stored; `integrations/fleet/` holds it in memory and
`GET /api/fleet` returns both together.

There are two ways in that start on the board, and they end in the same paired state. The third starts on the machine,
for a board that can't reach it: [a machine that connects by itself](#a-machine-that-connects-by-itself).

- **Over SSH** (`POST /api/fleet {via: "ssh", target}`): the board pipes the install script to
  `ssh <target> sh -s -- --porcelain --version <its own version>`, opens a tunnel to the port the script reports,
  pairs through it with the code and the instance id the script printed, stores the machine with the SSH route,
  and connects. With `tailscale: true` the script is passed `--tailscale` and the address it reports becomes a second
  route. The answer is an install (`MachineInstall`: six steps, each pending, running, done or failed, with the end
  of what the remote printed); it stays in `GET /api/fleet`'s `installs` until dismissed
  (`DELETE /api/fleet/installs/:id`). The line with the pairing code never reaches that log.
- **By a pairing code** (`POST /api/fleet {via: "code", url, code}`): for a machine the board can't SSH to. The
  user runs the install script there with `--tailscale` and gives the board the address and code it prints. The
  board pairs at that address, which becomes the machine's route.

`ssh` is the user's own, with their config, keys and agent. It runs with `BatchMode=yes`, so a login that needs a
password or passphrase typed fails, and an unknown host key is not accepted: the user runs `ssh <target>` once
themselves. `sshFailure` turns what ssh printed into a sentence saying which of those it was. The target is
validated (`SshTarget`) and passed after `--`, so it can't be read as an option.

Connecting a machine the board already knows (a reinstall, a new code) keeps it one machine with its name and
prefix, and puts the route just used first. A prefix asked for that another machine holds is refused before
anything is installed or a code is spent; one taken while an install ran is replaced by a suggested one, since the
machine is paired by then. If storing a newly paired machine fails, its token is dropped again.

**The prefix** is one to three capitals or digits starting with a letter, suggested from the name (`devbox` → `D`,
then `DE`, …) and unique among the board's machines. Tasks made on the machine while the board can't be reached
will be numbered with it, so once one is (`machines.fixPrefix`, called by the later task that numbers them) it
can't change. Until then `PATCH /api/fleet/:id` changes it, the name and the routes.

`DELETE /api/fleet/:id` tells the runner to drop the board's token when it can be reached, forgets the token and
the machine, and leaves the runner installed: `<id>-server service uninstall` on the machine removes it.

A board run from source has version `0.0.0`, which no release carries, so it refuses an SSH install and asks for no
updates, unless `brandEnv("RELEASE_URL")` names a folder or server holding the release files (what
`pnpm server:package` writes into `apps/server/release/`); the install command the board shows then downloads from
there and passes `--base-url`. With no release at all, the add dialog shows `<id>-server pair` in place of an
install command that would 404.

### The Fleet page

Settings → Integrations → Fleet (`components/settings/fleet/`) is `GET /api/fleet` drawn as one card: a row
per install that hasn't finished, then a row per machine. The list is refetched on `fleet.changed`, which the
server publishes on every change to a machine, its link or an install, so nothing on the page polls.

- **A machine's row** is one line (`machineSummary`): a dot for its connection, name, prefix, the route in use and
  runs in flight, then a badge for anything wrong (logins missing, a project it can't push, no CLI sessions, an update
  waiting, running or failed) and its version. It opens to a callout for a machine that isn't connected (or, the first
  day, what it can do so far), then Version, Projects (each project's folder there, with Set up:
  [projects on a machine](#projects-on-a-machine)), [Ready for](#ready-for), T3 Code on the machine, Routes, and Name
  and prefix with Remove. Settings › Projects › General has the same row per machine, **Folder on <machine>**.
- **A row opens by itself** when the machine needs the user: unreachable, needs updating, unpaired, a login
  missing or an update that failed. Once the user opens or closes a row, that choice holds until the page is left.
- **Each callout carries its one action**: Try now (`/check`) for unreachable, a code field and Pair (`/pair`) for
  unpaired. Needs updating has none: the update is under Version.
- **Routes** are reordered with arrows, removed, and added as an address; every change saves the whole list
  (`PATCH`), which restarts the machine's link. A failed route shows its reason and when it is tried next, counted
  from when the list was read.
- **Add machine** is a dialog with a tab per way in: over SSH, with a pairing code, and
  [with a code the machine joins with](#joining-with-a-code), the only one on a cloud server. Over SSH closes as soon as the install has started,
  and the install carries on as a row; a failed one has Try again, which reopens the dialog with the destination
  filled in, and Dismiss. On a board with no release to install, the SSH tab says so and its button is off.
- **A machine that may be a new install** of one the board has lost offers to [replace it](#replacing-a-machine).
- **Remove** asks in place, and says the runner stays installed and how to remove it.

The server's sentences are shown as they are (`error`, a login's `detail`, an install's `error`), so what the
user is told to do is written once, where the cause is known.

### Routes

A machine has an ordered list of routes (`MachineRoute`), the first being the one preferred:

| Kind     | What it is                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------- |
| `ssh`    | `ssh -N -L 127.0.0.1:<free port>:127.0.0.1:<runner port> <target>`: the runner stays on its own loopback and the board reaches it at a loopback port of its own |
| `direct` | The runner's own URL: its Tailscale address or name over http, or an https URL                      |
| `socket` | The connection the machine opens to the board, with the credential (`deviceId`) it opens it with. Added and replaced only by a machine connecting: `PATCH` can reorder it, not make, change or drop one |

`integrations/fleet/link.ts` is one machine's connection:

- Routes are tried in order, and the first that answers **as the expected instance** is used. A route that
  answers as another machine fails like one that doesn't answer.
- A machine that connects by itself has no pairing, so an `ssh` or `direct` route to it fails while its credential
  stands, and its `socket` route is used wherever it is in the list. An `ssh` route is still what a terminal session
  there opens over.
- A route that fails waits before its next try: 2s, 4s, 8s, doubling up to 5 minutes.
- Every 30 seconds the route in use is checked, and every better route whose wait is over is tried again. When
  one works the link moves back to it and closes the other.
- A tunnel whose `ssh` exits is replaced at once, starting from the first route.
- `POST /api/fleet/:id/check` tries every route now, whatever their waits.

What a machine's `connection` says:

| Connection     | Meaning                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------- |
| `connected`    | Reachable, paired and on the board's protocol version                                         |
| `connecting`   | No route has been tried yet                                                                   |
| `unreachable`  | No route works now; they keep being retried. `error` is the first route's reason              |
| `needs-update` | Reachable, on another protocol version ([below](#updates))                                    |
| `unpaired`     | Reachable, but it no longer accepts the board's token. `POST /api/fleet/:id/pair {code}` pairs again |

`routeStates` has each route's own state (`active`, `standby`, `connecting`, `failed` with its error and next try).
`integrations.fleet.request(id, path)` is how the rest of the server talks to a machine: over the route in use,
and only while it is `connected`.

### A machine that connects by itself

A board in the cloud can't reach a computer at home, and one behind a router can't be reached by a board elsewhere. So a
machine can open the connection itself ([ADR 0027](../decisions/0027-runners-connect-outward.md)), to a
[cloud server](cortex.md) or to a board on the user's network, and the board sends its calls back through it. Nothing
above the route changes: held tasks, jobs, Sail and updates work as over any other.

**Joining** takes [a code from the board](#joining-with-a-code). The credential the machine gets for it is an ordinary
[device](cortex.md#devices) of the kind `runner`.

`connect` (`connectCli.ts`) asks the board who it is, refuses when the machine already works for another, and writes
`connection.json` (address, credential, the board's id and name) in the runner's data dir, readable by the user only. The
runner looks at that file every 2 seconds, so it needs no restart. `connect status` says how the connection is and
`connect stop` ends it and forgets the credential.

**A script** can make the credential itself (`POST /api/devices {"kind":"runner","name":"…"}`, or **Make a credential by
hand** on a cloud board's [Devices page](cortex.md#the-devices-page)) and pipe its `token` into `connect <address>`. The
machine has to join within [10 minutes](cortex.md#devices), or the credential ends. It is refused as an argument, which every user of the computer can read.

**Addresses** follow the board's client ([above](#the-boards-client)): https to anywhere, plain http only to loopback or
the tailnet. A board at a LAN address therefore needs https in front of it.

**On the wire** (`packages/contracts/src/fleetConnection.ts`, `integrations/fleet/socket.ts`). `GET /fleet/connect`
upgraded to a WebSocket, with the credential in `Authorization: Bearer`. A message is a head in JSON, its length
before it, and the raw body after it. A body over 128 MiB is refused and the call fails; the largest there are, a
session's transcript and a pasted image, stay far below it.

```text
 machine                                              board
 GET /fleet/connect, Upgrade ─────────────────────►   device of the kind runner, not revoked
   ◄── request GET /machine/descriptor                who are you
 response ────────────────────────────────────────►   is the credential yours, do we know you another way
   ◄── welcome {board, protocolVersion}               (or refused {message})
   ◄── request GET /fleet/status, POST /fleet/tasks …
 response ────────────────────────────────────────►
 heartbeat {status: "ready"}, every minute ───────►
```

- **The runner answers through its own app** (`asConnected` in `http/guard.ts`), so no route exists twice. It serves
  `/fleet/*`, the descriptor and the update and nothing else (`servedOverConnection`), and before `welcome` the
  descriptor alone.
- **Both ends ping** every 30 seconds and drop a connection that doesn't answer. The runner opens another, after 2
  seconds and then twice as long each time up to 5 minutes; after a refusal it waits the 5 minutes at once.
- **The runner says it is there** once it is welcomed and every minute after (`heartbeat {status: "ready"}`,
  `HEARTBEAT_EVERY_MS`): online and ready for work. A ping is answered by the socket alone; this comes from the server,
  so one that hangs goes quiet. It is the one message that answers nothing, and it asks for nothing. What follows when
  it stops is the same as for the other routes ([disconnected machines](#disconnected-machines)).
- **A credential belongs to the first machine that uses it** (`admit` and `joined` in `integrations/fleet/index.ts`).
  Refused: another machine with it; a machine the board knows only over SSH or an address, until it is removed there; a
  machine whose earlier credential still works, unless the new one came from a code. Revoked, it can be replaced by a new
  one, and the machine stays the same one with its tasks.
- **A new machine** is named after its credential, or after its host when it joined with a code, and gets a suggested
  prefix.
- **Only its tasks.** The board sends a machine what is handed to it, over the same calls as before. A connection to a
  board on a computer can ask for nothing.
- **A Cortex takes asks** ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)). Its `welcome`
  says `asks: true`, which the runner writes in `connection.json` (`cortex`), and the machine may then send
  `ask {id, board, method}` with the params as its body; Cortex answers `answer {id, ok, error?}` with the result as the
  body, in any order. Cortex answers only on the connection in place, after `welcome`, with the credential still active,
  and only for a board that lists the machine (`boards/machines.ts`, `fleetSync.ask`); board `null` is the one the
  machine knows the server by. The runner gives each ask a time limit (a minute, ten for the long tools) and fails every
  ask waiting on a socket that drops (`CortexUnreachableError`, `integrations/fleet/outward.ts`), noting since when
  Cortex is out of reach. The methods are the bridge's ([asking the board](#asking-the-board)), plus `attachment` (a
  task's image, for an agent there) and `findTask` (which task a reference names, for
  [routing among boards](#a-machine-for-several-boards)).

**Ending it.** `DELETE /api/devices/:id` revokes the credential and drops the connection at once; every send checks it
again (`services.devices.active`). Removing the machine from the Fleet tells the runner to forget the board, and revokes
its credential. `connect stop` on the machine ends that side only: the board still lists it. Agents at work on a machine
whose credential is revoked carry on there.

**One board per runner** holds across both ways in: a runner paired with a board refuses to connect to another, and
pairing is refused on one that connects to another.

**What needs an ssh route still does.** A CLI session in a terminal on the machine is opened over ssh, so a machine with
only its own connection has none.

#### A board on the user's network

A board listens on `127.0.0.1`, so a machine elsewhere can't connect to it. `brandEnv("BIND")=private` lets one, off by
default, for `<id>-server` and for the service's local server (as `brandEnv("BOARD_BIND")`). It listens on every
interface as [a runner does](#listening-beyond-loopback), and answers another computer `GET /fleet/connect` and
`/fleet/join` and nothing else: no page, `/api`, `/mcp` or `/events`, decided by the socket's address and not by a header.

A reverse proxy for https on the board's computer needs no `BIND`, since it reaches the board over loopback. Have it
forward `/fleet/connect` and `/fleet/join` **only**: the guard refuses anything else that carries a forwarding header, however the board
listens, but a proxy that adds none is not caught.

The Add machine window says which of the two is missing, and changes neither (`joinAddress` in `GET /api/fleet`: the
board's tailnet address or a cloud server's public one, and whether it listens there).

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

The user clicks **Add machine** on the board, gets a code, and runs one command with it on the machine
([ADR 0031](../decisions/0031-a-machine-joins-with-a-short-code.md)):

```text
$ <id>-server connect https://board.example.com K7P4-9QXM
This machine connects to desk from now on, as engine.
Connected.
```

Left out, the code is asked for, or read from standard input. Case and the dash don't matter.

```text
 board                                            machine
 POST /api/fleet/join-codes  → code
                              GET  /fleet/join  ◄─── which board is this
                              POST /fleet/join  ◄─── {code, machine: {instanceId, name}}
 a `runner` device for that install ──────────────►  connection.json
                              GET  /fleet/connect ◄─ from here on as any machine
 joined, within 10 minutes: the install's older credentials are revoked
```

- **The code** (`services/joinCodes.ts`) has eight characters, works once and for ten minutes. Only its hash is kept, in
  memory: a restart cancels it, and so does making another. Every code that doesn't work gets the same answer, and ten
  wrong ones in a minute from one address get none.
- **Who makes one**: the signed-in owner on a cloud server, this computer on a board. No tool does.

| Route | What |
| ----- | ---- |
| `POST /api/fleet/join-codes` | A new code. The only answer that has it |
| `GET /api/fleet/join-codes/:id` | `waiting`, `taken` (swapped, not connected yet), `joined`, `expired` or `cancelled`, and which machine |
| `DELETE /api/fleet/join-codes/:id` | Cancels one nobody has used |
| `GET /fleet/join` | Open to anyone: the product, the instance id and the protocol version |
| `POST /fleet/join` | Open to anyone with a code, but never to a browser: an `Origin` is refused |

**A machine is its install**: the instance id in its data dir, not its name.

| What joins | What happens |
| ---------- | ------------ |
| An install the board knows | It gets its place back, with its name, prefix and tasks. Its old credential works until the new one has connected |
| Another install, with a name the board has | A machine of its own, "engine 2", which may [replace the old one](#replacing-a-machine) |
| A machine the board reaches over SSH or an address | Refused, until it is removed there. The code stays good |

**The window** (`JoinMachinePart.tsx`) makes the code as it opens, or as the way is chosen, and asks after it every 2
seconds (`state/joinCodes.ts`). Closing it cancels a code nobody used. On a cloud server it is the only way offered; at
home the third, and there it makes no code while the board can't be reached at the address.

`joinBoard` (`integrations/fleet/join.ts`) is the machine's side without the command, for code to call. The board's
`POST /api/runner/join` uses it for [the runner a board has](#a-board-that-is-also-a-runner), which the desktop app's
**Use this computer** calls with a code the Cortex on screen made ([Desktop](desktop.md#use-this-computer)).

### Replacing a machine

A wiped or reinstalled machine is a stranger to the board: it joins as "engine 2", beside an "engine" that never comes
back. `POST /api/fleet/:id/replace {machineId, instanceId}` puts it in the old one's place (`services/replacements.ts`).
The window offers it once the machine has joined, and the machine's card later on. Only the user does it: the name is a
hint, as two computers can share one, so the confirmation asks whether the old install is gone.

**Refused**, with what to do, while the old machine isn't [disconnected](#disconnected-machines), for one the board
reaches over SSH or an address, and while the new one holds tasks or has a run going. `replaces.refusal` on the new machine
in `GET /api/fleet` has the reason.

**The old record stays** and takes over the new install's id and connection, in one write. So everything that names it
stands: name, prefix, note, limits, the projects and tasks set to run there, approvals. The old install's credentials are
revoked, and its runs end as the board last knew them. Asked twice, the second does nothing.

| The old machine's tasks | What happens |
| ----------------------- | ------------ |
| Set to run there, not held | Nothing changes |
| Held, not started | Back on the board, set to run there, with Sail off, also when it was turned on again after contact was lost |
| Started | Back on the board, set to run there, with Sail off and an attention request that says unpushed work is gone. They are handed over as a [handover branch](#handover-branches) from what was last pushed |
| Done | They keep saying they ran there |

**On Cortex** no task comes back: its holds stay with the machine, as there was no copy to lose. A started one still
gets Sail off, the attention request and its runs ended, and goes on from what was last pushed (`holds.comeBackReplaced`,
[tasks on a machine of Cortex](#tasks-on-a-machine-of-cortex)).

**Started tasks wait** for their project to be set up on the new install. `replaced_holds` keeps which, and
`fleetSync.handOverReplaced` looks at it each time the machine is reached, so a restart loses nothing. One in the trash, or
with an agent at work on it on the board's own computer, waits until that changes. No agent starts by itself.

**One that was pushed and then put back or finished** stays on the board, but is kept in `replaced_holds` too: the old
install may still push to its branch, so whoever is handed it next starts from a fork.

**What can't carry over** was only on the old disk: each project's folder, the agents' logins, T3 Code and work that was
never pushed.

### Status and logins

While a machine is connected the board reads `GET /fleet/status` on every check and keeps the answer:

```json
{
  "version": "1.4.2",
  "platform": "linux-x64",
  "runsInFlight": 0,
  "logins": [
    { "name": "claude", "state": "ok", "detail": null },
    { "name": "codex", "state": "missing", "detail": "`codex` isn't on the runner's PATH." },
    { "name": "gh", "state": "ok", "detail": null },
    { "name": "git", "state": "logged-out", "detail": "git has no way to push to GitHub. Run `gh auth setup-git` on the machine, or add an SSH key to GitHub." }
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
    { "id": "tmux", "group": "cli", "state": "missing", "detail": "CLI sessions run in tmux there, so they keep going when the terminal closes.", "fix": { "command": "sudo pacman -S tmux", "where": "machine" } },
    { "id": "cli:claude-code", "group": "cli", "state": "ok", "detail": null, "fix": null }
  ],
  "checkouts": [
    { "projectId": "<the board's id>", "title": "aboard", "path": "~/Projects/aboard", "state": "ready" }
  ]
}
```

A runner needs its own logins; the board only reports what is missing. `integrations/fleet/logins.ts` checks
them on the runner, with the service's `PATH`, at most once a minute:

| Login    | How it is checked                                                                               |
| -------- | ----------------------------------------------------------------------------------------------- |
| `claude` | `claude auth status` exits 0                                                                    |
| `codex`  | `codex login status` exits 0                                                                    |
| `gh`     | `gh auth status` exits 0                                                                        |
| `git`    | git has a credential helper (gh's counts only while gh is logged in), or `ssh -T git@github.com` is greeted; replaced on the card by [each project's push](#pushing-from-each-project) once there are projects |

Each is `ok`, `logged-out`, `missing` (not on the `PATH`) or `unknown` (the check didn't finish), with a sentence
saying what to run. The git check is about GitHub only, where the board's pull requests are. The checks start
programs and one may reach for the network, so the status waits at most 4 seconds for them and otherwise answers
with what was last known (`unknown` the first time); the check carries on for the next read.

`t3` is the machine's own T3 Code ([below](#connecting-it-from-the-board)); a runner from before `t3Connect` leaves
it out, and a state this board doesn't know drops only that part, as an unknown login does.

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
  folder set up there yet), or `unknown` (being checked, which the card reads as "Checking"; didn't finish; or a checkout
  with no commit yet, which has nothing to push and says nothing about credentials). Any host reports its real result; only the
  `gh auth setup-git` / `gh auth login` fix is GitHub's, and it names no command when gh isn't installed. Other failures quote git's last line.
- It never slows the status: `/fleet/status` answers with the last result (`unknown` "Being checked." at first)
  and starts a check in the background when one is due. A pass is checked again after 10 minutes, anything else after
  a minute, so a fix the user makes shows within a minute. gh's login is read only when a push fails, for the fix text.
- Nothing is fixed: credentials on a machine are its user's. The `command` is what the card offers to copy (and what
  a "Fix with agent" can run).

`pushes` is null when the runner has no projects, and from a runner before this check; the board keeps it in memory
like `t3`. The card shows a row per project, and once one of them was actually tried (`ok` or `failing`) they
replace the `git` login, which until then is all there is, and a failing one puts
"Can't push N projects" on the machine's closed row and opens it.

### Ready for

A machine runs three kinds of work, and each needs different things there. The card's **Ready for** part
(`ReadinessPart.tsx`) checks them up front, so the first launch isn't where a missing piece shows: a tile per kind,
then only what needs the user, each with the command that fixes it, and every check behind **Show all checks**.

| Kind            | Unlocked by                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------- |
| Headless runs   | Each provider's login, `gh`, and git push per project ([above](#status-and-logins))               |
| T3 Code threads | The machine's T3 Code connected, with a token that allows starting threads                        |
| CLI sessions    | The board's ssh key login on the way in for terminals, `tmux`, and each CLI on a login shell's PATH |

`machineReadiness` (`packages/contracts/src/machineReadiness.ts`) builds the groups from what the machine reported and
the board's ssh check. A group is `ready`, `partial` (one provider's login or one CLI missing), `unavailable` (nothing
of that kind can run: no provider logged in; no ssh login or no tmux) or `unknown` (an older runner, or not read yet).

**Only providers in use are checked.** `configuredProviders(settings, automations)` keeps the providers added and on
in Settings → Agents → Providers that something would run on a machine: a hand-off target the menus show or a custom
hand-off's, and each agent automation on at the board or a project, resolved as `resolveOperationModel` would for a
task on every tier and every custom model a label picks (the board reviewer too, while headless review is on). T3 Code
counts for a T3 hand-off, or an automation whose runner is `t3` or `auto`. The board computes it
(`integrations/fleet/providersInUse.ts`), lists it in `GET /api/fleet` (`providersInUse`) and sends it beside the
settings as `configuredProviders` in `PUT /fleet/settings`, since no setting holds it. A runner keeps it in memory;
one that hasn't been sent it (an older board, or since a restart) checks every provider added and on. The card names
the providers left out ("GitHub Copilot isn't checked: nothing that runs on engine uses it").

**What the runner checks** (`integrations/fleet/readiness.ts`) is what an ssh session there would find. It runs the
one check script (`integrations/fleet/checkScript.ts`) the way sshd runs a session's command: through the user's
own shell (`$SHELL -c "sh -lc '…'"`, the account's shell first), so the PATH that shell's startup files set (fish's
config.fish, zsh's .zshenv) reaches it, starting from only what sshd gives a session (`HOME`, `USER`, a plain `PATH`,
…). At most once a minute, and `/fleet/status` waits at most 4 seconds for it, as for the
logins. The script puts the folders installers use on `PATH` (`~/.local/bin`, `~/bin`, `~/.npm-global/bin`,
`/opt/homebrew/bin`, `/usr/local/bin`) and prints a `key=value` line per finding: `tmux`, each CLI in use, the OS
(os-release's `ID` and `PRETTY_NAME`, or macOS) and the first package manager found (pacman, apt-get, dnf, zypper, apk,
brew), then `checked`. The status gains `os` and `readiness` (items `{id, group, state, detail, fix}`: `tmux`,
`cli:<harness>`), both read tolerantly: null from an older runner, an item this board can't read dropped. On Windows
nothing runs: tmux reads as missing, since sessions there can't hold one.

**Fix commands** come from one table, `installFix` (`packages/contracts/src/machineFixes.ts`): `sudo pacman -S tmux`, `sudo apt install tmux`, `sudo dnf install
tmux`, `sudo zypper install tmux`, `sudo apk add tmux`, `brew install tmux` (gh is `github-cli` on pacman and apk),
and npm for the CLIs (`npm install -g @openai/codex`). Antigravity's `agy` isn't on npm, so its fix is the
installer Google documents (`INSTALL_SCRIPTS`: `curl -fsSL https://antigravity.google/cli/install.sh | bash`, which puts
it in `~/.local/bin` without sudo; on Arch the AUR's `antigravity-cli` has it too), run as `bash -o pipefail -c` so a
failed download fails it. The board never calls the download endpoint that script uses itself, and Windows gets no
fix for it. agy has no login check: it has no command that reports one, the same as Copilot CLI. A login that is out gives its own (`claude`, `codex login`,
`gh auth login`, `gh auth setup-git`). Each is shown with Copy and where to run it, on the machine or on this one.
The user runs it, and the board checks again within a minute, unless the board can run it for them
([below](#fixing-from-the-board)).

#### Fixing from the board

Some of those commands the board can have the machine run (**Fix**), and some an agent there can finish without sudo
(**Fix with agent**). Logins that open a browser or ask for a password, anything that needs sudo, and `ssh-copy-id`
(which runs here) stay the user's, shown only as the command to copy.

- **A fix id, never a command.** A row that has one carries `fixId` (`MachineFixId`: `install-tmux`, `install-gh`,
  `install-git`, `install-claude-code`, `install-codex`, `install-copilot-cli`, `install-antigravity`, `gh-setup-git`). The board sends the
  id as a task-less job ([jobs without a task](#jobs-without-a-task)); the runner looks it up in the same table with
  its own OS (`fixPlan`) and runs only a command that starts with neither `sudo`, `su`, `doas`, `pkexec` nor `run0`:
  Homebrew installs, npm installs of the CLIs, Google's installer for agy, and `gh auth setup-git`. Anything else is refused on both sides with
  "run `…` yourself"; an id outside the list doesn't parse. A runner older than a fix (one on a release from before
  `install-antigravity`) refuses its id, and the card says to update that runner (`fixError`).
- **`fix-command`** (`integrations/fleet/fixOperations.ts`) runs that argv in the user's login shell started as the
  card's own check starts it: from only what sshd gives a session (`loginShellEnvironment`), never the runner
  service's environment, so a CLI that only the service's `PATH` finds (an nvm prefix) doesn't pass here and stay
  missing on the card. With the installers' folders on `PATH`, stdin closed and nothing that prompts
  (`GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`, `SUDO_ASKPASS=/bin/false`, Homebrew's auto-update off).
  Then the runner forgets its readiness and login checks and runs the fix's check (`fixVerifyCommand`: `command -v
  tmux`, or gh's credential helper in git's config). The result is `{ok, exitCode, output, verified}`, with the end
  of the output, secrets taken out.
- **`fix-with-agent`** runs Claude Code (`claude -p`) in the user's home with Bash and the file tools, deny rules for
  the ways of writing those five commands the rules can see (`Bash(sudo *)`, `Bash(* sudo *)`, `Bash(*/sudo *)`,
  `Bash(*"sudo *)`, …), no MCP servers
  (`--strict-mcp-config`, so not the board's either), only the user's own settings, at most 30 turns and $1, and the
  same no-prompt environment. Its prompt names the item, the usual command (and that it needs sudo), what the failed
  Fix printed if there was one, the rules (no root, install under the home folder, put a folder on `PATH` in
  `~/.profile`) and the check that means done. The check runs again when it ends. It runs on Claude Code's default
  model, so it adds nothing to `OperationId`.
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
- **What is offered** is `fixOffer(machine, row, fixFailed)`: Fix where the plan is one the board may run; Fix with
  agent only where Fix can't do the item (it needs sudo, the package manager isn't known, or that Fix failed), never
  on Windows, with the machine's Claude Code logged in and sudo known to ask for a password (or not be there).
  Otherwise `agentOff` says why. `gh auth setup-git` is offered only once gh itself is logged in. The board checks
  the same before it sends anything (`integrations/fleet/fixes.ts`).
- **The card** (`FixMenu.tsx`, `fixMenu.logic.ts`) gives each row with a fix id one split button: Fix where it is
  offered, else Fix with agent (first once that Fix has failed), else Copy command; its menu lists all three, each
  with what it does or why it is off. A running fix takes the button's place with Stop; how it ended shows under
  the row with its output until dismissed, and the row stays under Needs you until then, even once its check
  passes. A row with no fix id (a login in a browser, `ssh-copy-id`), or on a runner without `prerequisiteFixes`,
  keeps its command and Copy.
- **On the board**, `POST /api/fleet/:id/fixes {fix, mode: "command" | "agent"}` starts one and answers 202;
  `GET /api/fleet/:id/fixes` lists them (`MachineFixProgress`: running, done or failed, the output, whether the
  check passes); `DELETE /api/fleet/:id/fixes/:fix` cancels one still running (the job's processes are killed) or
  forgets one that ended. They are kept in memory, the last of each fix. A Fix that failed is remembered (with what it
  printed) until a Fix of that item works, or its result is dismissed, so the agent stays offered, and told it, after
  an agent's try fails too (`commandFailed` on each entry). A Fix whose command exits 0 while the check still fails
  (npm installing outside the login shell's `PATH`) counts as failed. When one ends the board reads the machine's
  status again, so the card's row shows the check's new answer at once.
- **Versions.** A runner says `prerequisiteFixes`; `Machine.fixes` is null for one that doesn't, and nothing is
  offered on it. In a sandbox, `PUT /api/demo/fleet/:id/fixes` sets what the list shows.

**The ssh check** is the board's (`checkSsh` in `integrations/fleet/index.ts`): a BatchMode `ssh` on the route a
session would use (`sshRouteOf`) that runs `echo checked`, with a 20-second timeout. `ok`; `failing` with
`sshFailure`'s sentence and, for a login that asks for a password, `ssh-copy-id <target>` to run here, or for a host key
never seen, `ssh <target>` once; `unknown` when ssh won't start here; `none` when the machine has no SSH route. It runs
after a status read when the last check is over 5 minutes old (with background work on: never with the pollers off,
as in tests and the sandbox, unless a test asks for it), and on demand: `POST /api/fleet/:id/readiness` checks
the ssh login and the status again (a check under 15 seconds old is reused), which the card calls when it opens and
from Check now, and the hand-off menu when it opens on a held task. Kept in memory, as `Machine.ssh`.

**Before a session is offered.** `cliSessionAvailability(machine, harness)` turns a CLI session off, with the reason,
only when a check says it can't open: no SSH route, an ssh login that failed in the last 15 minutes, tmux missing (all
CLIs), or that CLI missing (that one). A machine that isn't connected, a stale check or an older runner turns nothing
off, and the launch's own check still runs. Where it shows:

- The hand-off menu and Fix in → on a task a machine holds (`useTaskHandoffClis`, `SessionLaunchItems`) offer each
  provider added and shown, whether or not its CLI is installed here; one that can't open stays in place, greyed, with
  the reason and an **Open <machine>'s card** link under it, and choosing it opens that card. T3 Code threads stay
  offered as before.
- The launch options for a held task report such a CLI with `available: false` and its `reason`, which the launch
  dialog shows.
- The Run on picker keeps the machine a choice, since its runs and threads still work, with "Connected · no CLI
  sessions until it's fixed"; the closed row badges it **No CLI sessions**.

**When a machine first connects**, its row opens with what it can do so far (`ConnectSummary`): a line per kind,
"Ready." or what it needs, with **See what's missing** and **Got it**. It shows for a day after the machine was added,
until dismissed on that browser.

In a sandbox, `PUT /api/demo/fleet/:id/report` lays a report over what a machine said (logins, pushes, T3 Code,
OS, readiness, the ssh check), so each state can be seen without a machine in it; `null` clears it.

### Updates

The board decides the version; a runner never updates by itself. After each check, a board whose own version is
newer than the machine's sends `POST /machine/update {"version": "<the board's>", "now": false}`, and the runner
(`integrations/fleet/selfUpdate.ts`):

1. waits while it has runs in flight, looking every 15 seconds (`waiting`). `"now": true`, from
   `POST /api/fleet/:id/update {"now": true}`, doesn't wait: the restart ends those runs;
2. downloads the tarball for its own platform and the checksums from that version's release, and checks the
   SHA-256 (`downloading`). The URL is built on the runner from the version; the request can't name one;
3. unpacks it beside the running release and runs its launcher with `--version`, which must print the version
   asked for;
4. moves `current` over to it in one rename, deletes releases older than the one it is leaving, and exits with
   code 75 (`restarting`). systemd (`Restart=on-failure`) and launchd (`KeepAlive` on a failed exit) start the
   runner again, now through `current` on the new release.

A failure anywhere before step 4 leaves the running version as it was and reports `failed` with the reason. The
board doesn't ask again by itself after a failure; `POST /api/fleet/:id/update` does. The answer to the request
and `GET /fleet/status` both carry where the update is (`MachineUpdateState`).

A runner a board hosts ([below](#a-board-that-is-also-a-runner)) is never asked: its descriptor says it updates with
the app it is part of, the board's Version line says to update that app, and it answers 409 if asked anyway. On a
protocol mismatch it is `needs-update` like any machine, with nothing exchanged, until the app there is updated.

Only a runner the install script installed, running as its service, can do this: the script's layout is what gives
it a `current` to repoint, and `brandEnv("SERVICE")=1`, which `service install` sets, is how it knows something
will start it again. Any other answers 409, and its machine shows `selfUpdate: false`.

A machine **newer** than the board is left alone (`versionState: "newer"`): going back would run old code on a
database the newer version has migrated. The board is the one to update. Every way in holds to it: the install
script stops, before it downloads anything, when the runner already on the machine is newer than the version asked
for (so a reinstall over SSH, or the script run by hand with an older `--version`, can't do it either); the board's
`POST /api/fleet/:id/update` answers 409 for a newer machine, and a runner answers 409 to a version older than
its own.

**Insiders.** The runners follow the board, pre-releases included: a board on `1.5.0-rc.1`
([Insiders](releases.md#insiders-pre-releases)) moves its machines to `1.5.0-rc.1` too, since a runner has no channel
of its own and the board and its runners stay on one version. Versions compare as semver (`compareReleaseVersions`,
and the install script's own check): `1.5.0-rc.2` before `1.5.0-rc.10`, and every rc before its release. So once the
board leaves Insiders, its runners stay on the rc with it until a normal release passes it, and then both move on.

**Protocol mismatch.** A machine whose `protocolVersion` the board can't talk to (`machineProtocolCompatible`)
keeps its route and gets the connection `needs-update`. Nothing is exchanged with it: its status isn't read and
`fleet.request` refuses. The runner carries on by itself. The one request still sent is the update, which is
how the mismatch ends, so **`UpdateMachineRequest` and `MachineUpdateState` must stay readable by every version**:
add optional fields, never change or remove one.

### Listening beyond loopback

A runner listens on `127.0.0.1`, which is all an SSH tunnel needs. For a board that reaches it over Tailscale,
`brandEnv("BIND")=private` makes it listen on every interface, IPv4 and IPv6 (`service install` keeps the
variable). Then:

- a connection is dropped before anything is read unless both its ends are loopback, a private range or the
  tailnet (`acceptsPeer` in `http/addresses.ts`), so a forwarded port or a public address reaches nothing;
- the machine API is all another machine can use: every other route is refused to a peer that isn't loopback,
  whatever `Host` it sends;
- `server.json` and the service still name `127.0.0.1`, so local tools and agents on the machine are unaffected.

On a board it opens the path machines connect at and nothing else
([a board on the user's network](#a-board-on-the-users-network)). A cloud server refuses to start with it.

To reach a runner over `https`, put a reverse proxy in front of it that forwards **only paths under `/fleet/` and `/machine/`**.
Everything a proxy on the machine forwards arrives from loopback, so anything else it passed on would be the
runner's local API, open to whoever reaches the proxy. The guard refuses such requests when they carry a
forwarding header (`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`), which most proxies add, but a
proxy that adds none is not caught.

### Held tasks

The board owns every task. Handing one to a machine gives that machine a **working copy** and makes it the one
place where changes to the task are ordered: an agent there changes the copy, the runner records each change in a
log, and the board applies the log. A machine of a Cortex keeps no copies: Cortex's hold only says where the task
runs, and the work comes with the task ([tasks on a machine of Cortex](#tasks-on-a-machine-of-cortex),
[ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)). While a machine holds a task, the board's `task_holds` row says so, and the
task's summary carries `hold: {machineId, machineName, since, waiting}`, which the card and the panel show as
`On <machine>` (the panel's chip and the card's number, [below](#choosing-the-machine)).

```text
 board                                          runner
 POST /api/tasks/:id/hold ──POST /fleet/tasks──► working copy (the task's own rows, the board's ids)
                                                        │ an agent's tool call, or an edit the board sent
                                                        ▼
 services/holds.apply ◄──GET /fleet/changes── change_log: one entry per write, in order
        │ one write, events published                   ▲
        ▼                                               │
 browsers (SSE)          edit on the board ──POST /fleet/edits──┘
```

A hand-over (`integrations/fleet/sync.ts` `handOver`) sends the task's identity (id, number, kind, who made
it), its state, its last 50 Logbook entries (so an agent on the machine reads the same handover notes), its
project, and the tasks it points at. The runner stores it in its ordinary tables under the board's ids
(`services/workingCopies.ts` `accept`), so every service and tool works on it as on a board; `working_copies`
says which task rows are held. The board records the hold only after the runner has answered, and refuses when the
task is no longer as it was sent (its whole state is compared: a link added meanwhile doesn't stamp the task). An epic, a manual task and an archived task can't be handed over.

**What the copy carries**, and so what the machine orders: title, description, plan context, status, resolution,
the flags (Sail, auto-merge, auto-review, reviewer model, priority, manual), the task's PR reviewers
(`prReviewers`, [Review PRs](sail.md#several-reviewers); added to `CopiedTaskFields` without raising
`CHANGE_LOG_FORMAT`, so it is optional and an entry without it leaves the task's as it is), due date, an agent's
request for attention, the suggested model, labels, the plan, its review rounds with their findings, links (without what a
poller read of them: each side polls for itself, except a session that ran on the machine, whose status is the
machine's to read) and the tasks blocking it. **What stays the board's**: the task's project, its epic, its place in the lane,
archiving and deleting. Archiving a held task (by itself or with its epic), deleting it and moving it to another
project wait until the machine gives it back, and are then done ([archiving, deleting and moving a held
task](#archiving-deleting-and-moving-a-held-task)); Auto-archive skips it, and a finished one comes back by itself
([handing a finished task back](#handing-a-finished-task-back)). Its project's archive or delete waits for it too
([below](#archiving-or-deleting-a-project-with-held-tasks)). It can't be made an epic until it is taken back. Its place in the lane changes on the board without the
machine hearing of it; its epic does too, and the machine is told (below). Pasted images are sent beside the copy
([below](#images)); token usage travels with the log's entries, not in the state.

On a cloud board the copy and each edit also say whether the task is [approved](cortex.md#approval), which its machine
takes on the board's word. An approval that changes by itself is sent as an edit with nothing else in it.

**Tasks it points at.** A held task's epic, its blockers, the tasks it blocks and the one it was closed against
come along as **references**: task rows on the runner with the number, title, status and (for an epic) the
delivery and integration branch, marked `reference` in `working_copies`. They are there so the held task reads
right (`Delivery: start from epic/…`, `Blocked by #41`), are left out of the runner's lists, and can't be changed
there. They are as the board had them at hand-over, at the last edit that named them, or at the last
`PUT /fleet/references`, which the board sends at the start of a round when anything in it has changed; an epic's
status on a runner is the board's word, never derived from the few tasks held there. A reference no held task points at any
more is dropped.

**Its epic follows the board.** `PUT /fleet/references` also says which epic each held task is in (`epics`, task id to
epic id or null). The runner takes an epic it hasn't seen as a reference, moves the task into it, or out of one, and
marks the task changed, so its Sail merges into and starts from the epic's integration branch even when the epic was
made, or got its branch, after the hand-over. Nothing about it goes in the change log, and the runner still refuses to
change a task's epic itself. `epics` is optional: without it (an older board) every task stays in the epic it has, and
an older runner ignores it. What was last sent is kept per machine version, so a runner is told again once it is
updated. An epic's own Sail switches go with its row when the last held task leaves it, so the runner applies the
config it was last sent again (`runnerSail.reapply`) whenever a task comes into an epic.

A board can't be [moved](board-moves.md) while a machine holds one of its tasks: the move names the machine, and the
owner takes the task back first. Machines aren't moved with a board; they are added to the new board again.

### The change log

On a runner, every write that touches a held task appends one entry to `change_log` before it commits
(`core.beforeCommit`, `services/workingCopies.ts` `logChanges`), so a change and its entry are one transaction. An
entry is **the task's whole state after the change**, plus the Logbook entries the change wrote:

| Kind       | When                                           | Carries                                                    |
| ---------- | ---------------------------------------------- | ---------------------------------------------------------- |
| `state`    | A held task changed                            | The state, the new Logbook entries, and what its sessions and runs there have used |
| `created`  | A task was made on the runner                  | Its identity, project and references too; it is held at once |
| `released` | The board took the task back                   | The last state; the runner drops its copy with this entry. For a [hand-back](#handing-a-finished-task-back), also `handBack {reason, kept}` (optional, no new format) |
| `run`      | A run of the machine's own Sail was written (format 2) | The run as it stands, under the board's id for its project; `taskId` is "" for a run with no task |
| `notice`   | A notification was raised on the runner (format 2) | Its kind, task, title, body and dedupe key          |
| `repo_pr`  | Its Sail reviewed [someone else's pull request](cortex.md#other-peoples-pull-requests), or one it had reviewed was dealt with (optional, no new format) | What it did, and what is the owner's to do; no task |

A write that changed nothing logs nothing (the state last logged is kept beside the copy). Entry ids are the
runner's own counter. `epoch` names the log: a random id made with the runner's database, so a board can tell a
runner whose database was replaced, whose ids start again.

### The log's format

Every entry carries the format it was written in (`CHANGE_LOG_FORMAT`, `packages/contracts/src/workingCopies.ts`; format 3 is
the one with the Sail and Logbook names).
A runner can hold days of entries while the board updates itself, so **a board reads every format ever written**:

- Raising `CHANGE_LOG_FORMAT` needs a function in `CHANGE_LOG_UPGRADERS` that turns the format before into the new
  one, and a new entry in `packages/contracts/src/fixtures/changeLogFormats.ts` with entries as the new format
  stores them. `readChangeLogEntry` runs the upgraders in a chain.
- A fixture is never edited or removed, and an upgrader is never removed. `workingCopies.test.ts` fails when a
  format has no fixture or no upgrader, and reads every fixture as the current format.
- A field added without raising the format must be optional: unknown fields are dropped when read.
- The other way round (a runner updated before its board) is refused, not guessed at: replay stops at the first
  entry in a format newer than the board knows, keeps its position, and carries on once the board is updated.

### Replay

The board reads each machine's log with `GET /fleet/changes?after=<last id applied>&wait=<ms>`
(`integrations/fleet/sync.ts`). The runner holds the request open up to `wait` (8 seconds) while it has nothing
to say, and answers the moment the log grows, so a change is on the board within that request. The same read is
the catch-up: after the board was off, or the link was down, it asks from where it stopped and gets everything
since, 200 entries at a time. The loop runs for every connected machine whether or not the pollers do.

`services/holds.ts` `apply` takes one answer in one write:

- Entries are applied in id order. Each writes the state over the board's rows (`services/taskState.ts`), appends
  the Logbook entries as they were logged there (their time and actor), moves the card to the end of its new lane when the
  status changed, re-derives the task's epic, and marks the task changed, so browsers get the same `task.upserted`
  a local change sends ([live sync](live-sync.md)). The board doesn't re-run the rules: the runner ran the same
  code when it made the change.
- **An entry is applied once.** The position (`fleet_sync.applied_log_id`) is written in the same transaction
  as the entries, and an entry at or before it is skipped. So an answer that arrives twice, or a read repeated
  after the connection dropped halfway, changes nothing. A state is also the same whichever way it is written, so
  an entry applied twice would leave the task as it was.
- The runner drops entries from its log once the board asks for what comes after them.
- A `created` entry makes the board's task under the runner's id and number, held by that machine. Its project is
  the board's by id, else by repository ([below](#projects-on-a-machine)), else General.
- An answer from another `epoch` starts again from the beginning, and gives back the tasks the runner no longer
  lists as held (`released`, `lost: true`).
- An entry for a task the machine lost (it was taken back by force, or reassigned) isn't applied but
  [written in the Logbook](#late-updates). For any other task the board doesn't have that machine holding it is skipped,
  and so is an entry from before the hold began (`task_holds.after_log_id`, the log's head when the machine took the task),
  which a task taken back by force and handed to the same machine again would otherwise bring back.
- Entries of a task that is being handed over wait until that has ended either way (`arriving` in `sync.ts`), whichever
  machine logged them. The new machine may log the task before the board has recorded the hold, and its entry would be
  skipped for good; what one that is losing it still says would change the task under the hand-over, which then fails.
- Once the board has read the whole log, and only then, a task the runner lists as held that the board didn't hand
  it is one to drop, and the runner is told to (one it lost, to [give it up](#the-old-machine-gives-up)). Before that the task may be one made on the machine whose `created`
  entry is still to come.
- An entry the board can't read stops replay there. The loop then waits as for a machine it can't reach (2 seconds,
  doubling to 30) before asking again, and says so in the log once.

#### After a wake

When the board boots or wakes from suspend, what it has of a held task is what the machine logged before then, and
the agent there may have carried on all night. Anything that judges a held task from the board's copy waits until
that copy is current: the quiet-task, waiting-thread and unblocked [reminders](notifications.md), and an
automation that looks over a whole project (`judgesHeldTasks`, set on Orchestrate), whose project candidate is
skipped unrecorded while any of its tasks waits.

`integrations/fleet/freshness.ts` keeps, per machine, how the latest round of `pump` ended and when it began:
log read through, more to read, or the machine not reached. It also keeps when the board last woke: boot, or a
gap of more than two ticks between the Sail engine's passes. A machine's held tasks are judged again once the
latest round that began since the wake read its log through, or once every round has failed for two minutes
(`OFFLINE_AFTER_MS`) since the wake, or since the last round that reached the machine. An offline machine leaves
nothing newer to wait for, so its tasks are judged on the last-known state. The two minutes are there because
right after a resume the network is usually still coming back and an ssh route's tunnel has to be opened again, so
the first rounds fail for a machine that answers moments later with its night's work. A round that began before the
wake doesn't count: it may have read the log before the machine's night's work. An entry the board can't read
counts as read through, because replay stays stuck there until a fix. The wait is usually one poll, a few
seconds, and the task is judged on the next pass after it. An automation over a single task is usually the
machine's own Sail's to run ([below](#sail-on-the-machine)); where the board runs it instead (a runner
from before Sail ran there), its candidate for a held task waits the same way, unrecorded.

### Edits from the board

Whoever changes a held task on the board (the web app, an agent over MCP, a poller finishing a merged PR) goes
through the service layer, and `services/heldEdits.ts` wraps the methods that change a task. For a held task the
wrapper, in one write:

1. applies the edit on the board, so the card shows it at once;
2. queues it in `held_edits`: the method's name, its arguments, the ids it gave what it made (a step, a link), and
   the Logbook entries it wrote.

`hold.waiting` counts the queued edits the machine hasn't answered, and the panel's chip reads `On devbox · 2 waiting`.
`hold.waitingSteps` (the steps an `updateStep` or `moveStep` edit names) and `hold.waitingEvents` (the Logbook entries those
edits wrote here) let the panel mark them: a clock beside the step, and "waiting for devbox" in place of the
entry's age.
The edits are sent in order (`POST /fleet/edits`), straight away while the machine is connected, and before the
next read of its log otherwise. The runner runs the same method with the same arguments, handing out the same ids
(`core.withIds`), so an edit made later on the board can point at a step an earlier one added. Its outcome is a
log entry like any other, and when the board applies it the queued edit goes, with the Logbook entries the board wrote
for it: the machine's entries are the ones kept.

The machine's order wins. What an agent did while the link was down is already in its log, so the board's edits
land after it. An edit the runner refuses as the task stands there (the step it checks off was deleted) is taken
back: the board logs `edit_refused` with the reason, and the runner logs the state all the same, which puts the
card back. One sent twice is applied once (`applied_edits`). A runner gives its verdict even on an edit it can't
read (a newer board's kind of edit), logging the state the same way; an answer that is no verdict at all leaves the
edit queued when the runner failed (a 5xx) and refuses it otherwise.

What is the board's alone isn't sent as an edit: a card's place in its lane, and its epic (which goes with the next
round's [references](#held-tasks)).

The methods passed on are the ones that change a task, its plan, its links, a request for attention and its review
rounds (`reviews.openRound`, `submit`, `resolveFinding`): Run review or a finding resolved on the board happens on
the machine, under the ids the board gave. So is a session Orchestrate asks for (`taskSessions.request`) when the
machine runs Sail, with the time it was asked ([Task sessions](sail.md#task-sessions)): the machine's own
Task sessions starts it. A machine that answered without the `taskSessions` capability is refused it up front; one not
heard from yet gets it queued, and refuses it on reconnect if its version can't read it.

### Choosing the machine

Where a task runs is a property of the task (`packages/contracts/src/runOn.ts`): its own `runOn` (a connected
machine's id, `here`, or null to follow its project), then its project's `runOn` (a machine's id, or null for this
machine), then this machine. A machine the board no longer has counts as no choice. The server reads it in one place,
`services/runOn.ts` `taskRunsOn`; the web app with `resolveRunOn` too (`components/task/runOn.logic.ts`).

- **Setting it.** `PUT /api/tasks/:id/run-on {runOn, handOver?}` (`tasks.setRunOn`, which logs `run_on`) and
  `PATCH /api/projects/:id {runOn}`. With `handOver`, the task also goes to its machine now (below). An agent sets it
  only to the machine the user named (`machine` on the [MCP tools](mcp.md#machines)), and that never hands over. An
  manual or archived task has none, and an unknown machine is refused. An epic has one only on a cloud board, for its
  tasks ([Any machine](#any-machine)).
- **Only a machine with the project's folder.** A new choice of a machine known not to have the project's folder
  ([projects on a machine](#projects-on-a-machine)) is refused (CONFLICT): "<project> isn't set up on <machine>: set it
  up first", or "<project>'s folder on <machine> isn't there any more: set it up again first" for one that went
  `missing`. `machineChoice` in `services/projects.ts` reads it through `ServiceDeps.machineCheckout`
  (`machineProjects.state`, from the machine's last status in memory). A machine that can't say (`unknown`: a board's
  own runner, one without `checkouts`, one not heard from since the board started) is allowed, and so is any machine
  for a project with no repository, which needs no folder; the hand-over finds out. Re-saving the choice a task or
  project already has isn't checked, and a machine that can't be reached keeps the rule it has.
- **Locked once started.** A task that left Backlog and Planned, or that a machine holds, keeps its Run on (CONFLICT):
  one that started here stays here, and one held stays held until it is finished, pulled back, or moved for a session
  that writes code (below). A session that doesn't write code on another machine is #235, undecided (ADR 0020).
- **Handing over on a pick** ([ADR 0023](../decisions/0023-picking-a-machine-hands-the-task-over.md)). The task panel's
  chip sends `handOver: true`, so a pick there saves the choice and hands the task, Backlog or Planned, to the machine it
  resolves to (the project's default counts, when that is picked) in one request: `launchOn.choose`. It checks that the
  machine is connected and has the project's folder, not what a session there needs. A flagged task's dependents go
  along, as at a start. A failure keeps the choice and says "This board still holds #N: <why>. Choose engine again to
  hand it over."; `choose` hands over even when the choice is unchanged, so picking again is the retry. The hand-off
  window's strip leaves the flag out and only saves, as does a change of a project's Runs on. A pick is refused, saving
  nothing, while a launch or another pick is handing the task over. `fleetSync.handOver` itself refuses a second
  hand-over of a task on its way, and the board's Sail leaves such a task alone (`handingOver`, read by
  `boardPlacement`): the one that lost would have the machine give up the copy the board holds.
- **Moving a started task for a session that writes code** (#234, ADR 0020). In a hand-off window for a session that
  writes code (`sessionWritesCode`: work, a PR fix; a custom hand-off by `customHandoffWritesCode`) on a task
  `movesForCode` (started, or held), the strip's machine chip is a menu headed "This session runs on"
  (`MoveStripControl`, `moveOptions` in `runOn.logic.ts`): this machine, then the machines, the one with the code
  saying "Has #N's code now" and the others that they move it; a machine the project isn't set up on can't be picked.
  The pick (`useMovePick`) isn't saved onto the task: it goes with the launch as `moveTo` (a machine's id or `here`) on
  `StartSessionInput` and `StartT3ThreadInput`, and the window's options are read for it (`?on=` on the launch-options
  routes). While it moves the task the chip reads "Engine → Devbox", and the line under the strip (`moveStatus`) is
  grey while the board checks (`GET /api/tasks/:id/move?to=&kind=`, `launchOn.moveCheck`), the move warning once it
  can go, or the refusal; send is off meanwhile (`moveBlocker`). The check refuses, in this order: the new machine
  can't take the task (the same checks as a Backlog hand-over); a Sail run queued or running for it; an agent at
  work on it where the code is (`agentAtWorkOn(task, now, at)`); the machine with the code can't be reached (the line
  offers "Take back without Engine…", the panel's forced pull-back with its words); a runner without the `codeState`
  capability; commits on the task's branches that origin doesn't have, or uncommitted changes in its worktrees
  (`integrations/codeState.ts` `taskCodeState`: a runner answers `GET /fleet/tasks/:id/code` from its runs' and
  sessions' worktrees, the board reads its own checkout; `POST` with the task carried is Orchestrate's
  [machine_status](sail.md#work-on-another-machine), which works without a copy there). The launch checks again (`launchOn.around` →
  `moveThenLaunch`), then pulls the task back when a machine holds it (`sync.pullBack`, which fetches here), hands it
  to the new machine alone (not what it blocks), and starts the session; a launch that fails there takes the task
  back, as for a Backlog hand-over. Moved, the session starts from what is pushed: the launch options list the branches
  the task's links name (its PR's head first, `linkBranches`) as `origin/<name>` and no worktree either machine kept
  (`withOriginBranches`, the T3 window's `movedT3Options`), and the window starts the worktree from the first of them
  (`moveStartBranch`); the line says it "carries on from" the branch only while the workspace starts there. A move here
  is checked for what would refuse the launch here (`sessionLaunch.checkHere`) before the task is pulled back. A session
  or thread of a started task, not yet finished, linked on a machine it has since left (`leftBehind`) isn't its agent any
  more, the panel marks a board-local one "This machine", and Open in terminal refuses it with why
  (`agentSessions.resume`, `movedAway`); a finished task's sessions open where they ran, to ask about the work.
- **Handing over at start.** The board's runner is wrapped (`integrations/fleet/startOn.ts` `handOverFirst`,
  `handOverAtStart`): a Start planned run of a task that resolves to a machine and isn't held hands it over first, as
  `sail`. One engine starts the task:
  - **A machine that runs Sail** (`fleet.can(id, "sail") !== false`) starts it itself. In the step that
    records the hold (`handOver`'s `onHeld`), the board's run gives up its `start:<task>:<statusChangedAt>` key for
    `handover:<task>:<runId>` (`sail.rekey`, `HANDOVER_KEY_PREFIX`), so the machine's own run of the start is the
    only one with that key and nothing retires either. Until then the key keeps the board from starting the task again
    while the hand-over goes on. The board's run then ends **skipped** with no job (`HandedOverError`): "Handed #N to
    devbox; its Sail starts it there", plus when it won't be at once (the machine's quiet hours, a full
    concurrency slot, counting its agents still at work in T3 threads, a daily cap: `machineAgentHold`). It has no Retry (`canRetryRun`) and counts as no agent run
    (`startedSince`). Such candidates are `startsNoAgent` (`Placement.handsOver`), so the board's quiet hours and caps
    don't hold them back: the machine's apply there. Once held, the task takes none of the board's Start planned room
    either, even before the machine's run reaches the board (`CheckContext.ownsTask`).
  - **A machine that doesn't** (a runner from before Sail ran there) gets the run as a job like every run of a
    held task, and the run keeps its `start:` key, so the board doesn't start the task again.

  A hand-over that fails (the machine can't be reached, the project isn't set up there) fails the run with that reason,
  under its `start:` key; nothing starts here instead. After a pull-back before the machine started it, the board
  starts the task itself. A hand-over by hand (`holds.prepare`) is refused while a board Sail run on the task is
  queued or running, except the start doing it (`forRun`): that run's key would no longer keep the machine's engine
  off the same work. A held, flagged Planned task the machine hasn't started for 15 minutes of reads that each
  caught up with its log (`integrations/fleet/stuckStarts.ts`, after every read) gets an attention request as
  `sail`, once per hold and entry into Planned. The wait counts from when the task could first start (a blocker
  finishing, a flag turned On), and Pause Sail and the machine's quiet hours and caps start it again. A Planned task
  goes to a machine with Start planned or a pick in the panel (above), not at launch: a thread or session from the
  hand-off window on one the board still holds runs on this machine, so the window refuses one that would start its work, and lets planning it run here. Once a machine holds the task, its
  threads and sessions start there ([interactive work](#interactive-work)).
- **Handing over at launch** ([ADR 0020](../decisions/0020-code-location-and-session-location.md)). A thread or session
  started from the hand-off window, or a custom hand-off, on a **Backlog** task no machine holds that resolves to a
  machine hands the task there first (`integrations/fleet/launchOn.ts`, around `startT3Thread`, `startSession` and
  the custom hand-off launcher; not `start_task_thread`, which an agent calls). Before it hands over, `check` refuses
  with why: the machine isn't connected; the project's folder there is `not-set-up` or `missing` (as the machine last
  reported; not known yet is left to the hand-over); for a CLI session, a runner without `sessions` or no SSH route; for
  a T3 thread, a runner without `launchHandOver` or a T3 Code that can't start threads (`machineT3Unavailable`). Then
  `fleetSync.handOver` (as the user, `alone`: a flagged task's dependents follow only once the launch has started,
  `handOverDependents`), and the launch goes through the held routes. One launch at a time hands a task over; a second
  meanwhile is refused. A CLI session's input (its mode, images, workspace) is checked before the hand-over
  (`sessionLaunch.checkOnMachine`), so a launch refused anyway hands nothing over. A launch that fails after that takes
  the task back (`release`, by force when the machine doesn't answer) and the error ends "#N was taken back from
  engine."; a thread or session the machine did start before the failure stays there. The hand-off menu's entries for
  such a task are the machine's as for a held one (`sessionMachine`): its CLIs with why one can't open there, and its T3
  Code entry. The dialog's options for such a
  task are the machine's: the CLI session's as for a held task, and the T3 thread's from the machine's T3 Code by the
  board's project id (`POST /fleet/t3 {op: "projectOptions"}`, which the runner answers for a project it has with a
  folder). The task stays held in Backlog or Planned; a planning session there plans it on the machine, and its
  Sail starts it.
- **What the board shows.** The task panel's chip beside Status picks the machine before the task starts ("Run on
  devbox", dashed while this board still holds the task; a menu of the project's default and this machine, then the machines under **Ready** with the project's
  folder there, **Needs setting up** ("Not set up · Set up…") and **Can't be reached**) and, once held, is the hold
  ("On devbox", "On devbox · 2 waiting", "devbox · offline") with Pull back and
  [Reassign](#reassigning-a-task) in its popover. While a pick hands the task over it reads
  "Handing over to devbox…". Before the hold its tooltip says this board holds the task and that picking the machine
  again hands it over; the popover says whether a held task has started there (`heldSinceText`). The tooltip also names the
  folder the task works in there: the project's checkout as the machine last reported it (`useMachineProjects`), or
  the project's folder for a task that runs here; nothing while it isn't known. The hand-off window has the
  same choice in the strip under the composer, and it saves onto the task. A card's number carries the machine's
  prefix (`D182`): outlined for a task that will start there, tinted while held, with an amber dot while edits wait,
  greyed and struck through while the machine can't be reached, and as history once it is back
  ([where a task ran](#where-a-task-ran)). Project settings › General has Runs on, grouped the same way. All of it
  shows only once a machine is connected and the project has a folder. Each machine's state for the project comes
  from its Projects view (`useProjectCheckouts`, the cache entry the machine's card uses), through `machineOptionOf`
  in contracts (`MachineOption`: `ready`, `not-set-up`, `unknown`, `unavailable`, `offline`), and `runOnOptions` /
  `runOnGroups` in `runOn.logic.ts`.
- **Setting up from the menu.** Picking a machine under Needs setting up opens the machine card's Set up dialog
  (`components/task/RunOnSetUp.tsx`) with a line saying what happens next; the choice is saved (and, from the panel, the task handed over) only once the folder
  is set, and Cancel keeps the old one. A clone takes a while, so the choice waits in memory (`PendingRunOn`, in the
  app shell) and is saved once the machine reports the folder ready; a clone that fails or is cancelled drops it with
  a toast. Closing the tab before then drops it too.
- **A machine that can't be reached** greys the chip and the card's prefix, and the panel says since when, with Try
  now (`POST /api/fleet/:id/check`). The agent there carries on, so this alone is no attention flag; after five
  minutes it is ([disconnected machines](#disconnected-machines)).
- **What agents see.** `get_task` says `Machine: devbox (…)` for a task that will start on one (for a Backlog task, that
  a session the user starts on it from the board hands it there first; that the board holds it until then, so devbox
  can't change it, and that the user can hand it over from the panel), `Held by: devbox (…)` once it has (and that it
  comes back by itself once finished, or when the user pulls it back), and `Ran on: devbox` once it is back. The choice is
  the user's: an agent sets the machine they name and never picks one ([Machines](mcp.md#machines)).

### Tasks on a machine of Cortex

A machine of a [Cortex](cortex.md) keeps no copy of a task ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)).
Cortex is the one writer: every call an agent on the machine makes goes to it ([tools on a machine](#tools-on-a-machine)),
and what this section's siblings say of working copies, change logs, held edits and hand-backs is for a board on a
computer only, until #401 removes that role. On Cortex, `holds`, `fleetSync` and `remoteWork` are built with
`copies: false`.

- **The hold is where the task runs.** Starting a task, or a session or thread on it, records Cortex's `task_holds` row
  (`holds.place`, logged `handed_over`), with no prepare, confirm or copy behind it. The task's summary carries `hold`
  as on any board, the card and panel show `On <machine>`, and get_task says `Held by:` as where it runs. Edits apply on
  Cortex at once: `routeHeldEdits` isn't installed there, and nothing reads a log, sends edits, syncs references or
  reads branches.
- **Work carries the task.** Every run of a held task goes as a `project-run` job with `carriedTask` (the task's
  summary), and sessions, T3 threads, detached terminals, stops and clean-ups carry a `CarriedTask` (summary and
  project, `contracts/carriedTask.ts`). The machine maps the project to its own folder (`workingCopies.carried`), makes
  the epic branch from what came, and starts the run with the runner the task asks for (T3 Code or headless; a terminal
  runner becomes headless). What a run records of the task, its session or thread, comes back in the job's updates
  (`agentSession`, `t3Thread`) or in the answer (`MachineSessionResult.session`, `CarriedThread`), and Cortex links it.
- **Cortex's Sail runs every automation of the task.** `runsSail` is false for every machine on Cortex, and a runner of
  a Cortex stands in for no orchestration (`runnerPlacement` with `ofCortex`); see [Choosing a machine on
  Cortex](#choosing-a-machine-on-cortex) for which automations go where. Scheduled automations pinned to a machine stay
  there.
- **The machine's limits hold them.** An agent run of a task on a machine, or set to run on one, starts only when the
  machine's limits (**Limits per machine**, below), quiet hours and daily caps let it, by the machine's clock: the engine asks
  `machineAgentHold` for the machine `cloudPlacement.countsOn` names, starts included, though they hand the task over.
  The run counts toward that machine, not Cortex's own limits: while it goes, toward its concurrency by where the task
  is; for the caps, by `sail_runs.ran_on_id`, set as the run is recorded or sent (`sail.ranOn`, for a machine picked on
  Any machine) and kept when the task leaves the machine.
- **Review.** Cortex keeps a task's [review rounds](local-review.md#a-task-a-machine-holds): its watchdog nudges the
  task's T3 thread on the machine (`withMachineThreads` sends the message as a job), then runs the board reviewer there
  through the task-less operation `review.task` (`contracts/reviewJobs.ts`, `integrations/fleet/reviewOperation.ts`).
- **A moved or taken-back task is given up there** (`fleetSync.moveTo`, `release`). The hold moves to the new machine
  (logged `reassigned`) or goes (`released`), and the old machine gets a `lost_holds` row, which here only means "still
  to be told". It is sent `give-up` with the carried task (`giveUpThere`): it stops what runs and pushes what it has, as
  [below](#the-old-machine-gives-up), with no copy to drop, and its report removes the row; then Cortex cleans up its
  worktrees for the task. A machine that was away or didn't answer is told on its next read pass (`holds.toGiveUp`),
  and only a new Any-machine pick keeps off it until then (`holds.stillToTell`). Nothing else waits for it: the task
  went on at once, so `lettingGo`, which holds off Sail, merges and the card's "letting go" on a board on a computer,
  is empty on Cortex. Moving the task back to it first just deletes the row. The new
  machine starts from what was pushed. A hand-back of a finished task cleans up instead.
- **Its sessions' and threads' status is read from the machine.** Nothing on the machine links them, so before
  `handBackFinished` judges, Cortex asks for the status of the sessions and T3 threads linked to its tasks on that
  machine (`POST /fleet/links/status`, `LinkStatusRequest`), read there as the machine's own pollers read them
  (`agentSessions.statusOf`, `t3.threadStatus`), and stores each on its link. When the machine can't say, nothing is
  judged that pass.
- **A finished task is let go.** Once it is Done, Won't do or archived and nothing works on it there
  (`handBackFinished`, after each read pass, with no `releaseIfIdle` or freshness gate), Cortex sends
  `POST /fleet/tasks/:id/clean` (`CleanTaskRequest`: the carried task and the worktrees of its runs), and then drops the
  hold (`holds.unplace`, logged `released` with what was kept). The machine removes each worktree of the task under its
  worktrees folder that holds nothing unpushed or uncommitted and answers the rest (`runnerRelease.clean`); while a job
  runs for the task it answers `CONFLICT`, and Cortex tries again later, also when an away machine is back.
- **A replaced machine keeps its tasks.** [Replacing](#replacing-a-machine) it on Cortex moves nothing back: the holds
  stay with the machine, and a task that had started is flagged for attention as work that may be lost.

### Choosing a machine on Cortex

A [cloud server](cortex.md) has no computer of its own, so every task of its board needs a machine: its own `runOn`, or
its project's. No machine owns a task there. The pick only says where it will run
([ADR 0029](../decisions/0029-a-cloud-boards-pick-only-says-where.md)):

- **The task stays on the board until it starts.** The panel's pick sends `handOver` as ever, but `launchOn.choose` only
  saves it in the cloud, whatever state the machine is in, so an edit before the start never waits on a machine. The
  task goes to its machine when Sail starts it (`handOverFirst`) or when a session or thread is started on it from the
  board, Planned as well as Backlog (`handsOverAtLaunch(task, inCloud)`). Until then the machine can change freely;
  after that it is a [reassign](#reassigning-a-task).
- **No machine and no default** (`needsMachine`): the panel's chip and the card say "Choose a machine", and Start planned
  leaves the task in Planned. With Sail on for the task (its effective flag), the task [approved](cortex.md#approval) and a repository on the project, it is also
  in Needs attention (`choose_machine`, computed in `services/summaries.ts`). With Sail off it isn't: nothing is waiting.
  Nothing ever picks a machine for the user.
- **A chosen machine is the only one that may run it.** There is no fallback to another. To let the board pick, the user
  chooses [Any machine](#any-machine) instead, for the task, its epic or its project.
- **Which automations run.** Start planned, Review PRs, Fix PRs and Merge ready PRs act on tasks a machine holds or can be given
  (`CLOUD_MACHINE_AUTOMATIONS` in `sail/placement.ts`). Orchestrate, custom automations and other people's pull requests
  run [on the project's machine](cortex.md#work-without-a-task).

### Waiting for a machine

`machineWait` in contracts says why a machine can't take a task of a project now, from what it last reported: it is
offline (or no longer accepts the board), it needs an update first, the project isn't set up there, the board has no
provider switched on, or every provider the board uses is known not to work on it (`noProviderWorks`: a login out, a
CLI missing, T3 Code not connected). What the machine hasn't reported stops nothing. Null means it is ready. Free slots are not part of it: a task
that only waits for room is an ordinary Planned one (below). One function answers Sail, the MCP tools (`fleet.waitFor`) and the web app, so they never disagree.

On a cloud board a task in Planned whose machine can't take it says "Waiting for <machine>" with the reason, on the chip, on
the card and to agents. Start planned checks before it hands over (`canTakeNow` in `startOn.ts`) and leaves the task
alone, with no failed run. A machine that goes away during the hand-over ends the run skipped, with its key released
(`MachineWaitError`), so Sail starts the task once the machine is back. A local board keeps its rule: the run fails
with the reason, for the user to retry.

**Only as many as it has room for.** On a cloud board Start planned hands a machine no more flagged tasks than it can start
(`handsOverByRoom`, `machineRoom` in `startPlanned.ts`): its limit, less its runs and agents at work, the tasks it was
handed and hasn't started, and those on their way. The rest stay on the board, where they can be edited and set to another
machine, and go as room frees. Quiet hours and the daily caps aren't counted, since the machine goes by its own clock; in
them it holds at most that many unstarted tasks. A local board hands over every flagged task at once, since it may be off
when the machine has room.

### Any machine

On a [cloud server](cortex.md) a task can run on **Any machine** (`run_on = 'any'`, `ANY_MACHINE`): the board picks a
ready machine with room as the task goes, instead of the user naming one
([ADR 0039](../decisions/0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md)). A board at home has no
such choice: it refuses `any` (VALIDATION), and its epics have no Run on.

- **Where it is set.** On a task, on an epic and on a project, in the same Run on menus (`runOnOptions`, "Any machine"
  under the machines). The task's own choice wins, then its epic's, then its project's (`resolveRunOn(task, project,
  known, epic)` in contracts). An epic's choice is new: its panel header has a **Its tasks run on** chip
  (`EpicRunOnChip` in `RunOn.tsx`), which takes a machine, Any machine or none and never hands anything over. Changing it
  updates the cards of its tasks that haven't started, and is part of what the owner approves
  ([approval](cortex.md#approval)). An agent passes on `"any"` with `machine` only when the user says so
  ([Machines](mcp.md#machines)).
- **When it picks.** Only as the task goes, never in Planned: when Start planned hands it over (`handOverFirst`,
  `canTakeNow` and `handOverAtStart` in `startOn.ts`, through `pickFor` in `integrations/fleet/picking.ts`), and when
  the user starts a session or thread on it from the board (`launchOn.around`, which picks once and hands over to that
  machine). Start planned counts the picks already made in the same pass (`picksFor` in `sail/placement.ts`), so two
  tasks don't both take a machine's last slot (`withinRoom`).
- **What it picks** (`pickMachine` in `packages/contracts/src/machinePick.ts`). The candidates are the board's machines
  that could take a pinned task now: ready by [`machineWait`](#waiting-for-a-machine), with the project set up, a free
  slot by `machineRoom` and by what the machine said of itself, and the `goAhead` capability (an older runner is
  skipped as "outdated"). For Sail's start, a machine in its quiet hours or past its daily run or spend cap
  (`machineAgentHold`, by its clock and its runs Cortex counts toward it) is passed over too: Cortex starts the agent
  there itself. A session the user starts isn't Sail's, so its pick leaves them out (`byHand`). What it said counts only its agents at work, so the board takes off it the tasks it handed
  the machine that haven't started and those it counted out for it this pass (`machineRoomOf`'s `pending`, in
  `integrations/fleet/picking.ts`); otherwise a machine that says one free slot would win every task of a pass. It skips one whose fresh reading has its processor 95% busy or more, or 5% of its memory or
  less free. Of the rest it prefers, in order: always on over often offline; the most free slots; the most spare
  processor and memory; the name. A reading older than three minutes (`READING_STALE_AFTER_MS`), or none, loses ties
  and never skips a machine: its free slots are left out, and the board's room decides alone. The pick comes with its reason ("always on, unlike laptop (2 free slots)").
- **What a machine reports.** Its heartbeat over [its connection](#a-machine-that-connects-by-itself) carries `load`
  (`MachineLoad`): processor busy and count, free and total memory, read by `runner/load.ts`, and each board's store's
  free slots (`byBoard`): how many more tasks that store's Sail could start now by its own limits, quiet hours, caps
  and pause, less its agents at work, T3 threads and terminal sessions whose run ended included (`workingAgents`),
  within its turn of the machine's limit (`freeSlotsOnMachine` in `runner/share.ts`). They are keyed by board id, and
  `FIRST_STORE` for the store at the machine's own address. Each board keeps only its own store's (`ownReading`, by
  `addressOn`), so a machine whose Sail is held back for this board isn't picked for another board's room; with no
  store of the board there yet, it has none, and the board's room decides. `freeSlots`, the most of them, is for a
  board from before `byBoard`. The board keeps the last reading in memory with when it arrived, by its own clock
  (`integrations.fleet.reading`). A board before it ignores `load`; a runner before it sends none.
- **Always on.** `integrations/fleet/contact.ts` adds up, by the board's UTC day, how long each machine was heard from
  out of the time the board itself ran (`machine_uptime`, `fleet.noteUptime`). `alwaysOnFrom` counts a machine often
  offline when it was online for less than 22 of 24 hours on two of the last three days the board watched for at least
  12 hours. Until then it is always on.
- **The pick is not a choice.** It is kept in `machine_picks` (`services/machinePicks.ts`): the machine, its name, the
  reason, when, when it got the go-ahead, and the machines that dropped it. The task's setting still says Any machine,
  and `taskRunsOn` answers the picked machine while the pick stands. Each pick is logged (`machine_picked`, with
  `again` when it replaces a lost one), as are the go-ahead (`machine_go_ahead`) and a loss (`machine_pick_lost`), and
  the [Logbook](mcp.md) says them in words.
- **No machine to pick.** The task stays in Planned with no failed run, and goes once a machine can take it. The chip
  reads "Waiting for a machine" (short "Any") with each machine's reason in its title; `get_task` adds "It waits, as no
  machine can take it now: …"; the hand-off window's strip says "Any machine: none free". A start from the board is
  refused (CONFLICT) with "No machine can take #N now: <reason>" (`noMachine` in `integrations/cortex.ts`).
- **What the user sees.** Before it goes, the chip says Any machine, and the hand-off window's strip previews the pick
  ("Any machine: devbox", `GET /api/tasks/:id/machine-pick`, `useMachinePickPreview`, refreshed on `fleet.changed`).
  The hand-off menu offers that machine's T3 Code and CLIs (`sessionMachine(placement, preview)`), or says why no
  machine can take it. Once picked, the chip says "Going to devbox", then the held chip, whose title says why the board
  picked it, whose choice Any machine was, and which machines dropped the task. While a picked machine that hasn't had
  the go-ahead is away, the panel's callout says the board picks another after five minutes.

#### The go-ahead

A task the board picked a machine for is started there only once the board says so, so a machine the board gave up on
never starts it alongside another:

- **The hand-over says to ask.** `holds.prepare` sets `goAhead` on the `HandOverRequest` while the pick has no go-ahead
  yet, and the runner's working copy remembers it (`asksGoAhead` in `services/workingCopies.ts`).
- **The machine asks before its first start.** `askGoAheadFirst` (`integrations/fleet/goAhead.ts`) wraps the runner's
  start, for its Sail and the board's runs alike: it asks over the [bridge](#asking-the-board) (`goAhead {taskId}`), and
  starts only on `given`. No answer is a `MachineWaitError`, so the run ends skipped and is tried again; a refusal ends
  it `RunAbandonedError` with the board's reason. Given, it forgets the question and starts; later starts don't ask.
- **The board answers in one write** (`machinePicks.goAhead`): yes only while the pick names that machine and the
  machine holds the task, and then the pick is marked started and never moves again. Asked again by the same machine,
  it says yes again, so a lost answer costs nothing.
- **A start the user makes from the board** records the pick with its go-ahead at once: the board picked and handed it
  over in the same request. A hand-over or launch that fails clears the pick (`machinePicks.failed`), so the next start
  picks again. A session started on a task Sail already handed to its picked machine, which hasn't asked yet, gives the
  go-ahead before the launch is sent (`launchOn.around`), so the board can't also take it back and pick again once that
  session is going. While that machine isn't connected the session is refused instead, and no go-ahead is given: the
  task is still picked again if the machine stays away.
- **One pick per hand-over.** A pick is recorded only by the start that owns the hand-over (`HandOverOptions.owned`,
  called once `handOver`'s guard is passed), and never for a task a machine already holds: when Sail and the user start
  the task at once, the one that loses the race leaves the winner's pick, and the go-ahead it asks for, as they are.
- **Holding it again.** A machine that lost the task before its go-ahead is spared the wait for its copy
  (`lettingGo`) only until it holds the task again, picked or not: a later loss there is waited for as any is.
- **A restart mid-hand-over.** A pick is recorded before the hand-over is sent. When the board restarts before the
  machine took the task, `machinePicks.recover` (from `startWork`) drops each pick whose machine doesn't hold its task,
  so the task isn't kept on a machine that may not come back: the next start picks again.

#### A picked machine that drops out

A picked machine that is [disconnected](#disconnected-machines) before it asked for the go-ahead loses the task
(`services/disconnects.ts`, which asks `machinePicks.mustAsk` in the same write): the board takes the task back without it
(`holds.forceRelease`, as a [forced pull-back](#taking-a-task-back)), leaves it in Planned with its Sail flag as it was,
logs `machine_pick_lost` and adds the machine to the pick's dropped list. The next pass picks again, from the others. The
machine that lost it gives up its copy when it is back ([the old machine gives up](#the-old-machine-gives-up)), and its
question for the go-ahead is refused meanwhile; it can be picked again only once it has let go (`stillHasCopy`). A task
that already had its go-ahead is the machine's, as any started task is.

Work without a task (Orchestrate, custom automations, other people's pull requests) follows a project's Any machine too, and
can be set to it on the Sail page: each run picks a machine with the same rule as it is recorded, with no go-ahead, since the
server sends the job in the same step ([work without a task](cortex.md#work-without-a-task), ADR 0044).

### A machine's note and its limit

A machine can have a **note** (`fleet.note`, up to 120 characters, e.g. "strong GPU"), edited in its card in Settings,
Fleet. The Run on picker and `list_machines` show it. It is only words: nothing routes a task by it.

On a server with several boards the machine's limits are those of all its boards, and the table on its card has them
with each board's own ([a machine for several boards](#a-machine-for-several-boards)).

On a cloud board each machine also has its own **tasks at once** (Sail's `maxConcurrent`), editable in its card and in
the Run on picker. Both write the machine's Sail limits (`PUT /api/sail/fleet/:id/limits`), which the board stores and
sends to the machine with the rest of its [Sail settings](#sail-on-the-machine); the machine's own engine holds to it
(`sail/limits.ts`). Two machines can differ: ten on a desktop, two on a small server. A local board keeps the same
setting where it was, in Sail's settings.

A task-less scheduled automation's own machine pin is #184's, with Sail on the machine: a job today needs a held
task.

### Pulling a task back

`POST /api/tasks/:id/pull-back {force?}` (`fleetSync.pullBack`) is the user's way to bring a started task here. It is
refused (CONFLICT, naming the automation) while a run for the task is queued or going, so there is no agent on the
machine to stop; runs push their own branch. Otherwise it takes the task back as below (with `force` for a machine that
can't be reached, which the panel offers only then), sets the task to `here`, and fetches `origin` in the board's
checkout so the branch the machine pushed is here. A fetch that fails is logged, not fatal.

### Handing a finished task back

On Cortex there is no copy to hand back: Cortex cleans the task's worktrees on the machine and drops the hold ([tasks on a machine of Cortex](#tasks-on-a-machine-of-cortex)).

A finished task the machine holds comes back by itself, so it doesn't sit held for ever after its PR merged
(`fleetSync.handBackFinished`). Nothing about it shows but one Logbook line; there is no prompt, toast or confirm.

- **When.** After each read of the machine's log that left nothing more to read, the read loop runs a pass for that
  machine: outside `pump` (a release reads the log itself, so a pass inside it would re-enter), not awaited, and one
  at a time per machine (a call during one does nothing). It runs only for a machine that is connected, has the
  `releaseIfIdle` capability (an older runner's tasks wait for the user to pull them back), and is settled
  ([after a wake](#after-a-wake)): what is judged is the board's copy of each task.
- **Which tasks.** Each task the machine holds that is archived, Done (`handBack: "done"`) or Done as won't do
  (`"wont_do"`), or that has an archive, delete or move [waiting for it](#archiving-deleting-and-moving-a-held-task)
  (released with `ifIdle=1` and no `handBack`, so nothing is cleaned up there), and that nothing on the board's side
  still works on: no busy agent link (`agentAtWorkOn`, which
  includes a session on the machine, whose status travels), no board run queued or going, and no run
  [given up on while the machine was away](#a-machine-that-couldnt-be-reached) still to be corrected, since the
  correction may change the task.
- **How.** The release as [below](#taking-a-task-back), with `DELETE /fleet/tasks/:id?ifIdle=1&handBack=<reason>`
  (and `mergedHeads=<sha,…>`, the head commits of the task's merged PRs as the board polled them). The runner (`integrations/fleet/runnerRelease.ts`)
  refuses (CONFLICT) while a job for the task is going there (`jobs.runningFor`), a Sail run of its own or the
  board's is queued or going, or an agent is at work on it, and also while its own copy isn't finished: the board's
  copy may be behind (reopened there). A refusal is no failure: the task stays held and the board asks again after
  `HAND_BACK_RETRY_MS` (2 minutes). Other failures are logged. Once the hold has ended the board fetches `origin`, as
  Pull back does, but leaves where the task runs alone: a reopened task starts where it, or its project, is set to.
- **Cleaning up on the machine.** Before it releases, the runner reads the task's worktrees while it still has the
  task's rows (a release may drop them): its runs' `worktreePath` and the folders of its agent sessions whose process
  is gone (an open session, idle at its prompt, keeps its folder, and so does one whose status hasn't been read yet), only those inside its worktrees folder, never a
  project's checkout. Each goes through `removeWorktree` with the Sail and session branch prefixes: one with
  uncommitted changes is kept (`dirty`), and one whose branch has commits on no branch of `origin` too (`unpushed`),
  so a Won't do task's unpushed work is never lost, unless its tip is one of `mergedHeads` or behind one: a squash
  merge that deleted the PR's branch leaves its commits on no branch of `origin`, but they are in what merged, so
  such a worktree's branch is deleted by force (`mergedBranch`), which git's own merge check would refuse. Then it checks
  again that nothing started meanwhile, and logs `released` with `handBack {reason, kept}`.
- **What it says.** The board logs `released {machine, handedBack, kept}` as the machine: "devbox handed this back:
  done", with ". Kept 1 worktree there with work not pushed: <path>" when it kept any.

### Archiving, deleting and moving a held task

Archive, unarchive, delete and move to another project are the board's to do, and doing them under the machine would
take the task out from under it, so on a held task none is refused: each **waits** for the machine to give the task
back, and is then done (`services/heldIntents.ts`). Archiving a task's epic, moving it, or deleting it with its tasks
waits the same way for each held task it takes along. The same goes for every way in: the panel and card, a bulk
action, REST, and MCP (`update_task(archived | moveToProjectId)`), since `services/heldEdits.ts`
(`waitForHeldTasks`, board only) wraps `tasks.update`, `tasks.delete` and `tasks.archiveFinishedEpic`.

- **Recording.** The call records an intent in `held_intents` (the held task it waits for, the task it is done to,
  the action and its arguments, who asked and when; one `group_id` for rows recorded together), logs `intent_waiting`
  on the target, and returns at once: an update returns the task's detail with what it asked still undone, and a
  delete returns `{deleted, waiting}`. The rest of an update goes to the machine as any edit does, in the same write:
  an update whose other fields are refused leaves nothing waiting. What would be refused once the task is back is
  refused now: an epic with open tasks, a move into an epic of another project or an archived one. So is any of them
  on a machine without the `releaseIfIdle` capability ("<machine> runs a version that can't give #N back by itself;
  update it, or take #N back first"), since nothing would take the task back for it. Asking again for what already waits changes nothing; a new move replaces
  the one waiting; unarchiving, or moving back to the task's own project, takes the waiting one back
  (`intent_cancelled`).
- **Carrying out.** Whenever a hold ends, whatever ended it, `heldIntents.applyDue` does what waited for tasks no
  machine holds any more (after each read of a machine's log, a release, a pull-back, a machine's removal, and once
  when the board starts), in the order asked, through the ordinary services (now unheld, so nothing waits again).
  For an epic's action it waits until the last held task of its group is back. One that can't be done any more
  (the epic got an open task meanwhile) logs `intent_failed` with the reason. The board takes the task back for it in
  its [hand-back pass](#handing-a-finished-task-back), with `ifIdle`: while the machine is online that is within a
  pass, once nothing works on the task there; while it is offline, after it is back. A **pull-back by hand**, by force
  too, does it right after the release: deleting a task whose machine is offline offers **Take it back without
  <machine> and delete now**, which deletes, then takes it back by force. With the task goes its Logbook, so there the
  machine's unsent changes are lost, which the warning says.
- **Not carried out.** A task moved to another board while held drops its intents with its hold
  (`transfers.applyTransfer`). Like `task_holds`, `held_intents` isn't in a backup, and a restore clears it.
- **Seeing and cancelling.** `TaskHold.intents` lists them on the held task; an epic waiting for held tasks of it
  has `TaskSummary.waitingOnHeld` (the action, the held tasks, their machines), shown as the same badge on its card,
  a line with **Cancel** under its panel's header, and "Waiting for #3 to come back from engine: archive" in
  `get_task`. The card shows the number's warning dot and an
  **Archiving**, **Moving** or **Deleting** badge where **Archived** goes; the hover and the panel's chip count them
  with the edits waiting; the chip's popover lists each with **Cancel**
  (`DELETE /api/tasks/:id/held-intents/:intentId`, or `?action=` on `/held-intents` for the toast's Cancel).
  `get_task` says "Waiting for <machine>: archive".
- **Moving to another board** is made on the other board, which can't reach this one's machine, so it can't wait:
  the board publishes who holds what (`heldBy` in `machine.json`), and the other board's Move tasks dialog refuses
  the move with "<machine> holds it there: take it back from <machine> on that board first".

#### Archiving or deleting a project with held tasks

A project's archive or delete waits the same way, for every task of it a machine holds; `waitForHeldTasks` wraps
`projects.update` (`archived: true`) and `projects.delete` too. It records one intent per held task in one group
(`archive_project` or `delete_project`, the task itself as the target and the project in `args.projectId`, so
`held_intents` needed no migration), logs `intent_waiting` on each held task (a project has no Logbook of its own),
and returns at once: `DELETE /api/projects/:id` answers **202** with the project instead of 204. The last held task
back carries it out through the ordinary `projects.update` / `projects.delete`, so tasks made in the project meanwhile
go with it, and a project already gone or archived leaves nothing to do. Each pass does every released task's own
actions before any project's, whatever order they were asked in, so a task moved out of the project meanwhile leaves
before the delete, even when several holds end in one pass (a machine removed, a restart);
and it is done even when a held task's own delete went first and took its rows with it.

- **While it waits** the project carries `waiting` (`ProjectWaiting`: archive or delete, the held tasks with their
  labels and machines), derived in the projects repo on every read, so the board, REST and `project.upserted` all
  have it. The lane stays on the board. Project settings shows "Deleted once engine gives back #12 and #E5" at the
  top of its Danger zone with **Cancel** (`DELETE /api/projects/:id/waiting`), the archive toast and the delete
  dialog say it will wait, and each held task's card and chip show it as **Archiving** or **Deleting** with
  **Cancel**, which takes back the whole group.
- **Asking again** changes nothing; a delete replaces a waiting archive, and an archive while a delete waits changes
  nothing. Unarchiving the project takes a waiting archive back (`intent_cancelled` on each held task).
- **No more hand-overs.** Handing another of its tasks to a machine is refused while it waits ("#4 isn't handed
  over: its project is archived once #1, #2 are back from engine…"), so the wait can't grow without end. Moving one
  of its held tasks to another machine for a session is refused too (`moveCheck`, reason `project`): the pull-back
  would archive or delete the project under the session.
- A machine without `releaseIfIdle` is refused as for a task. A board's own runner (ADR 0017), which has no hand-back
  pass, still refuses a project with held tasks ("take them back first").

### Where a task ran

A task keeps the last machine that held it (`tasks.ran_on_machine_id`, `_name`, `_prefix`; `TaskSummary.ranOn`),
written at each hand-over (`holds.confirm`) and for a task made on the machine, and never cleared by a release. The
card's number keeps the machine's letter as history once nothing holds it (the web's `ran` placement: the letter in a
softer violet, no pill), unless it is about to start on a machine, and the panel's chip reads "Ran on devbox" as plain
text while the task can't be pointed elsewhere. The name and prefix are copied, so the history reads the same after
the machine is removed; a backup leaves out only the machine's id, which means nothing on another board.

### Taking a task back

`DELETE /api/tasks/:id/hold` sends the edits still waiting, then asks the runner to release. The runner appends
`released` with the last state, turns its copy into a reference (or drops it, when no held task points at it), and
the board ends the hold when it applies that entry, after everything before it. With `{"force": true}` the board
doesn't wait: the hold ends at once, the queued edits stay as the task's state, and the machine has lost the task: what
it changed since it was last read goes in the Logbook ([late updates](#late-updates)), and it
[gives its copy up](#the-old-machine-gives-up), now or when it is next reached. Removing a machine takes back
its tasks by force, each logging its own `released` event with `forced: true` (actor `user`), before the machine is
forgotten; nothing is heard from it after that, so there its unsent changes are lost.

**Waiting for it to let go.** After a take-back by force, the machine may still have its copy, and its agent or its Sail
may still be at work on it. Until it lets go, the board's Sail leaves the task alone (`boardPlacement.owns` asks
`holds.lettingGo`), and the task's `lettingGo` names the machine: the panel says "Waiting for engine to let go", with
**Merge now** when the task's PR is ready and **Remove engine…**. Once that is all that stops a merge, the task is also
flagged (`machine_letting_go`). The Merge button warns while it waits, and `merge_task_pr` refuses
([GitHub PRs](github-prs.md#merge_task_pr)). The wait is the `lost_holds` row, which ends when the machine's log releases the task
after it [gives its copy up](#the-old-machine-gives-up), when its log, read to the end, no longer lists the task (its
database was replaced), when it is [replaced](#replacing-a-machine), or when it is removed. Never by time: silence doesn't
say whether its agent stopped, so the [five-minute disconnect](#disconnected-machines) doesn't end it.

A machine refuses to give a task back, or up, while its own Sail is merging it: "engine is merging #12's pull request
(Sail); take it back once that's done". A refused give-up is asked again at the board's next read. The board refuses to
hand a task over while it is merging it ([GitHub PRs](github-prs.md#merging)).

A held task is in the `busyTaskIds` its board publishes with its backup, and in `heldBy` with
its machine's name, so another board won't [move it](backup.md#moving-tasks-between-machines) and says which machine
to take it back from.

### Disconnected machines

A machine the board hears nothing from for five minutes (`DISCONNECT_AFTER_MS`) is **disconnected**
([ADR 0028](../decisions/0028-a-lost-machines-tasks-are-reassigned-by-hand.md)). `integrations/fleet/contact.ts` keeps when
each was last heard from, whichever route it uses: its heartbeat, the answer to any call (the open read of its log ends
every 8 seconds), a check of its link. It looks every 15 seconds.

- **In memory.** A board that starts has heard from nobody, so every machine gets the five minutes again. So it does
  when a look comes over a minute late: the board's own computer slept, not the machines.
- **What follows** (`services/disconnects.ts`, one write): `fleet.disconnected_at` is set, and each unfinished task the
  machine holds gets a `machine_disconnected` attention reason ("devbox is disconnected", dismissed for as long as that
  disconnect lasts), Sail turned off (an ordinary [edit](#edits-from-the-board), which waits for the machine) and a
  `machine_disconnected` Logbook entry. The panel's callout adds what the user can do, and that Sail is off while it is.
- **The task stays the machine's.** Nothing starts on it elsewhere, and nothing takes it over. The one exception is a task
  on [Any machine](#a-picked-machine-that-drops-out) the machine was picked for and hasn't had the go-ahead for: the board
  takes it back and picks again. The user waits,
  [reassigns it](#reassigning-a-task) or [takes it back](#taking-a-task-back).
- **When it is heard from again** the flags go and `machine_reconnected` is logged. The log's replay catches up as after
  any outage. Sail stays off until the user turns it on.
- **No notification.** Contact is lost whenever a laptop sleeps, so there is the card's flag and no more.

### Reassigning a task

On Cortex the task moves at once, and the old machine is told to stop and push ([tasks on a machine of Cortex](#tasks-on-a-machine-of-cortex)).

`POST /api/tasks/:id/reassign {machineId}` (`fleetSync.reassign`) moves a held task to another machine. In the panel it
is **Reassign to <machine>…** in the held chip's popover, with one entry per other machine (off with why, as in the
Run on menu) and a confirmation. Only the user does it: no tool and no automation. On a cloud board the server holds
everyone else to that, with `NEEDS_APPROVAL` ([Approval](cortex.md#approval)).

```text
 board                          old machine                    new machine
 checks the new machine
 POST …/give-up  ─────────────► stops, pushes what is left        (only when it answers)
 reads its log to the end ◄───
 POST /fleet/tasks {fork} ──────────────────────────────────► makes the fresh branch on origin, takes the task
 the hold moves, in one write ◄─────────────────────────────
 POST …/give-up, DELETE ──────► drops its copy                    (or with its next read, once it is back)
```

- **Refused before anything is stopped**: a finished task, one no machine holds, a hand-over already going, and a new
  machine that isn't connected, can't take a fork (the `reassign` capability), hasn't the project set up, or
  hasn't given up this same task from an earlier time.
- **An old machine that answers** finishes first, so the new one starts from all its work. If it can't let go, the
  reassign is refused and the task stays. One that goes away in the middle is treated as away from the start: when a
  request to it fails, the board checks the connection before it decides which of the two it is.
- **An old machine that is away, or too old for the call**, isn't waited for.
- **The hold moves in the write that confirms the new one** (`holds.confirm` with `from`), so the task is never
  unheld. The old machine's loss is noted in the same write (`lost_holds`), its runs for the task end on the board, and the Logbook gets
  `reassigned`. The task runs on the new machine from then on (`run_on`).
- **When the new machine can't take it**, the task stays where it was, and an old one that had stopped is told it keeps
  the task (`DELETE …/give-up`). If that doesn't reach it, or the board went down in between, its log still names the
  task among those `leaving`, and the board tells it with that read: until then nothing would start on the task there.
  What it stopped, pushed and kept is logged all the same (`machine_gave_up` with `stays`), and the error says when an
  agent was stopped: nothing starts it again by itself.
- **Sail's flag isn't touched.** After a disconnect it is off, so the user turns it on, or starts a session, for the
  work to go on.

### Handover branches

Two machines don't work on one branch. The hand-over of a reassign carries a `fork` (`HandoverFork`): the branches the
work may be on, likeliest first, and the task's open pull requests.

- **Also after a take-back by force.** A task [taken back](#taking-a-task-back) without its machine and then handed to
  another is forked the same way, as long as the lost machine hasn't given it up (`forkFromLost`, `lost_holds.forked`):
  it may still push. One that can be reached gives it up first, and then there is nothing to fork for. The board itself
  makes no fork when the user goes on with such a task on the board's own computer: they share the branch, and whichever pushes second is
  refused by origin, never forced. Handing it on then starts from what was worked on there since: the branches of links
  newer than the loss come first, before the lost machine's and its pull request's, which stays linked.
- **Which branch.** An open pull request's head, or the fresh branch of an earlier hand-over; then the one the old machine names as it lets go (`GaveUp.branches`, the
  newest session or thread first, whichever just got work), or for one that is away the one its work was last seen on;
  last what else the task's links name. A branch the board remembers whose pull request has merged or closed since comes after all of these.
  The board asks a connected machine every 3 minutes which branch each unfinished task is on (`readBranches`,
  `task_holds.branch`), since an away one can't be asked. The default branch and an epic's integration branch are bases
  and are never forked or pushed to.
- **The fork** (`integrations/fleet/handoverFork.ts`). The new machine takes the first of them that origin has, as it is
  there now, and pushes a new branch at that commit: `<old branch>-<machine>`, with a number when that is taken. The push
  is a plain one. If origin can't be read or refuses it, the hand-over fails and the task stays. When another of the
  branches goes on from that one, the fork is made at the furthest: a session works on a branch of its own, and what it
  hadn't pushed to the task's branch goes to that one as its machine lets go. Another pull request's branch doesn't
  count. A branch that is still where its pull request merged (`mergedHeads`) is passed over: its work is in the base.
- **Nothing pushed yet.** There is nothing to fork: the next agent starts a new branch from the task's usual base.
- **The working branch** is on the task (`working_branch_json`, `WorkingBranch`): its name, where it was made from and the
  branches it replaces (`retired`). It travels in the task's state. Agents read it as `Branch:` in `get_task` and in the
  hand-off prompt, with the old ones they must not push to, and the hand-off dialogs
  [offer it first](agent-handoff.md#the-tasks-branches) and leave the old ones out. Once its pull request has merged, with
  none open from it, it is over (`activeWorkingBranch`): what is left of the task starts on a new branch, as any task's.
- **The pull request follows.** For the open one from the old branch the new machine opens one from the new branch, with the
  same base, title, text and draft state (`GitHost.continuePr`), and links it in the old one's place. The old one stays
  open on the host and is named in the Logbook, but isn't the task's any more, so nothing merges or fixes it. One
  that can't be opened is a note for the next agent. It happens once the board has read that the branch was made, so a
  slow host holds nothing up and a hand-over that was called off leaves no pull request.
- **Any other pull request of the task** stays linked with its branch as it is: one from another branch (a stacked one),
  or in another repository. Only one branch is forked.
- **The old branch stays as it is**, a record only its own machine adds to. The Logbook has `branch_forked`.

### The old machine gives up

A machine that loses a task without a [release](#taking-a-task-back) is told with `POST /fleet/tasks/:id/give-up`, then
to drop its copy: at once when it is connected, else as the board next reads its log, which names the task as held
there. Asked twice it answers the same (`GaveUp`, by its id), so a lost answer costs nothing.

1. **Nothing new starts on the task** there (`working_copies`' leaving mark), and what is going is
   [stopped](#stopping-a-running-task).
2. **What wasn't pushed is** (`integrations/fleet/leftovers.ts`): in each worktree made for the task, uncommitted work is
   committed as `wip: what <machine> had left`, and commits origin doesn't have go to the branch they were on. Past the
   project's hooks, which check finished work. Never by force, and never to the default or an integration branch. A
   branch started from another task's tracks that one; its work goes to its own name.
3. **What can't be pushed stays on the machine**, and is named with its folder and why: the branch on origin has
   other commits, a merge was half done, a worktree is on no branch, origin refuses. New files that look like a secret
   (`.env`, a key) or are over 5 MiB are never committed, also when the agent had staged them. A worktree somebody made by hand, and the project's own
   checkout, are the user's: work there is named, never committed.

The board writes the report down as `machine_gave_up`: what was stopped, what couldn't be, each branch with the commits
pushed, and what was kept. With nothing to say, it writes nothing.

### Late updates

Until it has given a task up, a machine may go on logging changes to it, and it may have hours of them from while it was away.
None are applied. `lost_holds` has the task as the machine last had it, without edits made on the board that never
reached it (`task_holds.base_json`), and each late entry is compared with that, then with the one before it
(`services/lateUpdates.ts`). The differences go in the Logbook as
`late_update_refused`: steps marked, and in full the notes, descriptions, review findings and handover it wrote. `get_task` shows them
uncut to the next agent, as it is the only place they are. Usage still counts, and the machine's Sail runs are kept, without their flag. The row
goes with the machine's `released` entry, or once the machine no longer lists the task.

### Stopping a running task

`integrations/stopTask.ts` ends what works on a task on this computer and answers what it stopped and what it couldn't
(`StoppedWork`). A give-up uses it, and `POST /fleet/tasks/:id/stop` alone, which leaves the task held
(`fleetSync.stopHeld` on the board). On a Cortex the connected app's `stop_task` calls it, once it has turned Sail off for
the task ([cortex.md](cortex.md#what-the-app-is-offered)); no button does yet.

| What | How it is stopped |
| ---- | ----------------- |
| A Sail run, the board's or the machine's own | Its process is ended, and the run ends as stopped |
| A command, script or job, the board's or the machine's own Sail's | Cancelled, as from the board |
| A T3 Code thread in this machine's T3 Code | Interrupted; the thread and its worktree stay |
| A CLI session in a worktree made for an agent | Its process is ended ([agent sessions](agent-sessions.md#ending-a-session)) |
| A session in any other folder, or one an app runs | Left, and named: it may be the user's own |

### Projects on a machine

Each of the board's projects has one folder on each machine, which the user chooses there
([ADR 0019](../decisions/0019-user-chosen-checkout-per-machine.md)); a runner never clones on its own. A Cortex project
with no repository is a folder on one machine instead ([projects by machine and folder](cortex.md#projects-by-machine-and-folder)):
the board sends that folder with the project to its machine only (`CopiedProject.folder`), which adopts it
(`workingCopies.folderProject`), and no other machine is set up for it. The runner
records it with its copy of the project (`copied_projects.checkout`, as resolved when chosen) and that record is the
truth; the board keeps what the runner last reported in memory, from `checkouts` in `/fleet/status`, beside
`pushes`, so it is in no backup.

| State        | Means                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------- |
| `ready`      | The folder the user chose is there                                                            |
| `missing`    | It was chosen and isn't there any more                                                        |
| `not-set-up` | None was chosen, including a project the runner cloned by itself before ADR 0019             |
| `unknown`    | The board's only: not heard from the machine since it started, or a runner without `checkouts` |

**Setting one up** (`integrations/fleet/projects.ts` on the board, `projectFolders.ts` on the runner):

- `GET /fleet/projects?remote=host/owner/repo` answers the runner's checkouts and, with `remote`, the clones of
  it under the home folder of the user it runs as: a breadth-first walk at most four folders deep, 4,000 folders and
  two seconds, eight answers, that skips hidden folders, symlinks and `node_modules`-like ones, reads `origin` from
  `.git/config` without running git, and doesn't descend into a repository.
- `PUT /fleet/projects/:id {project, path, dryRun}` checks the folder and, unless `dryRun`, records it. The folder
  must be absolute once `~` is expanded, is resolved through symlinks, may not be inside the runner's data dir or
  worktrees nor hold them, and must be the top of a main checkout (not bare, not a linked worktree, not a folder
  inside a repository) whose `origin` (as configured, not as an `insteadOf` rewrite sends it) names the same
  `host/owner/repo`. Each refusal is a sentence the dialog shows as it is.
- A project the runner hasn't got is made there (`adoptProject`). One it has is moved (`projects.update` of its
  `workspaceRoot`), never made twice, and only while the runner holds no task of it and runs no Sail run for it.
- A clone is the task-less operation `project.clone` ([jobs without a task](#jobs-without-a-task)): into a folder
  that doesn't exist or is empty, outside the runner's own, from a URL that names the same repository over https,
  ssh or git (nothing git would read as an option or a command), with prompts off. git's progress lines reach the
  board at most once a second, and a clone that fails or is cancelled leaves nothing behind. The board then sets
  the clone with the `PUT`. The URLs it offers are the board's own `origin` and the same repository over the other
  transport, the one other projects on the machine already push over (`pushes`) first.
- The board sends what it calls the machine (`machineName`) with a hand-over and a set-up, so the runner's sentences
  name it as the user does.

**Forgetting one** (`machineProjects.forget`, `DELETE /fleet/projects/:id?machineName=`): when the board no longer has
a project, because it was deleted or moved to another board of the server ([Project moves](project-moves.md#machines)),
it asks each machine whose report lists it to forget it. The runner (`workingCopies.forgetProject`) drops the mapping and
deletes its project, or only clears the project's folder while a task is still in it, so the folder stops being that
board's store's and a call naming only the folder goes to the board that has it now. It refuses while it holds a task
of the project or runs Sail for it ("engine holds #E3 of App, so it keeps the project's folder for now"), and answers
204 for a project it never had. The board never throws for it: the sentence is logged, or shown on the move's result; a
runner too old for the route answers 404, read as "update it". The board looks again on `project.deleted` and on each
machine report (`fleet.changed`): a project a report still lists and the board doesn't have is asked for again, at
most every ten minutes per machine and project, so a machine that was away, refused, or has since been updated forgets
it too.

**Handing a task over** (`POST /fleet/tasks`) needs it: a runner refuses a project with a repository and no folder
("App isn't set up on engine: choose its folder there under Settings › Fleet › engine › Projects") or one whose
folder is gone, and nothing is handed over. A project with no repository needs no folder. A task the runner already
holds keeps the folder it had; only a new hand-over needs one. A scheduled automation pinned to the machine waits
for its project to be set up there.

**Versions.** A runner says `checkouts` among its capabilities. A board refuses to hand a task to a runner without
it ("runs a version that clones projects by itself; update it first"), sending nothing, and shows its Projects as
blocked; a runner refuses a hand-over without `checkouts: true` from an older board ("update the board").

**A board's own runner** ([below](#a-board-that-is-also-a-runner)) is unchanged: it doesn't say `checkouts`, refuses
`/fleet/projects`, and still clones a project the first time (a hand-over, a pinned automation, or a cloud board's run without a task) into
`<data dir>/repos/<host-owner-repo>` (`checkouts.ts`): its routing tells its agents apart by its data dir.

A task made on the runner names its project the same way (the board's id, else its repository), which is how the
board finds its own.

### A project's checklist

What a project needs on a machine beyond the machine's own tools ([Ready for](#ready-for)) depends on its stack: a
pnpm version, a Node version, a Rust toolchain. Engine had no pnpm, and the agent on #198 fell back to
`npx -y pnpm@11.10.0`. So each project has a checklist of **checks**, which an agent proposes once from the
repository and the board then runs on every machine the project is set up on, with no agent
([ADR 0021](../decisions/0021-project-checks-are-typed-and-accepted.md)).

```text
 board                                                          runner
 the user sets the project's folder up on a machine
   └─ no checklist yet: the Project checklists operation reads the board's checkout ─► drafts on the project
 the user accepts each draft (PUT /api/projects/:id/checklist)
 every 10 minutes, on demand, after an edit, when a folder is set
   └─ remoteWork.taskless(project.checks, accepted checks) ──────► each program found on a login shell's PATH,
        ◄── what each run showed                                  run without a shell, 15 seconds each
   judged against the checklist as it is now (evaluateCheck)
```

**A check** (`ProjectCheck` in `packages/contracts/src/projectChecks.ts`) is typed, never a command line:

| Field                  | Means                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| `label`                | What it checks, in a few words ("pnpm 11")                                                  |
| `program`              | A bare name on the PATH (`CHECK_PROGRAM`): no folder, so nothing from the checkout runs      |
| `args`                 | Up to 8 plain arguments (`CHECK_ARG`: letters, digits and `. _ : = @ + , -`, so no path)    |
| `expect.exitCode`      | The exit code it must end with                                                              |
| `expect.minVersion`    | The lowest version the first `x.y.z` it prints may be ("24", "11.2"); null for none         |
| `expect.stdoutMatches` | A regular expression what it printed must match (stdout, else stderr); null for none        |
| `fix`                  | Text the user copies to fix it, shown only while it doesn't pass; the board never runs it    |
| `accepted`             | False for the agent's drafts, which never run                                               |

Beyond its shape, a check **only asks a tool for its version or a package manager for one setting** (`checkRefusal`,
an allowlist by program and arguments): `<program> --version` or `-version`, `<program> version` for `go`, `docker`,
`deno`, `helm`, `kubectl`, `terraform`, `dotnet` and `npm`, and `<npm|pnpm|yarn|bun> config get <name>`; never no
arguments or `-v`. Every schema a check passes through holds it (the agent's answer, the save route, the stored list),
and so does `project.checks` on the machine ([ADR 0021](../decisions/0021-project-checks-are-typed-and-accepted.md)
says why). A stored list keeps its other checks when one no longer passes (`readChecklist`).

The checklist (`projects.checklist_json`, migration 065) holds up to 20 checks, whether it is on, when an agent last
proposed checks and the **stack fingerprint** it read then. It is written only through the board's REST routes;
`projects.update` doesn't take it and no MCP tool writes it, since what runs on the user's machines is theirs to choose.

**Proposing checks** (`integrations/projectChecklist.ts`) is the `projectChecklist` operation (Settings → Agents →
Models → Board tools, light tier by default): read-only, isolated and under the untrusted lockdown, since a
repository's files are text anyone with commit access wrote; in the board's checkout of the project; with a $0.25
budget and four minutes; ephemeral, its cost recorded as the board run `checklist` (Usage and Stats show it as
Project checklists). It starts by itself the first time a project with no checklist is set up on a machine
(`projectChecks.checkoutSet`, from Set up and after a clone), and again only on Regenerate. Its answer is read row by
row against the same rules as the user's checks: a row that breaks them is dropped and counted (`generation.dropped`),
and a run whose every row broke them fails with that. A proposal keeps at most 10 checks (`PROJECT_PROPOSAL_MAX`), and
the list at most 20; what doesn't fit is counted apart (`generation.capped`), and the page says both. What is kept
goes in as drafts (`proposeChecks`): the user's accepted checks stay, the drafts from before go, and a proposal that
repeats an accepted check is left out.

**Running them** is the task-less operation `project.checks` ([jobs without a task](#jobs-without-a-task)), scoped to
the project, so it runs in its checkout there. The runner finds each program on the PATH a login shell has (the
readiness check's shell, with `EXTRA_PATH` in front; `createLoginPath`, read at most once a minute; the server's own
on Windows, with `PATHEXT`), runs it with no shell and 15 seconds at most, one after another, and sends back whether it
was found, its exit code, the start of its stdout (2,000 characters) and the end of what it printed. A Windows `.cmd`
or `.bat` (npm's and corepack's shims) runs through `cmd.exe /d /c`, which the argument rules keep from reading
anything as syntax. Nothing a check runs may install: corepack's download, its prompt and its auto-pin are off
(`COREPACK_ENABLE_NETWORK=0`, `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, `COREPACK_ENABLE_AUTO_PIN=0`), and so are update
notifiers. With them off, `pnpm --version` in a project that pins a pnpm corepack hasn't got fails, which is the
answer: that pnpm isn't there.

**Judging** happens on the board (`evaluateCheck`), against the checklist as it is now: `missing` (not on the PATH),
`failing` (another exit code, a lower version, output that doesn't match), `unknown` (no answer within 15 seconds,
or not run since it was accepted or its program or arguments changed), else `ok`, each with a sentence. A changed
expectation reads at once; a changed program reads "Not checked yet" until it runs again, which a save starts. The
version and the regular expression are looked for in stdout first, then in the end of what it printed, stderr
included, since some tools report there (`java -version`).

**The schedule** (`integrations/fleet/projectChecks.ts`) looks every minute, with background work on, for a
project with accepted checks and a machine where its folder is `ready`, connected and not a board's own runner, last
tried over 10 minutes ago. `POST /api/projects/:id/checklist/run` runs them now, and so do every save, a folder just
set and the card's Check now (`POST /api/fleet/:id/project-checks`, every project on that machine). Asked again
while a run is going there, the board runs once more when it ends, with the checklist as it is then: the run going
was sent what was accepted when it started. Results are kept in memory on the board, like the checkouts, and each run
publishes `fleet.changed`. A
runner from before #228 refuses the operation ("doesn't know the operation \"project.checks\"; update it"), which
shows as the machine's `error` for the project.

**Out of date.** The fingerprint (`integrations/stackFingerprint.ts`) is a hash of which lockfiles the checkout has
(by name: their contents change with every dependency bump), the contents of its version files (`.nvmrc`,
`.tool-versions`, `mise.toml`, `rust-toolchain.toml`, …) and CI workflows, and package.json's `packageManager`,
`engines` and `volta`, and go.mod's `go` and `toolchain` lines. When the board's checkout no longer matches the one the
checklist was proposed from, the view says it may be out of date (`stale`). Only the board's checkout counts: it is
what Regenerate reads, so Regenerate clears it; a machine's checkout on another branch is that machine's business.
Nothing proposes checks again by itself.

| Route                                       | Does                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| `GET /api/projects/:id/checklist`           | `ProjectChecklistView`: the checklist, the agent's run, `stale`, each machine's rows |
| `PUT /api/projects/:id/checklist`           | The user's whole list (`SetProjectChecklistInput`); a check without an id is new |
| `POST /api/projects/:id/checklist/generate` | Regenerate: an agent reads the repository again (202)                     |
| `POST /api/projects/:id/checklist/run`      | Runs the accepted checks on each machine now                             |

`GET /api/fleet/:id/projects` gives each project's rows on that machine as `checks` (null while the checklist is
off or has no accepted check, or the folder isn't set up there).

**Where it shows.** Settings › Projects › **Checks on each machine** (`ProjectChecklistSection.tsx`, for a project with
a folder): Regenerate and the on/off switch, the agent's run and the out-of-date callout, then the checks, drafts dashed
with Accept / Edit / Discard, accepted ones with a badge per machine. On a machine's card, the project's row in
[Projects](#projects-on-a-machine) gets a badge (`checksBadge`: "2 of 3 checks pass") and Show checks; a check that
fails or is missing joins [Ready for](#ready-for)'s Needs you (`projectNeeds`), named with its project and with its
fix to run in the project's folder there. There is no tile per project: the list grows only with what is wrong.

### Work on the machine

On Cortex every run of a task is a `project-run` job that carries the task, as the machine keeps no copy ([tasks on a machine of Cortex](#tasks-on-a-machine-of-cortex)).

A task a machine holds is worked on there, with the code a board runs locally. A machine that runs Sail itself
(the `sail` capability) decides its own runs ([below](#sail-on-the-machine)); for a runner from before
that, and for what the board starts by hand, the board decides and sends the work as a job:

```text
 board                                                    runner
 engine: a run for a held task
   └─ remoteWork.runner ──POST /fleet/jobs {run}──► jobs: started in the background
        │ ◄──GET /fleet/jobs/:id?after&wait── updates (session, worktree, model), then the result
        ▼
   the board's run row                                createSailRunner: worktree, push guard, run tokens, CLI
```

**Jobs.** `POST /fleet/jobs` takes `{id, kind, taskId, params}` and answers at once; the work goes on in the
background (`integrations/fleet/jobs.ts`). The board reads `GET /fleet/jobs/:id?after=<seq>&wait=<ms>`, held
open up to 8 seconds while nothing is new, until the job is `done` or `failed`, then deletes it. The same id sent
twice starts one job. Jobs are in memory, and a run's outcome is also in the runner's record of the run (below):

- A runner that restarted while a job was going answers that it was cut short, and the board fails the run with
  "<machine> restarted while this was going". A job for a task can't be cancelled; one
  [without a task](#jobs-without-a-task) can.
- A machine the board can't reach is asked again (2 seconds, doubling to 30) until it has been silent for 15
  minutes (5 for a command or a script), counted from its last answer and not from when the job began: a link that
  drops late in a long run costs nothing. The silence is the board's own awake time (`integrations/fleet/silence.ts`):
  the waits between tries plus what each failed request took, at most its timeout. A board that slept for hours
  mid-job (an idle suspend) hasn't heard hours of silence, and its first failed read after waking costs seconds. The
  first failure after an answer has the link try its routes at once (`machines.check`), since after a suspend an ssh
  tunnel can keep its local port with nothing behind it. While the machine's link is still making its first try of
  its routes (`connecting`: a board just booted, a machine just added) the tries don't count towards the 15 minutes,
  only towards a bound of 30 minutes (`COMING_UP_MAX_MS`). A link that has tried every route and failed
  (`unreachable`: the machine is off, the network is down) counts like any other silence, so a machine that is gone
  fails a run within its grace. A tunnel opening again after a resume usually takes a minute or two of that grace,
  which counts in awake time. The job goes on there meanwhile, and what the agent does to the task arrives through the log either way. The run's own timeout is
  kept on the machine, which stops the agent.
- Once a run's job has ended there, done or failed, the board reads the machine's log through (`catchUp`, with the
  same awake-time budget; an entry it can't read ends it at once, as asking again won't get past it) before handing
  the outcome to the automation: what the agent did to the task (Start
  planned's move out of Planned) reaches the board only through the log, and would otherwise be judged against the
  board's copy from before it.
- A run given up on because its machine couldn't be reached is read again once it can be
  ([below](#a-machine-that-couldnt-be-reached)).
- A board that restarts mid-run reads the job again ([after a restart](#after-a-restart)) rather than failing the
  run. It is never redone: a second agent would work on the same branch beside the first.
- A machine that never said it can do this (no `runs` among its capabilities: a runner from before it) is refused
  before anything is sent, with "update it first". The board's own review watchdog keeps looking after such a
  machine's tasks.

| Kind     | What runs                                                                                          |
| -------- | -------------------------------------------------------------------------------------------------- |
| `run`    | A headless agent run: the `RunnerRequest` the board's runner would have taken                      |
| `shell`  | A custom automation's command, in the project's folder on the machine                              |
| `script` | A custom automation's script, the same way                                                         |

#### Jobs without a task

Some work on a machine belongs to no task: a project's clone (#202), a missing prerequisite's fix (#203), a
project's checks (#228). It goes as a job too, of the kind `operation`, behind the `tasklessJobs` capability:

```text
 board                                                      runner
 remoteWork.taskless(machine, target, spec, args)
   ├─ checks: tasklessJobs, the scope, args against spec
   └──POST /fleet/jobs {kind: "operation", target, operation, args, timeoutMs}──►
                                                         runnerWork: the operation is registered here, the scope
                                                         is one it runs in, args parse, the folder exists
        ◄──GET /fleet/jobs/:id── updates, then the result   operation.run({args, cwd, exec, signal, update})
   (signal aborts) ──DELETE /fleet/jobs/:id──►          cancelled: its process tree is killed
```

- **Operations, never commands.** The board names an operation by its id with its arguments; the runner runs only
  the ones in `MACHINE_OPERATIONS` (`integrations/fleet/operations.ts`), so a board (or whoever holds its token)
  can't run a command line there. Each operation's spec (`defineMachineOperation` in contracts: its id, the scopes
  it runs in, a zod schema of its arguments, its longest run) is shared: the board checks the arguments before
  sending, the runner again before running. A feature that needs one adds its spec and what it does.
- **Where it runs.** `{scope: "machine"}` runs in the home folder of the user the runner runs as. `{scope:
  "project", projectId}` (the board's id) runs in the project's folder on the machine
  ([projects on a machine](#projects-on-a-machine)); a project it has no copy of, or one with no repository there, is refused with a
  CONFLICT saying so.
- **Timeout and cancel.** Each job runs for at most the shorter of what the board asks and its spec's time (an hour
  at most). Past it, or when the board cancels (`DELETE` while it runs), the job's signal aborts: what it started
  through `exec` is killed with its whole tree (SIGTERM, then SIGKILL 5 seconds on), and the job ends `failed`
  ("It was stopped after …") or `cancelled`. An operation that ignores its signal is given up on 10 seconds later.
  The board sends the `DELETE` again (2 seconds, doubling to 30) until the job has ended, since one can be lost or
  reach the machine before the job does; a call that was cancelled rejects even when the job finished first.
- **Output.** `exec` runs a program without a shell, with the server's environment less the board's own variables
  and inherited git config (`childEnvironment`). It keeps the last 8,000 characters of the interleaved output and
  the first 64,000 of stdout, with secrets taken out by the transcript redactor; an operation's error is redacted
  the same way.
- **Refusals.** The board refuses a machine without `tasklessJobs` (an older runner: "update it first") and one that
  hasn't answered yet, before sending anything. What the runner refuses (an operation its version doesn't know,
  arguments it can't take, a project it hasn't got) comes back as an AppError with the runner's code and sentence.
- Like every job, it is in memory: a runner that restarts has forgotten it, and the board's call fails with "it was
  cut short". There is no record to read it again from, so nothing re-attaches.

**A cloud board's own runs** go as jobs of other kinds: `project-run` (an agent), `project-shell` and `project-script` (a
custom automation's command and script), behind the `projectWork` capability (`machineProjectJobs.ts` in contracts). They
name the project rather than a held task, and a machine where it isn't set up refuses them. A board's own
runner clones it as the job's first step, as for a hand-over. A `project-run` is named by its run, which
the runner records, so the board reads it again after a restart like a task's run. A board on a computer never sends one
([Cortex](cortex.md#work-without-a-task)).

#### After a restart

`recover()` leaves a run that was going on a machine (its task held there, `running`, not a nudge into the board's
own T3) running, with the detail "Re-attaching to <machine> after a board restart", and the server hands those to
`Integrations.reattach` (`integrations/fleet/reattach.ts`) once it is up. A queued run was never sent, and fails
and is flagged as before. Each run's job is read again by the run's id with `GET /fleet/jobs/:id?after=0`, never a
`POST`: a POST of an id the machine forgot would start a second agent. Everything the job recorded is applied again
from the start, and a machine that can't be reached is asked again as above: its silence counts from nothing, and the
tries while its link makes its first try of its routes after `recover()` count only towards the longer bound.

A job that is gone from the runner's memory (the runner restarted or updated since, or the 6 hours a finished job is
kept are out) is answered from the runner's record of the run (`sail.adopted`, the row `runnerWork` keeps under
the board's id):

| On the runner                                    | It answers                                   | The board's run                                       |
| ------------------------------------------------ | -------------------------------------------- | ----------------------------------------------------- |
| The job, going or ended                          | The job                                      | Ends as below                                         |
| A finished record, no job                        | `done` or `failed`, from the record          | Ends as below                                         |
| A record its own restart failed (or still going) | `failed`: "<machine> restarted while this run was going, so it was cut short" | Failed and flagged |
| No record                                        | `unknown` with `started: false`              | Nothing ran: retired as a hand retry, no flag         |
| (an older runner) nothing                        | a plain `unknown`                            | Failed and flagged: it may have run                   |

A run that never started is retired (`sail.retireUnstarted`, key `retried:<id>:<key>`), so the engine starts the
work again; unless a restart already cut the same work short, when it is flagged, as `recover` does. A machine that
stays unreachable past the grace period fails the run and flags it, and the run is read again once the machine is
reached ([below](#a-machine-that-couldnt-be-reached)).

Once a job's end is read (`done` or `failed`) the board reads that machine's log until it has no more, tried again for
up to 15 minutes of awake time, and only then judges the run: the agent's move out of Planned reaches the board through the log, and
a job that ended while the board was off would otherwise be judged against the board's stale copy of the task. Then
the run ends through `sail.finish` and the engine's `runEnded` listener, and the job is deleted on the machine.

The automation's `act`, which would have judged the answer, is gone after a restart, so each automation says how a
re-attached run that ended well ends (`afterRestart` on `Automation`):

| `afterRestart`  | Automations                                        | A job that ended well                                    |
| --------------- | -------------------------------------------------- | -------------------------------------------------------- |
| a function      | Start planned                                      | Succeeded, or failed and flagged if the task is still in Planned |
| `finish`        | A custom automation that starts an agent           | Succeeded, with what the job recorded                    |
| `flag` (default)| Everything else                                    | Failed and flagged: "It finished on <machine>, but what it answered wasn't acted on" |

A job that failed fails the run and flags it, whatever the automation. In practice only Start planned lands here:
a machine that runs Sail runs every other automation on the tasks it holds itself
([Sail on the machine](#sail-on-the-machine)), and Start planned hands the task over as it starts. The
errors of a restart start with "The board restarted", so they don't count toward an automation's auto-pause.

**Runs.** The board's runner is wrapped (`remoteWork.runner`): a request whose task is held goes to its machine,
anything else (a task the board holds, a run with no task, a nudge into a T3 thread) runs here. On the machine
`runnerWork` hands it to the machine's runner (`createMachineRunner`, which its own Sail's runs go through too)
and on to the same `createSailRunner`, so the worktree is under the runner's data dir (`<data dir>/worktrees`),
with the push guard and, for a run that has them, run tools minted and served by the runner itself. Three things
differ from a run on a board:

- It runs in the machine's own T3 Code only when it can ([below](#t3-code-threads-from-sail)), else headless:
  an automation set to T3 Code still runs, and its detail says why ("Ran headless on devbox: its T3 Code isn't
  connected."). A machine from before this (no `t3Runs` capability) is sent every job headless, and the board's note
  says to update it.
- It starts from origin's copy of its base, after a fetch: the default branch, the epic's integration branch
  (`prBase`) or the base the automation named, by the rules a board uses, and a T3 thread's worktree the same way
  (`startFromOrigin`; a base that is already a remote ref needs none). Nothing names `origin/main`.
- The agent gets the runner's own MCP endpoint (`http://127.0.0.1:<runner port>/mcp`) in place of the CLI's own
  registration under the board's name, as every headless run on every board does
  ([The board's own server](sail.md#the-boards-own-server)): a machine set up only as a runner has none, and one
  that also runs a board has that board's.

The runner keeps the run in its own `sail_runs` under the board's id while it goes (`sail.adopt`), so it
counts in `runsInFlight` (with the commands and scripts going, which an update would cut short just the same), its session's status follows it, and the worktree cleanup finds it later. It logs nothing
on the task and flags nothing: the board's run does.

**Unpushed commits.** A machine has what is on origin. Before a run, and at hand-over, the board looks in its own
checkout for the task's branches (`taskBranches`, plus the branch or base the run names) with commits no branch of
origin has, and says so: on the run's detail, and as a note on the task at hand-over, which the agent on the
machine reads too.

**The board's settings.** A runner's own settings were never set by anyone, so the board sends the ones a machine
works by (`MACHINE_SETTING_KEYS`): auto-review, the round limit, the board reviewer and its budget, the built-in
review skill, the operation models, tiers and profiles, which providers are on, and ticket systems. They go with
`PUT /fleet/settings` before a hand-over and a run, and on the next poll after they change or after the machine
turns up on another version (an update, a reinstall). Each send carries a `revision` (a hash of what was sent),
which the runner keeps in `runner_state` and reports with every answer to the poll (`ChangesResponse.settingsRevision`):
a machine that reports another one, or none (its database was replaced at the same version), is sent them again on
the next round. The revision is of what was sent, not of what the machine ended up with, which differs by design. A
runner that reports none at all (an older one) is sent them only when they change or its version does. Where each CLI is
(`cliPath`) stays the machine's own, and a review skill kept in a file on the board isn't sent. A board's Sail
agent defaults (budget, timeout) are resolved on the board and travel in the run's options.

**Review rounds.** Rounds are part of the working copy, so they open where the rules run: an agent on the machine
moving the task to Review opens round 1 there, by the board's auto-review setting. The runner's own watchdog
(`reviewFallbacks`) picks up a round nobody ran and starts the board reviewer in the task's worktree there: the
folder of its newest session that ran on this machine and still exists. A task with none (its work was done on the
board's machine, or the worktree was cleaned up) is not reviewed in the project's clone, which sits on the default
branch and would show the reviewer no change: the round fails, saying the task has no worktree on the machine. The board's watchdog leaves a held
task's rounds alone. What the board does to a round is an [edit](#edits-from-the-board).

**Commands and scripts.** A custom automation's shell or script action for a held task is a job: it runs in the
machine's clone of the project (not a task's worktree, as on a board it runs in the project's folder), as the user
the runner runs as, with the values in its environment as on a board. The run's summary ends in `on <machine>`, and
the builder's Runs-as-you badge and the script warning name the connected machines. A check script has no task (it
runs once per project), so it runs on the board.

#### A machine that couldn't be reached

A run whose job the board gave up on, because the machine stayed silent past the grace period (or its link never
finished its first try of its routes), fails as before ("<machine> couldn't be reached, so what became of this is unknown"), and
is flagged by its automation. The job may well have finished there. So the run is marked with the machine's id
(`sail_runs.unreachable_machine_id`, migration 060: a fact on the run, not its text, and not found through the
task's hold, which a hand-back can end meanwhile), by `remoteWork` when the run's job was given up on and by the
reattacher when a re-attach ended unreachable.

Whenever a pass of the machine's link finds it connected (as it comes up, and on each check after, about every 30
seconds: `FleetDeps.onConnected`), `reattacher.correct` goes through that machine's marked runs, one pass per
machine at a time. Every check rather than only the moment the link comes up, because a run can be given up on while
the link still looks up (requests failing behind a route that hasn't been dropped yet), or be marked during a pass.
With nothing marked it is one indexed lookup. For each run:

1. A run retried since, or made history by a later run of the same automation on its task (`isSupersededRun`),
   loses its mark and is left as it is: a late answer mustn't rewrite what stands now.
2. The run's job is read with `work.reattach` (GET only, never a POST), to its end if it is still going. A machine
   still out of reach keeps the mark for a later pass; one that can't say what became of the job (`unknown`,
   `never_started`) loses it.
3. The machine's log is read through (`catchUp`; an entry the board can't read ends it at once), and the run is judged as a re-attached one is (`afterRestart`): Start
   planned succeeds when its agent moved the task out of Planned.
4. `sail.correctOutcome` rewrites the run: status, summary, error and what the job recorded (cost, session). The
   flag stays only when the real outcome raises it. A run that succeeded has its inbox entry marked read and lifts
   the auto-pause its own failure caused ([auto-pause](sail.md)). One Logbook line says so ("Start planned
   finished after all, as engine said once it could be reached again: …"); nothing new is notified. Then the engine's
   `runEnded` listener and the job is deleted on the machine.

There is no age limit: a run job is answered from the runner's record of the run long after the job itself is gone
([after a restart](#after-a-restart)). A command or a script has no such record and isn't marked.

#### Sessions, usage and transcripts

A session's files are on the machine it ran on. A link made there says so: `ref.machine` is the runner's instance
id and name, set by the runner's run and by `link` on a runner's MCP.

| What                | Where it is read                         | How the board gets it                                          |
| ------------------- | ---------------------------------------- | -------------------------------------------------------------- |
| Status and title    | The runner's session poll, which runs with no browser connected | In the task's state: `links[].snapshot`       |
| Token usage         | The runner's usage readers and its runs' own output | Beside the state in each entry: `usage`, the task's rows whole |
| Whether an agent has started on what the owner approved | The machine, which alone can tell | Beside the state in each entry: `begun` ([Cortex](cortex.md#approval)), only with a cloud board |
| Transcript          | On the runner, by session id and folder  | `POST /fleet/transcript`, when `get_session_transcript` asks |

The board never reads or polls a session whose link names another machine, and opens it there over ssh
([terminals](#terminals-on-the-machine)). A T3 Code thread started on the machine is the same: `ref.machine` on the
thread, its status in the task's state, its tokens with the rest. It stores the usage rows it is sent with `session_usage.machine_id`
([token usage](token-usage.md#on-a-connected-machine)). A transcript can still be read after the task is taken
back, for as long as the machine is connected.

#### Images

A task's pasted images are files in the board's data dir. After a hand-over, and again before each run, the board
sends the ones the machine doesn't have (`PUT /fleet/attachments/:id`); the runner keeps them under the board's
ids in its own attachments folder, and drops them with the task's copy when the task is taken back, so every
hand-over sends them all. So the paths an agent is given there (`get_task`'s Images, the reviewer's
`--add-dir`) are the runner's own.

An image attached on the machine (an agent's `update_step(images)`, a paste into a held task there) comes back the
other way. The log carries its `![name](attachment:<id>)` token in the task's text, not the file, so after each read
of the log the board looks at the tasks it changed (`fetchImages` in `remoteWork.ts`, not awaited by the read) for
ids in the description, plan context, step notes and notes that it has no image for, and asks the runner for each,
one at a time (`GET /fleet/attachments/:id?taskId=`). It keeps each under the same id with `attachments.adopt`
(type, size and signature checks), whose change event makes open browsers load it; from then on it is the board's
like any other image (backed up, shown while the machine is away, listed by `get_task`). The first read of a
machine's log after the board starts also looks at every task it holds, for images attached before this existed.

- **Given back in the same read.** Giving a task back drops the runner's copy and its rows, but not its files: the
  runner touches the task's folder (`keepFilesOf`) and serves from it by `taskId`, and the sweep, which runs hourly,
  removes a gone task's folder only once it is a day untouched.
- **Can't be had.** The runner's own NOT_FOUND (it no longer has the image) and an image `adopt` refuses are
  remembered for the board's run and not asked again. A machine that can't be reached, or answers a bare 404 (a
  route it doesn't have), is asked again after the next read of its log.
- **Older runners.** A runner says it serves images with the `attachmentsBack` capability. Until one does, its
  tasks wait in the queue without a request, and they are copied once it is updated, whether or not they changed.
- **Names.** A given-back task's file comes as `<id>.<ext>`, so the board names it as the task's text does.
- **Until it arrives** the browser shows the image's pill as "On <machine>, not here yet" for a held task, and
  "Image missing" otherwise ([attachments](attachments.md#on-a-connected-machine)).

### Sail on the machine

On Cortex no machine runs Sail over a task: Cortex does, and sends each run as a job that carries the task ([tasks on a machine of Cortex](#tasks-on-a-machine-of-cortex)).

A machine with the `sail` capability runs the same engine as a board ([ADR 0008](../decisions/0008-autopilot-engine.md)),
by the board's switches and automations, over the tasks it holds. So a chain of flagged tasks goes on while the board
is off: the machine starts the next one when its blockers finish, reviews, fixes and merges, and the board catches up
on what happened when it is back.

```text
 board                                                          runner
 sailSync ──PUT /fleet/sail {revision, …}──► runnerSail: the board's switches, by its own ids
               ◄────────────── {revision} ───────────────  engine (runnerPlacement): its held tasks only
 holds.apply ◄──GET /fleet/changes── run and notice entries, with the task's states
```

**One engine per candidate** (`sail/placement.ts`). The board's engine leaves out every candidate whose task a
machine holds when that machine runs Sail (`fleet.can(id, "sail")`, unknown counting as yes), and every
scheduled automation pinned to a machine. The runner's engine runs only Start planned, Review PRs, Fix PRs, Merge ready
PRs, Task sessions (the sessions the board's Orchestrate asked for, passed on as edits) and custom automations
(`RUNNER_AUTOMATIONS`), only for the tasks it holds, plus the scheduled automations pinned to it. Everything else is
the board's: Recurring tasks, the digest, Orchestrate's look over a project (but for the machine's own look while the
board is away, [below](#orchestrate-while-the-board-is-away)), Auto-archive, other people's PRs and the
reminders. A cloud board gives its machines no work without a task and no scheduled automation, pinned or not
([ADR 0044](../decisions/0044-cortex-decides-every-run-of-work-without-a-task.md)): it decides every run of it and sends each to a
machine as a job ([work without a task](cortex.md#work-without-a-task)), so `MachineSailConfig.work` is empty and the machine's
engine runs only what is on the tasks it holds.

**What the board sends** (`PUT /fleet/sail`, `MachineSailConfig`): every Sail switch and its config,
by the board's project ids, which the runner maps to its own and keeps for projects it adopts later (a hand-over
applies them again); the engine settings with the machine's limits laid in; the custom automations; Pause Sail; where
automations paused themselves; and the projects a pinned automation runs in, which the runner clones in the background
as for a hand-over; and the automation variables, the board's and each project's, so a custom automation that reads
one runs there too. Each config is named by a `revision` (a hash of it). The board sends it on every round of the
machine's log, at hand-over and soon after anything in Sail changes, when it differs from what the machine has;
the machine answers with the revision it took, and the runner keeps it in `runner_state`, so it runs by it after a
restart with the board away. Every answer to the board's poll says which revision the runner has and whether it is
paused (`ChangesResponse.sail`), so a board that restarted, or a runner whose database was replaced, is set right
on the next round. Models, review settings and providers go as before ([the board's settings](#work-on-the-machine)).

**What Sail did before the hand-over** goes with the task: its finished real runs (`HandOverRequest.runs`), as
history the machine's engine counts (a head already reviewed, Review PRs' rounds, Fix PRs' attempts) and doesn't send
back. The runner marks such history `machine: BOARD_HISTORY`, so its own limits and worktree clean-up leave it out. A
scheduled automation pinned to the machine takes its history the same way, in the config (`history`), so a slot or a
check item the board already did isn't done again there. Dedupe keys that name a project (`schedule:<project>:…`,
`check:<project>:…`) travel in the board's project ids both ways: the runner swaps its own in when it logs a run, and
the board's in when it takes history (`swapId`).

**Retry and Dismiss** on a run of a held task (the panel's, Run history's, `retry_sail_run`) are edits like any
other (`sail.retry`, `sail.dismiss`) when its machine runs Sail: applied on the board at once and on
the machine, where its engine then picks the work up again. A retry the machine refuses (it doesn't have the run) gives
the board's run its key back. A retry of a pinned automation's task-less run (the machine's own, or one from before the pin it has as
history) goes in the config (`retried`, for a week) and the runner retires the same run.

**Runs on the machine** are its own: in its own `sail_runs`, counted against its own limits, from origin and in
its T3 Code or headless (`createMachineRunner`, as a job is). The runner logs each one as it is written (`run` entries, change log format 2),
and the board keeps it under the same id with `machine_id` and `machine_name` set (`sail.keepFromMachine`). A run
the board sent as a job isn't logged: the board has it. Such runs show "on devbox" in the run history and the task's
Sail section. The board's limits, `recover` and worktree cleanup leave them out, and the board counts each
machine's runs apart (`usage(…, machineId)`). Nor do the board's own one-at-a-time checks (a
scheduled agent's slot, Merge ready PRs' repository) count them. When the machine is removed, or its log comes from a
replaced database, the board ends the runs it still had going for it as failed, since nothing on the machine will
(`sail.endMachineRuns`). When the board had tried the same work before handing the task over
(the same automation and dedupe key) and that run has ended, its run is retired as a retry retires one, so the
machine's is kept. A board run under the key that is still queued or running is never retired: the machine's run is
kept as history instead (`retried:<id>:<key>`), and stays so as the machine reports it. A start handed over gives up
its key first ([handing over at start](#choosing-the-machine)), so this is only a run gone astray.

**Worktrees** of the runner's runs are cleaned up as a board's are (`sail/cleanup.ts`). A run's Sail branch
goes with its worktree: by force (`git branch -D`) when it has no commits of its own, none on any branch of origin
(`hasOwnCommits`, `deleteRunBranch` in `sail/worktrees.ts`), else only once git sees it merged. A run that was
skipped, or was a second start (another run of its automation on the task began before it and was still going),
loses a worktree with no
changes and no commits at once; any other run keeps its worktree until its PR merges or the retention ends, so its
session can still be resumed there.

**Notifications** raised on the runner go to the board as `notice` entries, before the runner's own switches; the board
raises each by its own switches and dedupe key, so a request for attention, a failed run or failing checks on a held
task reach the inbox. What the runner marks read because its cause went (checks passing, a request cleared) goes the
same way (`{resolve}`), logged when it marked something read there or is the first since a notification it covers was
raised, since a poller resolves on every read. One raised while the runner applies the board's own edit isn't sent: the
board raised it when it made the edit. **Auto-pause** is the board's: it counts failures in a row over the runs it keeps, the
machine's included, and the pause goes down with the config; the runner never pauses by itself.

**Pull requests.** While a machine that runs Sail holds a task, the board's poller leaves the task's PR links
alone (`polledElsewhere`): the runner polls them with its own `gh`, and its state carries what it read
(`readTaskState(…, { prSnapshots: true })`), so the card still shows checks and reviews. Review PRs, Fix PRs and Merge
ready PRs run on the runner, as do their head-move checks in its clone. Before a run of its own Sail, a task in an
integration epic gets its branch on origin if it isn't there (`ensureEpicBranch`, with the runner's own login). Merge
ready PRs merges such a task's PR into the epic's branch there; the epic's own PR is the board's to open and describe,
since only the board has all of the epic's tasks, and it hears of the merge through the log.

**Chains.** Handing over a task whose Sail flag is On also hands over what it blocks, and so on down, when those
tasks resolve to the same machine ([their machine](#choosing-the-machine), `taskRunsOn`, as `FleetSyncDeps.machineFor`). A task that resolves to the board stays and waits
for it. A blocker the board holds that finishes there reaches the machine with the next round (`PUT /fleet/references`,
sent when the references of its held tasks change), so the machine starts what it blocked.

**Limits per machine.** Max concurrent, the daily run and spend caps and quiet hours are each machine's
(`SailLimits`, `machines.sail_limits_json`; none set means the board's own). Settings → Sail → Limits &
safety edits them behind **Limits for**, which lists this board and the machines that run Sail, says whose limits
apply and whether they have reached the machine (`GET /api/sail/fleet`). Dry run, the agent defaults and
worktree retention are shared.

**Pause Sail** is part of the config, so it reaches a connected machine within a round. `pauseDelivered` is false while
a machine hasn't taken the board's current pause state (null until it has answered since the board started); the Sail page's status line and the header's Resume
button name such machines.

**A scheduled automation pinned to a machine** (`sail_custom.machine_id`, **Runs on** in the automation's detail,
`PUT /api/sail/custom/:id/machine`) runs there: the board's engine leaves it out, and the machine's engine runs
it in its clone of each project it is on in, its agent, command or script with the machine's logins. Only a scheduled
automation is pinned: one on tasks runs wherever each task is. A machine that doesn't run Sail (a runner from before it) can't be
picked, and one pinned before that was known runs on the board, as **Runs on** says. On a cloud board an automation with no
pick runs on [each project's machine](cortex.md#work-without-a-task).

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
  cached a minute). Which CLI T3 Code will run isn't known before the launch, so any one counts. One pointing at a
  board on the same machine doesn't. A board's own runner skips this: its board passes such calls on to it
  ([a board that is also a runner](#a-board-that-is-also-a-runner)).

Otherwise the run goes headless and its detail's first line says why, above what the run records itself:

| Detail                                                                                              | When                                  |
| --------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Ran headless on engine: its T3 Code isn't connected.                                                | No token                              |
| Ran headless on engine: T3 Code isn't running there.                                                | Not found, or not answering           |
| Ran headless on engine: its T3 Code connection can only read, so it can't start threads.            | A read-only pairing                   |
| Ran headless on engine: its T3 Code refused the connection (…).                                     | A token T3 refuses                    |
| Ran headless on engine: its T3 Code has no project for App; add it under Settings › Fleet, in its Projects. | The project isn't in T3 Code there; a board's own runner, which has no Add, leaves off the hint |
| Ran headless on engine: none of its CLIs has an MCP server for … on it, which an agent in a T3 Code thread needs to read its task; add one to use T3 Code. | No CLI there is registered with the runner's MCP endpoint |

A T3 Code-only automation fails on a board when T3 isn't there; on a machine it runs headless instead, since the user
may not run T3 Code there at all and the work still gets done. A run that can only be headless (read-only, with tools
or structured output) stays headless without asking. The thread is linked with `ref.machine` like any the machine
starts, polled there, and its snapshot reaches the board with the task's state. So the machine's Start planned keeps
its slot taken while the thread works (`workingAgents`: its own runs have no `machine`), Review PRs waits on it
(`prWaitsForAgent`), and the board counts it against the machine's limits (`machineAgentHold`).

**Nudges.** Fix PRs on the machine nudges the task's thread (`implementingThread`) through the machine's own T3 Code
whenever that thread is in it (`isOwnThread`: it names this machine, or names none and is in the environment its T3
Code reports, as a board's own runner's threads are). It is nudged as a board nudges one, whatever T3 Code's state or
the project mapping: a T3 Code that is briefly down (restarting) is waited for, up to ten minutes, and one that refuses
fails the run. It never starts a second agent on the PR's branch beside a thread that may pick up again, and a stale
thread isn't nudged at all (Fix PRs' `liveThread` needs a snapshot seen lately). Only a thread in another T3 Code (the
board's, from before the hand-over) can never be messaged from there, so the fix starts afresh from the PR's branch,
which Fix PRs names on every request, as a T3 thread of its own when it can, else headless; its detail says "Started
afresh on engine: the task's T3 Code thread is in another T3 Code." The run's `via` is then `t3` or `headless`, not
`nudge`.

An agent in such a thread uses whatever MCP servers the user's CLI config on the machine names, like a thread the user
starts there: the runner's own MCP endpoint is passed only to its headless runs, hence the check above.

#### Orchestrate while the board is away

The board's Orchestrate looks over every project, the tasks machines hold included, while the board is up. When it
is off, asleep or cut off, the tasks a machine holds still get started, reviewed, fixed and merged there, but nothing
notices a stall. So a machine runs Orchestrate itself over the tasks it holds, only while the board is away (#240):

- **Away** is no board poll of the machine's log for three of the project's intervals (`STANDBY_AWAY_SLOTS`, 90 minutes
  at the default 30). The runner keeps when the board last polled (`bridge.lastPollAt()`); `bridge.awayMs()` counts
  from the runner's own start when it hasn't seen a poll since, so a restarted runner doesn't take a board that polls
  every few seconds for one that has been away for hours. A board that is up polls every few seconds, so this is
  never a board between looks.
- **Placement.** `runnerPlacement` gets the bridge, and `Placement.standby` hands Orchestrate a `Standby`
  (`{awayMs, signal}`) once the board has been away for three of the shortest interval; the check skips each
  project until it has been away for three of that project's. The standby looks only at the tasks this machine holds
  (`workingCopies.role === "held"`), by the board's switch and settings for the project, under the machine's limits,
  with the same fingerprint, so a night with nothing new costs nothing. Its slot key is
  `orchestrate:<project>:standby:<stamp>`: run keys reach the board in its project ids, and the board's own key would
  make the board retire its run of that slot as the machine's (`keepFromMachine`) and run it again. Run now stays the board's.
- **Failing.** Nothing pauses Orchestrate on a runner (it takes auto-pauses only from the board's config, which can't
  arrive while the board is away), so a standby that has failed three times in a row since the board was last seen
  (`SAIL_AUTO_PAUSE_FAILURES`, `standbyFailing`) stops until the board is back, rather than failing every slot all
  night. On the board those failures don't count toward its own Orchestrate's auto-pause in the project
  (`autoPauseAfter` leaves a machine's Orchestrate runs out), since they were the machine's.
- **Tools and prompt.** The standby is served the board's Orchestrate set; `message_task_thread` and
  `retry_sail_run` in it are board-only here (`BOARD_ONLY_TOOLS`), so they refuse as on the machine's `/mcp`
  (its run tools go through `guardRunnerTools` too). Its prompt says it runs on this machine while the board
  is away, sees only this machine's tasks, and that the board takes over when it is back; it starts a session with
  `start_task_session` where the board would message a thread, only when nothing is working on the task, and leaves
  retries to the board, naming them in its handover. It may be stopped at any moment, so it notes what it starts on each
  task with `add_note` as it goes. A session it asks for is this machine's Task sessions' to run,
  and the board's request for the same task within the hour is refused on the machine, so none runs twice.
- **Standing down.** The bridge's `untilBoardPolls()` signal is aborted by the board's next poll, and a standby run
  passes it to the agent (`RunnerRequest.signal`, down to `runClaude`, which ends the agent's process tree), so a
  look still going when the board is back stops and ends **skipped** ("Stood down in App: the board is back"),
  which counts toward no auto-pause. From then on Orchestrate doesn't run on the machine, not even its check
  (`runsHere` is false), so nothing there asks the user about a task the board looks after again.
- **Handing back.** The standby's runs reach the board in the log like any run of the machine's, with their
  handovers. The board reads them only as a note in its next look, never as its own Orchestrate's state, and waits an
  interval after one ([Orchestrate](sail.md#automations)). [After a wake](#after-a-wake), it judges the machine's
  tasks only once their log is read, so it sees what the standby did first.

### Interactive work

What the user starts from the board on a held task runs on the machine too. Both are synchronous requests the dialog
waits on, unlike jobs, and both need a capability a runner from before this lacks (`t3`, `sessions`): an older one is
refused with "update it first". The machine answers only for a task it holds, except the T3 launch options of a
Backlog task about to be handed over ([handing over at launch](#choosing-the-machine)).

#### T3 Code on the machine

A runner finds and talks to its own machine's T3 Code exactly as a board does (`integrations/t3.ts`, with the token
set in the runner's settings). On a runner it polls with no browser connected, and every thread it starts or an agent
links there carries `ref.machine`, so the board knows whose T3 Code it is in. The thread link is
`t3code://threads/<that T3's environment id>/<thread>`, which opens in the user's T3 app wherever that environment is
connected.

On the board, `withMachineThreads` (`integrations/fleet/remoteT3.ts`) wraps its T3 integration, so everything that
acts on a task's thread reaches the right T3 Code without knowing there is a machine:

| On the board                                              | For a held task                                                             |
| --------------------------------------------------------- | --------------------------------------------------------------------------- |
| The launch dialog's options, starting from it             | `POST /fleet/t3 {op: "options" \| "start"}`; the dialog's images are sent first, as the task's, and claimed here once it starts |
| A custom hand-off's thread (`launchTaskThread`)           | `{op: "launch"}`                                                            |
| Messaging a thread with `ref.machine` (nudges, the review loop, `message_task_thread`) | `{op: "message", linkId}` to the machine that holds the task |
| A thread's workspace, retrying its preparation            | Not known here: none, and "retry it there"                                  |

After a start the board reads the machine's log at once (`pump`), so the link is on the board when the dialog's call
returns. A refusal comes back as the machine's own sentence, prefixed "On devbox:". The board's own T3 poll skips
these threads (another environment), `refreshLink` leaves them to the machine, and their snapshot travels with the
task's state like a session's (`taskState`). A thread whose task was taken back can't be messaged: only the machine
talks to its T3 Code.

#### Connecting it from the board

A runner's T3 Code token was set on the machine alone. Settings → Fleet now has a **T3 Code on the machine** part
in each machine's card: a badge with the state `/fleet/status` reports, a sentence saying what to do, and a field
for a pairing link (or token) made in T3 Code's environment for that machine under Settings → Connections. While
the field shows, an info hover by the part's title gives the steps: the desktop app's environment for the machine
(often an SSH one, with no T3 app installed there), `t3 auth pairing create` on the machine as the alternative, and
`t3 service install` to keep a server running once the app that started it over SSH disconnects.

| State           | When                                                                           |
| --------------- | ------------------------------------------------------------------------------ |
| `connected`     | A token that works and allows starting threads, or isn't known not to         |
| `read-only`     | A token that works but can't start threads                                     |
| `not-connected` | No token                                                                       |
| `not-running`   | T3 Code isn't found on the machine, or doesn't answer (its sentence is in `detail`) |
| `error`         | T3 Code refuses the token (expired or revoked, or too few scopes); its sentence is in `detail` |

**Connect** posts to `POST /api/fleet/:id/t3/connect`, which `fleet.connectT3` sends straight to the machine
(`POST /fleet/t3/connect`, a route of its own: every op on `POST /fleet/t3` is for a held task), then reads the
machine's status again at once, so the badge doesn't wait for the half-minute check. The machine runs its own
`t3.connect`, which exchanges a pairing link with its T3 Code, and answers its T3 state and any warning (a read-only
link). The link or token passes through the board and is never stored, logged or returned there; the runner's answer
is `no-store`. A refusal is the machine's sentence ("On devbox: T3 Code is not running"); a runner without the
`t3Connect` capability is asked to update first, and is sent nothing.

**What a connection allows is kept.** Whether a token can start threads is known only from the pairing exchange's
scopes, so `t3.connect` stores it beside the token (settings key `t3Access`: `operate`, `read-only`, or none for a
token pasted as it is), cleared whenever the token changes. That is what lets the status say `read-only`, so the board
doesn't offer a thread such a connection can't start. Like the token, it belongs to the machine and is never backed up.

**A machine that is itself a board** (a hosted runner, `clonesProjects`) shares that board's connection:
`hostedRunner.syncT3Token` copies the board's token and what it allows at start and on every change, so a connect
from elsewhere would work and then revert. Its runner refuses the connect, and the card says to connect T3 Code in
that board's Settings instead. This board's own runner says the same under **Let other machines run tasks here**.

A session that can't open in a terminal on the machine offers this too ([agent sessions](agent-sessions.md#on-a-machine)):
a T3 Code thread there when its T3 Code is connected, else connecting it, which opens this part.

#### Its project in T3 Code

A thread started on the machine goes in the project its T3 Code has for the project's checkout there, so it shows
in T3 Code like any thread the user started: same project, same worktrees. The runner finds that project, and adds
one only when the user asks (`integrations/fleet/t3Projects.ts`):

1. **By folder**: a T3 project whose folder is the checkout (symlinks resolved).
2. **By the one stored**: the runner keeps its match in its copy of the project's `t3ProjectId`
   (`projects.setT3Project`, kept out of the API's project update), and uses it while T3 Code still has it.
3. **By repository**: a T3 project whose folder's `origin` (as configured, as the checkout was checked) names the same
   `host/owner/repo`, another clone of it there. The thread then works in that clone.

Nothing else matches, so a project is never made twice. Choosing another folder for the checkout forgets the stored
match.

| State           | Means                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------- |
| `in-t3`         | Found, with the T3 project's title and folder, and whether by folder or by repository       |
| `not-in-t3`     | None; `canAdd` unless the connection is read-only (its `detail` says so)                    |
| `gone`          | The stored one isn't in T3 Code any more (removed there); Add again                         |
| `not-connected` | The machine's T3 Code isn't running, connected or accepting the token: nothing can be told  |
| `unavailable`   | The board can't know: a runner without `t3Projects`, the checkout not set up, the machine away |

`GET /fleet/projects/:id/t3?remote=…` answers the state and stores a match; `POST` with the board's project adds
the checkout under the board's title with T3's `projects.mutate` (`project.create`, `T3Integration.createProject`),
which the `orchestration:operate` scope the board already pairs with allows. It matches first, so a project made in
T3 Code meanwhile is found, not doubled. Both are a normal runner's only, under the `t3Projects` capability; a board's
own runner refuses them like the rest of `/fleet/projects`. On the board they are
`GET`/`POST /api/fleet/:id/projects/:projectId/t3` (`machineProjects.t3`, `addToT3`), and `t3` never throws: an
older runner or a failed call reads as `unavailable` with the reason.

**A launch** on the runner asks the same matcher first, in the same order (`createT3Integration`'s `findProject`), so
a thread goes where the card says even before anyone opens it; a project of the runner's own falls back to the
stored id and folder, as on a board. With none it is refused with where to add it ("App isn't a project in T3 Code
here yet; add it under Settings › Fleet, in this machine's Projects", or "was removed; add it again" for a stored
one), which the board shows as "On engine: …". The sentence names no machine: the board may call it something else. A
board's own runner has neither, and says what any board does.

**On the board**, each set-up checkout on the machine's card and on the project's settings has a line under its folder
(`CheckoutT3Line`): "In T3 Code on engine." (with the project and folder when matched by repository), "Not in T3 Code
on engine. Add", "Its project in T3 Code on engine was removed. Add again", or T3 Code's own state with Connect…,
which brings the card's T3 Code part into view. Its query is apart from the machines key, which a clone's progress
refetches every second, since each read lists T3's projects and runs git on the machine; it is read again when the
machine's T3 state changes.

**The hand-off menu** on a task a machine holds offers "New T3 Code thread on engine…" whatever the board's own T3
Code, off with the reason (`heldT3Entry`, `handoff/machineT3.logic.ts`) while the machine or its T3 Code can't be
reached or the project isn't in T3 Code there; the T3 launch window shows the same reason and keeps Start off. A state
not known yet leaves it on, and the window then shows what the machine answers.

#### Terminals on the machine

A CLI session of a held task, and any session whose link names a machine, opens in a terminal on the board that runs
`ssh -t` to the machine and tmux there ([agent sessions](agent-sessions.md#on-a-machine)). For a new one,
`POST /fleet/sessions {taskId, harness, sessionId, label, workspace}` has the runner make a worktree under its data
dir from origin's copy of the base (or use its clone), link the session to its copy with the machine named, and answer
the folder, branch and link id (`integrations/fleet/runnerInteractive.ts`). The board checks over ssh first that
tmux and the CLI are there (the same check script as the card's), so a machine it can't open on makes no worktree; the
card and the hand-off menu say so before that ([ready for](#ready-for)).

A CLI that picks its own session id (Codex) links itself, so the machine can't record the terminal on a link it makes.
For a machine with the `launchTokens` capability the board adds a `launch` token to the request and to the session's
prompt; the machine keeps the terminal waiting under it for an hour, and the `link` tool on the machine gives that
terminal to the session that passes the token, once, for the same task and CLI. Without a token it is matched only
when exactly one terminal is waiting for that CLI and folder, opened in the last 10 minutes, and the session isn't
linked on the machine yet
([agent sessions](agent-sessions.md#on-a-machine)). On a machine of a Cortex only the token matches: the runner asks
Cortex which task the agent's reference names (`findTask`) and compares it, and never guesses, as the session's links
are on Cortex.

### Tools on a machine

Agents on a runner call `127.0.0.1` as on a board, and get the same tools. `mcp/runnerTools.ts` looks at each call
first:

| The call                                                          | What happens                                                    |
| ----------------------------------------------------------------- | --------------------------------------------------------------- |
| Reads or changes a task the machine holds                         | Runs here: the copy is the newest there is                      |
| Reads something else (`RUNNER_READ_TOOLS`: a task not held, a list, an overview) | Passed to the board, and its answer returned     |
| The same while the board can't be reached                         | A task not held: an error saying so. A list: only what is held here, and a line saying that |
| Changes a task the machine doesn't hold                           | Refused: it is changed on the board                             |
| `add_to_backlog`, `create_task`                                   | Runs here; the task is held by this machine from the start      |
| `create_epic`, merging, threads, Sail, suggestions, transcripts | Refused: those are the board's                               |

**On a machine of a Cortex** ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)) the table
doesn't apply (`passEveryCallOn`): the machine keeps no copies, and every call is asked of
Cortex over the connection (`callTool`), whatever the tool, and Cortex runs it as `<agent> on <machine>` through
`createMachineToolCaller` with no allow-list, as the machine's device (so its approval rules are the machine's). On the
way:

- `workspacePath` and `moveToWorkspacePath` become Cortex's project (`projectId`/`repository`, `moveToProjectId`/
  `moveToRepository`): the project whose folder the user chose here, else the repository `origin` names, else the call
  is refused. The `origin` read for each folder goes beside the arguments too (`origins` on `CallToolParams`), so
  Cortex can tell the folder's own remote from a `repository` the agent named
  ([projects by machine and folder](cortex.md#projects-by-machine-and-folder)).
- `images` on `update_step` are read here and carried along (`files`); Cortex stores them from what came, and refuses a
  path that didn't. `get_task` names a task's images `cortex-image:<id>` for a passed-on call, and the runner fetches
  each (`attachment`) into `attachments/_fetched` in its own data dir (`keepFetched`, swept after a day) and puts its
  path in the answer.
- `link`: the runner drops a `tmux` the agent gave and sends the terminal it found for the session beside the
  arguments (`tmux` on `CallToolParams`, as Cortex's tool schema has no such argument), and resolves a bare
  T3 Code thread id in its own T3 Code; Cortex records the session or thread as on the calling machine. The terminal's
  launch token is taken only once Cortex has recorded the link, so a refused or lost call can be made again; it matches
  only the task the terminal was opened for ([terminals on the machine](#terminals-on-the-machine)), and without a token nothing is guessed.
  Cortex takes a session's machine only from a call a machine passed on (`fromMachine` on `resolveLinkInput`); the
  REST route and its own agents still get `NEEDS_RUNNER`.
- `add_to_backlog`, `create_task`, `create_epic`: the first value in `links` that this machine's T3 Code reads as a
  thread goes as the new task's `t3Thread`, and Cortex records a `t3Thread` passed on as on the calling machine, as
  on `link`.
- The tools and fields a cloud board offers are offered here too (`boardInCloud`): Cortex's `draft_automation` and
  `get_automation`, and `cameFrom` on the creating tools. Registered with the runner's own schemas, they would drop
  what Cortex reads.
- Refused on the machine, before asking: the thread tools (`start_task_thread`, `message_task_thread`,
  `get_session_transcript`), which Cortex's MCP refuses to every agent. Cortex's own refusal would tell an agent on a
  machine to find one (`refusedHere`). `start_review` goes on: Cortex opens rounds for a task that runs on a machine.
- A task the agent creates is Cortex's from the start, with Cortex's number: no machine prefix.
- While Cortex can't be reached, the call answers `UNAVAILABLE` with Cortex's address and since when, and nothing is
  queued (`cortexLink.ts`). An ask that was sent and then lost its socket or ran out of time (`sent` on
  `CortexUnreachableError`) answers `UNAVAILABLE` saying the call may have been made (`answerLost`), so the agent reads
  again before it repeats a write. A refusal from Cortex comes back as Cortex worded it.

The server instructions say this instead of `RUNNER_INSTRUCTIONS` (`PASS_THROUGH_INSTRUCTIONS`).

A folder in a call passed on (`workspacePath`) is replaced by the board's id for that project. The board runs only
the read tools for a machine (`createMachineToolCaller`), through its own `/mcp` endpoint, so the answer is the one
an agent on the board would get. The runner's server instructions end with a paragraph saying all this
(`RUNNER_INSTRUCTIONS`).

### Asking the board

A runner never calls its board: most know no address of it, and over a
[connection the runner opened](#a-machine-that-connects-by-itself) only the board asks. So what a
runner asks of its board (`integrations/fleet/bridgeChannel.ts`: a number for a new task, a tool call, the
[go-ahead](#the-go-ahead) for a task it was picked for) waits until the
board's next poll of the log, which returns at once when there is a question, and the answer comes back as
`POST /fleet/replies`. The board counts as reachable while it polled within the last 20 seconds; a question
unanswered after 15 fails as if the board were away.

A runner of a Cortex asks over its connection instead, with no poll to wait for
([a Cortex takes asks](#a-machine-that-connects-by-itself)); while it can't, the question fails at once.

An agent of a cloud board's Orchestrate asks this way too. Its run tools on the machine pass each board tool on with the
run's id, and the board answers only for a run it sent to that machine itself and that is still going
([Cortex](cortex.md#work-without-a-task)).

### Numbers given by a machine

A task's number never changes. An agent on a machine of a Cortex makes its tasks there, with Cortex's numbers; the
rest of this section is a board on a computer's. A task made on a runner while the board is reachable asks the board for the next
of its own numbers. One made while the board is away takes the machine's prefix and the runner's own counter:
`#E7`. The prefix and the number are two fields (`tasks.number_prefix`, `number`), unique together, so sorting and
lookups stay numeric; `taskLabel` (`packages/contracts/src/taskNumbers.ts`) is how every place prints one, and
`#E7`, `E7`, `e7` and the uuid all name the task wherever a task is referenced
([numbering](task-lifecycle.md#numbering)).

On every poll the board tells the runner its prefix and the highest number it has seen under it
(`counters`: `machine_task_number:<prefix>`), and the runner never numbers below that. The mark is kept by prefix,
not by machine, so a machine reinstalled with an empty data dir and connected under its old prefix carries on
where the old one stopped. The first prefixed task to arrive fixes the machine's prefix (`prefixFixed`).

### A machine for several boards

A server with [several boards](boards.md) has one list of machines, and each works for every board
([ADR 0038](../decisions/0038-a-machine-works-for-every-board-of-one-server.md)). Nobody connects or pairs again.

**The server's list.** What is the machine's (its name, note, routes, credential or token, contact, limits) is in
`server.sqlite` (`machines`, `db/repos/serverMachines.ts`), written by whichever board changed it and copied to the others
(`boards/machines.ts`). Each board keeps a row with the same id in its own `fleet` table, which its held tasks, its sync
position and its runs point at, with its own prefix and what it last heard. One connection carries every board's calls.

**A store for each board on the machine** (`runner/stores.ts`). The machine knows the server by the board it was paired
or joined with (`known_as`): that board calls it as before, and every other board under `/b/<board id>/`, which the
runner's front door gives to that board's store, `<runner data dir>/boards/<board id>/`, made by its first call. So a
task's number, its project and its worktrees are one board's alone, and two boards can both have an `#E12` there.
What is the machine's is done once: logins, T3 Code, its name, updates (which wait for every store's runs). A runner
from before this (without `boards`) works for the board it was paired with only; every other board says it needs an
update. A board that is deleted has each machine drop its store (`DELETE /fleet/stores/:boardId`), refused while that
store still holds a task; a machine offline then keeps it.

**Which boards it works for.** Every board, a new one too, until the user switches one off on the machine's card
(`PUT /api/fleet/:id/boards/:boardId {on}`, `machine_boards.off_at`). Off, it takes nothing new from that board (the
wait reason `not-for-board`) and finishes what it holds for it, which comes back as usual. With only one board running
there is no table to show the switch or the board's own limits in, so neither applies until another board runs again,
when both are back as they were (`alone()` in `boards/machines.ts`).

**Limits.** The machine's limits are for all its boards together (`machines.sail_limits_json`; null follows the
default board's Sail limits). A board can set its own under them (`machine_boards.sail_limits_json`, `SailLimitsOverride`):
tasks at once and the daily caps can only be lower and still count towards the machine's, and its own quiet hours
replace the machine's (`boardLimitsOn`). Both are edited in the table on the machine's card. When the machine is full,
boards take turns: while another board has work waiting for it, a board takes no more than its share
(`roomOnMachine` in `sail/limits.ts`). Waiting means a task that board's Start planned would start now (`wouldStart`): one
it only has as a reference, one that is blocked, or a board in its own quiet hours or past its own caps takes no turn,
so slots don't stay empty. The runner counts what its other stores use (`runner/share.ts`), and the server what the other
boards have taken of the machine (`boards/machineShare.ts`), so Start planned, `machineAgentHold` and `dailyCapHold`
(Orchestrate's check of the caps) see all of it.

**Agents on the machine** keep one address. A tool call at the unprefixed `/mcp`, and `/api/tasks/:ref`, goes to the
store of the task it names, else of its project, else of its folder (`runner/route.ts`); a number two stores share, or a
folder two boards' projects share, is refused with both ids, never guessed. On a machine of a Cortex a store has
only the tasks it holds: it looks a reference up there first, so a call about a held task still routes while Cortex
is out of reach, and asks Cortex (`findTask`) for any other. A batch of tool calls is refused too, as
each may be for another board. The front door runs the first store's guard before it looks, as that refusal names tasks.
A run's own MCP address is its store's.

**Replacing** a machine on one board replaces it on every board (`SharedMachines.replace`): refused while the new install
holds tasks or has a run going for any board, and each other board then gives back what the old install held for it
(`replacements.followed`). The place answers to the server's id the new install joined with (`known_as`).

**A project that moves to another board** ([Moving a project](project-moves.md)) has its folder on each machine set up
for the other board's store by the server after the move (`carryFolders`), with the same check as choosing it on the
machine's card. A machine that can't be reached or refuses is listed in the move's result, and the folder is chosen again
on its card. The old board's store keeps its mapping of the folder, so a call there that names only that folder is
refused as shared by two boards, as after deleting a project.

#### The boards on a machine's computer

A machine also reports the boards on its own computer: those of the desktop app's server, of its service's local
server, or of the board it is part of (`runner/localBoards.ts`: in its process, or the desktop app's by its
`server.json`, sending the runner's own token, which a desktop app started with a token needs to be the same). It
answers `GET /fleet/boards` (capability `manageBoards`), which the server reads at most once a
minute while the machine is connected and keeps (`machines.boards_json`), so an offline machine's boards are still
listed, with when it was last seen (`Machine.localBoards`).

The owner may make, rename, recolour, archive, restore and delete them while the machine is online:
`POST /api/fleet/:id/local-boards` (`LocalBoardChange`) for the server, which calls `POST`, `PATCH`, `…/archive`,
`…/restore` and `DELETE` under `/fleet/boards` on the machine. The machine makes each change through that server's own
rules (agents at work, the last board, the typed name, uncommitted worktrees) and answers with its boards as they are
then. Only the owner: the signed-in browser on a cloud server, a page of the server on a computer (`boardsOwnerOnly`);
no program's credential and no tool. A machine that is offline, too old, or has no board server running refuses with
why, and nothing is sent. One lost after the change was sent says it may or may not have been made; the next report
shows which. A board there can't be opened from here; that is the desktop app's.

### A board that is also a runner

One install can play both roles: a laptop with its own board can also run tasks for another board
([ADR 0017](../decisions/0017-board-hosts-a-runner.md)). Settings › Integrations › Fleet › This machine has the
switch, **Let other machines run tasks here**, off by default. It is stored in the board's settings as
`hostedRunner` (`{enabled, bind}`), which no backup exports: it belongs to the machine.

**A second server in the same process** (`apps/server/src/hostedRunner.ts`). Turning the switch on calls
`startServer` again with `hostedRunnerConfig` (`config.ts`): the runner role, data dir `<board data dir>/runner`, port
`brandEnv("RUNNER_PORT")` (4318 by default), the board's token, and `hostedBy` set to the board's instance id. It is
an ordinary runner with its own database, instance id, pairing codes, tokens, worktrees, clones, change log and
Sail engine, so everything above holds for it unchanged, and nothing it holds is in the board's tables,
backups, stats or notifications. What differs:

- it starts and stops with the board (and with the switch), and comes back on at the board's next start when left on;
- it won't pair with the board that hosts it (409), and serves one other board like any runner;
- it reports `updatesWithApp` and never updates itself ([updates](#updates));
- it doesn't install the board skills (the board installs the same ones), and takes the board's T3 token, at its
  start and whenever the board's changes, since both talk to the one T3 Code on the machine;
- a start that fails (its port taken, say) is kept as `failed` with the reason, which Settings
  shows; the board runs on.

**Never a second runner.** A board doesn't start one while the machine has its own, as a service or by hand: it looks for
a runner answering on that one's data dir (`brandEnv("RUNNER_HOME")`, `~/.<id>-runner`) and fails with its address. The
local server of the [service](#the-service) runs beside the service's runner, and everything below is then about that one:
`GET /api/runner` says `service: true`, `PATCH` is refused (CONFLICT) with the command that switches it, and Settings
shows it on with no switch to use.

**Where it listens.** On loopback, which an SSH tunnel from the other board needs. **Reachable over Tailscale**
(`bind: "private"`) restarts it listening as `brandEnv("BIND")=private` does ([above](#listening-beyond-loopback)).
Only the runner's listener changes: the board's own stays on `127.0.0.1` with its own guard.

Turning the switch off, or changing where it listens, stops or restarts the runner, which ends the runs it has going
for the other board. `PATCH /api/runner` refuses that (CONFLICT) while it has runs in flight, unless `force` is set;
Settings asks first ("2 runs for desk are going here…", **Stop anyway**).

**Pairing.** `POST /api/runner/pairing` makes a code in the runner's database and answers it with the addresses to
give the other board (the tailnet one when it listens there, and its loopback URL for a tunnel's far end). The other
board pairs **By pairing code**. It is a request to the board's local API, which any process on the machine can
make, as a login there can run `pair`. `DELETE /api/runner/pairing` unpairs the board it works for; the tasks it
holds stay in its data dir. `GET /api/runner` (`HostedRunnerStatus`) is what Settings shows: off, starting, failed,
not paired, or the board it works for with what it holds and runs; `PATCH /api/runner` sets the switch and the bind.
The desktop tray's **Run tasks for another board…** opens that row ([desktop](desktop.md#window-and-tray)).

**Joining with a code.** `POST /api/runner/join` `{url, code}` (`HOSTED_RUNNER_JOIN_PATH`, `JoinHostedRunnerInput`) joins
the runner this computer has to a board that [made a code](#joining-with-a-code): the service's runner where it runs,
else this one, switched on first when it is off and off again when the join fails. A runner that works for a board
already is refused (CONFLICT, naming it). It then calls `joinBoard` with the runner's instance id and machine name and
writes `connection.json` in the runner's data dir, which the runner follows within two seconds, as after `connect`. A
code the board refuses, or an address that isn't safe, is a VALIDATION error with the board's sentence. Like the routes
above it is a local route, for this computer only (ADR 0003's guard), and never answered on a cloud server. The desktop
app's **Use this computer** calls it ([Desktop](desktop.md#use-this-computer)).

**One address for agents.** Agents on the machine, whichever board their task is on, call the board's
`127.0.0.1` MCP. The runner's own headless runs are given the runner's address, but a T3 Code thread or a CLI session
opened there for a held task uses whatever the user's MCP config names. So the board's `/mcp` looks at each tool call
first (`routeMcpCall` in `http/hostedForward.ts`) and hands it to the runner over loopback when it names:

| What the call names                                                        | Goes to                                |
| -------------------------------------------------------------------------- | -------------------------------------- |
| A folder (`workspacePath`, a session's `cwd`) in the runner's data dir, or a worktree of one of its clones wherever it is (T3 Code makes a thread's in its own folder) | The runner, whatever else it names |
| A task (`task`, `epic`, `tasks`) only the runner has, held or one it refers to | The runner                         |
| A task number both have, whether the runner holds its task or only refers to it | Refused, with both tasks' titles and ids |
| Tasks of both boards                                                       | Refused: one call per board            |
| A `projectId` only the runner has                                          | The runner                             |
| Anything else (a list, an overview, a task only the board has)             | The board                              |

The runner then treats the call as one from an agent on it ([tools on a machine](#tools-on-a-machine)), so a read of
a task it doesn't hold is passed to its board. While the runner runs, the board's server instructions end with
`HOSTED_RUNNER_INSTRUCTIONS`, so agents know to pass an id when a number is refused. REST `/api/tasks/:ref…` is
handed on the same way for a task only the runner has, and a number both boards use is refused there too (409, both
ids), unless a browser sent it (an `Origin`, `Sec-Fetch-Site` or
`Sec-Fetch-Dest` header, which every browser request has and a script's doesn't): a browser on the board only ever
sees the board's tasks.

### Running a runner while developing

`pnpm sandbox --runner` starts a second server in the runner role beside the sandbox's board, on its own free
port, with its own data dir and user home under the sandbox's temp folder. Add `--pollers --seed machine` to try
work on it: the pollers (Sail's engine on the board, the review watchdog and session status on the runner) are
otherwise off in a sandbox, and the seed gives the board a project whose repository the runner already has a clone
of, with an agent automation and a script automation to switch on. For an agent without a real one, set a stand-in
script as the provider's CLI path in the runner's settings (`PATCH <runner.url>/api/settings`). The `SANDBOX_READY` line carries
`runner: {url, port, home}`, and `pnpm sandbox stop` stops it with the rest
([sandbox skill](../../.claude/skills/sandbox/SKILL.md)). To have it connect by itself instead, make a code
(`POST <board>/api/fleet/join-codes`, or **Add machine** on the sandbox's Cortex) and, from `apps/server`, run
`<ID>_HOME=<runner.home>/data node --import tsx src/main.ts connect http://127.0.0.1:<serverPort> <code>`. To pair with it, make a code on its data dir from
`apps/server`: `<ID>_HOME=<runner.home>/data node --import tsx src/main.ts pair --json`, then
`POST /api/fleet {"via": "code", "url": "<runner.url>", "code": "<code>"}` on the board. The sandbox's board also
gets a free `brandEnv("RUNNER_PORT")` (`hostedRunnerPort` in its ready line), so turning on **Let other machines run
tasks here** there never takes 4318; to try it, pair a second board started by hand with its own `brandEnv("HOME")`
and ports. A task is handed over
with `POST /api/tasks/:id/hold {"machineId": "<id>"}`; an agent on the runner is `POST <runner.url>/mcp`. To see the
board catch up, stop its process (`kill -STOP <pid>`, then `-CONT`) or touch a server file so it restarts, and
change the task on the runner meanwhile.

To try a chain on the runner's own Sail: hand the tasks over **before** switching Start planned on (the board's
engine would otherwise start the first one itself), and point the runner's Claude Code at a stand-in script that reads
the prompt on stdin, moves the task it names through the runner's API, and prints `claude -p --output-format json`'s
result line. Setting the board's own CLI path to `/bin/false` keeps the board from starting a real agent.

## Decisions

- **A task's code has one place, and a session on a Backlog task goes where the user picks by handing the task over**
  ([ADR 0020](../decisions/0020-code-location-and-session-location.md)). Sessions are classed by whether they write
  code (`sessionWritesCode`, `customHandoffWritesCode`); one that does moves a started task to where it runs, once
  its work is pushed (#234), and running one that doesn't elsewhere is #235.
- **Picking a machine in the task's panel hands the task over at once**
  ([ADR 0023](../decisions/0023-picking-a-machine-hands-the-task-over.md)); the hand-off window's pick waits for its
  launch.
- **A project's folder on a machine is the user's choice, never a clone the runner made by itself**
  ([ADR 0019](../decisions/0019-user-chosen-checkout-per-machine.md)), so the agents, T3 Code and the user work in the
  same checkout there. It replaced mapping projects by remote and cloning on demand, which the hosted runner keeps.
- **A machine may open the connection, and the board's calls still go one way over it**
  ([ADR 0027](../decisions/0027-runners-connect-outward.md)), so the protocol, its replay and its refusals stay single.
- **A lost machine's tasks wait for the user, and go on elsewhere on a fresh branch**
  ([ADR 0028](../decisions/0028-a-lost-machines-tasks-are-reassigned-by-hand.md)). What the old machine did after that is
  written down, never applied.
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
  working when the release behind the symlink changes, which updating a machine will rely on.

- **The log holds states, not operations** ([ADR 0016](../decisions/0016-held-tasks-single-writer.md)). An entry is the task after the change, so applying it is the same
  whichever state the board was in and however often it arrives, and the two sides need not agree on ids or
  clocks. Replaying operations through the board's services would run every rule twice (a review round opened on
  both sides, a PR-merged move made twice) and break on the first id the two sides generated differently. The cost
  is that an entry is the whole task: a few kilobytes a change, dropped once applied.
- **The board shows its own edit before the machine has it.** The service layer is synchronous and the machine is
  a network away, so the edit is applied and queued in one write and settled by the machine's log. The alternative,
  holding every edit until the machine answers, would freeze the card of a task whose machine is off.
- **A long poll, not a stream.** The board's client already sends requests with a token to a verified address and
  a timeout; a read held open for 8 seconds reuses all of it, works through an SSH tunnel and a proxy alike, and is
  the catch-up and the live feed in one. A change still arrives within the request.
- **The runner's questions ride on the board's poll.** They work the same over every route, so a runner that knows no
  address of its board asks as one that connects to it does.
- **Held tasks live in the runner's own tables.** A separate store would have needed every tool rewritten against
  it; under the board's ids in the ordinary tables, the tools and services are the ones a board runs.
- **A job the board reads, not a request it holds open.** A run takes an hour and the link may drop in between; a
  job that outlives the request, read in short polls, survives that, and the same polling client already exists.
- **Jobs in memory, outcomes in the run's record.** A runner's restart ends its agents anyway, so a stored job would
  only be a record of work that is gone. What a board that restarted needs, how a run ended, the runner already keeps
  in the run it adopted, so a job gone from memory is answered from there.
- **A re-attached run ends by its automation's `afterRestart`, not by its `act`.** The action's code that would have
  judged the answer is gone with the process, and can't be entered again: the candidate isn't stored, and the guards
  at the top of `act` would refuse a run already going. Redoing the work (a `retry` mode) was for Review PRs and Fix
  PRs, which a board no longer sends to a machine that runs Sail.
- **The board's settings are sent, not asked for.** Rules run on the machine while the board is away (a move to
  Review opens a round), so the machine needs them beforehand; asking the board at that moment would not work.
- **Review rounds in the state, usage beside it.** Rounds are edited from both sides, so they travel both ways with
  the task. Usage is read on the machine only: in the state, a hand-over would have sent the board's own rows there
  and got them back marked as the machine's.
- **A session link names its machine.** After the task is taken back the link is all that is left to say where the
  session's files are; the hold is gone by then.
- **A held task counts as busy for another board.** The list a board publishes with its backup already stops a
  move of a task with work going on; nothing else about a hold is written anywhere a backup reaches.

- **One script for both ways of installing.** The board's SSH install pipes the script the release publishes, so
  the path a user takes by hand and the one the board takes can't drift apart, and there is one layout to update.
- **The script is generated, not a file in the repo.** It needs the product's name, its env var prefix and the
  release URL, none of which may be hard-coded; `packaging/install-arch.sh` is a file and has a test holding its
  copies to `package.json` instead.
- **ssh never trusts a new host key for the user.** `StrictHostKeyChecking=accept-new` would make the first
  install to a new machine work with no step by hand, and would also accept whatever answered at that name. The
  board is about to send that machine a pairing code and run agents on it.
- **Route state in memory, not in the table.** It changes every few seconds and means nothing after a restart.
- **The runner exits to update; it doesn't restart its own service.** A failed exit code is what both service
  managers already restart on, so there is no `systemctl` or `launchctl` call to get wrong from inside the service
  being restarted.
- **The runner checks the download against the release's own checksums.** They come from the same place as the
  tarball, so this catches a broken download, not a compromised release; nothing the board could send would be
  from anywhere else.
- **No downgrades.** Migrations only go forward.

- **A code made on the runner, not a link made by the board.** Whoever can log in to the machine already owns it,
  so that is who may pair it; a pairing request arriving over the network proves nothing. Writing the code
  straight into the database means even a tunnel to the runner's port can't make one.
- **The instance id as identity, not a key pair.** The board needs to know it hasn't been pointed at a different
  runner (a reused tunnel port, a reassigned address), and an id answers that. Proving identity to an attacker on
  the path is the transport's job: plain http is only used where the path is already encrypted.
- **Tokens in a file, not in `settings`.** Settings are sent to the browser and written into backups; a token in
  either could be replayed against the runner by whoever read it.
- **No expiry.** A runner works unattended for weeks, and a token that expired would stop it until someone was at
  both machines. Revoking is one command.

- **The machine runs the engine, not the board's runs by proxy.** Chaining has to go on while the board is off, so the
  rules that start the next task must run where the task is. Each candidate has exactly one engine (placement), so
  nothing runs twice, and a machine from before this keeps being driven by the board.
- **The board's whole Sail goes down, not what one task needs.** Switches are per project and epic and custom
  automations come and go; the runner keeps them as sent and maps them to its projects as it adopts them, so a task
  handed over later, or a pinned automation, already has them.
- **Runs and notifications travel in the log.** The log is already ordered, replayed once and caught up after an
  outage; a run of the machine's own is the machine's record, which the board keeps, unlike a job, which is the
  board's record of work it asked for.
- **Auto-pause on the board.** It is the one place the user resumes it, and it sees every run once replayed.
- **One writer per PR.** Two pollers would both move a task whose PR merged and both notify; the board stays off a
  held task's PRs and takes the machine's reading.

## Alternatives considered

| Option                                   | Why not chosen                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| Cloning each project on demand into the runner's data dir | The user didn't choose the folder or know of it, and T3 Code there never saw it as their project (ADR 0019) |
| Adopting a runner's old `repos/*` clones as its checkouts | Folders the user never picked; the user chose a clean start (ADR 0019) |
| Publish the server to npm                | Needs Node 24 and npm on the machine, and a global install per user                  |
| A single executable (Node SEA)           | Needs a build per platform on its own runner, and `migrations/` as embedded assets   |
| Run the server from the desktop app      | Electron's run-as-node fuse is off, and a headless server has no display for Electron |
| A system-wide systemd unit               | Needs root, and runs as a user who has none of the agent logins                      |
| The shared `brandEnv("TOKEN")` for boards too | One secret for local agents and remote boards: it can't be revoked for one, and agents reading untrusted text would hold the board's way in |
| SSH tunnels only, keeping the server loopback-only | Tailscale is a route from the start, and a tunnel dies with the session that opened it |
| Mutual TLS between board and runner      | Certificates to issue, renew and trust on machines nobody administers; the transports in use already encrypt |
| Binding to the Tailscale address only    | It doesn't exist until Tailscale is up, so a runner started at boot would fail; the peer filter gives the same reach |
| Copying the tarball from the board over SSH | The board would need every platform's tarball, 45 MB each; the machine has to reach GitHub for updates anyway |
| The board sends the checksum with the update request | The board would have to fetch the checksums for the runner's platform first, and it adds no trust: same source |
| Rolling back when the new release fails to start | Needs a launcher that outlives the server and a database snapshot, as T3 Code's has; the previous release stays on disk for now |
| Replaying operations (the service call and its arguments) on the board | Rules run on both sides, and ids and times differ between them; a state is the same wherever it is written |
| The board proxying every edit to the machine and waiting | A card that can't be touched while its machine is off; the service layer would have to become asynchronous |
| An event stream for the change log | A second way to read it beside the poll, for a latency a long poll already gives |
| The runner calling an API on the board | A second protocol with its own replay and refusals; a machine that has to dial out carries the board's calls instead (ADR 0027) |
| A run's progress as log entries | The log is a task's state; a run that fails before touching the task has none to write, and a run is the board's record, not the task's |
| Syncing every setting to the runner | Most are about the board's own machine (terminal, CLI paths, backup); only what work on a task reads is sent |
| Renumbering a machine's tasks when the board sees them | A number in a commit, a branch or a note would point at another task |
| The board's engine starting runs on the machine (jobs) for every automation | Nothing would start while the board is off, which is when chains matter |
| Syncing only the switches a held task needs | A task handed over later, or a scheduled automation pinned there, would find none until the next sync |
| Runs as part of the task's state | A task-less run (a pinned automation) has no task, and a run's every update would rewrite the task |
| The runner pausing automations by itself | The user couldn't resume it from the board, and the board wouldn't show it |
| A runner role inside the board's own services, one database for both | Every query would need to tell the two boards' rows apart, and one missed would show another board's task here |
| A second runner program (the release's tarball) beside the desktop app | A second updater, service and version to keep in step on a machine already running the app |
| Routing an agent by the MCP session it opened | The endpoint is stateless, and a T3 Code thread or a CLI session gives no hint of whose task it is beyond what it names |
| One limit on wrong pairing codes for everyone | Any machine that could reach the runner could keep pairing refused by sending wrong codes |

## Code map

| File                                    | What it does                                                         |
| --------------------------------------- | -------------------------------------------------------------------- |
| `apps/server/src/run.ts`                | `runServer`: starts the server in the role it is given and stops it on a signal; `runService`, the same for the service |
| `apps/server/src/main.ts`               | Arguments: `--runner`, `--service`, `--version`, `--help`, `service …`, `pair …`, `connect …` |
| `apps/server/src/logging.ts`            | The log stamp, the hosted runner's `[runner]` scope, `scrub`         |
| `apps/server/src/config.ts`             | `role`, from `--runner` or `brandEnv("ROLE")`; a runner has no `webDist`; `bind` |
| `apps/server/src/app.ts`                | `/api/health` with the role                                           |
| `apps/server/src/service/cli.ts`        | `service install`, `uninstall`, `status`, `runner` and `server` `on` and `off` |
| `apps/server/src/service/supervisor.ts`, `switches.ts` | The service's two servers, and the file that switches them |
| `packages/contracts/src/machineService.ts` | The service's unit name, flag and switches, which the desktop app reads too |
| `packages/contracts/src/fleetConnection.ts` | The connection a machine opens: its path, messages and what it may ask for |
| `apps/server/src/connectCli.ts`         | `connect <url>`, `connect status`, `connect stop`                     |
| `apps/server/src/integrations/fleet/outward.ts`, `connectionFile.ts` | The runner's end of that connection, and `connection.json` |
| `apps/server/src/integrations/fleet/connections.ts`, `http/routes/fleetConnect.ts` | The board's end: the machines connected now, and the path they connect at |
| `apps/server/src/integrations/fleet/socket.ts` | Messages to bytes and back, and the pings                      |
| `packages/contracts/src/fleet.ts`       | The machine API's schemas, paths and `MACHINE_PROTOCOL_VERSION`       |
| `apps/server/src/http/routes/fleetApi.ts` | The descriptor, the pairing exchange and the session                 |
| `apps/server/src/http/guard.ts`         | The machine API's rules and the peer check                            |
| `apps/server/src/http/addresses.ts`     | Loopback, tailnet, private or public; which connections a runner serves |
| `apps/server/src/services/fleetAuth.ts` | Pairing codes and tokens on the runner                              |
| `apps/server/src/pairCli.ts`            | `pair`, `pair list`, `pair revoke`                                    |
| `apps/server/src/integrations/fleetClient.ts` | The board's client: address rule, id and protocol checks, no redirects |
| `apps/server/src/integrations/fleetSecrets.ts` | The board's tokens file                                       |
| `apps/server/src/service/definitions.ts` | The systemd unit and launchd plist                                   |
| `packages/contracts/src/runnerInstall.ts` | The release's file names and URL, and the install script            |
| `apps/server/src/services/fleet.ts`  | The machines a board is connected to, as stored; prefixes            |
| `apps/server/src/boards/machines.ts`, `db/repos/serverMachines.ts` | The server's list of machines, which boards each works for, its limits and the boards on its computer (ADR 0038) |
| `apps/server/src/runner/stores.ts`, `route.ts`, `share.ts` | A store for each board on the runner, which store an agent's call is for, what the other stores use of the machine |
| `apps/server/src/runner/localBoards.ts` | The boards on the machine's own computer, in its process or the desktop app's |
| `packages/contracts/src/machineBoards.ts`, `sailLimits.ts` | `/fleet/boards` and the owner's changes; a board's own limits under the machine's |
| `apps/server/src/integrations/fleet/index.ts` | Connecting, the install job, one link per machine, status and update requests |
| `apps/server/src/integrations/fleet/bootstrap.ts` | The install over SSH and what it prints                  |
| `apps/server/src/integrations/fleet/ssh.ts`, `tunnel.ts` | `ssh`'s arguments and failures; opening a route   |
| `apps/server/src/integrations/fleet/link.ts` | Route order, waits and moving back                           |
| `apps/server/src/integrations/fleet/logins.ts` | The runner's login checks                                  |
| `packages/contracts/src/machineReadiness.ts` | `configuredProviders`, the card's groups, `cliSessionAvailability`, `fixOffer` |
| `packages/contracts/src/machineFixes.ts` | The fix table (`installFix`, `fixPlan`), fix ids, the `fix-command` and `fix-with-agent` specs, the board's API |
| `apps/server/src/integrations/fleet/fixOperations.ts` | On a runner: running a fix's command, Claude Code's fix, their deny rules and prompt |
| `apps/server/src/integrations/fleet/fixes.ts` | On a board: starting fixes, following them, checking they are offered |
| `apps/server/src/integrations/fleet/checkScript.ts` | The one check script and its reading, for the runner and the preflight |
| `apps/server/src/integrations/fleet/readiness.ts` | The runner's check of tmux, the CLIs in use, the OS and sudo  |
| `apps/server/src/integrations/fleet/providersInUse.ts` | The providers in use, from the settings and Sail      |
| `apps/server/src/integrations/fleet/selfUpdate.ts` | The runner updating itself                             |
| `apps/server/src/http/routes/fleet.ts` | `/api/fleet`                                                    |
| `packages/contracts/src/workingCopies.ts` | The log entry formats, `readChangeLogEntry`, and what a board and a runner exchange about a held task |
| `packages/contracts/src/taskNumbers.ts` | `taskLabel`, `parseTaskNumberRef`: a number with a machine's prefix  |
| `apps/server/src/services/workingCopies.ts` | A runner's working copies and change log: taking a task, logging, releasing, applying the board's edits |
| `apps/server/src/services/holds.ts`     | A board's holds: preparing a hand-over, applying log entries, settling edits |
| `apps/server/src/services/heldEdits.ts` | The wrapper that queues edits to a held task, and what a held task refuses |
| `apps/server/src/services/taskState.ts` | Reading a task's state out of a database and writing it into one     |
| `apps/server/src/integrations/fleet/sync.ts` | Hand-over, release, the poll loop, sending edits, answering the runner, handing finished tasks back |
| `apps/server/src/integrations/fleet/runnerRelease.ts` | A runner giving a task back: refusing while it is busy there, cleaning up its worktrees; giving one up |
| `apps/server/src/integrations/fleet/contact.ts`, `services/disconnects.ts` | When a machine counts as disconnected, and what that does to its tasks |
| `apps/server/src/integrations/fleet/handoverFork.ts` | On the new machine: the fresh branch, and the pull requests from it |
| `apps/server/src/integrations/fleet/leftovers.ts` | On the old machine: committing and pushing what wasn't, and what it leaves alone |
| `apps/server/src/services/lateUpdates.ts` | What a machine changed on a task it had lost, in words                 |
| `apps/server/src/integrations/stopTask.ts` | Stopping what works on a task on this computer                       |
| `apps/server/src/integrations/fleet/freshness.ts` | Whether the board's copy of a machine's held tasks is current after a wake |
| `apps/server/src/integrations/fleet/bridgeChannel.ts` | A runner's questions to its board, and whether it is away |
| `apps/server/src/integrations/fleet/checkouts.ts` | A board's own runner's clones of the board's projects      |
| `apps/server/src/integrations/fleet/projectFolders.ts` | On a runner: checking a folder for a project's checkout, clone targets, suggestions |
| `apps/server/src/integrations/fleet/projects.ts` | On a board: each machine's Projects view, Set up and clones |
| `packages/contracts/src/machineProjects.ts` | Checkouts on a machine: states, `/fleet/projects`, `project.clone`, the board's API |
| `packages/contracts/src/projectChecks.ts` | A project's checklist: its checks and their rules, `project.checks`, `evaluateCheck`, the board's view |
| `apps/server/src/integrations/projectChecklist.ts` | The agent that proposes a project's checks from its repository |
| `apps/server/src/integrations/fleet/projectChecks.ts` | On a board: running each project's checks on its machines, the schedule, judging, `stale` |
| `apps/server/src/integrations/stackFingerprint.ts` | What a checklist was made from: lockfiles, version files, CI workflows |
| `apps/web/src/components/settings/ProjectChecklistSection.tsx`, `projectChecklist.logic.ts` | Project settings' checklist editor, and what a machine's card shows of each project's checks |
| `apps/web/src/components/settings/fleet/MachineProjectsPart.tsx` | A machine's Projects part and the Set up dialog (`SetUpCheckoutDialog.tsx`); each checkout's T3 Code line (`CheckoutT3Line.tsx`) |
| `apps/web/src/components/handoff/machineT3.logic.ts`, `useHeldT3Entry.ts` | The hand-off's T3 Code entry for a held task: on, or off with why |
| `apps/server/src/mcp/runnerTools.ts`    | The tools on a runner: what runs here, what is passed on, what is refused |
| `packages/contracts/src/machineJobs.ts` | Jobs, the settings, transcript and image requests                    |
| `apps/server/src/integrations/fleet/remoteWork.ts` | The board's side: sending runs, commands, scripts and task-less operations, reading a run's job again after a restart, settings, images, the unpushed check, transcripts |
| `apps/server/src/integrations/fleet/runnerWork.ts` | The runner's side: what each job kind does, answering a job gone from memory from its record, and taking the board's settings; `createMachineRunner` and `createT3Blocker`, whether a run there is a T3 thread or headless and why |
| `apps/server/src/integrations/fleet/reattach.ts` | After a board restart: reading a run's job again on its machine and ending the run by how it ended |
| `apps/server/src/integrations/fleet/runnerInteractive.ts` | The runner's side of interactive work: `POST /fleet/t3` on its own T3 Code, connecting it and its state (`machineT3Status`), `POST /fleet/sessions` and the terminals waiting for a session to link itself (`terminalFor`) |
| `apps/server/src/integrations/fleet/remoteT3.ts` | The board's T3 Code with a held task's threads sent to its machine (`withMachineThreads`) |
| `apps/server/src/integrations/fleet/t3Projects.ts` | A runner's checkout as a project in its T3 Code: matching it, adding it, a launch's fallback ([its project in T3 Code](#its-project-in-t3-code)) |
| `apps/server/src/integrations/remoteTerminal.ts` | A session on a machine: ssh route, tmux script, quoting, preflight (tested) |
| `apps/server/src/integrations/fleet/jobs.ts` | A runner's jobs in memory, their timeout and cancel, and the errors that travel |
| `apps/server/src/integrations/fleet/operations.ts` | The operations a task-less job may name, and the `exec` they run programs with |
| `packages/contracts/src/machineSail.ts` | What a board sends a machine of its Sail, limits, the settings page's view of each machine |
| `apps/server/src/sail/placement.ts` | Which engine acts on which candidate: the board's or a machine's            |
| `apps/server/src/integrations/fleet/sailSync.ts` | The board sending its Sail to each machine, and what each has taken |
| `apps/server/src/services/runnerSail.ts` | A runner taking the board's Sail as its own                   |
| `apps/server/src/http/routes/tasks.ts`  | `POST` and `DELETE /api/tasks/:id/hold`, `POST …/pull-back`, `POST …/reassign`, `PUT …/run-on` |
| `packages/contracts/src/runOn.ts`       | `RUN_HERE`, `resolveRunOn`, `runOnLocked`                             |
| `apps/server/src/services/runOn.ts`     | `taskRunsOn`: where a task runs, read on the server                   |
| `apps/server/src/integrations/fleet/startOn.ts` | Handing a task to its machine when Start planned starts it  |
| `apps/server/src/integrations/fleet/launchOn.ts` | Handing a Backlog task to its machine when a session starts on it (ADR 0020) |
| `packages/contracts/src/machinePick.ts` | Any machine: the pick's rule and reason, the readings, always on (ADR 0039) |
| `apps/server/src/integrations/fleet/picking.ts` | The board's machines as candidates for a pick, and the pick for a task |
| `apps/server/src/services/machinePicks.ts`, `db/repos/machinePicks.ts` | The picks made, the go-ahead, a lost pick |
| `apps/server/src/integrations/fleet/goAhead.ts` | A runner asks for the go-ahead before it first starts a task it was picked for |
| `apps/server/src/runner/load.ts` | A runner's processor and memory reading, sent with its heartbeat |
| `apps/server/src/db/repos/machineUptime.ts` | How long each machine was online each day, for always on |
| `apps/web/src/components/task/RunOn.tsx`, `runOn.logic.ts` | The panel's chip, the hand-off window's control, the card's number, the offline callout, the waiting marks |
| `apps/web/src/components/settings/ProjectRunOnRow.tsx` | Project settings › Runs on                               |
| `apps/server/src/test/boardAndRunner.ts` | A paired board and runner for tests, with a link that can be cut    |
| `apps/web/src/components/settings/fleet/` | The Fleet section (with its T3 Code part, `t3Line`), the add dialog and their logic |
| `apps/web/src/state/fleet.ts`           | The machines query and its mutations, connecting a machine's T3 Code, the machine to bring into view |
| `apps/web/src/components/sessions/t3Offer.logic.ts`, `useT3OfferToast.ts` | A session error's offer: a T3 Code thread on the machine, or connecting its T3 Code |
| `apps/server/scripts/bundle.ts`         | The bundle, then the tarballs with `--tarballs`                       |
| `apps/server/scripts/tarball.ts`        | The pinned Node, the launcher, the tarballs and their checksums       |
| `apps/server/scripts/sandbox.ts`        | `--runner`; the board's free `brandEnv("RUNNER_PORT")`                |
| `apps/server/src/hostedRunner.ts`       | A board's own runner: starting it, its status and pairing, which store a call belongs to |
| `apps/server/src/http/hostedForward.ts` | Handing the board's MCP and REST calls about the hosted runner's tasks to it |
| `apps/web/src/components/settings/fleet/HostedRunnerSection.tsx`, `hostedRunner.logic.ts` | Settings' This machine |
| `.github/workflows/release.yml`         | The `server` job                                                      |
