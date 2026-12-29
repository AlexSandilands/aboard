# 0047 Machines say what happened in their checkouts, and Cortex keeps what it hands them

Status: Accepted. Recorded by #425, from decisions made on tasks:
- **A machine's provider report is kept per board** (`machine_reports`, a board table; #E12): a machine answers each
  board from that board's own store, whose settings say which providers are on and where each CLI is
  ([plan limits](../features/plan-limits.md#each-machines-report)).
- **Only the machine's owner can keep its session history to itself** (#E17): beside the board's Share session history
  switch, the machine has one of its own that only `<id>-server share-sessions` on that machine sets. Cortex can't turn
  it on, even with several people on it.
- **Two features didn't come back through a machine** (#E15): the Digest and the Demo director were dropped, not moved.

Applies to a [cloud server](0025-cortex-cloud-server.md) and its machines. Follows
[0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md) (Cortex is the only server) and
[0042](0042-runners-pass-every-call-through-to-cortex.md) (a machine keeps no copy of a task). Builds on
[0019](0019-user-chosen-checkout-per-machine.md) (the folder is the user's choice on each machine) and adds a gate
beside [0021](0021-project-checks-are-typed-and-accepted.md)'s checklist, which it leaves as it is.

## Context

The old board server had a folder for each project and a home of its own: it read commits from its checkouts, token
usage from its harnesses' transcripts, skills from `~/.claude/skills`, and ran a review's checks in the checkout. Cortex
has none of that. Its harness homes are an empty folder in its data dir, and a project's checkouts are on the machines.
#401 found what that left broken: Stats always showed 0 commits, no machine's session usage reached Cortex, the board's
skills were files on a disk Cortex doesn't have, a project's folder was known only while its machine was connected, and
a review verdict was kept across a base merge only on a checklist of version checks, which proves the tools are there,
not that the merged branch builds.

Each gap had two ways out: copy the machines' files to Cortex, or have each side hold what only it can know and say
it to the other. Copies of a checkout or a home go stale and need a second path for every read; the decisions on #E15
(Alex, 2026-12-17) took the second way.

## Decision

### Activity: the machine reports, Stats reads Cortex

- **Commits come from the machine's own reflogs.** A commit counts where a local branch's reflog has a `commit`,
  `commit (amend)`, `commit (initial)` or `cherry-pick` entry for it: it was made there. A pull, merge, rebase or reset
  never counts, so a GitHub squash merge pulled in isn't counted again, and a project with no repository has commits too.
- **The squash guard and patch ids keep work from counting twice.** Cortex keeps one row per hash in a project, whichever
  machine said it first; the series counts each `git patch-id --stable` once per project, at its earliest author time;
  an amend names the commit it replaced, whose row goes; a local `git merge --squash` is dropped on the machine.
- **Token usage comes from the machine's own readers.** The sessions and T3 Code threads a machine's links name are
  read there, and each changed one is sent as whole rows, never a delta, which replace what that machine sent before.
  A Sail run or review brings its usage back with its result.
- **One operation carries both:** `activity.read`, a task-less job behind the `activityReports` capability, hourly,
  when a machine connects and when Stats opens. Each read starts where the last stopped by the machine's own clock, so
  two clocks are never compared, and what it brought and where it stopped are stored together.
- **Stats reads only Cortex's tables** (`machine_commits`, `session_usage`), never a machine. It answers with what is
  stored while the machines are read, and an open page updates once they have answered.

### Skills: Cortex holds them, machines get copies

- **The built-in skills come from contracts at runtime**, never copied into a table, so an update ships new text.
- **The owner's skills and those automations brought are rows** of the board's `skills` table; one switch
  has a skill on every machine or on none (`skillsOff`).
- **`skills.sync` sends each machine the whole list it should have**, behind the `skills` capability, on connect, after
  a change and on Sync now. The machine installs them in the harness folders of the providers switched on, rewrites
  only what it wrote itself, and reports a hand-changed copy of one of the owner's as differing rather than overwriting it. A
  built-in one is put right.
- **A run on a machine carries the skill's text** when its automation names one the board holds, so a run never reads a
  skill from a path on Cortex.

### Folders: the machine's record is the truth, Cortex keeps a map

- The runner's mapping of the board's projects (`copied_projects.checkout`) stays the truth, as 0019 says.
- **Cortex keeps `project_folders`**, what it last knew of each project's folder on each machine (the path as the
  machine says it, the repository, ready or missing, when), filled from each report and at once from a set-up or a
  clone. Placement and the web read it while a machine isn't heard from, so a project set up on an offline machine
  still shows its folder and a task still goes there.
- Folder pickers ask a machine (`fs.browse`); nothing on Cortex names a path of its own.

### The repository's verify step

1. **The command lives in the repository**, in `.<product id>/verify.json` (`verifyFilePath()`), a strict
   `RepoVerifyStep`: the program and its arguments, and a timeout. Cortex never sends a command line. The machine reads
   the file from git at the merged head, not from the checkout's branch or a disk, and also as it is on the base branch
   being merged in (`origin/<base>`, the base the check is given), taking any spelling of the path that differs only in
   case for it, as a Mac's or Windows' disk would. When the two differ (the PR added, removed, changed or respelt the
   file, or the head holds two spellings), or when the PR's own changes (its reviewed head against the base) touch a
   file the command names directly (the program, or an argument that is a file's path in the repository, compared
   ignoring case), the verify gate fails without running anything: the PR changes the verify step, so it can't vouch for
   itself, and the head gets a fresh full review.
2. **It runs on a machine with the checkout, in a throwaway worktree of the merged head**, never in the checkout: no
   shell, `CI=1`, the file's own timeout. The worktree has nothing installed, so the command installs what it needs.
3. **A verdict survives a base merge only with no conflicts and every gate passing**: CI at the new head when the PR
   has CI, and the verify step when the repository declares one. With neither, the head always gets a fresh review.
4. **A version-only checklist is no gate on its own**, but a checklist check that fails at the merged head fails the
   merge. One whose tool the machine that checked lacks, or that didn't answer, is left out: it says nothing of the
   merge.
5. **While CI is pending and everything else passed, Sail waits** for it without spending attempts.
6. **Everything else is a fresh, counted, full review** whose prompt says why, with the failing gate's name and the end
   of its output: conflicts resolved by hand, an edit in the merge, any failing gate, a verify step that times out or a
   file that isn't valid, a PR that changes the verify file or a file its command names, and no machine that can be reached to check.
7. **The conflict resolution review, and its cap of 5 per PR, are removed.** A hand-resolved merge is a change like any
   other.
8. **The check is the task-less operation `pr.base-merge-check`**, behind the `baseMergeChecks` capability, whose job id
   is the pair of heads, so reviewers asking about the same move share one run.
9. **Each verify run is recorded on the project's checklist** (`lastVerify`) and shown there with where it ran and the
   end of its output.

**Why the command is in the repository.** It takes effect only once the owner commits it, through the same review as
any other change: a PR that changes the file, or the script it names, never vouches for that PR with its version
(point 1), and the agents that work there already run the repository's code (its scripts, its tests), so a machine
running it in a worktree adds no new exposure.

**What the pin doesn't cover.** Only the file and the files its command names directly are compared. A file the step
reaches only indirectly is not: a script that another script calls, a `package.json` script behind `["pnpm",
"verify"]`, a Makefile target's recipe, a file reached through a link, or the tests and configuration the step runs. A
PR that edits one of those keeps its verdict when the step passes with its version. That is accepted: the PR's own
diff, those files included, was judged by the review whose verdict is being kept, and an edit in the merge itself is
never a clean merge, so it always gets a fresh review. Following every file a command may read would mean running it.
So the owner points the verify file straight at the script that does the checking (`["sh", "scripts/verify.sh"]`
rather than `["pnpm", "verify"]`), which makes that script part of what is pinned. A command Cortex held and sent would be a second place that can
make every machine run something. So the checklist stays limited to `--version` and `config get` (0021), and an agent's
or Cortex's suggestion for a verify step only ever reaches the owner as a file to commit.

## Consequences

- What happened on a machine reaches Cortex only once a read gets there: a branch deleted before it is read, or a
  machine offline past git's reflog expiry, loses its commits. `machine_commits` and `project_folders` are in no backup
  and don't move with a project; the machines say them again.
- Stats never waits for a machine and never fails for one; it may be a read behind until they have answered.
- A skill edited by hand on a machine keeps the edit until the owner chooses to overwrite it; the board shows it as
  differing.
- A project with neither CI nor a verify step pays a review round for every base merge. Committing a verify file is how
  an owner buys that back, and the checklist section suggests one.
- A verify command must be self-contained (install, then build or test); a project whose build needs a secret or a
  service a worktree doesn't have can't use one, and falls back to CI.
- A new feature that needs a checkout or a home on Cortex goes to a machine as a task-less operation behind a capability,
  and stores what Cortex needs from its answer.

## Alternatives considered

| Option                                                                | Why not chosen                                                                                           |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Count commits from the GitHub API                                     | Misses work never pushed and projects with no repository, and a squash merge rewrites the history        |
| Copy machines' transcripts or skill folders to Cortex                 | A second copy of every file to keep fresh, and a home on Cortex that nothing else needs                  |
| Keep skills as files on each machine, copied by hand                  | Every machine drifts, and a run on another machine finds a different skill or none                       |
| Read a folder only from the live report                               | An offline machine's projects would show as not set up, and placement would lose them                    |
| A verify command held by Cortex in the project's settings             | Cortex would send command lines to every machine; the repository's own file needs the owner's commit     |
| Let the checklist run a build (`pnpm build`) as a check               | 0021's allowlist exists because a check that runs code runs unattended every ten minutes on every machine |
| Keep the conflict resolution review, capped at 5 per PR               | A second kind of round with its own cap and prompt; a hand-resolved merge can change anything, so it gets a full one |
