# 0019 A project has a checkout the user chose on each machine; a runner never clones on its own

Status: Accepted. The hosted runner it leaves on the old rule is gone ([0017](0017-board-hosts-a-runner.md), removed in #401), so
every runner follows this ADR

Replaces the "projects map by git remote, cloned on demand" rule of the first remote-machines epic (#178), which was
written only in [remote machines](../features/fleet.md#projects-on-a-machine). The hosted runner
([0017](0017-board-hosts-a-runner.md)) keeps that rule.

## Context

A runner cloned each project the first time it was handed one of its tasks, into
`<data dir>/repos/<host-owner-repo>`. The first real machine (engine, #198, #200) showed what that costs:

- The user didn't choose the folder and wasn't told about it. Engine already had the repository at
  `~/Projects/aboard`, which the user works in through T3 Code's SSH remote.
- T3 Code finds a project by folder, so the runner's clone was never the project the user has there, and a thread
  for a held task couldn't start.
- A task could be set to run on a machine that had never seen its project, and that showed only as a failed clone
  at hand-over.

## Decision

- **The user chooses the folder.** Each project has one checkout on each machine, set from the board: an existing
  folder on the machine, or one the machine clones into a folder the user names. A runner never clones on its own.
- **The runner's record is the truth.** The runner stores the folder with its copy of the project
  (`copied_projects.checkout`) and reports every project's state (`ready`, `missing`, `not-set-up`) with its status.
  The board keeps the last report in memory, as it does the push checks, so it is in no backup and is never out of
  date for long. A board that has never reached the machine since it started knows nothing yet, which reads as such.
- **A folder is checked on the machine before it is used:** absolute once `~` is expanded and symlinks are resolved;
  outside the runner's data dir and worktrees; the top of a main checkout, not a linked worktree or a folder inside
  one; and `origin` names the same repository (`host/owner/repo`). A clone goes only into a folder that doesn't exist
  or is empty, from a URL that names the same repository, over the transports `ensure` allowed.
- **Hand-over needs a checkout.** A normal runner refuses a task whose project has a repository but no folder there,
  or whose folder is gone, with a sentence pointing at Set up. A project with no repository still needs none.
- **No migration.** A runner that already has `repos/*` clones reports those projects as not set up; tasks it holds
  keep the folder they have and finish there. Clearing the old clones is a one-time step the user takes by hand (the
  [guide](../guide/fleet.md) says how).
- **Choosing another folder is refused while the machine holds a task of the project or runs anything for it**, so
  no worktree is left pointing at a folder the project no longer uses.
- **Both sides say when the other is too old.** A runner advertises the `checkouts` capability; a board refuses to
  hand a task to a runner without it (other than a hosted one), saying to update it. A board says it knows about
  checkouts in its hand-over (`checkouts: true`); a runner refuses one that doesn't, saying to update the board.
- **Runner worktrees stay in the runner's data dir.** Routing an agent's calls on a hosted runner reads the data dir
  (`runnersPath`), and #224's clean-up looks there; moving worktrees next to the user's (where T3 Code puts its own)
  is for #205 to decide.
- **What runs in the project's own folder now runs in the user's tree.** A custom automation's command or script, a
  "current checkout" session and a task-less job scoped to the project run in the folder the user chose, which may
  have their own uncommitted work in it.
- **The hosted runner is unchanged.** It keeps cloning into its own data dir: mapping it to the host board's folders
  would break the data-dir routing of [0017](0017-board-hosts-a-runner.md).

## Consequences

- Setting a project up is a step the user takes once per machine before its tasks can run there. #225 puts it in
  the Run on picker, so it comes up where a machine is chosen.
- T3 Code on the machine can now be given the user's own folder (#226), since that is the project's folder.
- A runner's `pushes` and project-scoped jobs follow the chosen folder with no change of their own.
- The clone is a task-less operation (`project.clone`), so it shows progress, can be cancelled, and runs only what
  the runner registered.
