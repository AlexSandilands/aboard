# Backup and restore

Board tasks: #65; folders in one repository #69, restore from Settings #70 (epic #68); one backup for all of Cortex: #29.
Decision: [ADR 0052](../decisions/0052-cortex-has-one-backup-for-all-its-boards.md).

A board lives in one SQLite file. If that file is deleted or corrupted, nothing else on the computer holds the board. Backup
writes a board out as JSON: on demand from the CLI, or, for every board at once, each hour into a GitHub repository the
server commits and pushes to, so the history lives off the machine. Restore puts a board back as it was, brings back boards
that aren't on Cortex any more, and can also put a single deleted task back on a live board. Tasks in the trash are dumped
like any other, with `deleted_at` set, so a whole-board restore brings the trash back as it was; a dump from before the trash
has no such column and loads with an empty one. A Cortex in the cloud can copy itself to a
[bucket](cortex.md#how-the-backups-are-doing) too.

## How it works

### The dump

`dumpBoard` reads every table in one transaction and returns a `BoardDump` (`packages/contracts/src/backup.ts`).
Rows keep the database's column names, and the manifest records the schema version: the last migration applied.
A dump the backup to GitHub writes also records the board it is of (`instanceId`), the computer that saved it (`machineName`)
and what a list of boards shows of it (`board`: name, colour, whether it is archived, how many tasks); see
[The repository](#the-repository). All are optional, so dumps from before them still parse.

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
transfers.json       tasks this board moved in from other machines, while that could be done (optional)
applied-transfers.json  other boards' moves of this board's tasks that it has acted on (optional, likewise)
project-moves.json   this board's side of each project, or set of tasks, that moved to or from it (optional: absent before project moves)
moved-tasks.json     a pointer for each task that moved away (optional, likewise)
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
  The T3 token and the machine's name (they describe this machine) stay out, and so does any key
  nobody has added to the list. A test fails when a new setting is in neither the allow-list nor the
  machine-only list. Saved board views (`savedViews`, [saved-views](saved-views.md)), the projects the sidebar leaves
  out (`unlistedProjects`, [board-layout](board-layout.md#which-projects-are-listed)) and Sail's engine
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
  Dumping them would make every scheduled run a commit; the pollers refill them after a restore. A T3 thread's title is carried as its
  link's label (`withThreadTitle` in `dump.ts`), marked as the title, so it still follows the thread after a restore.

### Restoring a board

`restoreBoard` (`apps/server/src/services/backup/restore.ts`):

1. Checks the manifest: our app, a format this version reads, a schema version it knows (a dump from a newer
   version is refused).
2. Refuses a database that already holds a board unless `force` is set. With `force`, settings that never go
   into a dump (the T3 token, the machine's name) are carried over from the database being replaced.
3. Creates `<db>.restoring`, migrates it **up to the dump's schema version**, and loads every row in one
   transaction with foreign keys deferred. Before committing it runs `PRAGMA foreign_key_check` and compares
   each table's row count with the manifest; any mismatch rolls the whole load back.
4. Runs the remaining migrations, so a dump taken today still restores after future migrations ship.
5. Moves the old database aside as `<db>.before-restore-<time>` and swaps the new one in.

#### What a restore does to shared settings

A restore is of one board, and must not change the others. So the settings, Sail's switches for every project, the custom
automations and the skills are replaced by the backup's only when the server has no other board, archived ones counted
(`server.alone`); with one they stay as they are, and the Restore window says which it will be (`wholeBoardLine`). When they
are replaced, the copy of the board from before (`.before-restore-<time>`) gets the ones it replaced (`keepShared`), so it has
all of what the restore took. When `pnpm backup import` replaced a database that can't be read, they go into a board
database of their own beside it (`.before-restore-<time>-settings`), and the backup's are still put in. The T3 token and Pause Sail aren't in a backup and always stay. `pnpm backup import`
follows the same rule through `server.sqlite` in the data dir (`openShared`), which a data dir that never ran a version
with shared settings doesn't have yet: there the board's own rows are the settings until the server starts.

[Cortex](cortex.md#projects-by-repository) finds its projects by repository, so `pnpm backup import` first refuses a board
whose projects have folders or share a repository (`assertCloudDump`), as every board from before Cortex does. Restoring from
Settings [converts one](#a-board-from-before-cortex) instead.

[Bringing boards into Cortex](board-moves.md), from a backup too, builds a board through `restoreBoard` as well, into a database of its own that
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

### The backup to GitHub

Cortex has one backup, of all its boards, a new one included (`cortexBackup/index.ts`). It belongs to the server: one
repository, one key, one clone (`<data dir>/git-backup`) and one schedule, every hour. A look each minute says whether a run
is due, the first one shortly after startup; **Back up now** joins a run in progress. A runner keeps no backup, as it has no
board. A run:

1. **Prepares the clone.** An empty folder is cloned from GitHub. A repository with tracked files but no backup of ours is
   refused, so Cortex never commits into someone else's; a README, licence, `.gitignore` or `.gitattributes` (what a host adds
   to a new repo) doesn't count. What a run that was killed left in the clone (git's lock, a rebase under way, half a
   folder) is cleared first.
2. **Pulls** what others pushed, with our commits rebased on top. Offline, the run still commits here, and the next one that
   gets through pushes it. Commits that can't go on top, as another server took a folder of the same name first, are kept on
   a branch of the clone, `unpushed-backups-<sha>`, and the clone starts from GitHub's again: the run writes every board whole
   anyway. A backup that was pushed and has since been taken off GitHub isn't pushed again.
3. **Moves a flat backup** into a folder, in a commit of its own ([The repository](#the-repository)).
4. **Writes every board** into its folder, one after the other and each in pieces, so the server goes on answering: a board is
   read on connections of its own that all see it at one moment (`dumpBoardInPieces`), and its files are made and compared
   one at a time. Every board is read each time, as that is what finds one that can't be; when neither it nor its folder
   in the clone changed since the last run, nothing of it is compared or written. When a project
   [moved to another board](project-moves.md) meanwhile, both boards are read again together, as they are at one moment, and
   written, or the commit could have the project twice, or not at all.
5. **Commits once**, only if something changed (`Back up: 2 tasks changed, 1 added`), and pushes. It adds files that a
   `.gitignore` names too (`git add --force`), the repository's or the computer's own, or a rule such as `build/` or `*.png`
   would leave out a board's folder or its images while the run says all is well.

- **Which boards:** all of them, archived ones too, but none that a [move of the server](server-moves.md) took elsewhere. The
  empty board a new Cortex starts with gets no folder while the repository has other boards': it makes way for those
  [brought back](#boards-that-arent-here). Once anything is set on it or in Cortex (`isAsNew`), it is backed up like any other,
  as no other board's folder would hold that. Once the boards are read-only for a move of the server, nothing runs.
- **A board that can't be read** doesn't stop the rest. Its folder stays as it was last saved, and the status names the board
  and since when. A run in which no board could be read has failed. One that fails halfway through its folder is put back,
  and its folder is left out of the commit in any case (`except` in `commitAll`), so half a board is never saved over its last
  good backup, also when git can't put it back.
- **What is kept** between runs is in `server.sqlite` (`cortexBackup/state.ts`), so it survives a restart and comes along when
  the server moves: the repository, the last good run, since when it fails and why, the boards that couldn't be read, each
  board's folder, and which boards were brought back from which folder. A board counts as backed up (`folders`) only once a
  push got its folder to GitHub; until then its folder is one of the `unpushed`. For a board the last run didn't write, the
  folder's manifest has to name it (`hasCommitted`), as another server's board may have taken the name first. Each board's
  `instanceId` is kept for that (`instances`), as a board that can't be opened can't say its own. The key is beside it in the server's
  [secrets](cortex.md#secrets). The clone stays behind in a move and is made again. Each clone has an id, in it (`.git/clone-id`)
  and in what is kept (`cloneId`).
- **After a day without a good run**, every board that isn't archived gets one `backup_notice` in its inbox, with a pop-up
  ([notifications](notifications.md)). It is resolved by the next good run, or by disconnecting. A board that
  was archived or couldn't be opened meanwhile catches up as it opens (`opened`). A shorter failure shows on
  the page only, as a laptop is offline for an evening all the time.

- **A clone that isn't this backup's own** (`isOwn`) is neither read nor pushed: its id or its repository is another. A server that
  [moved back](server-moves.md) finds the one it left, which can be of the repository before, or have the history of one that was
  deleted and made again since. The next run, or Restore, starts from GitHub's again.
- **The clone goes** when it isn't the backup's own, or the backup is disconnected, connected to another repository, or to one that was deleted and made
  again. Backups in it that GitHub doesn't have (made offline, set aside, or lost with the repository) may be all there is of a
  task deleted since, so such a clone is moved to `<data dir>/unpushed-backups/<repository>-<date>` instead (`letGoOfClone`).
  A `backup_notice` on the default board and the log say where. Cortex doesn't touch it again: the CLI's `import` and
  `restore-task` read it like any backup repository, and the user deletes it.

`GIT_TERMINAL_PROMPT=0` makes a missing credential fail instead of hanging. When git has no identity, commits use the app's
name.

### The repository

```
backup.json      {"app": ..., "repoFormat": 1}: marks the repo as ours and versions this layout
main/            one board's dump, laid out as above (manifest.json, tasks/, events/, ...)
personal/
```

- **Whose folder it is** is in its `manifest.json`: the board's `instanceId`, a random uuid in the board's database
  (`instanceIdIn` in `context.ts`), first taken from `<data dir>/instance-id` (`apps/server/src/instance.ts`). A board that
  comes back from the bucket on an empty volume is then still the same board and goes on in its folder. The id is never in a
  dump, so a board built from one is another board.
- **A folder's name** is the board's when it is first backed up (`backupFolderName`: `Café & Co.` is `cafe-co`), or the next
  one free, such as `personal-2`, ignoring case as Windows and macOS do. Nobody is asked. It then stays: renaming the board
  doesn't move it, and boards from before this keep the folder they had.
- **Several Cortexes can share a repository.** Each writes only its own boards' folders, and `backup.json` holds nothing of
  any, so their pushes conflict only when both give a new board the same free name before either has pulled the other's.
  Step 2 of [a run](#the-backup-to-github) says what happens then.
- **A deleted board's folder stays**, and can be brought back. Only the user deletes it, on GitHub.
- **A flat backup**, a dump at the repository's root from before there were folders, is moved into `old-board/` and committed
  as `Move the backup into old-board/`, so `git log --follow` keeps each file's history. The dump's entries are
  `DUMP_ENTRIES` in `files.ts`.
- **Who saved it** (`machineName`) is this computer's name, or `cortex` in the cloud, where a container's host name is random.
  It is kept with the clone, as some host names change with the network and each change would be a commit.
- **`machine.json`** beside older dumps held the address of each project's checkout. Restoring reads it, as those dumps named
  no repository; a run removes it from the folders it writes.

The CLI's `import` and `restore-task` take a backup repository with `--machine <folder>` (not needed when it has one), one
board's folder, or a flat backup (`resolveDumpDir` in `repo.ts`). They are about the first board unless `--board <name or
id>` names another (`targetOf` in `cli/backup.ts`). Importing to an archived board or restoring a task there is refused;
exporting isn't.

### Connecting a repository

Cortex signs in with a deploy key and nothing else: the user makes a private repository, Cortex makes a key pair and shows the
public half, and the user adds that to the repository once with **Allow write access** ticked. The key opens that repository
alone, and deleting it on GitHub cuts Cortex off.

Everything is under `/api/backup` (`http/routes/backup.ts`), the same at every board's address and closed to all but the
owner at a device that [can manage Cortex](cortex.md#who-can-manage-cortex), reading included, since it holds every task of
every board, deleted ones too:

| Route                      | What it does                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/backup`          | How both backups are doing, and the repository                                                                                                   |
| `POST …/run` (`evenIf`)    | Backs up now. A failure is in the status it returns. `evenIf` answers a backup that is [held](#a-public-repository-at-the-update) |
| `POST …/key` (`{repository}`) | Makes the next key, or returns the one still waiting for that repository                                                                      |
| `POST …/check`             | Says whether that key can push: `ready`, `key_missing`, `read_only`, `not_found` or `error`, what the repository holds, and whether it is public |
| `POST …/connect` (`publicKey`, `evenIf`) | Checks again, uses that key from now on and runs the first backup                                                                  |
| `DELETE …/repository`      | Stops backing up, and forgets the keys and the clone, but for backups GitHub doesn't have. The repository keeps its own                          |

From a terminal it is `backup key`, then `backup connect` ([the command line](cli.md#machines-devices-and-the-server)), with the words of the window (`backupWords.ts` in contracts).

- **The check** is a `git push --dry-run` to a branch that doesn't exist (`githubKeys.ts`). GitHub refuses a read-only key
  before it looks at what is pushed, so nothing is written. GitHub doesn't tell a missing key from a wrong address, and the
  window says so.
- **Two keys** have room in the store, the one in use and the next one. The next takes over once it is known to work, so
  replacing a key or changing the repository never leaves the boards without a backup.
- **git runs apart from the computer's own setup** (`deployKey.ts`): no git config or logins but the key, SSH only, and
  GitHub's host keys pinned in the code, so another server can't pose as GitHub. The private key is on disk only while a
  command runs, in the temp folder.
- **A public repository** works once the user has said **Back up anyway**; nothing is sent before. So does one of which
  GitHub didn't say whether it is private. The server holds to that itself (`agreedTo` in contracts): `connect` names the key
  the user was shown, which is for one repository, and what they went on with (`evenIf`: `public` or `unknown`), and is
  refused when its own last check finds more than that. Cortex asks GitHub as a stranger would when it checks the key and
  after each backup, so one made public later is noticed too. A repository taken over at the update is
  [asked about](#a-public-repository-at-the-update) by the same rule.

### Restoring

Settings → Backups → **Restore…** (`RestoreDialog.tsx`, `cortexBackup/restore.ts`) asks which board, from when, and what to
bring back, while the server runs.

| Route                                              | What it does                                                                                   |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /api/backup/boards`                           | The boards in the repository as of the last pull, and which of them are on Cortex              |
| `GET …/history?folder=&before=`                    | The commits that saved a board, newest first, 200 at a time: those `before` the last one of the page before |
| `GET …/diff?folder=&commit=`                       | The tasks of a backup that its board lacks, or has with other contents; one in the trash counts as lacking (events don't count) |
| `POST …/restore-tasks` (`folder`, `commit`, `numbers`) | Puts tasks back, each on its own: one failing doesn't stop the rest                        |
| `POST …/restore-board` (`folder`, `commit`, `replaceStarter`) | Puts the whole board back, or adds it when it isn't on Cortex                       |
| `POST …/bring-back` (`folders`, `replaceStarter`)  | Adds boards that aren't on Cortex as they were last saved: all of them, or none                |

- **Which board a folder is of** goes by the id in its manifest. An older manifest has no name, so its folder's name is shown.
- **Reading a commit.** `history` follows the folder's manifest (`git log --follow`) to the names it had before and to the flat
  dump at the root it was moved from (`placesOf`), each only for as long as it was this board's: another board may have had
  the name before, and its backups are neither listed nor read, whatever commit is asked for (`placeAt`). A folder deleted on
  GitHub and written again by the same board keeps its history. Commits that only moved a folder aren't listed. A commit is a hash or
  `HEAD`, nothing git could read as an option. It is checked out with `git worktree add --detach` into a temporary folder
  outside the clone and removed after, so a run can go on beside it.
- **Some tasks** runs `restoreTask` for each, with the images copied from the worktree. It always forces, since picking a
  changed task asks for the backup's version. Only for a board that is on Cortex: from any other backup the whole board comes
  back.
- **The whole board.** `restoreBoardLive` (`services/backup/restore.ts`) upgrades the dump, copies the open database to
  `<db>.before-restore-<time>` with `VACUUM INTO`, then wipes and loads every table the dump holds in one transaction, with
  the checks `restoreBoard` makes, and keeps the machine-only settings. The
  [shared settings](#what-a-restore-does-to-shared-settings) are replaced in the same step or not at all. Foreign keys are off
  around that transaction, so wiping a task doesn't cascade into tables the dump doesn't hold: a task that comes back keeps
  its notifications and Sail runs, and rows left pointing at nothing are deleted, as the cascade would have. The service then
  publishes `board.reset`, and open boards refetch everything ([live-sync](live-sync.md)). It is synchronous from the VACUUM
  to the commit, so no scheduler tick or request writes in between; an agent run already going carries on against the restored
  board.
- **The window waits** for the comparison with the board (`diff`) before it restores tasks or the whole of a board that is
  here, as that tells which tasks differ and which
  [would come back twice](#moving-a-project-to-another-board). One that failed can be tried again. The first task ticked keeps
  the window on the backup it is in (`pickTask`), though a newer one comes meanwhile, and only ticked tasks that are still in
  the comparison are restored (`pickedNow`).
- **An archived board** is read-only, so neither is done to it: restore it under Boards first.

#### Boards that aren't here

A folder whose board isn't on Cortex is a deleted board's, or another computer's. After connecting a repository that has
some, and under Restore later, the page offers them with a tick each (`FoundBoardsDialog.tsx`).

They come in through the way [boards from before Cortex](board-moves.md) do (`bringSaved` in `oldBoards/service.ts`): each is
built in a database of its own and checked, and they go on the list together or not at all, also when the server stops
halfway. So:

- **Each is a new board**, with an id and a folder of its own from the next backup on. Two computers therefore never write to
  one folder. The folder it came from stays, and Cortex remembers what was made from it (`broughtBack`), so it isn't offered
  again while that board is here.
- **The untouched starter board makes way** for them, when the window said so. It counts as untouched with settings, Sail's
  switches or automations already set, which the first board's then replace. So the windows warn of both while `starter` in
  `GET /api/backup` is true, and send `replaceStarter` with it. Without that the boards come beside the starter board, and
  what is set stays.
- **Sail pauses** for every board when it is on here or in a board that comes, and the window says so.
- **The shared settings** come with the first board only, and only when the starter board makes way or nobody has set up
  this Cortex ([ADR 0050](../decisions/0050-the-boards-of-a-server-share-one-set-of-settings.md)).
- An archived board comes back archived.

#### A board from before Cortex

The released app's boards knew their projects by folder, and could have two checkouts of one repository. Such a dump is
converted as the board would be when [brought in from its folder](board-moves.md#what-it-keeps) (`fitMigration`,
`fitForCortex`), whether it becomes a new board or goes in place of one here (`fitted`). Projects of one repository become
one. A backup from before folders didn't save which repository a checkout was of, so there they stay two.

`cortexBackup/fixtures/` holds a repository that released versions wrote themselves, one tag per layout: flat, one folder, a
renamed one, two machines', and the last release's. `restore.test.ts` restores each and compares it with what that version
said it had.

### From a backup of each board

Before this, each board had a repository, a key, a clone and an interval of its own. The first start on this version
(`cortexBackup/takeOver.ts`) makes the first board's the server's, or the first one found when that board had none. The key is
sealed again as the server's, and the board loses its own only once the server's can be read. The other boards' connections
stop, with a line in the log; their repositories stay on GitHub, and can be connected again and restored from. Every board
keeps the folder it had. Stopped at any point, the next start goes on.

A board had its folder's name before its first push, which may have failed. So a folder counts as backed up (`folders`) only when
the board's own clone shows it on GitHub with the board's `instanceId` (`wasPushed`); any other is one of the `unpushed` until a
push gets there.

The first board's clone goes on as the server's, and the others' are deleted, but only when GitHub has every commit in them.
A clone with backups that were never pushed, or that git can't read, is moved to `<data dir>/unpushed-backups/<board id>`, as
[the server's own](#the-backup-to-github) would be, with a line in the log that says where.

A board that can't be read then, or whose backup can't be stopped, doesn't keep Cortex from starting: it stays as it is, and
each start tries again. Its connection becomes the server's if none has been made the server's or been connected since.

A key that can't be read, as the cookie secret changed, stays where it is, and the page asks for a new one.

#### A public repository at the update

The repository taken over was chosen for one board, and now every board would go there. So the take-over marks it
(`toConfirm` in `state.ts`), and while it is marked each run, by the hour, by **Back up now** or for Restore, first asks GitHub
whether it is public (`askFirst` in `cortexBackup/index.ts`), before it touches the clone:

- **Private:** the mark goes, and the backup goes on without a question. That is also how it goes on by itself, within the hour,
  once the owner made it private.
- **Public:** nothing is sent, and the status says that backups are paused (`repository.held`), with **Back up anyway** and
  **Connect another…**.
- **GitHub doesn't say**, such as offline: held too, with a warning of its own, as `connect` does. Each run asks again.

**Back up anyway** sends what the owner was shown (`evenIf`) with `POST …/run`, and the server compares that with what GitHub
says then (`agreedTo`): a yes to "it didn't say" doesn't cover a repository that turns out to be public, and is over then. One
known to be public stays held when GitHub doesn't say at a later run, until it says that it is private or the owner goes on. The mark and the answer
are kept over a restart. The mark goes with the first backup that gets there, and when a repository is connected, which asks by
itself. A held backup counts as failing, so a day of it sends the `backup_notice`, in its own words.

### The page

Settings → Backups (`BackupsPage.tsx`) is the same on every board, and works on an archived one too.

- **Status** comes first: when the last backup worked, or what is wrong in a sentence, with the one button that helps (**Back
  up now**, **Replace the key…** or **Connect GitHub…**; two when it is [held](#a-public-repository-at-the-update)). GitHub speaks before the bucket, since it is what can be restored
  from. All wording is in `backups.logic.ts` (`backupNow`), and why a run failed in `backupFailure` (contracts), which the
  notification uses too.
- **Where it goes**: the storage bucket, which is set where Cortex is hosted and only shown here, and the repository. The bucket
  counts as up to date only once every board is known to have a copy there and no image is outstanding (`bucketLacks`); until
  then the page says what it lacks.
- **Restore and download**: Restore, and **Download everything**, a [board file](board-moves.md#board-files) of every board.

### Moving a project to another board

A project, or a task by itself, that moved to another board of the server ([Moving a project](project-moves.md)) leaves a pointer per task on
the board it left (`moved_tasks`). The pointers and each board's record of its moves (`project_moves`) are in the dump
and come back with a restore of the board, so old numbers still lead to the tasks.

A backup from before the move still holds the project's tasks:

- **Some tasks** marks a task this board has a pointer for with where it lives now (`BackupDiffTask.movedAway`),
  and its checkbox is off. Restoring it by itself, also from the CLI's `restore-task`, is refused with the same reason.
  A pointer counts only while the task is still where it leads (`whereIs(...).now`): once that board was restored from
  before the move, or the task was purged there, the task is on no board, so it can be restored here, and the stale
  pointer goes in the same write. A walk that breaks on the way looks in every other board before it says so. Its
  project, on no board either then, comes back from the backup with it (an event tells open tabs; on Cortex without its
  folder or its key), unless a project here has its repository. A board on the list that can't be read may still have the task, so a pointer to it
  counts (`unreadable`). The CLI reads one board alone, with no other to follow a pointer to: it takes every pointer to
  count, so a task behind a stale one comes back from Settings, while the server runs.
- **The whole board** warns how many tasks would come back as a second copy, per board they live on now. Restoring
  the whole board is still the owner's choice after that.

### Moving tasks between machines

Until this version, a board could take tasks over from another machine's backup in a shared repository, and that machine then
archived its copies. That is gone: a machine has no board of its own
([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)), and a project or its tasks move between boards
[at once](project-moves.md). What it left is kept: a card's "Moved to desktop #57" (`moved_to_json`), and the records
(`task_transfers`, `applied_transfers`), which stay in the dump so that older backups load and compare as before.

### The copy an update makes

When Cortex [updates itself](cortex.md#cortex-updating-itself) it first copies every database: `server.sqlite`, each board,
archived ones too, and this computer's runner's. It puts them back by itself when the new version doesn't start.

In [the image](cortex.md#an-update-of-the-image) the copy is `update-copy/` on the volume, without a runner's databases. A bucket, when there is one,
has the old version's data again after a way back.

It isn't a backup. It is on the same disk, holds no pasted images, and the next update replaces it. It is there for one more
case: a new version that starts, and turns out to be broken in a way only the owner sees. Going back then is done by hand, and
**loses everything since the update**.

In the image, with Docker Compose, in the folder with `compose.yaml`:

1. Stop it: `docker compose stop cortex`.
2. See that the copy is there: `docker compose run --rm --entrypoint cat cortex /data/update-copy/copy.json` lists its databases. Go no
   further when it doesn't.
3. Put every database of the copy back, and stop the volume's release from running. What the new version left beside a database
   (`-wal`, `-shm` and Litestream's folder) has to go with it, as it would be played into the old one. Cut short, it can be run again:

   ```sh
   docker compose run --rm --entrypoint node cortex -e '
     const { existsSync, mkdirSync, readFileSync, renameSync, rmSync } = require("node:fs");
     const { basename, dirname, join } = require("node:path");
     const remove = (path) => rmSync(path, { recursive: true, force: true });
     for (const { path, wal } of JSON.parse(readFileSync("/data/update-copy/copy.json", "utf8")).databases) {
       const [copy, live] = [join("/data/update-copy", path), join("/data", path)];
       if (!existsSync(copy)) continue;
       mkdirSync(dirname(live), { recursive: true });
       remove(live + "-shm");
       remove(join(dirname(live), "." + basename(live) + "-litestream"));
       if (!wal) remove(live + "-wal");
       else if (existsSync(copy + "-wal")) renameSync(copy + "-wal", live + "-wal");
       renameSync(copy, live);
       console.log("put back " + live);
     }
     remove("/data/install/current");'
   ```

   A board you deleted since the update comes back too.

4. Set the image's tag to the old version, then `docker compose up -d`. With a bucket, Litestream sends it a whole new copy.

With [this computer's runner](cortex.md#this-computers-runner) switched on in the image, its folder isn't in the copy. If you put
that folder on a volume (`brandEnv("RUNNER_HOME")`), move it away before step 4: an old version doesn't open what a newer one has
changed, and the runner joins again with an empty folder. Choose its projects' folders again then.

On Railway, go back to [a day's backup](../guide/hosting.md#going-back-to-an-earlier-time) from before the update, with the old version's tag.

For a background service:

1. Find the four places this is about, as none of them has to be the usual one:

   | What | Where it is written | Usually |
   | --- | --- | --- |
   | The service file | The first line of `<id>-server service status` | `~/.config/systemd/user/<id>-runner.service`, or on a Mac `~/Library/LaunchAgents/<id>.runner.plist` |
   | The install's folder | What the service file's command links to, up to `/current/bin/`: see below (the install script puts it under `XDG_DATA_HOME` when that is set) | `~/.local/share/<id>-server` |
   | Cortex's data folder | The last `(data: …)` of the local Cortex in the service's log | `~/.<id>-cortex`, or `brandEnv("CORTEX_HOME")` in the service file |
   | The runner's data folder | The last `(data: …)` of `running this computer's tasks` in that log | `~/.<id>-runner`, or `brandEnv("HOME")` in the service file |

   The command is the first word of `ExecStart=`, or on a Mac the first string under `ProgramArguments`. The install script makes
   it a link in `~/.local/bin`, so ask where that leads: `readlink <the command>` prints
   `<the install's folder>/current/bin/<id>-server`. If what it prints has no `/current/bin/` in it, somebody linked it once
   more: run `readlink` on that. A command that has `/current/bin/` in it already needs none of this. Then check that the
   release to go back to is there, before you change anything:
   `<the install's folder>/releases/<id>-server-<old version>-<platform>/bin/<id>-server --version` answers the old version.
   Go no further when it doesn't.

   The log is `journalctl --user -u <id>-runner.service`, or on a Mac the file the plist names under `StandardOutPath`. Each
   of the two data folders has an `update-copy/copy.json`; go no further when one hasn't.

2. Stop the service, and close the desktop app if it runs one of the two itself.
   - On Linux: `systemctl --user stop <id>-runner.service`, which returns once it has stopped.
   - On a Mac: `launchctl bootout gui/$(id -u)/<id>.runner`, which returns before it has. Wait until
     `launchctl print gui/$(id -u)/<id>.runner` says that it can't find the service.

   Neither data folder may have a `server.json` now. One that is still there belongs to a server that runs, or to one that was
   killed: see whether its `pid` runs before you go on.
3. In both data folders, for each path in `update-copy/copy.json`: delete the live database's `-wal` and `-shm` files, then
   move the copy over it. Where the entry says `"wal": true`, move the copy's own `-wal` beside it too: that board's last
   changes are in it.
4. In the install's folder, point `current` at the old release, which an update leaves in `releases/`:
   `ln -sfn releases/<id>-server-<old version>-<platform> current`.
5. Start the service again as it was installed. Don't run `service install` for it, which writes the service file anew.
   - On Linux: `systemctl --user start <id>-runner.service`.
   - On a Mac: `launchctl bootstrap gui/$(id -u) <the plist>`.

Both folders and the release have to go back together: an old version refuses data a newer one has changed.

## Decisions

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
  for it. It isn't the [GitHub App](cortex.md#github): a leaked app key then can't reach the backup, and the backup works for
  an owner who never installs the app.
- **One repo, a folder per board** rather than a repo per board or one shared dump. Boards are databases of their own, so
  their dumps can't be merged; folders keep them side by side, and each server only ever writes its own boards', so
  the rebase meets a conflict only when two give a new board the same name between each other's pulls.
- **No list of boards in `backup.json`.** A list every server edits would conflict when two add themselves between each
  other's pull and push. Each folder's manifest says whose it is instead.
- **A board brought back is a new board in a new folder.** Going on in the old one would need a question nobody can answer for
  sure, whether the computer that wrote it is gone, and a wrong answer has two computers writing one folder.
- **The dump format stays at 1.** A folder holds the same dump as before; the manifest's new keys are
  optional and older versions ignore them, so bumping `BACKUP_FORMAT_VERSION` would only make older versions
  refuse dumps they read correctly. The repo layout has its own `repoFormat` in `backup.json`.
- **The instance id is never exported.** Exported settings travel in backups and restores; an identity that did
  would let a restored board claim the folder of the board it came from. It is kept in the database, so it comes
  back with the database from the bucket but not with a dump.
- **Point it at a private repo.** Anything an agent pastes into a note stays in git history for good. The
  page says so for as long as the repository is public.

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
| A backup of each board, as it was          | [ADR 0052](../decisions/0052-cortex-has-one-backup-for-all-its-boards.md)              |

## Code map

| File                                                   | What it does                                                                                    |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `apps/server/src/updates/copy.ts`                      | The copy an update of Cortex makes                                                              |
| `packages/contracts/src/backup.ts`                     | Dump, manifest, status and restore schemas; format versions; folder names; why a backup failed  |
| `apps/server/src/services/backup/dump.ts`              | `dumpBoard`: the board as a `BoardDump`, minus the link cache                                   |
| `apps/server/src/services/backup/files.ts`             | Folder layout, deterministic formatting, writing and reading dumps                              |
| `apps/server/src/services/backup/repo.ts`              | The backup repo: `backup.json`, its folders, picking a dump to read                             |
| `apps/server/src/instance.ts`                          | `instanceIdOf`: a board's id in the data dir                                                    |
| `apps/server/src/services/backup/restore.ts`           | `restoreBoard`, `restoreBoardLive`, `upgradeDump`, manifest checks, `fitsCortex`                |
| `apps/server/src/services/backup/index.ts`             | A board's backup service: `dump`, `restoreTask`, `diff`, `restoreBoard`                         |
| `apps/server/src/cortexBackup/index.ts`                | Cortex's backup: the schedule, a run, connecting, the status, the notification                  |
| `apps/server/src/cortexBackup/restore.ts`              | The boards in the repository, reading a commit, restoring, bringing boards back                 |
| `apps/server/src/cortexBackup/state.ts`                | What is kept of it in `server.sqlite`                                                           |
| `apps/server/src/cortexBackup/takeOver.ts`             | Going over from a backup of each board                                                          |
| `apps/server/src/cortexBackup/unpushed.ts`             | Letting a clone go, or keeping it when it has backups GitHub doesn't                            |
| `apps/server/src/integrations/backup/backup.ts`        | Running git, and the clone: prepare, pull, commit, push, history, a commit's tree               |
| `apps/server/src/integrations/backup/githubKeys.ts`, `deployKey.ts` | The two keys, checking one, and git signing in with it and nothing else            |
| `apps/server/src/http/routes/backup.ts`                | The routes                                                                                      |
| `apps/server/src/cli/backup.ts`                        | `pnpm backup export / import / restore-task`                                                    |
| `apps/server/src/serverFile.ts`                        | `server.json` in the data dir, so the CLI can tell a server is up                               |
| `apps/server/src/db/database.ts`                       | `migrate(db, upTo)` and `schemaVersion`                                                         |
| `apps/web/src/components/settings/backup/BackupsPage.tsx` | The page; its words in `backups.logic.ts`                                                    |
| `apps/web/src/components/settings/backup/ConnectBackupDialog.tsx` | Connecting a repository, and replacing its key                                       |
| `apps/web/src/components/settings/backup/RestoreDialog.tsx`, `FoundBoardsDialog.tsx` | Restoring, and the boards that aren't here; rules in `restoreDialog.logic.ts` |
| `apps/web/src/state/backups.ts`                        | The page's queries and changes                                                                  |
