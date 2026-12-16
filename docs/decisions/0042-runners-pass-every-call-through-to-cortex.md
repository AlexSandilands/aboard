# 0042 A runner of Cortex keeps no copy of a task: its agents' calls go to Cortex, and its work comes with the task

Status: Accepted. Built so far (#395): the asks, and every call an agent on the machine makes goes to Cortex, except
one that names only tasks the machine holds. Tasks are still handed to a machine as copies when work starts there, and
those calls are answered on the copy, because the machine's jobs, sessions and review loop read it; [Where a task runs,
and its work](#where-a-task-runs-and-its-work) and [Upgrade](#upgrade) are #405.

Carries out "Cortex is required" of [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md#cortex-is-required)
(#395). Supersedes the held copies of [0016](0016-held-tasks-single-writer.md), and with them the hand-over of
[0023](0023-picking-a-machine-hands-the-task-over.md), for a machine connected to a Cortex, where 0029 already moved
that hand-over from the pick to the start. Amends
[0027](0027-runners-connect-outward.md) (the runner asks over its connection), [0028](0028-a-lost-machines-tasks-are-reassigned-by-hand.md)
(what a machine that lost a task says) and [0029](0029-a-cloud-boards-pick-only-says-where.md) (what starting hands
over). A machine a board on a computer dials or is connected to keeps all of them as they are until #401 removes that
role.

## Context

Since 0016 a machine that works on a task holds a copy of it and orders every change to it; the board replays the
machine's change log and queues its own edits for the machine. It was built so an agent could keep going while a board
on a laptop was off. 0041 made Cortex the only server and chose one source of truth over working offline: with Cortex
unreachable there is no board on any computer.

With that choice the copies cost more than they give. An agent on a machine refuses whatever its machine doesn't hold
("isn't held by … and the board can't be reached"), files tasks under machine numbers (`#E7`), and waits on two logs to
agree; every new way of changing a task needs a held-edit route and maybe a new log format; and Sail runs twice, once on
the board and once on each machine, with rules for which one owns what.

## Decision

### One writer: Cortex

- **A runner connected to a Cortex keeps no copy of that Cortex's tasks.** Every task, its plan, links, notes and runs
  are written on Cortex only, by whoever writes them, in the order they arrive. There is no change log to replay, no held
  edit and no machine-prefixed number for a new task.
- **An agent on the machine calls the runner as before, and every call goes to Cortex.** The runner passes the tool,
  its arguments and the agent's name to Cortex, which runs it as `<agent> on <machine>` with the same rules, refusals
  and approvals as for any call from that machine's credential (0030). Every tool Cortex has is there, epics, merging and
  Sail fields included, but for two kinds the machine refuses in words of its own, as Cortex's refusal would tell an
  agent on a machine to find one: starting and messaging threads and reading transcripts, which Cortex does only from
  the task's panel and in Sail's runs, and `start_review` on a task the machine doesn't hold, since the review loop
  runs on the machine working on it. A `workspacePath` or `moveToWorkspacePath` on the machine is turned into Cortex's project id first, from
  the folders the user chose there (0019).
- **While Cortex can't be reached, every call is refused** with `UNAVAILABLE`, naming Cortex's address and since when
  it is out of reach. Work already going on the machine keeps going; what it writes meanwhile is refused too, and
  nothing is queued. A call Cortex got but whose answer was lost (the socket dropped, the time ran out) says it may
  have been made, so the agent reads again before it repeats it. Working offline is #400.

### The machine asks over its connection

- **The runner asks Cortex over the WebSocket it opened** (0027), in frames of its own with an id, and Cortex answers
  each by that id. It asks what it asked before over the board's poll (a tool call, a go-ahead, what a run's tools need),
  now without waiting for a poll, and two things passing calls on needs: an image a reply names (`attachment`), and
  which task a number names, for a machine of several boards (`findTask`). Each ask has a time limit by what it is; a socket that drops fails every
  ask waiting on it.
- **Cortex answers an ask only for the board it names, and only when that board lists the machine** whose credential
  opened the connection. The calls from the board to the machine are as 0027 has them.
- **Cortex says in its welcome that it takes asks.** That is how the runner knows it works for a Cortex, and so keeps
  no copies; the runner says in its descriptor that it keeps none (`passThrough`). Either end from before this works as
  before with the other.

### Where a task runs, and its work

- **Where a task runs stays Cortex's record.** Sail starting a task, or a session or thread started on it, records the
  machine it runs on (Cortex's hold, without a copy behind it), and from then on only the user reassigns it, as 0029 and
  0028 have it. Nothing is sent to the machine at that point but the work.
- **Cortex's Sail runs every automation of a task**, and sends each run to the task's machine as a job that carries the
  task and its project. The machine's own Sail runs no automation of a task. Scheduled automations and other people's
  pull requests stay with the machine until #403 moves them.
- **A job, a session or a thread on the machine reads the task from what came with it**, and what it records of the
  task (the session's or thread's link, a note) it sends to Cortex as a call.
- **A finished task needs no hand-back.** Once a task is Done, Won't do or archived and nothing runs for it there,
  Cortex lets go of the record and tells the machine to clean up the task's worktrees that hold nothing unpushed.
- **A task moved to another machine moves with no wait for a copy.** The branch rules of 0028 stay: each machine writes
  to a branch of its own, and the old machine is told to stop and push.
- **What a machine that lost a task says of it is not refused any more.** With one history there is nothing to keep
  apart; the stop 0028 sends the old machine is what keeps two agents off one branch.

### Upgrade

- **A runner that still holds copies for a Cortex gives them all back the first time it connects to it with this
  version**: Cortex reads its change log through once more, then takes every task back, as a hand-back does. The tasks
  keep their numbers, `#E` ones included, and stay findable by them.

## Consequences

- No refusal because a machine doesn't hold a task, and an agent on any computer sees and changes the same board.
- With Cortex down, agents on every machine get nothing done on the board until it is back. This is 0041's trade-off,
  and why the app recommends an always-on machine for Cortex.
- Every tool call from a machine is a round trip to Cortex. On a live socket that is milliseconds at home and tens of
  them to the cloud; a list an agent asks for comes from Cortex whole.
- New ways of changing a task need no held-edit route and no log format for a Cortex runner. Until #401, code that
  runs for a board on a computer still keeps them: a change to a task there still needs its route in `heldEdits.ts`.
- A machine joined to a Cortex is only as useful as its connection: a job can start only while Cortex can send it.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Keep held copies and refuse less | The split between machine and board stays, with its two logs, two Sails and machine numbers |
| Pass calls on over the board's poll | Every call would wait for the next poll, seconds at best; the socket is already open both ways |
| A read cache on the machine, written through to Cortex | Two places to look for a task again, and nothing to say which is current |
| Queue writes on the machine while Cortex is away | That is offline work, with its ordering questions; #400 takes it on its own |
| Keep the machine's Sail for its tasks | Two engines deciding about one task, with rules for which owns what; Cortex sees every task already |
