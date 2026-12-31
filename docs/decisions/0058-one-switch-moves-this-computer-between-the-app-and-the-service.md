# 0058 One switch moves this computer between the app and the background service

Status: Accepted (#540); amended for Macs by board task #620 (below)

Builds on [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md), under which this computer's server is a
Cortex with its runner inside it or a runner alone, and on
[0057](0057-cortex-updates-itself-and-comes-back-by-itself.md), whose hold on new work and lock on a data folder it uses.

## Context

The desktop app runs this computer's server (its Cortex, or its runner alone) as a child of its own. Quit the app and the
computer is offline: its tasks stop, and when it runs Cortex, the board is gone for every device. The background service
([fleet.md](../features/fleet.md#the-service)) outlives the app, and the app has always used it where it finds it. Getting
one meant pasting a command in a terminal, which installs a runner that knows nothing of the app's.

The owner wants one switch, **Keep this computer connected when the app is closed**, that changes who runs the server and
nothing else. The computer has to stay the same machine: its name, its folders, the tasks it holds, listed once.

## Decision

### Who runs it, when

| The switch | Runs this computer's server     | When the app closes      |
| ---------- | ------------------------------- | ------------------------ |
| Off        | The app, as a child process     | It stops                 |
| On         | The background service (systemd) | It goes on; the app only attaches |

There is no third state to keep in step: **the service's own file and switches are the switch**. The app shows it as on
when the service runs the part the app would (`serviceRuns`), whoever installed it, so a service put there by hand is the
same switch.

**The data is the identity.** Both run on the same runner folder and, where Cortex is here, the same Cortex folder, ports
and settings. The machine's id, its credential, its folders and its tasks are all in there, so nothing joins, nothing is
copied, and Cortex sees one machine that was away for a moment. A service that is installed for another folder is another
machine: the app leaves it alone, and says so instead of offering the switch.

### Handing over

One server at a time has the folder; the lock of [0057](0057-cortex-updates-itself-and-comes-back-by-itself.md) makes sure,
and the order makes sure it is never fought over.

| Turning it on                                                                 | Turning it off                                                   |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1. Ask once, in a window of the app's own                                     | 1. Refuse when the data is newer than the app, or an update is under way |
| 2. Download the release of the app's version, and check it                    | 2. Hold new work and wait for what runs                          |
| 3. Hold new work and wait for what runs                                       | 3. Switch the service off, and wait until it is really gone      |
| 4. Stop the app's server                                                      | 4. Start the app's own server                                    |
| 5. Install the service on the same folders, wait until it answers, and attach |                                                                  |
| **When any of it fails**: undo the service, start the app's own server again, say why | **When any of it fails**: switch the service on again, say why |

- **Nothing that runs is stopped.** The runner is asked to hold new work, says so to its Cortex, and the app waits until
  nothing runs there, with the number on the page and **Cancel**. The hold is the runner's, so it is the same whether Cortex
  is here or elsewhere; where Cortex is here, it does nothing of its own meanwhile either, such as a merge, and still starts tasks on other machines. It is in memory, and lapses within half a minute when the app no longer renews it: an app that dies
  leaves nothing held. The owner's Takes new work setting isn't touched. A Cortex from before this doesn't know the hold and
  may send more work; the app then waits for that too. Where Cortex is here, the app asks Cortex as well, and waits for what it
  runs by itself and while it brings boards in. While the server moves to another host, which can take its owner a week, or an update
  is under way, the switch is refused.
- **Off leaves the service installed**, switched off. On again is quick, and what somebody set in it by hand stays.
- **The app never attaches to a service that is going away.** A server that still answers in its last moments is waited out.
- **An older app never opens newer data.** The service can update itself past the app. The app's own server then refuses to
  open the folder, and off is refused with "update the app first".
- **Everything the change needs is a command of the server bundle**, `keep-connected`, which the app runs as it runs
  `connect`. The app has no systemd code of its own, and the logic is tested where the service's is.

### What is installed

**The published release, not the app's files.** The service runs the same `<id>-server` release the install script puts in
place, in the same folder, with the same check against its SHA-256. The app's version is the one installed, and one that is
there and newer stays. The release brings its own Node and a launcher that can bring an old version back
([0057](0057-cortex-updates-itself-and-comes-back-by-itself.md)), so the service updates itself from then on, whatever the
app does.

### Where it is offered

Linux with systemd, in a packaged release for an architecture that has a server release. Not on Windows, which has no
service, and not in a build from source, whose version has no release to download. The page shows nothing there rather than a
switch that can't work. There is no app for the Mac.

### Defaults

- **Off**, and only in Settings: a program that runs while the app is closed is the owner's to ask for. The first run had a box
  for it before this shipped. Beside where the server runs and what becomes of the old boards, it was one question too many.
- **Logging out.** systemd ends a user's services at logout unless linger is on. Turning it on may need a password, which the
  app never asks for: the switch works without it, and the page says "until you log out" with the one command to paste.
- **On asks once, off doesn't.** On puts a program on the computer. The page on screen may be a Cortex elsewhere, so the
  question is the app's own window, as for Use this computer.

## Consequences

- When this computer runs Cortex, the switch keeps all of Cortex on, for every device, and says so.
- The computer is away for some seconds at each change. Agents' calls wait through it as through any restart.
- With the switch on, the app and the service have versions of their own. The app attaches to an older or a newer one.
- Closing the app halfway leaves one of the two: before the service is installed the app's server starts at the next launch,
  after that the service has it.

## Alternatives considered

| Option                                              | Why not chosen                                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Publish the server as an npm package                | It would need a Node of the user's own, of the right version, and couldn't update itself: that relies on release folders and a launcher that npm doesn't make |
| Run the app's own bundle as the service             | Its program would be Electron, inside an AppImage that is mounted only while the app runs, and replaced by its updates |
| Keep the app running in the background with no window | It stops at logout and never starts on a computer nobody logs in to; and it is a whole Electron for one server     |
| Always use the service                              | A program that outlives the app is the owner's choice, and not every computer has systemd                           |
| Join the service as a second machine                | The computer would be listed twice, with its folders and tasks on the one that is off                                |
| Stop what runs, or offer to                         | A switch about closing the app shouldn't cost anybody a run                                                          |
| Hold new work in Cortex                             | Cortex may be another computer's, where this app may change nothing                                                  |

## Amendment: Macs (board task #620)

There is an app for Macs with Apple silicon now, and the switch is offered there too, with the same decisions. The service is
the launchd agent of [the service](../features/fleet.md#the-service). What differs:

- **Off disables the agent** as well as unloading it, as launchd loads every agent in the folder at each login.
- **It always stops at logout** and starts at the next login. A service that runs with nobody logged in would be a daemon of
  root's, outside the user's keychain, so the page says how it is instead of offering a command.
