# 0064 A merge to main starts the full run, and GitHub's schedule doesn't

Status: Accepted. Decided with the owner on 2027-01-02 (Alex, #638)

Replaces when the full run starts in [0063](0063-pull-requests-run-what-they-affect-and-main-runs-everything.md). The
rest of that decision stands.

## Context

0063 had the full run go over `main` every hour, started by GitHub's schedule. That hardly ever started it: twice in the
first 14 hours with one start an hour, and not once in the next 5 with four. Nothing we control changes that. Meanwhile
commits had no answer, and a release waits for one. 0063 left out a run after every merge because a busy hour would
queue runs for commits nobody asks about.

## Decision

- **A merge to `main` starts a full run.** There is no schedule. One can still be started by hand.
- **Merges that land during a run share one**, of the newest commit: a merge's run that `main` has moved past when its
  turn comes ends at once. So at most one of these does work at a time, and none is for a commit nobody asks about. A
  run of a commit that was asked for, as a release's is, goes beside them.
- **A run underway is never cancelled**, as before.
- **No merges, no runs.** The image and the Mac app are still built when their last build is a day old, but only in a run
  that a merge, a person or a release started.
- **A run of `main` that only lacked a machine from GitHub starts again by itself**, at most twice for a commit. Every
  other failure stays red until `main` moves or somebody starts a run.

An hourly start from one of the owner's machines was turned down: that machine and its GitHub login would have to keep
working.

## Consequences

- `main` has an answer a few minutes after a merge, or after the run that was underway.
- A commit that starts no run, such as one with `[skip ci]` in its message, has no answer until the next merge. Nor
  has a merge whose run was still waiting when that one landed. The alarm calls that silence after three hours.
- While `main` stands still, nothing notices that what the builds stand on has changed. The next run does.
- One job of the full run may start workflows. `release.yml` has to allow that too, as GitHub asks it of whoever calls
  the full run, though a release never uses it.
- How it works: [Checks and tests](../features/checks.md#the-full-run).
