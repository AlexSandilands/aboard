# 0028 A lost machine's tasks wait for the user, and go on elsewhere on a branch of their own

Status: Accepted, amended by [0031](0031-a-machine-joins-with-a-short-code.md) for a machine that is replaced by a new install,
and by [0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md) for a cloud board's task on Any machine that
hasn't started, and by [0042](0042-runners-pass-every-call-through-to-cortex.md) (#405): a machine holds no copy, so what it says of a lost
task is no longer refused. Since #401 that is so on every server. Its branch rule no longer holds: a machine keeps no
copy, so a reassigned or replaced machine's task goes on from what the old machine pushed, on the same branches, with no
fresh branch forked. #405 and #401 made it so; #420 recorded it as the decision, and stops the board sending the old
machine anything more of a reassigned task. With it go the promises that rested on separate branches: the hold moves
first and the old machine is told to stop and push afterwards (at once when connected, else when it is next heard
from), so until it hears, its agent may still work and push on the same branches as the new one. The stop is best
effort, and a machine that is never told can still start a job that reached it before; closing that is the start lease,
not built yet ([Fleet](../features/fleet.md), "Not covered yet"). Decisions and consequences marked below no longer hold;
the rest holds as written

Builds on [0016](0016-held-tasks-single-writer.md) and [0027](0027-runners-connect-outward.md), which left open when a
machine counts as disconnected. Amends 0016: what a machine logs for a task it no longer holds was skipped; it is now
written in the task's Logbook.

## Context

A machine can go quiet with an agent at work on it: switched off, off the network, or crashed. From the board these look
the same, and in the second the agent carries on. While the machine holds the task it orders every change to it (0016),
so nobody else can work on the task, and giving it to someone else makes two writers: two agents on one branch, and two
histories of one task.

The outline was decided on #347, with the same rules for a board at home and a cloud server.

## Decision

- **A machine the board hears nothing from for five minutes is disconnected**, over whichever route. A machine that
  connects by itself says every minute that it is online and ready. The time starts over when the board starts or wakes.
- **Nothing takes over by itself.** Each unfinished task of the machine is flagged for the user and has Sail turned off.
  The task stays the machine's. The user waits, reassigns it to another machine or takes it back.
- **The board decides who holds a task, at once and without the old machine.** From then on what the old machine says of
  the task is refused and written in the Logbook, with the text it wrote there. Nothing is merged in and nothing is
  thrown away.
- **Each machine writes only to a branch of its own** (no longer holds: see Status). The new machine makes a fresh branch on origin at what was last
  pushed, and the pull request goes on from that one. The old branch is kept as a record. The same goes for a task taken
  back without its machine and handed to another while the first hasn't let go.
- **The old machine, once it hears, stops the agent and pushes what it had left** (it hears after the hold moved, and
  the stop is an attempt: the runner reports what it couldn't stop; see Status) to the branch that work was on. Nobody
  force-pushes: work that can't be pushed plainly stays on the machine, and the Logbook says where.
- **A machine that answers goes through the same steps first**, before the task leaves it, so the new one starts from
  everything (no longer holds: see Status).

## Consequences

- Two agents may work on one task for a while, but never on one branch, so neither can lose the other's commits. What
  the old one did after the fork has to be picked up from its branch by hand (no longer holds: see Status).
- A task taken back without its machine and worked on on the board's own computer stays on its branch, as the user may
  only want to close it. The machine may still push there until it hears; neither forces, so the second push is refused.
- A task passed on leaves a branch, and often an open pull request, behind each time. The user closes them (no longer
  holds: see Status).
- The user's word is needed even when a machine is plainly gone. An automation that reassigns would have to be a
  decision of its own.
- Anything else that stops work on a task on a machine goes through the same stop, which ends only what the server
  started or what runs in a worktree made for an agent.
- The board keeps what a machine lost (`lost_holds`) until that machine has let go. Only a new Any machine pick keeps off
  it meanwhile; the user can still hand it the task again.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Reassign by itself after the five minutes | A laptop that slept through lunch would come back to its work being done twice |
| A lease the machine has to renew, or stop | It would stop an agent whenever the network does, which held tasks exist to avoid |
| Merge the old machine's late changes into the task | Two histories of one plan, with no order between them and nobody to ask |
| Drop late changes, as before | The handover note and the findings of hours of work would be gone |
| The new machine goes on on the same branch | The old one may still push there, and one of them would have to force |
| Delete the old branch, or close its pull request | The old machine may have commits for it that nobody has seen |

## Amendment: a task on Any machine that hasn't started (#362)

On a cloud board, a task set to run on Any machine that its machine hasn't had the go-ahead to start is taken back at the
five minutes and picked for again, with its Sail flag as it was
([0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md)). Nothing can have started on it: the machine
asks the board before the first start, and the board says yes or takes it back, never both. Every other task, and one
that got its go-ahead, is flagged and has Sail turned off as above.
