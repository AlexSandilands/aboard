# 0048 A machine starts a task's work only under a short grant Cortex gave it over the connection open now

Status: Accepted. Recorded by #428, split out of #420 (PR #315), with the Sail start gaps PR #319's reviews found.

Applies to a [cloud server](0025-cortex-cloud-server.md) and its machines. Builds on
[0027](0027-runners-connect-outward.md) (runners connect outward), [0028](0028-a-lost-machines-tasks-are-reassigned-by-hand.md)
(a lost machine's tasks go on elsewhere, and it gives them up when it is back) and
[0042](0042-runners-pass-every-call-through-to-cortex.md) (a machine asks Cortex over its connection). Leaves
[0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md)'s "a machine asks before it starts" as it
is, and gives that ask a time limit.

## Context

A task's place changes on Cortex at once: a reassign, take-back, pull-back or a move's release writes the new holder
and moves the task's count (the fence), and the old machine is told to give the task up with its next read. A machine
refuses a job sent at an older count than one it was told of. That leaves the case it wasn't told of: a job that
reached it before the move and starts after, while Cortex can't reach it, while its link only looks open (a half-open
socket whose give-up is lost), or after the machine was removed. Then two machines start agents on one task.

PR #315 added a partial lease in its second round; the reviewers found ways round each part of it (a grant renewed on
a new connection before the machine heard what it lost; a backward clock jump that lengthened a grant; checks that
came before the awaits they were meant to follow) and it was reverted. The design was settled on the PR: each part
alone leaves one of those routes open, so all of them come together.

Sail's Start planned had the same shape on a smaller scale (sail.md's "Gaps left to the start lease", from PR #319):
its one-agent rule was read at moments, and between them a second agent could start, or an entry be spent or kept for
the wrong reason.

## Decision

### A grant, per job, over the connection open now

- **Cortex numbers each connection** it accepts, in the welcome, on a count kept in the server's settings, so numbers
  rise across restarts and are shared by every board of the server.
- **A job of a task asks `startGrant`** with its task, the count it was sent at, its job and its run. Cortex answers
  only over the machine's live connection, and grants only when that count is the task's count now, no other machine
  holds the task, a Sail run was sent to this machine, and no machine the task moved from may still start it. Each
  grant is written down (`start_grants`), with no tie to the machine's row.
- **A grant holds for `START_GRANT_MS`** (2 minutes) from when the machine _asked_, and only while the connection it was
  asked over is still the open one. Its age must be in `[0, START_GRANT_MS)` on the wall clock and the monotonic clock
  both: the wall clock sees a sleep, the monotonic one never goes back. A backward jump refuses, never extends.
- **The machine checks it before each step that starts something**: the worktree, after its fetch, after each wait,
  each try of a launch, right before the agent's process is created and right before T3 Code's launch call, before a
  nudge, an operation, each program it runs, a command or a script. A refusal before anything started removes the
  worktree it made. Work that belongs to no task takes no grant: it has nothing to lose.

### Revocations before renewal

After the welcome, Cortex sends the machine every loss it is owed, every stop sent to it that it hasn't kept (written
down as it is sent, so one is told though the run it was for ended meanwhile), and the count of the last stop of each
task it holds or runs, and grants nothing over that connection until the machine has answered. A machine that comes back can't
renew a grant for a task it lost while away, nor start work sent before a stop that didn't reach it.

### A move waits for the machine it left

A move still places the task at once (the board, picks and the old machine's give-up go on as before), but no start of
it elsewhere is granted while the machine it left has a grant at an older count that hasn't run out. That ends when
the old machine answers its give-up or a stop, or when its last grant runs out (plus 10 seconds of slack), on
Cortex's monotonic clock as well as its wall clock for a grant it gave since it started. The task
says so on its card: "Moving to laptop when engine answers, or at 10:42". What the user starts on the new machine (a
T3 Code thread, a message, a terminal session, one reopened) Cortex refuses itself for as long. Such a start also goes
with the task's count as it was when its machine was chosen, and the machine holds it to a lease as a job's, asked as
it arrives (so a later move waits for it) and again right before the T3 Code call or the CLI's tmux session; while it
is under way the task isn't cleaned up there, as while a job runs. Removing a machine
revokes its credential at once; its grants outlive it and hold its tasks back the same way, even at the count now
(its runs end without moving the count of a task nobody held). Cortex's monotonic reading of each grant is kept for
the whole server, so a grant that moves to another board with its project keeps it. Such a grant was asked of the
other board's store on the machine, so nothing the machine tells the board it went to ends it early: it holds until
it runs out (`carried`).

### Start planned's rule at the moment of launch

- **The last check is the last word before the launch**: inside T3 Code's launch, after its options and branches, and
  right before a headless agent's process, on a machine (`startCheck`) and on a board that starts its own alike. A
  retry once the thread is up asks nothing, not even the lease: that thread is the run's own, the retry re-sends the
  same launch command, and an answered launch counts as running. A launch call whose answer was lost asks again
  before it is re-sent, as T3 Code may never have had it; a run that ends after one names its command in its error,
  so a thread it may have started can be found. A retry of a failed workspace preparation is a start of its own (no
  agent ran on the failed one), so it asks the lease as it goes.
- **The lease is asked before it and checked after it**: asked first, as it may renew or wait out a move, then the
  rule, then the lease once more without asking, so neither answer is stale when the start goes.
- **It asks what the start depends on now**: the one-agent rule, Sail not paused or in Preview, Start planned on for
  the task, and the task not moved or taken from the machine since Cortex sent it.
- **An entry is given back by why the start was refused when it was refused** (an agent at work), carried back with
  the refusal, never by reading the rule again when Cortex hears of it.
- **A thread's word is as of when Cortex asked for it**, and counts only when asked strictly after the run ended; an
  older read never replaces a newer one.
- **A thread on a machine the task left counts as at work** until that machine has answered its give-up.

## Consequences

- A machine that isn't told of a move stops starting the task's work within `START_GRANT_MS`, whatever reached it
  earlier. A move to another machine can wait that long (2 minutes and 10 seconds at most) when the old machine is away.
- Each start costs a round trip to Cortex, at most once a minute per job; with Cortex out of reach a grant already held
  goes on until it runs out, and then nothing new starts until it is back.
- A grant stops starts, not work already started: an agent that started under one goes on until the give-up or a stop
  reaches its machine, and may push meanwhile. Pushes stay exclusive only as far as the branch rules make them.
- The one window left in Start planned's rule is the launch call itself: an older thread resumed in the same moment
  as the new one starts.
- A thread on a machine that never comes back blocks Start planned until the user settles, archives or unlinks it,
  as any agent nobody has heard from does.
- The protocol rose to 4: a machine and Cortex must both know the connection number and the `startGrant` ask.

## Alternatives considered

- **A pending transfer row with a timer** that publishes the new placement when the old holder answers or its grant
  expires. Rejected for the grant check at the new holder: the placement is written at once as before, so nothing else
  (the board, picks, give-ups, project moves) learns a new state, and the wait is the grant's own expiry, with no timer
  to lose on a restart.
- **Only the wall clock**, as first designed, so a laptop's sleep counts. Kept, and the monotonic clock added beside
  it: the wall clock alone lets a partial backward jump lengthen a grant.
- **A persisted sequence number for reads and run ends.** Rejected for the ask's time on Cortex's one clock with a
  strict comparison: a read can't be asked before Cortex sent the request, so stamping the ask orders it against a run
  end, and a tie counts as before. That clock never goes back within the process (`Core.stamp`): a plain wall clock
  stepped back between an ask and a run's end would stamp the end before the ask. Held at the latest time it gave
  until the clock passes it, stamps tie meanwhile, which only makes the rule more cautious. Across a restart with the
  clock set back the wall clock is all there is.
- **Reading the rule again when an abandoned start is heard of.** Rejected: the agent may be idle by then, or an
  unrelated link live, so the entry was spent or kept for the wrong reason.
