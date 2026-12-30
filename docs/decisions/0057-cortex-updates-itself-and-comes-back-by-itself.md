# 0057 Cortex updates itself as a service, and comes back by itself when the new version doesn't start

Status: Accepted. Decided with the owner on 2026-12-28 (Alex): when the new version doesn't start, the old version and the
data come back by themselves, and Cortex says why (#541)

Builds on [0024](0024-sail-fleet-logbook.md), under which a runner updates itself when its board asks, and on
[0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md), which put this computer's runner inside Cortex.

## Context

Cortex says when a newer version is out (#517) and leaves the rest to the owner: run the install command again. A runner
already updates itself when its board asks. It can do so lightly, as it holds little that matters: a failed update leaves a
machine to install again.

Cortex holds every board. A new version changes their databases as it opens them, and migrations only go forward: once it
has, the old version refuses them. So a version that turns out not to start can't be undone by pointing `current` back.

## Decision

**Update now** is offered where Cortex can put a release in place and be started again: installed by the install script and
run by its service. Railway gets a link to where it is done, everything else keeps its instructions. (Since
[0060](0060-the-image-starts-a-release-from-its-volume.md) a Cortex run from the image has the same button, on Railway and anywhere
else.) Only a device that may manage Cortex sees it, and no agent can use it.

### The order

1. **Download and check.** The release is unpacked beside the running one, checked against its SHA-256, and its launcher has
   to answer `--version`. All of it is flushed to disk before anything points at it, as the launcher in it is also what
   would bring the old version back. It is what a runner's update does, in the same code (`releaseInstall.ts`).
   A release that never answers is ended after a minute, with all it started, and so is one that is being tried when the
   owner cancels.
2. **Wait.** This computer starts no new work, with a task or without one, and the update waits for what runs here and what is
   on its way here. Only a short look (a folder's list, a skill's text) still goes there. What would change something on it (a
   skill sync, the board's entry in an agent app) is refused when the user asks for it, and otherwise sent once the update is
   cancelled or over: cut off halfway, a write of the user's own settings can be lost. Other machines go on. The page names
   what it waits for, with **Cancel**. There is no "update anyway". The hold is in memory only, so a restart lets go of it.
3. **Mark, stop, copy.** Refused while another process runs a runner on this computer's runner folder: its databases are in
   the copy too. The copy is made with both data folders [held](#whose-data-it-is). The mark is written, Cortex stops, and every database is copied: `server.sqlite`, each board
   (archived ones too) and this computer's runner's, which the new version changes as well. Stopping first is what makes the copy
   as late as it can be: nothing can be written after it that a way back would lose. Each copy is opened and checked.
4. **Switch.** The mark says the new version is on trial, `current` is pointed at it, and the process exits for its
   service to start it.
5. **Decide.** The new version has made it once Cortex is up and every board that opened before the update opens again. Then
   the launcher's file and the mark go, and the copy stays until the next update. Otherwise the mark says to go back, `current` is pointed at the
   old release, and the process exits. The old release puts the copy back before it opens anything, says why on the
   page and in a notification, and clears the mark.

Until the mark and the launcher's file are gone, the new version answers every call with 503: what it took would be lost by a
way back that is still set. When they can't be removed, it hasn't made it, and goes back.

The old version restores its own data, rather than the new one: it is the version known to work here, and the only one that
runs when the new one can't.

### What brings the old version back

| What happens                                              | What notices                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| The copy fails, or the disk fills up while copying        | The old version, which starts Cortex again on data nothing has changed                |
| Cortex doesn't start, or a board that opened no longer does | The new version, after three tries                                                   |
| The new version ends before it can decide                 | The launcher, a shell script: it counts the starts and runs the old release at the fourth |
| The new version ends as if all were well (exit code 0), which no service starts again | What the launcher loads into Node before it: it ends with a failure instead, unless it was told to stop |
| The new version hangs                                     | The launcher's watcher, which ends it after 15 minutes; that counts as a start too      |
| A crash or a power cut                                    | Whichever version starts next, from the mark                                          |

The launcher is the check outside our own code. It reads one small text file, `update/trial`, and needs no Node.

### Never a mix, never in circles

The mark is one file, `update/mark.json` in the install's folder, replaced in one step and flushed to disk before what it
announces. What a start does follows from the mark and from which release is running:

| Mark      | Old release running                                   | New release running            |
| --------- | ----------------------------------------------------- | ------------------------------ |
| `copying` | Nothing had changed: drop the copy, say it was cut short | Can't be                     |
| `trying`  | Put the copy back, say why                            | Try, at most three times over  |
| `back`    | Put the copy back, say why                            | Point `current` back and exit  |

Putting the copy back is a rename per database, so it can be cut short anywhere and done again. The list of the copy says which
file on the disk each one is (its inode, which a rename keeps): one that is gone from the copy was put back when the live
database is that very file, and is lost otherwise. Cortex isn't started on data that is half put back.
`current` goes back before the data does, so the new version is never tried on data that is half put back.
When a part of the copy is missing, nothing is put back, the rest stays for its owner, and the page says that the data didn't
come back. The way back needs no room on the
disk: a mark that can't be written is only logged, as the old release running while the new one is on trial says the same. An update that went back isn't
tried again by itself.

A release put in place by hand meanwhile is neither of the two: it clears the mark and leaves the copy where it is.

### Whose data it is

Another server may take up a data folder while the update is under way: the desktop app, or a runner somebody starts. Putting
the copy back then would lose what it wrote, whether it still runs or not. Asking whether one answers isn't enough: one that is
busy doesn't, and one that has stopped can't.

- **A server holds its data folder** from before it opens a database until it has closed them all, with a lock the operating
  system drops when the process ends (`dataFolder.ts`). The update holds both folders while it copies and while it puts the
  data back, so neither ever happens beside a server. Cortex holds the folder of the runner inside it before it looks at
  that runner's connection, which it may change.
- **A server that takes up a folder with a copy in it says so** beside the copy, before it opens anything, and that stays when
  it has stopped. Only the new version on trial doesn't.

A folder that is held, or was taken up, is never written over. When it is Cortex's, the update ends there and the copy stays
where it is. When it is only the runner's, Cortex goes back without it, at once: what that runner wrote is kept, with the copy
beside it, and the page says so. That folder is no reason to stay on a version that doesn't work. If a newer version has changed
it, the old Cortex starts without its runner and says why, as an old version would damage it.

A server from before this lock is still noticed while it runs and answers, and not once it has stopped.

### Defaults

- **One copy**, the last update's. It is in the data folder, on the same disk, so putting it back is a rename. It isn't a
  backup: it goes with the disk.
- **Pasted images aren't in it.** They are files a version adds to and doesn't rewrite.
- **The space is asked first**, for the release, the copy, and as much again for the new version to rewrite the data. The
  last update's copy makes room for the data only: it is still there while the release is downloaded. Too
  little is refused before anything starts, with how much is needed.
- **T3 Code threads and terminal sessions aren't waited for.** They run outside the service and go on; they can't reach
  the board while it restarts. The page says so.
- **No automatic updates.**

## What this doesn't cover

- **A version that opens every board and is broken in another way.** The trial is over when Cortex is up. What was done
  since would be lost with the copy put back, so that is the owner's to decide, by hand ([backup.md](../features/backup.md)).
- **This computer's runner not starting inside the new version.** Cortex is up then, and says so on the machine's page.
- **A launcher that can't run**, or a disk that fails. The release answered `--version` through the same launcher here.
- **What changed outside the databases**: a skill the new version installed, or a file it wrote, stays.
- **A service switched off or removed halfway.** The update goes on, or back, at the next start.

## Consequences

- The formats of the mark and of `trial` are read by another version than the one that wrote them. They are only ever added to.
- Every release from this one on carries the check in its launcher. An update from an older version is the install command.
- Two servers can't run on one data folder any more, whoever starts them: the second one doesn't start, and says why.
- `current` changes only while no server of ours has a database open.
- The owner is told of a failed update at each start until that was written down, and gets one notification of it.
- A server that fails after it has begun to listen closes itself, so a failed try takes no changes that the way back would lose.
- A board that didn't open before the update doesn't stop it, and is copied as it is.

## Alternatives considered

| Option                                               | Why not chosen                                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Copy while Cortex runs, as a server move does        | Whatever is written between the copy and the stop is lost on the way back                                   |
| Let the new version put the copy back                | It is the version that doesn't work                                                                         |
| Migrations that go back                              | Each would have to be written and tested, and a version that fails halfway through one still leaves a mix   |
| Start the new version beside the old on a copy       | It would act twice: Sail, GitHub and the machines' connections can't tell a trial from the real one          |
| Count the starts in systemd (`StartLimitBurst`)      | launchd has no such thing, and it stops the service instead of bringing the old version back                |
| Copy without asking what space there is              | A disk that fills up halfway also stops the boards that run                                                 |
| Compare the databases with the copy to see who wrote | It says that something changed, not whether a server still has it, and the trial changes them too |
| Run Node under the launcher's shell, to see its exit code | The service's process would be the shell, where `service status` and joining go by its being the server |
| Keep a Railway token and redeploy from here          | A credential that can delete the server, kept to save one click. [0060](0060-the-image-starts-a-release-from-its-volume.md) updates without one |
