# Backup and restore

Board tasks: #65; machine folders #69, guided setup #13, restore from Settings #70 and moving tasks between
machines #71 (epic #68).

The board lives in one SQLite file. If that file is deleted or corrupted, nothing else holds the board. Backup
writes the whole board out as JSON: on demand from the CLI, or on a schedule into a git repo the server commits
and pushes, so the history lives off the machine. Restore loads a dump into a new database, and can also put a
single deleted task back on a live board. Tasks in the trash are dumped like any other, with `deleted_at` set, so a
whole-board restore brings the trash back as it was; a dump from before the trash has no such column and loads with an
empty one.

## How it works

### The dump

`dumpBoard` reads every table in one transaction and returns a `BoardDump` (`packages/contracts/src/backup.ts`).
Rows keep the database's column names, and the manifest records the schema version: the last migration applied.
A dump the git backup writes also records the machine that wrote it (`instanceId`, `machineName`; see
[Machine folders](#machine-folders)); both are optional, so dumps from before them still parse.

The folder form is laid out for git:

```
manifest.json        format, app, app version, schema version, row counts
settings.json        allow-listed settings only
projects.json
labels.json          label colour overrides
relations.json       blocks / blocked-by pairs
counters.json
sail.json       Sail switches and config per scope, those for every project included (optional: older dumps have none, or `autopilot.json`)
recurring.json       recurring-task rules (optional: absent before Recurring tasks)
custom-automations.json  custom Sail automations (optional: absent before them)
skills.json          the skills, the user's and those automations brought (optional: absent before them)
suggestions.json     suggested changes to prompts and skills, open and decided (optional: absent before them)
transfers.json       tasks this board moved in from other machines (optional: absent before moving tasks)
applied-transfers.json  other boards' moves of this board's tasks that it has acted on (optional, likewise)
project-moves.json   this board's side of each project that moved to or from it (optional: absent before project moves)
moved-tasks.json     a pointer for each task that moved away with its project (optional, likewise)
tasks/2026-10/task-42.json   one task with its phases, steps, links, attachment rows, labels, reviews, findings and dismissed flags
attachments/<task id>/<id>.png   the task's pasted images (see attachments.md)
events/2026-10.json          the Logbook for the month the events happened
```

- **What every board shares** ([boards](boards.md#what-the-boards-share)) is in each board's dump, read from
  `server.sqlite` (`services/backup/shared.ts`): the shared settings of `settings.json`, the switches for every project,
  the custom automations and the skills. So any one board's backup can be restored by itself. Restoring it
  [replaces them only on a server with no other board](#what-a-restore-does-to-shared-settings).
- Tasks go in the folder for the month they were **created**, so old folders stop changing. Events live
  apart from tasks, by month, so a long-running task's file doesn't grow with every step update.
- Every file is deterministic: rows sorted by key or plan order, one row per line, trailing newline. The same
  board gives byte-identical files, and a write only touches files whose bytes changed.
- A deleted task's file is removed, so git history shows what was lost and when. Files the dump doesn't own
  (`.git`, a README) are left alone.
- Each file is written to a temp file and renamed, so a crash never leaves half a file.

The single-file form (`export --file`) is the same `BoardDump` as one JSON document, for moving a board by hand.

A backup or board file from before task templates, automation variables and Sail's budgets, daily caps and quiet hours
were removed still goes in: it is loaded at its own schema version and migrated like a board, so its rules, automations
and switches are converted (migrations 110 to 112), its `templates.json` is read for the rules that used one, and the
settings that are gone (`RETIRED_EXPORTED_SETTINGS`) are dropped.

### What's left out

- **Settings** are exported from an allow-list (`EXPORTED_SETTINGS` in `apps/server/src/services/settings.ts`).
  The T3 token and the backup settings themselves (they describe this machine) stay out, and so does any key
  nobody has added to the list. A test fails when a new setting is in neither the allow-list nor the
  machine-only list. Saved board views (`savedViews`, [saved-views](saved-views.md)) and Sail's engine
  settings (`sailEngine`) are exported, and so is `generalProjectId` (which project is General), so a
  restore doesn't make a second one; a dump from before General existed gets a new one on the next start;
  its pause (`sailPaused`) isn't, so restoring a backup can't lift Pause Sail.
  Neither is the board's time zone (`timeZone`): the first browser to open a restored one gives it a new one
  ([Cortex](cortex.md#time-zone)).
- **Sail runs** are history, so they stay out; Sail's settings go in ([sail](sail.md)). The same
  goes for deleting them: the run history page deletes runs by hand ([sail](sail.md#run-history)), and a
  backup can't bring them back.
- **Which machine a task runs on** ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)): `task_holds`, the machines still
  to be told to give a task up (`lost_holds`) and Any machine's picks (`machine_picks`), like the `fleet` table itself,
  belong to this board and that machine. The dump lists its tables by name, so none of them is in it. A machine keeps no
  copy of a task, so there is nothing of it to back up there. Restored, a task runs on no machine: restoring the whole
  board from Settings drops every hold, lost hold and pick (`restoreBoardLive`). A machine that held one of the backup's
  tasks, or was still to be told to give one up, gets a lost hold for it, so the next hand-back pass tells it to stop
  and push, as when a task is taken back. A task the backup lacks is gone, as if deleted: its machine is still told to
  stop it, by its id (`gone_holds`), and nothing is pushed. Either way the task's links as they were before the restore
  go with it, so a session the backup's copy doesn't name is stopped too. A second restore before the machine was
  told keeps what the first saved for it, merged with the task's links then (each session or thread once), and writes
  the board and those records in one transaction. A task that is gone and comes back (restored again, by task or with
  the board) is lost there instead of gone; handed to that machine again, or the machine replaced by a new install,
  it is told nothing. The fence counts (`task_fences`,
  [Fleet](fleet.md#the-dispatch-fence)) aren't in the dump and stay, so what was sent before is still refused. An
  import from the command line (`restoreBoard`), which builds a new file, copies them from the file it replaces, every
  task's, in the dump or not. The counters are in the dump, so the highest number each machine's prefix reached
  (`machine_task_number:<prefix>`, from older data: machines no longer number tasks) survives a restore.
- **Each project's folder on each machine** (`project_folders`, [Fleet](fleet.md#projects-on-a-machine)) is what the
  machines last reported, so it stays out: they report it again. Restoring the whole board from Settings drops the rows
  of projects the backup doesn't bring back and writes each restored folder project's key as its machine's row
  (`restoreBoardLive`).
- **What the machines said was made** ([Stats](stats.md#commits)): commits (`machine_commits`) stay out, as the
  machines' reflogs say them again, and where each machine's last read stopped (`activity_watermarks`) is cleared on a
  restore, since session usage comes back as the backup has it: the next read starts from the beginning, its usage
  replacing what is there and its commits deduplicated by hash. A restored board's commits of projects it doesn't
  bring back go.
- **Which machine does the board's work without a task** ([Cortex](cortex.md#work-without-a-task)): the machine
  picked for Orchestrate in a project (`sail_machines`) and the machine each piece of work is with now (`sail_work`).
  A machine gets a new id on each server it is connected to, so in a new database a pick would name nothing; restoring
  onto the same server leaves both as they are. On a server filled from a backup, pick Orchestrate's machines again, as
  you choose each project's machine again.
- **What the server keeps for itself:** its devices, its [secrets](cortex.md#secrets) and the record of images in its
  bucket (`image_copies`). On a server filled from a backup, add the devices and the backup's key again.
- **Approvals** ([Cortex](cortex.md#approval)) are in the dump, and count only when the owner restores it, signed
  in. Restored by anyone else, or moved from another board, every task needs approval again. One a machine's trust
  gave counts only if that machine's credential still works and its level hasn't been lower since: a task or board
  restore runs the same check as a change of trust, before it is shown.
- **A link's `snapshot_json`, `synced_at` and `pr_changes_json`** are the GitHub and T3 pollers' cache, rewritten on
  every poll (`pr_changes_json` is when each PR state began, for Sail's custom PR triggers).
  Dumping them would make every scheduled run a commit; the pollers refill them after a restore.

### Restoring a board

`restoreBoard` (`apps/server/src/services/backup/restore.ts`):

1. Checks the manifest: our app, a format this version reads, a schema version it knows (a dump from a newer
   version is refused).
2. Refuses a database that already holds a board unless `force` is set. With `force`, settings that never go
   into a dump (the T3 token, the backup setup) are carried over from the database being replaced.
3. Creates `<db>.restoring`, migrates it **up to the dump's schema version**, and loads every row in one
   transaction with foreign keys deferred. Before committing it runs `PRAGMA foreign_key_check` and compares
   each table's row count with the manifest; any mismatch rolls the whole load back.
4. Runs the remaining migrations, so a dump taken today still restores after future migrations ship.
5. Moves the old database aside as `<db>.before-restore-<time>` and swaps the new one in.

#### What a restore does to shared settings

A restore is of one board, and must not change the others. So the settings, Sail's switches for every project, the custom
automations and the skills are replaced by the backup's only when the server has no other board, archived ones counted
(`server.alone`); with one they stay as they are, and the Restore dialog says which it will be (`replacedLine`). When they
are replaced, the copy of the board from before (`.before-restore-<time>`) gets the ones it replaced (`keepShared`), so it has
all of what the restore took. When `pnpm backup import` replaced a database that can't be read, they go into a board
database of their own beside it (`.before-restore-<time>-settings`), and the backup's are still put in. The T3 token and Pause Sail aren't in a backup and always stay. `pnpm backup import`
follows the same rule through `server.sqlite` in the data dir (`openShared`), which a data dir that never ran a version
with shared settings doesn't have yet: there the board's own rows are the settings until the server starts.

[Cortex](cortex.md#projects-by-repository) first refuses a board whose projects have folders or share a repository
(`assertCloudDump`), here and when restoring from Settings, since it finds its projects by repository.

[Bringing boards into Cortex](board-moves.md) builds a board through `restoreBoard` too, into a database of its own that
is put on the list only once it is checked, and never into a board that is there.

The CLI's data dir is `CORTEX_HOME`'s when it is set, as the launcher reads it, else `HOME`'s, as a cloud host sets it,
else Cortex's default. It is never a `HOME` that holds the board server's data from before Cortex (opening that would
upgrade it, and only a [bring](board-moves.md) reads it) or a runner's (`folderKind`, `offline` in `cli/backup.ts`). A
board database alone with no runner's mark, beside a Cortex at its default place, may be either: the CLI asks for
`CORTEX_HOME` rather than guess, and one it can't tell at all is refused the same way. For an old board's or a runner's
`HOME` it uses Cortex's default only when a Cortex is there; otherwise it refuses, naming what is missing, rather than
upgrade that folder or make an empty Cortex. Export and restore refuse a data
dir with no board rather than make an empty one, and write nothing there besides what they are asked to. Nor do they touch a board a bring that was cut short left
(`held` in `boardsOnDisk`): the next start takes it off, with whatever was written to it.

The CLI refuses to restore while a server is running on the data dir. A running server writes `server.json`
(its pid and URL) into the data dir and removes it on close; the CLI checks that URL's `/api/health`, so a
file left by a crashed server doesn't block a restore.

### Restoring one task

`backup.restoreTask` puts one task from a dump back on the live board with its plan, links, labels, reviews
and history, and logs a `restored` event. It refuses a task that is still on the board unless forced (which
replaces it), brings its project back from the dump when it is on the board no longer (below), takes a new number if another task holds the old
one, drops a "closed by" pointer to a task that no longer exists, and keeps other tasks' "closed by" pointers to
a task it replaces. Epics work the same way: a task goes back into its epic only if that is still an epic in its
project (else it comes back loose), a replaced epic keeps its tasks, and the epics involved re-derive their
status ([epics](epics.md)). A task in the trash here is replaced without force, keeping its number, and every
restored task comes back live (`deleted_at` cleared). A dump at an older schema is first
loaded into an in-memory database, migrated and dumped again, so its rows fit the current tables. One from before
Sail, Fleet and the Logbook had their names has its tables and stored values renamed on the way in (`renamedDump`,
[ADR 0024](../decisions/0024-sail-fleet-logbook.md)). The CLI writes the database directly, so it refuses while
the server runs on the data dir, and the server has no route that takes a dump file. Stop the server first, or
restore the task from Settings (below). The CLI reads only where the data is from the server's env: it needs none of
its sign-in variables (`offline` in `cli/backup.ts`).

Pasted images are copied next to the JSON and copied back by a restore; see [attachments.md](attachments.md).

### Restoring from Settings

Settings → Backups → **Restore…** (`RestoreDialog.tsx`) restores from the git backup while the server runs.

- **Reading a commit.** `GET /api/backup/history?machine=` lists the last 100 commits that touched a machine's
  folder (this machine's by default: the folder of its name, else one this board owns), wherever that backup was
  then: `git log --follow` on its manifest finds the names it had before a rename and the flat dump at the root it
  was moved from, and those commits are listed and read under the name of the time. The other routes take `commit` (a hash or `HEAD`, nothing git could read as
  an option) and `machine`; they check the commit out with `git worktree add --detach` into a temporary folder
  outside the clone, read the folder's dump (or the flat dump at the root, for commits from before machine
  folders) and remove the worktree. The clone's own branch and working tree are never touched, so a scheduled run
  can go on beside it.
- **Tasks.** `GET /api/backup/diff` compares the backup's task bundles with the board's, by task id, and lists
  the ones missing from the board and the ones whose contents differ (events don't count).
  `POST /api/backup/restore-tasks` (`numbers`, `force`) runs `restoreTask` for each, with the images copied from
  the worktree, and reports each one: one failing (its project is gone) doesn't stop the rest. The dialog always
  forces, since picking a changed task asks for the backup's version.
- **Whole board.** `POST /api/backup/restore-board` needs `confirm: "RESTORE"`. `restoreBoardLive` (`restore.ts`)
  upgrades the dump, copies the open database to `<db>.before-restore-<time>` with `VACUUM INTO`, then wipes and
  loads every table the dump holds in one transaction, with the checks `restoreBoard` makes, and keeps the
  machine-only settings. The [shared settings](#what-a-restore-does-to-shared-settings) are replaced in the same step or
  not at all. Foreign keys are off around that transaction, so wiping a task doesn't cascade into
  tables the dump doesn't hold: a task that comes back keeps its notifications and Sail runs, and rows left
  pointing at nothing are deleted, as the cascade would have. The service then publishes `board.reset`, and open
  boards refetch everything ([live-sync](live-sync.md)). The restore is synchronous from the VACUUM to the
  commit, so no scheduler tick or request writes in between; an agent run already going carries on against the
  restored board.
- **Another machine's folder.** A whole-board restore from a folder another board owns needs `otherMachine`:
  `take-over` (new hardware, same board) sets this machine's name to that folder and marks it adopted, so the
  next run, started straight away, writes it with this board's `instanceId` instead of refusing the name;
  `new-board` keeps backing up to this machine's own folder, so the old machine and this one don't write into
  one folder. The adoption is kept in a file in the clone's `.git` (it belongs to this machine and survives a
  restart) and removed only after a run has pushed the folder: until then the remote's copy still names the old
  board, and a failed first push (new hardware with no git sign-in) must not turn into "choose another name".

### Scheduled git backup

Settings → Backups connects a GitHub repository with a deploy key, sets the interval and names the
board's folder in the repo (the machine name); the clone is in the data dir (`<the board's folder>/backup`), so there is
no folder to choose. How it signs in is in [Cortex](cortex.md#backup-to-a-github-repository).
`apps/server/src/integrations/backup/backup.ts` checks every minute whether a run is due (and once shortly after startup).
A run:

1. Prepares the clone: an empty folder is cloned from the remote (or `git init`ed without one). A folder
   with no `.git` is accepted only if it already holds a backup. A repo with tracked files but no backup of ours
   (a `backup.json`, a flat dump, or a machine folder) is refused, so the board never commits into someone else's
   repo; a README, licence, `.gitignore` or `.gitattributes` (what a host adds to a new repo) doesn't count.
2. Pulls with `--rebase` when the branch has an upstream, so commits made on the remote (another machine's
   backup, a README edited on GitHub) don't get every push rejected. A failed pull (offline) is aborted and
   recorded; the run still commits locally. Leftover `*.json.tmp` files from a crash are removed before writing.
3. Moves a flat backup into this machine's folder, or renames this machine's folder, each in a commit of its
   own, and refuses a name another machine's folder has (see [Machine folders](#machine-folders)).
4. Acts on other boards' moves of this board's tasks, read from every machine folder's `transfers.json`
   ([Moving tasks between machines](#moving-tasks-between-machines)), so the dump has them archived.
5. Writes the dump into `<machine name>/`, `machine.json` beside it and `backup.json` at the root, `git add -A`,
   and commits only if `git status` shows changes. The message counts task files: `Back up board: 2 tasks changed, 1 added`.
6. Pushes when the branch is ahead of its upstream (or has none yet).

git runs with the deploy key and nothing else of the computer's git setup (`deployKey.ts`), so the computer's own git
logins are never used. `GIT_TERMINAL_PROMPT=0` makes a missing credential fail instead of hanging. When git has no
identity, commits use the app's name. A failed run or push is
recorded as `lastError` in the status and retried next run; commits made while offline queue locally and go
out with the next push.

The status (last run, last commit, last push, last error) is held in memory and served at
`GET /api/backup/status`; "Back up now" calls `POST /api/backup/run`. `GET /api/backup/machines` lists the
repo's machine folders (folder, owner, whether it is this board's, when a commit last touched it, as of the
clone's last pull).

### The setup for a folder of the user's own

A board on a computer once set up its backup in a folder the user chose, with any remote, signed in with the
computer's own git logins, through a guided dialog. That dialog went with the board role, and its routes
(setup info, making the repo with `gh repo create`, checking a remote) went after it. Cortex's backup signs in with a
deploy key instead ([Cortex](cortex.md#backup-to-a-github-repository)), and checks the repository through that.

`PATCH /api/settings` still takes `backupDir: null` and the other backup settings, though Cortex's clone ignores
`backupDir`.

### Machine folders

Several machines can back up to one repo. The repo holds `backup.json` and one folder per machine:

```
backup.json      {"app": ..., "repoFormat": 1}: marks the repo as ours and versions this layout
laptop/          one machine's dump, laid out as above (manifest.json, tasks/, events/, ...)
desktop/
```

- **Identity.** Each board has an `instanceId`: a random uuid kept in its database as the `instanceId` setting
  (`instanceIdIn` in `context.ts`), first taken from `<data dir>/instance-id` (`apps/server/src/instance.ts`, made by
  writing a temp file and hard-linking it into place, so two processes starting at once agree on one id). A board that
  comes back from the bucket on an empty volume is then still the same board. It isn't on the allow-list, so it is
  never part of a dump and a restore keeps the one the database has: a board restored onto a new server is a new
  machine. The folder's `manifest.json` records
  the `instanceId` and `machineName` that wrote it, which is how a folder's owner is known.
- **The name** is the `machineName` setting, machine-only like the rest of the backup settings. The setup connects
  with the name it is given, `cortex` unless another is typed (`CLOUD_MACHINE_NAME`, since a container's host name is
  random). Unset, it is the host name made folder-safe (`machineNameFrom`), and the first backup saves it as the setting, because some host
  names change with the network (macOS) and each change would move the folder. It must be letters, digits, `.`,
  `_` or `-`, starting with a letter or digit; not `tasks`, `events`, `attachments`, `backup.json` or
  `manifest.json`; and not a name Windows can't use as a folder (`con`, `nul`, `com1`, ..., or a trailing dot), so
  every machine can check the repo out (`MachineName` in contracts).
- **Name clash.** After the pull, a folder of the same name (ignoring case, as Windows and macOS do) whose
  manifest names another `instanceId` fails the run with "choose another machine name in Settings"; so does a
  same-named folder that isn't a backup. When this machine committed its own folder of that name before it saw
  the remote (backed up with no remote set, or offline), the pull itself stops on a conflict; the run then
  checks the upstream's folder of that name and fails with the same message instead of git's. Once the machine is
  renamed, the next failed pull finds unpushed commits that wrote into another machine's folder, keeps them on a
  local branch `unpushed-backups-<sha>` (they may be the only copy of that machine's older snapshots), resets to
  the upstream and sends a `backup_notice` naming the branch; the run then writes the whole dump again from the
  database. A folder whose manifest has no `instanceId` (moved in from a flat backup
  by hand) is taken over.
- **Renaming.** When this board's folder (found by `instanceId`) has another name and nothing holds the new one,
  the run moves it with `git mv`, through a temporary name so a change of case works (and is recorded where git
  ignores case), and commits
  `Rename the backup folder laptop/ to work-laptop/`.
- **Migration.** A repo with a dump at its root (a flat backup, from before machine folders) is moved into this
  machine's folder by the next run: every dump entry (`DUMP_ENTRIES` in `files.ts`) is renamed into it,
  `backup.json` is written, and the move is committed on its own as `Move the backup into laptop/`, so
  `git log --follow` keeps each file's history. The run then sends a one-time `backup_notice`
  ([notifications](notifications.md)). An older version pointed at a migrated repo finds no root `manifest.json`
  and refuses it as "other content" instead of writing over it.
- **No conflicts.** Each machine writes only inside its own folder, and `backup.json` holds nothing per machine,
  so every machine writes the same bytes. Two machines that both add it before seeing each other's rebase
  cleanly.

The CLI's `import` and `restore-task` take a backup repo with `--machine <folder or name>` (not needed when it
has one machine), one machine's folder, or a flat backup (`resolveDumpDir` in `repo.ts`).

### Several boards

Each board of a server ([Boards](boards.md)) is a machine of its own to the backup: its own setup, schedule, clone
(`<the board's folder>/backup`), `instanceId` and folder in the repo, so it has its own history and is restored by itself.
Boards can share one repo, and the setup offers a new board the one another board uses (`otherBoardsRemote`,
`otherBoardsRepository`).

- **The name** of a board beside the first one starts as the first one's with its own, such as `laptop-personal`
  (`boardMachineName`), and is kept from its first backup on like any default name.
- **One clone for two boards**, when the user chose the same folder for both: their runs take turns (`aloneIn`), since
  each stages and commits everything. A take-over's note in `.git` says which board it is for.
- **An archived board** isn't backed up again until it is restored. Its folder in the repo stays as it was, and so does
  a deleted board's: only the user deletes that.
- **The CLI** is about the first board, whether or not the server runs, unless `--board <name or id>` names another
  (`targetOf` in `cli/backup.ts`). Importing to an archived board or restoring a task there is refused; exporting isn't.
- **Move tasks…** lists the other boards' folders among the machines, so tasks can go from one board to another through
  a repo they share.

### Moving a project to another board

A project that moved to another board of the server ([Moving a project](project-moves.md)) leaves a pointer per task on
the board it left (`moved_tasks`). The pointers and each board's record of its moves (`project_moves`) are in the dump
and come back with a restore of the board, so old numbers still lead to the tasks.

A backup from before the move still holds the project's tasks:

- **Restore → Tasks** marks a task this board has a pointer for with where it lives now (`BackupDiffTask.movedAway`),
  and its checkbox is off. Restoring it by itself, also from the CLI's `restore-task`, is refused with the same reason.
  A pointer counts only while the task is still where it leads (`whereIs(...).now`): once that board was restored from
  before the move, or the task was purged there, the task is on no board, so it can be restored here, and the stale
  pointer goes in the same write. A walk that breaks on the way looks in every other board before it says so. Its
  project, on no board either then, comes back from the backup with it (an event tells open tabs; on Cortex without its
  folder or its key), unless a project here has its repository. A board on the list that can't be read may still have the task, so a pointer to it
  counts (`unreadable`). The CLI reads one board alone, with no other to follow a pointer to: it takes every pointer to
  count, so a task behind a stale one comes back from Settings, while the server runs.
- **Restore → Whole board** warns how many tasks would come back as a second copy, per board they live on now. Restoring
  the whole board is still the owner's choice after that.

### Moving tasks between machines

Settings → Backups → **Move tasks…** (`MoveTasksDialog.tsx`) brings tasks from another machine's latest backup
(HEAD of the clone, as of its last pull) onto this board, moved or copied. It is for switching which board you work
from; running tasks on another machine is #12.

- **Offer.** `GET /api/backup/machines/:name/tasks` reads the folder's dump (`withDumpAt`, refusing this machine's own
  folder: that is Restore) and its `machine.json`, and returns its tasks (`onBoard`: `no`, `here`, or `archived` for
  an archived copy here) and its projects, each matched to one here (`matchProjects`): the same project id (a board
  restored from this one shares them), then the same repo, then the same title. `machine.json` is written by each
  run beside the dump: its projects' origins (the project's stored `repository`, or `git remote get-url origin` in a
  project folder on the server's computer, which Cortex's projects don't have; `normalizeRemote`d so SSH and HTTPS
  forms match) and `busyTaskIds`, tasks with a queued or running Sail run or a running agent session, and tasks that
  run on a connected machine (a move of one is refused like any busy task's; a move that arrives anyway ends the
  hold), with `heldBy` naming each one's machine so the refusal says where to take it back. Neither is in the dump (runs and link snapshots aren't backed up), which is why the
  file exists; it is not part of `BoardDump`.
- **Import.** `POST /api/backup/import-tasks` (`machine`, `taskIds`, `mode`, `projectMap`) runs
  `backup.importTasks`, each task in its own write (epics first, so a task picked with its epic goes back into it):
  the task keeps its uuid, gets a new number (an archived copy here is replaced and its number reused), goes into
  the mapped project, keeps its epic, blocks and "closed by" only where they exist here, and leaves `t3_thread` and
  `agent_session` links behind, since those run on the other machine. It logs `imported` (mode, source folder and
  number, dropped links). A live copy here is refused, and so is moving a busy task (copying one warns) or one already moved away from
  that board: its `moved_to_json` is set, or the latest transfer of it in any folder's `transfers.json` took it off
  that folder before it has acted on it (`movedAwayIn`). It is open elsewhere, so it is moved from there; copying it
  warns.
- **Picking.** The offer is filtered in the browser (`filterOfferedTasks` in `moveTasks.logic.ts`): a search
  (`#12` or `12` matches that number, other text matches titles holding every word), a project, a status ("Not
  done" and "All statuses" besides the columns), and switches that hide unavailable tasks (those `blockedReason`
  rejects for the current mode, so switching Move/Copy changes them) and tasks archived there. The defaults show
  open work only: not done, available, not archived. The list runs newest first. "Select all shown" picks the
  selectable tasks the filters show; picks stay picked when a filter hides them, count toward the button and the
  project mapping, and the list says how many aren't shown. Filters reset with the machine and aren't saved.
- **Epics.** Each offered task carries `epicId` (its `parent_id` there, or null). `groupOffer` puts each shown epic's
  shown tasks under it, indented, with a chevron that folds the group (open by default; a folded epic says how many
  of its tasks it hides and how many of those are picked). A task whose epic isn't shown, or isn't in the backup,
  stays in the flat list. Ticking an epic (`toggleEpic`) ticks it and every task of it that `blockedReason` lets
  through for the mode and isn't archived there, done ones included, hidden by a filter or not; unticking it unticks
  all of them. Its box shows a dash (`epicTickState`) while only some of those are picked. An epic already here still
  ticks its tasks, so they go back into it. An epic's box ticks its tasks even while the filters hide them all.
  `pickWarnings` shows under the list, in Move, an epic picked without some of its tasks (done ones too, all but
  those archived there or already here), which that machine takes out of the epic when it applies the move; and, in either mode, tasks picked without their epic when that epic isn't on this board, so
  they land outside any epic. Tasks whose epic isn't in the backup get no warning: the offer can't say where it is.
- **Transfers.** A move also records a `task_transfers` row (`TaskTransfer` in contracts: transfer id, task, source
  folder and instance id, its number and `updated_at` there, this machine's name, instance id and number for it,
  time). The table is dumped as this machine's `transfers.json`, and the import starts a backup run so it is pushed.
- **Applying.** Each run, after the pull, reads every folder's `transfers.json` (`transfersIn`: deduplicated, oldest
  first) and calls `backup.applyTransfer` on each, the one way a transfer is acted on, so one that also arrives
  another way later (a live link between boards, #12) is applied once. It ignores transfers this board didn't
  originate and ones it made. A transfer is this board's when it names its instance id, or the folder it backs up
  to now: a board that took over another machine's folder carries on that board's tasks, moves recorded against the
  old owner included, and records every other
  id in `applied_transfers` before acting. It archives the task, sets `movedTo` (the card's "Moved to desktop #57"),
  logs `moved_away`, and takes an epic's tasks that aren't archived (done ones too) out of it. A task gone since, or moved back here after the
  transfer (this board's own later `task_transfers` row for it), is recorded as `skipped`. A task whose `updated_at`
  is later than the transfer's `sourceUpdatedAt` (it changed after the backup it was taken from), that is busy, or
  that another transfer already moved away (two boards took it from backups made before either move was applied, so
  it is open on both), is still archived, with a `backup_notice` on it ([notifications](notifications.md)).

- **JSON in git, not a copy of the `.db`.** The database runs in WAL mode; sync tools copy the `.db`,
  `-wal` and `-shm` files independently and can capture an inconsistent set, and a binary file in git stores
  a near-full blob per commit. Text dumps diff cleanly and give a readable per-task history.
- **One file per task, sharded by month.** Not for size (thousands of tasks are a few MB) but for small
  diffs, files that go quiet once their tasks are done, never meeting GitHub's file size limit, and
  single-task restore.
- **No timestamp in the manifest.** It would make every dump differ and every run commit; the commit
  time records when a backup was taken.
- **Restore through the dump's schema version** rather than mapping old rows onto the current schema in
  code. The migrations already know how to move data forward, including the data fixes some of them make.
- **Allow-list for settings.** "Everything except secrets" leaks the next secret someone adds.
- **git with a deploy key.** The key opens one repository and nothing else, and the server needs no sign-in to GitHub
  for it ([Cortex](cortex.md#backup-to-a-github-repository)).
- **One repo, a folder per machine** rather than a repo per machine or one shared dump. Machines don't share a
  board (each has its own database), so their dumps can't be merged; folders keep them side by side, and each
  machine only ever writing its own folder means the existing `pull --rebase` never meets a conflict.
- **No machine list in `backup.json`.** A list every machine edits would conflict when two machines add
  themselves between each other's pull and push. Each folder's manifest says whose it is instead.
- **The dump format stays at 1.** A machine folder holds the same dump as before; the manifest's new keys are
  optional and older versions ignore them, so bumping `BACKUP_FORMAT_VERSION` would only make older versions
  refuse dumps they read correctly. The repo layout has its own `repoFormat` in `backup.json`.
- **The instance id is never exported.** Exported settings travel in backups and restores; an identity that did
  would let a restored board claim the folder of the machine it came from. It is kept in the database, so it comes
  back with the database from the bucket but not with a dump.
- **Point it at a private repo.** Anything an agent pastes into a note stays in git history for good. The
  setup dialog says so.

- **Moves are applied by the machine that loses the task.** Each machine only writes its own folder, so the
  importing machine can't archive anything on the source; it records the move where the source reads it. A move
  lands on the next run of each side, not at once: live two-way sync would need the boards to merge, which they
  can't (see "one repo, a folder per machine").
- **Archive, never delete, the moved-away copy.** The task may have changed there after the backup it was taken
  from; the archived copy keeps that work, and the inbox points at it.
- **Keep the uuid.** It is how a board knows a task is already here, and how moving one back finds the copy it
  left. Numbers are per board, so a task gets a new one (or its old one, coming back).
- **Applied transfers are dumped too.** Restoring a backup from before a move brings back the task and forgets the
  transfer, so the next run archives it again, as the board then expects.

## Token usage

`session_usage`, `session_usage_cursor` and `session_usage_thread` are history the board can't rebuild (session
files don't last), so they are in the dump (`usage.json`, `usage-cursors.json`, `usage-threads.json`), always
together: rows without their cursors would be read again and counted twice. See [token-usage.md](token-usage.md).

## Alternatives considered

| Option                                     | Why not chosen                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| Sync the data dir with OneDrive            | Copies WAL files independently, locks files, makes conflict copies                    |
| `VACUUM INTO` a backup `.db` and commit it | Consistent, but binary: no diffs, a large blob per commit, no single-task restore     |
| One big JSON file                          | Every change rewrites one huge file; diffs are noisy and restoring one task is harder |
| Store a GitHub token and push over the API | A token opens more than the one repository; a deploy key opens only it                |

## Code map

| File                                                                        | What it does                                                                                                                   |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `packages/contracts/src/backup.ts`                                          | Dump, manifest, backup settings and status schemas; format version                                                             |
| `apps/server/src/services/backup/dump.ts`                                   | `dumpBoard`: the board as a `BoardDump`, minus the link cache                                                                  |
| `apps/server/src/services/backup/files.ts`                                  | Folder layout, deterministic formatting, writing and reading dumps                                                             |
| `apps/server/src/services/backup/repo.ts`                                   | The backup repo: `backup.json`, machine folders, picking a dump to read                                                        |
| `apps/server/src/instance.ts`                                               | `instanceIdOf`: this board's id in the data dir                                                                                |
| `apps/server/src/services/backup/restore.ts`                                | `restoreBoard`, `restoreBoardLive`, `upgradeDump`, manifest checks                                                             |
| `apps/server/src/services/backup/index.ts`                                  | The backup service: `dump`, `restoreTask`, `diff`, `restoreBoard`                                                              |
| `apps/server/src/services/backup/transfers.ts`                              | Moving tasks: `matchProjects`, `offer`, `importTasks`, `applyTransfer`, `busyTaskIds`                                          |
| `apps/server/src/integrations/backup/backup.ts`                                    | Scheduled git backup: prepare the repo, migrate, claim the folder, commit, push, status, machines; reading commits for restore |
| `apps/server/src/cli/backup.ts`                                              | `pnpm backup export / import / restore-task`                                                                                   |
| `apps/server/src/serverFile.ts`                                             | `server.json` in the data dir, so the CLI can tell a server is up                                                              |
| `apps/server/src/db/database.ts`                                            | `migrate(db, upTo)` and `schemaVersion`                                                                                        |
| `apps/server/src/integrations/backup/cloudBackup.ts`, `deployKey.ts`               | Signing in with a deploy key ([Cortex](cortex.md#backup-to-a-github-repository))                                               |
| `apps/web/src/components/settings/backup/CloudBackupSection.tsx`, `backupRows.tsx` | The Settings → Backups section: the repository, interval, Back up now, Restore and Move tasks                    |
| `apps/web/src/components/settings/backup/RestoreDialog.tsx`                        | The Restore dialog: machine and commit, tasks or the whole board                                                               |
| `apps/web/src/components/settings/projects/MoveTasksDialog.tsx`                      | Moving or copying tasks from another machine; its rules in `moveTasks.logic.ts`                                                |
| `apps/web/src/components/settings/backup/CloudBackupDialog.tsx`                    | Connecting a repository with a deploy key; `cloudBackup.logic.ts`                                                              |
