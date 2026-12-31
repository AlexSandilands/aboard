# Moving a project or tasks to another board

Board tasks: #E4, #565 (single tasks).

A server holds several boards ([Boards](boards.md)). Moving a project takes it, with all of its tasks and everything they
have, to another board of the same server, or to a new board made for it. It is for splitting one board into several,
such as a personal board and a work board. The board it leaves keeps only a pointer for each task, so old numbers and
links still lead to the task. The rules are in [ADR 0040](../decisions/0040-a-project-moves-between-boards-whole-by-a-journal.md).

Tasks can also move without their project, into one the other board already has: a task made on the wrong board, or
General's, which can't move whole ([Moving single tasks](#moving-single-tasks),
[ADR 0059](../decisions/0059-tasks-move-to-another-board-without-their-project.md)). It is the same code, so the rest of this page
holds for them too, except where that section says otherwise.

A project doesn't move to another server: only the whole server moves ([Moving the server](server-moves.md)).

## How it works

### From the settings

Settings › Projects › the project › Archive or delete › **Move to another board…** opens the dialog. The button is there only for
a device that [can manage Cortex](cortex.md#who-can-manage-cortex) (`BoardList.canManage`), and never for General. The command palette finds it through the
settings index.

1. **Board.** The server's other open boards, or **New board…** with a name and a colour. The settings and
   the automations are the same on [every board](boards.md#what-the-boards-share), so a new board has them too.
2. **Preview.** The dialog asks `POST /api/project-moves/preview` again on every choice and shows:
   - what moves: tasks, epics, archived tasks, tasks in the trash, images and recurring tasks;
   - what stands in the way, as warnings naming the tasks or machines;
   - the tasks that get a new number, with both numbers;
   - links to tasks of other projects that are dropped, and the Sail flags that go off with them;
   - tasks machines hold, which are taken back first;
   - what the other board is given (label colours) and what is switched off there.

   Each list is a line with its count, folded, and opens into a box that scrolls by itself (`FoldedList`), so the buttons
   stay in view. The tasks or machines of a refusal are such a list too, open from the start.
3. **A project there that may be this one** (the same id or the same repository) is asked as a switch:
   **Put its tasks into "…"**. When the tasks can only go into it (the same id, or the same repository on
   Cortex, where a folder project's [noticed remote](cortex.md#projects-by-machine-and-folder) counts as its
   repository), the switch is on and can't be turned off, and the preview is asked again with it.
4. **Move project** runs `POST /api/project-moves`. The dialog then says how many tasks moved and how many were
   renumbered, and on how many machines the project's folder has to be chosen again or needs a look (each machine's line behind it), with **Open <board>** and **Stay here**.

The dialog is held by the settings page, not by the project's section, so it still shows the result once the project
has left the board.

### Moving single tasks

**Move to board…** is in a task's menu (its card, its row and its panel), beside **Move to project**, in the menu of
[several picked cards](board-layout.md#the-card-menu), and in the command palette for the open task. It is there only when the
server has another open board and for a device that can manage Cortex (`canMoveTasks`). Epics and archived cards in a pick are
left out and counted, as the other bulk items do.

1. **Board**, as for a project, without **New board…**: a new board has only General to put them in.
2. **A project there** for each project the tasks are in (`TaskMovePreview.projects`). The match is chosen already, with why:
   the same id, the same repository, or General for General. Without a match the owner has to choose, and the move waits for it.
3. **Preview**, from `POST /api/task-moves/preview`, asked again on every choice: what stands in the way, the new numbers (and the
   old ones a returning task gets back), the epics they leave, the links with tasks that stay, the Sail flags that go off, the
   target branches lost, the machines cleared, and what machines hold. A board with no project in use can't take them, which it says.
4. **Move** runs `POST /api/task-moves` with the preview's `assigned`, which says which project each task leaves and goes
   into, and the target branch it loses. Both are worked out again as the move runs, so when another tab has changed a project's
   repository, or a task's project or target branch, so that either is different, the move is refused and the dialog asks for the preview again. The dialog then gives each new number, with **Open it on <board>**. The pick is
   cleared, and a panel that was open on a moved task shows the moved notice.

At most 500 tasks go in one move (`TASK_MOVE_MAX`).

What differs from a project's move:

| About           | For single tasks                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The project     | Stays, with its settings, recurring tasks, Sail switches, machines, folder and the runs that belong to no task             |
| Epic            | Dropped                                                                                                                    |
| Links           | Dropped with every task that stays, those of the same project too, and kept between tasks that move together                |
| Sail            | The flag goes off on every one, and each needs [approval](cortex.md#approval) again                                        |
| Target branch   | Kept when the project there is of the same repository, else cleared (`branchesCleared`)                                     |
| Machine choice  | Kept when that machine may run the project there, else cleared to the project's choice (`machinesCleared`)                 |
| PR reviews      | `repo_pr_reviews` stay with the project, which goes on reviewing those pull requests                                       |
| Place           | The end of their columns, in the order they had                                                                            |
| Refused as well | An epic (`epic`), and an archived task or one in the trash (`put-away`)                                                    |
| Read-only       | Only the tasks (`services.projects.lockTasksForMove`), and Sail starts nothing on one. The rest of the project is usable; it only can't move itself, or change its repository, until they have |
| Texts           | "#12 moved to the board …", without "with its project" (`alone`)                                                           |
| Logbook         | `project_moved` with `alone` on the task, and `link_dropped` on both sides of each link, the epic's too                    |

### From a terminal

`boards move preview` and `boards move` ([the command line](cli.md#machines-devices-and-the-server)) do both, with the previews' own words
(`moves/moveWords.ts` in contracts). `--into` stands for the dialogs' choice of a project there.

### What moves, and what stays

The table in the ADR lists it, except that [ADR 0050](../decisions/0050-the-boards-of-a-server-share-one-set-of-settings.md)
changed what is copied. In short: the project and everything of its tasks move with their ids. General stays. The settings,
automations, skills, machines and devices are the server's, so they are there already. Label colours the
project uses are copied when the other board lacks them. Recurring tasks and the project's own Sail switches arrive off, and
its own switches for custom automations in Preview; an automation that is on for every project goes on running for it. A task's fence counts ([Fleet](fleet.md#the-dispatch-fence)) go along, so the other board counts on from
them. A board the task was on before keeps the higher of each count, and the board it left keeps its own as a floor, so
a project moved there and back never counts lower. Its tasks' start grants ([Fleet](fleet.md#the-start-lease)) go along
too and leave the board it left; one a board kept from before keeps the newer of the two, so a move back never ends a
wait for the machine a task moved from early. Each arrives carried (`start_grants.carried`): the machine asked it of
the other board's store there, so no give-up, stop or clean-up it answers this board ends it early, and it holds until
it runs out. Losses machines are still to be told of never move: they are settled on
the old board first ([Machines](#machines)).

`apps/server/src/projectMoves/tables.ts` sorts every table into what moves and what stays, and a test fails for one that
is in neither list.

### Numbers

A number that is free on the other board is kept, so on a new board every task keeps its own. A number is taken there by
a task, by the pointer of a task that moved away from it, or by having been handed out there before: every number up to
the board's counter (`counters.task_number`, and a machine's own counter for `#E7`) counts as taken, since a purged
task's number may still be named in a commit or a note there. A task whose number is taken gets the board's next one and
keeps the old one in `tasks.moved_from_json` (`TaskSummary.movedFrom`):

- the task panel shows **was #12 on Main** beside its number (the card doesn't: on every card of a moved project it is noise);
- `get_task` says "Was #12 on the board "Main" until it moved here with its project on …";
- the command palette finds it by the old number.

A task moving back to a board it left gets its number there again. A machine's number that a migration into Cortex replaced
(`movedFrom.sameBoard`, `#E7`) belongs to the board it was made on: it stays there with the pointer (`moved_tasks.alias_json`),
where it leads to the task, doesn't go along to the other board, and is the task's again when it comes back. Text that mentions numbers isn't rewritten.

### What the old board keeps

A pointer per task in `moved_tasks`: the task's id, number and title, and the board and number it went to. An old number is looked up in every reading of it, as a machine's prefix may hold digits (`#E27` is `E` 27 or `E2` 7). Each board also
records its side of each move in `project_moves` (`in` or `out`). Both are in the board's backup
([Backup](backup.md#moving-a-project-to-another-board)).

The pointers lead to the task wherever it is now, following them when it moved on again (`whereIs`). Where the walk
breaks (a board on the way was restored from before the task came or went on, or is gone), every other board is looked
in for the task, and a board that can't be read counts as one that may have it (`unreadable`):

| Where                                            | What happens                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `/?task=12`, `/?task=<id>`, `/b/<board>/?task=…` | Redirect to the task's page on its board now                                                                  |
| The task panel, opened by an old number or id    | **Moved to another board** with **Open it on <board>**                                                        |
| `GET /api/tasks/<ref>`                           | `NOT_FOUND`, "#12 moved with its project to the board "Personal", where it is #57." (or "#12 moved to …" for one that moved alone), with `details.movedAway` |
| The command palette on the old board             | A **Moved to another board** group from `GET /api/moved-tasks`                                                |
| An agent's tool call with an old number          | See [Agents](#agents)                                                                                         |

### Agents

There is no tool to move a project or a task to another board: only the owner does it. An agent finds what moved:

- Every tool that names a task (`resolveId`) answers an old number or id with where the task is now.
- Across boards, `chooseBoard` (`apps/server/src/mcp/boardRouting.ts`) handles an old number:
  - when the number was kept, the call reaches the task on its new board;
  - when it now names a task on each board, or two boards each left a different task with it, the call is refused with
    every task and its id, and asks for the id;
  - unless the call's project or folder (or its session's folder) is another project on the board where the number is a
    task of its own: then it means that task, as it did before the move. A call that names the project that moved is
    still asked, since its agent may have the old numbers in mind;
  - when the task is found nowhere, the answer says where it went.
- The server instructions (`severalBoardsInstructions`) and the shipped skill say that tasks keep their uuids but may get new
  numbers.

### Live updates

After the move, each board's own event bus publishes `board.reset`, so every open tab on either board reloads it. A tab on
the old board with a moved task open refetches it and shows the moved notice.

### Safety

A move is two SQLite transactions, one on each board, kept safe by a journal in `server.sqlite`. The ADR describes the
steps and how a start after a crash finishes or undoes a move. For single tasks, the journal and the boards' records name them
(`task_ids_json`), and a start looks at those tasks only. While a project moves it is read-only
(`services.projects.lockForMove`): nothing changes it or its tasks, and none of its tasks is trashed, purged or put in
another project. A second move of it is refused. A move a start can't settle (the other board can't be opened, or
finishing it fails) leaves the project read-only on the old board until a later start does, also when that board is archived and
restored meanwhile (`holdUnfinished`). Nothing can be moved into such a project (`movingAway`): it would never leave with it. A stopped move whose old
board has more of the project's tasks than the new board received is kept open, and the project locked, rather than
removing tasks that never moved. Either way the lock's message says the way out: start the server with both boards
open, or keep the old board's copy by deleting the project on the new board (or the new board itself) and starting
again. When the tasks went into a project the new board already had, that project keeps its own tasks: deleting for good
only the tasks that came is what keeps the old copy. A move one of whose boards was deleted is settled at the next start, and the project stays on the board that has
it. A move that is refused or undone as it runs
deletes the new board it made, while nothing is on it, so trying again with the same name works. A task purged on
the new board before a stopped move is finished gets no pointer on the old one: there is nothing left to lead to. One that
moved on to a third board before then did arrive: it is taken off the old board, whose pointer leads through the new one. While
a board it may have moved on to isn't open, the move waits, locked.

### Machines

Before anything is copied, every machine still to be told it lost one of the project's tasks is told from the old board
and its answer waited for (`fleetSync.settleLosses`): that board's store on the machine is the one with the task's work,
sessions and revoked fences, and a give-up the new board sent would reach its own store, which has none of them. In
order:

- **Before the move takes its turn**, what is owed already is told, so a machine slow to answer holds up no other move
  on the server. Each wait is bounded (20 seconds); a give-up still going then goes on in the background.
- **The preview and the move refuse** while such a machine can't be reached, naming the task (one in the trash too) and
  the machine. Removing a machine that is gone for good under Settings → Cortex forgets what it was still to be told.
- **In its turn**, the move asks again for what is still owed, and refuses before it takes anything from a machine that
  holds a task now. Only then does it take the held tasks back, and it waits for those machines too; if one doesn't
  answer in time, the move is refused saying the tasks were taken back and it can be tried again once they have.
- A loss that appears after that refuses the move when the rows are read. So no loss moves.

A machine that joins or leaves while the project is locked passes it by, so when the move ends, or is undone, the board that has the
project places it on [the only machine](fleet.md#choosing-the-machine) (`placeOn`).

Each machine keeps a store per board ([Fleet](fleet.md#a-machine-for-several-boards)). After the move, the server
sets the project's folder up again for the new board on each reachable machine that had it ready (`carryFolders`). A
machine that can't be reached, or refuses, is listed in the result with a note to choose the folder again in the project's settings.

Then it forgets the project in the old board's store on each machine that reported it (`machineProjects.forget`,
`DELETE /fleet/projects/:id`), whether or not the folder could be set up again: the project is gone from the old board,
and a store that still had a project at the folder would make a call there that names only that folder (an agent's
`add_to_backlog` with `workspacePath`) be refused as shared by two boards. A machine that can't forget it (an older
version, which answers 404, or one still running Sail for it) adds a note to its line in the result; the move itself
never fails over it, and the board asks again on a later report of that machine. Deleting a project forgets it on the
machines the same way ([Fleet](fleet.md#projects-on-a-machine)).

## Decisions

- **Settings only, not a lane menu.** Lanes have icon buttons and no menu, and one more button on every lane for a rare
  action is noise. The palette finds the settings row.
- **The question is a switch, not a refusal.** The server refuses a move that would clash with a project there, and the
  dialog asks that as a question instead. When there is only one answer, it gives it for the owner.
- **The result stays on screen.** The page doesn't go to the other board by itself, because the result says what to do
  on machines.

## Alternatives considered

| Option                                       | Why not chosen                                               |
| -------------------------------------------- | ------------------------------------------------------------ |
| Through the git backup, as moving tasks was  | Renumbers everything and leaves archived copies; see the ADR |
| Going to the other board as soon as it moves | Hides the folder notes the owner may have to act on          |
| A button on each lane                        | Noise on every lane for something done rarely                |

## Code map

| File                                                                             | What it does                                                                     |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `packages/contracts/src/moves/projectMoves.ts`                                         | Inputs, preview, result, refusals, `MovedAway(Now)`, the texts about moved tasks |
| `packages/contracts/src/moves/taskMoves.ts` | Input, preview and result of single tasks |
| `apps/server/src/projectMoves/index.ts`                                          | `preview`, `move`, `previewTasks`, `moveTasks`, `recover`, `whereIs`, `movedAway`, refusals, `carryFolders` |
| `apps/server/src/projectMoves/plan.ts`                                           | What a move would do: numbers, lost links, Sail flags, a project already there   |
| `apps/server/src/projectMoves/collect.ts`, `tables.ts`                           | The project's rows, or the chosen tasks', and which tables move                                        |
| `apps/server/src/projectMoves/write.ts`                                          | `loadInto` the other board, `removeFrom` the old one                             |
| `apps/server/src/projectMoves/pointers.ts`                                       | A board's pointers, for the backup and lookups                                   |
| `apps/server/src/http/routes/projectMoves.ts`                                    | The owner's previews and moves; `GET /api/moved-tasks`                             |
| `apps/server/src/boards/front.ts`                                                | Redirects from old task addresses                                                |
| `apps/server/src/mcp/boardRouting.ts`                                            | Old numbers in agents' calls                                                     |
| `apps/web/src/components/settings/projects/MoveProjectDialog.tsx`, `moveProject.logic.ts` | The project's dialog |
| `apps/web/src/components/task/MoveTasksDialog.tsx`, `moveTasks.logic.ts` | The tasks' dialog, who is offered it |
| `apps/web/src/components/boards/MovePreview.tsx`, `movePreview.logic.ts` | What both dialogs show alike: the board, refusals, notes |
| `apps/web/src/components/task/TaskPanel.tsx`                                     | The moved notice                                                                 |
