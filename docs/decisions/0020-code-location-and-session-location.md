# 0020 A task's code has one place; a session on a Backlog task goes where the user picks, by handing the task over

Status: Accepted. Amended by [0042](0042-runners-pass-every-call-through-to-cortex.md) and #401: a task's code is on the machine it runs on, as Cortex has no checkout;
handing a task over records where it runs and sends no copy, so no runner refuses or queues changes to it; a CLI session on
a machine starts detached in tmux there, not over SSH; and the machine with the code is asked with
`POST /fleet/tasks/:id/code`. Amended by [0064](0064-a-planning-session-for-several-tasks-hands-nothing-over.md): a
planning session for several tasks hands none of them over

Narrows the "Start planned is the one way a task starts on a machine" rule of the first remote-machines epic (#178),
written only in [remote machines](../features/fleet.md#choosing-the-machine), and keeps its "once started,
it stays where it started" rule for now. Builds on [0016](0016-held-tasks-single-writer.md) (one writer per held task)
and [0019](0019-user-chosen-checkout-per-machine.md) (a checkout the user chose on each machine).

## Context

On the first real machine (engine, #198, #200) the hand-off window's machine picker didn't do what it looked like
it did. With Engine picked in the strip, "Plan with me" started its thread on the board's machine: the picker only
saved the task's Run on, and the one thing that moved a task to a machine was Autopilot's Start planned. The line
under the strip ("Planning here is fine…") read as if "here" were Engine.

What a session changes is of two kinds, and only one of them is hard to share between machines:

- **The task's data** (plan, steps, notes, status, links) is already safe: while a machine holds a task it is the
  only writer, and the board's edits are queued and passed to it in order (ADR 0016). But a runner refuses changes
  to a task it doesn't hold, so a planning session on engine for a task the board holds would have `set_plan`
  refused.
- **The task's code** (its branch, its worktree, commits not pushed yet) is the hazard. Machines share only what is
  pushed: two sessions on two machines committing to one branch diverge, and work not pushed on one is invisible to
  the other.

## Decision

- **A task's code location** is where its branch, worktree and unpushed commits are: the machine that holds the
  task, else the board. It is not the repository's clone: every machine has its own checkout of the project
  (ADR 0019), and that stays so. Runner worktrees stay in the runner's data dir.
- **Each kind of session either writes code or doesn't** (`sessionWritesCode`, `packages/contracts/src/handoff.ts`):

  | Session                                                     | Writes code |
  | ----------------------------------------------------------- | ----------- |
  | Work (Start in T3 Code, a new CLI session on the task)      | Yes         |
  | Fix a PR                                                    | Yes         |
  | Plan with me                                                | No          |
  | Follow-up on a Done task                                    | No          |
  | Orchestrate (an epic's session: it starts other sessions)   | No          |
  | A custom hand-off                                           | Its `writesCode`, by default yes for a new worktree and no for the project's checkout |
  | Autopilot's runs for a task (Start planned, Review PRs, Fix PRs, Merge ready PRs) | Yes   |

  A session that writes code runs at the code location. One that doesn't could run anywhere, but for a started task
  that is not decided yet (below).
- **Hand-over at launch, for a Backlog task.** Any session started from the hand-off window, or a custom hand-off, on
  a Backlog task that no machine holds and that is set to run on a machine (its own Run on, else its project's) hands
  the task to that machine first, then starts through the routes a held task's sessions already take: a thread in
  the machine's own T3 Code, a CLI session over SSH in tmux there. Before handing over, the board checks the machine
  can take it: connected, the project's folder set up there, a version that can start the session, and for a T3
  thread the machine's T3 Code connected. A launch that still fails once the task is there (the machine's T3 Code
  doesn't know the project, until #226) takes the task back and says why. Planning and the hand-over are both cheap
  for a Backlog task: there is no branch yet, so nothing has to be pushed or fetched.
- **A Planned task is started the normal way.** It has a plan and may be flagged for Autopilot, whose Start planned
  hands it over; a session from the window on a Planned task set to run elsewhere keeps today's rule: planning runs on
  this machine, and work is refused with "Choose This machine to start it here".
- **A started task moves for a session that writes code** (#234). Started from the hand-off window on another
  machine than the one with its code (the strip's machine menu, "Engine → Devbox" while the pick moves it), the task
  moves there first: pulled back from the machine that holds it, then handed to the new one, then the session starts.
  Before it moves, the board checks the machine with the code, and refuses while that machine has commits on the
  task's branches that origin doesn't, or uncommitted changes in its worktrees (a runner answers
  `GET /machine/tasks/:id/code`; the board reads its own checkout with git), while an agent or an Autopilot run is at
  work on it there, or while that machine can't be reached (the window then offers the existing take-back by force).
  The new machine starts from origin: the window offers the branches the task's links name (its PR's head first) to
  start the worktree from. Otherwise a started task stays where it is, and nothing but the user moves it.
- **Sessions that don't write code on another machine for a started task are undecided** (#235, in Backlog). They
  need the runner to pass writes for a task it doesn't hold to the board (or queue them while the board is away), and
  a planning session there would read only what is pushed. Until then such a session runs where the task is.
- **Run on stays a task field.** It is the default for where a task starts and, for a Backlog task, where its next
  session runs. It is not derived from the code location, which the hold already says.
- **Agents are told** that a task a machine holds is worked on there, and that only the user changes where a task runs.

## Consequences

- The strip's machine now means "this session runs there" for a Backlog task, and the hand-off window says so before
  the launch. For a Planned or started task it still means where the task starts (#237 makes the strip say that
  plainly for every case).
- Planning a Backlog task on a machine leaves it held there, in Backlog or Planned; its Start planned is that
  machine's own Autopilot's, as for a task Start planned handed over. Pull back brings it here.
- A T3 thread's options (models, branches) for such a task come from the machine's T3 Code before the hand-over, by a
  request that names the project rather than a held task. A runner says it can answer it with the `launchHandOver`
  capability; the board refuses a T3 thread for a machine without it, saying to update it.
- A failed launch after a hand-over costs a hand-over and a take-back, a few requests to a connected machine; a thread
  or session that did start there before the failure was reported is left in the machine's T3 Code or tmux.

- **What a move costs** (#234). One check (a request to the machine with the code, or a few git calls here), then the
  pull-back (the board's queued edits sent, the release, up to a few log reads, `git fetch origin` here) and the
  hand-over (the machine's settings and Autopilot switches, the task, then its images): about ten requests to
  connected machines plus one fetch, most of it the fetch and the images; not timed on a real machine yet. The
  session's own start comes after. A task moved and then moved back again pays it twice; nothing is kept warm.
- **Sessions left behind.** A started task's sessions and threads linked on a machine it has moved from aren't its
  agent any more (`agentAtWorkOn(…, at)` looks only where the code is), and Open in terminal refuses them with why
  (`leftBehind`): resuming one would write code where the task no longer is.

## Alternatives considered

| Option                                              | Why not chosen                                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Hand the task over when the machine is picked       | Picking and then closing the window would leave the task held there for a session that never ran   |
| Let the runner pass writes for a task it doesn't hold to the board | Needed for #235; not for a Backlog task, which can simply be handed over first        |
| Make Run on derived from where the code is          | A Backlog task has no code yet, and the project default still needs a place to be overridden       |
| A writes-code flag on every session, chosen per launch | The kind already says it; only a custom hand-off's prompt can be either, so only it carries the flag |
| Save the strip's pick onto a started task's Run on    | The move happens at launch; a saved pick would sit on the task after the window closed, and mean nothing to Autopilot on the machine that holds it |
| Push the source's unpushed work for the user before a move | The board doesn't know which commits the user meant to keep local; refusing with what to push is safer than pushing it |
