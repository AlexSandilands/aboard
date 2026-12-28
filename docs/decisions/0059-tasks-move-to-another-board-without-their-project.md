# 0059 Tasks move to another board without their project, into one that board has

Status: Accepted (#565)

Amends [0040](0040-a-project-moves-between-boards-whole-by-a-journal.md), under which only a whole project moves and
single tasks don't. Everything it says of ids, numbers, pointers, the journal and a crash holds for tasks too.

## Context

0040 ruled single tasks out: they would be split from their epic, blockers and templates, and **Move tasks…**, which went
through a shared git backup, covered the odd one. That is gone
([0052](0052-cortex-has-one-backup-for-all-its-boards.md)), and two cases have no answer without it:

- the same project is on two boards, and a task was made on the wrong one;
- a task is in General, which can't move, since every board has its own.

The owner wants to move one task, or several picked cards at once.

## Decision

### What moves

- **Chosen tasks, each into a project the other board already has.** The match is the project there with the same id, else
  the same repository; General's is General. Where there is no match the owner picks a project, and may pick another than
  the match. The move never makes a project, and takes nothing of the one the tasks leave: its settings, recurring tasks, Sail
  switches, machines and folder stay.
- **It is one move, whatever is picked**: tasks of several projects go together, with a project there for each. Either all of
  them move or none does, and a refusal names the tasks in the way.
- **A task takes everything a project move takes for it**: plan, notes, labels, links, images, reviews, Logbook,
  notifications, runs, usage. What Review PRs knows of a pull request (`repo_pr_reviews`) is the project's, not a task's: it
  stays, since the project does and goes on reviewing it. Taken along, a pull request that waits for the owner's approval
  would show on neither board.
- **Only the owner moves them**, from a task's menu or the menu of picked cards. No tool does it.

### What a task loses

| It loses                                                      | Why                                                                                                                        |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Its epic                                                      | An epic is within a project, which stays                                                                                   |
| Blocks, blocked by and closed by, with tasks that stay        | Links don't cross boards (0040). They are kept between tasks that move together                                            |
| Its Sail flag, and its approval                               | A yes is for a task in its project (`services/approvals.ts`), and an agent mustn't start in another one on the strength of it |
| Its target branch, when the project there is of another repository | The branch is of the repository the task leaves                                      |
| Its machine, when that machine may not run the project there  | The project's choice there counts instead                                                                                  |

The dialog says each before the move, and the Logbooks of the task and of the tasks it was linked with say it after. A task
that stays and loses a blocker that isn't done loses its Sail flag, as with a project.

### What stands in the way

What stands in a project's way (0040), looked at for the chosen tasks only. An epic, an archived task and one in the trash are refused as well: an epic
means its tasks, and the other two aren't on the board to be picked. The app leaves them out of a pick and says how many.

So is a project there that is itself being moved away by an unfinished move, since what is put into it would stay behind, and
a move whose tasks would now go somewhere else than the owner was shown, or lose a target branch they weren't shown: both are
worked out again as the move runs, and what the owner said yes to is what they saw.

### One code path

A project and a set of tasks are read into the same rows (`MovingRows`, with `whole` telling them apart), and the plan, the two transactions, the
pointers, the settling of machines and the recovery are the same code. Three things differ:

- **The lock is on the tasks**, not on their project, so the rest of it (all of General, say) stays usable while they move.
- **The journal and each board's record name the tasks** (`task_ids_json`). A start after a crash looks for those tasks and
  no others, since tasks of the same project that never moved are on the old board either way.
- **A pointer says whether its task moved alone** (`moved_tasks.alone`), so people and agents aren't told that its project went too.

## Consequences

- A table that holds a task's rows moves with a task alone as well. The test that sorts every table (0040) covers both, and
  one that is the project's as well as the task's has to say which rows are the task's.
- A task moved there and back has its old number again, but not its epic, links, Sail flag or approval.

## Alternatives considered

| Option                                            | Why not chosen                                                                                     |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Copy the task and close the old one               | Two copies drift, its history stays behind, and old links lead to the closed one                   |
| Make the project there when it has none           | Two boards would share a repository by accident, which makes an agent's call by folder ambiguous   |
| Move a picked epic with all of its tasks          | It would move tasks nobody picked. Moving the project does that                                    |
| Move what can move and leave the rest             | The owner would have to work out which half went. The refusal names what to leave out              |
| Keep the Sail flag, as a project's move does      | The project is another one, whose agents, branch and checks the owner didn't say yes to            |
| A tool for agents                                 | Which board a task belongs on is the owner's to say, as with a project                             |
