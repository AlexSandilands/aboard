# 0042 A runner of Cortex keeps no copy of a task: its agents' calls go to Cortex, and its work comes with the task

Status: Accepted. Built (#395, #405). Amended: 0028's branch rule doesn't stay (Consequences below); a task
moved to another machine goes on from what was pushed, on the same branches (#405, kept by #420).
No upgrade or compatibility path is built for this or the rest of the Cortex work while it is unreleased: nobody runs
a copy-keeping machine, so migrations may drop what only the old design used (decided on #395, #405, #406, #E15 and
#E17).

Carries out "Cortex is required" of [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md#cortex-is-required)
(#395). Supersedes the held copies of [0016](0016-held-tasks-single-writer.md), and with them the hand-over of
[0023](0023-picking-a-machine-hands-the-task-over.md), for a machine connected to a Cortex, where 0029 already moved
that hand-over from the pick to the start. Amends
[0027](0027-runners-connect-outward.md) (the runner asks over its connection), [0028](0028-a-lost-machines-tasks-are-reassigned-by-hand.md)
(what a machine that lost a task says) and [0029](0029-a-cloud-boards-pick-only-says-where.md) (what starting hands
over). Since #401 Cortex is the only server, so every machine works this way, and 0016 and 0023 are retired.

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
  are written on Cortex only, by whoever writes them, in the order they arrive. There is no log of task edits to replay (a slim
  change log stays, of three kinds of entry, `run`, `notice` and `repo_pr`, whose long poll also answers with the
  settings revision: [0038](0038-a-machine-works-for-every-board-of-one-server.md)), no held
  edit and no machine-prefixed number for a new task.
- **An agent on the machine calls the runner as before, and every call goes to Cortex.** The runner passes the tool,
  its arguments and the agent's name to Cortex, which runs it as `<agent> on <machine>` with the same rules, refusals
  and approvals as for any call from that machine's credential (0030). Every tool Cortex has is there, epics, merging and
  Sail fields included, but for one kind the machine refuses in words of its own, as Cortex's refusal would tell an
  agent on a machine to find one: starting and messaging threads and reading transcripts, which Cortex did only from
  the task's panel and in Sail's runs (amended: who may start or message a thread on Cortex is in
  [0030](0030-the-owner-approves-what-others-add.md)'s Status, and a runner passes both on to Cortex, which decides). A `workspacePath` or `moveToWorkspacePath` on the machine is turned into Cortex's project id first, from
  the folders the user chose there (0019).
- **While Cortex can't be reached, every call is refused** with `UNAVAILABLE`, naming Cortex's address and since when
  it is out of reach. Work already going on the machine keeps going; what it writes meanwhile is refused too, and
  nothing is queued. A call Cortex got but whose answer was lost (the socket dropped, the time ran out) says it may
  have been made, so the agent reads again before it repeats it. (Amended by #400: a call first waits up to 45 seconds
  for Cortex to come back, so a restart refuses none; one that was sent is still never repeated, but for reads and
  `link`. Working offline was decided against: see [a short outage](../features/fleet.md#a-short-outage).)

### The machine asks over its connection

- **The runner asks Cortex over the WebSocket it opened** (0027), in frames of its own with an id, and Cortex answers
  each by that id. It asks what it asked before over the board's poll (a tool call, what a run's tools need; the go-ahead is gone, see [0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md)),
  now without waiting for a poll, and two things passing calls on needs: an image a reply names (`attachment`), and
  which task a number names, for a machine of several boards (`findTask`). Each ask has a time limit by what it is; a socket that drops fails every
  ask waiting on it.
- **Cortex answers an ask only for the board it names, and only when that board lists the machine** whose credential
  opened the connection. The calls from the board to the machine are as 0027 has them.
- **Cortex says in its welcome that it takes asks.** That is how the runner knows it works for a Cortex, and so keeps
  no copies.

### Where a task runs, and its work

- **Where a task runs stays Cortex's record.** Sail starting a task, or a session or thread started on it, records the
  machine it runs on (Cortex's hold, without a copy behind it), and from then on only the user reassigns it, as 0029 and
  0028 have it. Nothing is sent to the machine at that point but the work.
- **Cortex's Sail runs every automation of a task**, and sends each run to the task's machine as a job that carries the
  task and its project. The machine's own Sail runs no automation of a task. Scheduled automations and other people's
  pull requests are Cortex's to decide too since #403 ([0044](0044-cortex-decides-every-run-of-work-without-a-task.md)).
- **A job, a session or a thread on the machine reads the task from what came with it**, and what it records of the
  task (the session's or thread's link, a note) it sends to Cortex as a call.
- **Cortex keeps a task's review rounds.** Moving a task that runs on a machine to Review opens its round on Cortex,
  and the agent's review calls go there like any other. When nobody picks a round up, Cortex nudges the task's thread on
  the machine, then has the machine run the board's reviewer in the task's worktree there and records what it found.
- **A finished task needs no hand-back.** Once a task is Done, Won't do or archived and nothing runs for it there,
  Cortex lets go of the record and tells the machine to clean up the task's worktrees that hold nothing unpushed.
- **A task moved to another machine moves with no wait for a copy.** The new machine goes on from what the old one
  pushed, on the same branches; no fresh branch is forked. The old machine is told to stop and push after the task has
  moved, and the board sends it nothing more of the task. Until it hears, both may work on the same branches: the stop
  is best effort, and a machine that isn't told is the start lease's gap ([Fleet](../features/fleet.md), "Not covered yet").
- **What a machine that lost a task says of it is not refused any more.** With one history there is nothing to keep
  apart. The stop 0028 sends the old machine is an attempt once it hears: the runner stops what it can, pushes, and reports
  what it couldn't stop (a thread that can't be interrupted, a run still ending). It doesn't keep two agents off one
  branch before then (see the point above).
- **A machine installed again keeps its tasks.** Cortex's record says where they run, so nothing is lost with the old
  install but work it hadn't pushed; a task that had started is flagged for the user to look at.

## Consequences

- No refusal because a machine doesn't hold a task, and an agent on any computer sees and changes the same board.
- With Cortex down, agents on every machine get nothing done on the board until it is back. This is 0041's trade-off,
  and why the app recommends an always-on machine for Cortex.
- Every tool call from a machine is a round trip to Cortex. On a live socket that is milliseconds at home and tens of
  them to the cloud; a list an agent asks for comes from Cortex whole.
- New ways of changing a task need no held-edit route and no log format. #401 removed them from every server.
- A machine joined to a Cortex is only as useful as its connection: a job can start only while Cortex can send it.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Keep held copies and refuse less | The split between machine and board stays, with its two logs, two Sails and machine numbers |
| Pass calls on over the board's poll | Every call would wait for the next poll, seconds at best; the socket is already open both ways |
| A read cache on the machine, written through to Cortex | Two places to look for a task again, and nothing to say which is current |
| Queue writes on the machine while Cortex is away | That is offline work, with its ordering questions; #400 takes it on its own |
| Keep the machine's Sail for its tasks | Two engines deciding about one task, with rules for which owns what; Cortex sees every task already |
