# 0064 A planning session for several tasks runs where the user picks, and hands nothing over

Status: Accepted. Decided with the owner on 2027-01-02 (Alex, #728)

Amends [0020](0020-code-location-and-session-location.md), whose rule that a session on a Backlog task takes the task to
its machine stays for a session on one task.

## Context

**Plan tasks…** could only copy its prompt since Cortex stopped starting sessions on its own computer (#310). Every start
on a machine was for one task: it goes to the machine that holds the task, or hands it over first, which also approves it.
A planning session has up to 50 tasks, which may be set to run on different machines, and some of which one may hold
already. It writes plans and no code, and since [0042](0042-runners-pass-every-call-through-to-cortex.md) an agent on any
machine can read and change any task.

## Decision

- **The start names a project and its tasks, and a machine the user picks for this session alone.** The machine needs
  the project's folder. The pick is saved nowhere.
- **It changes nothing about the tasks.** Each keeps its holder, Run on, status and approval. Tasks that another machine
  holds can be planned too.
- **It runs in the project's own folder**, never a new worktree: it writes no code, so there is no branch to keep apart.
- **One thread or session, linked to every task.** When some links fail, the session is kept and the user is told which
  tasks aren't linked.
- **Only the owner starts one**, as it starts an agent on their machine without a task's approval to go by.
- **It takes no start lease.** A lease holds a task's placement, and this session has none to lose.
- **T3 Code and every CLI the board offers** ([0022](0022-every-offered-provider-runs-every-operation.md)). A runner from
  before this is refused with "update it first".

## Consequences

- A session linked to a Backlog task that no machine holds now has a status worth reading, so Cortex asks the machine the
  link names about it for as long as the task is in Backlog or Planned, and opens the session again there.
- Several sessions can work in one folder at once. Nothing stops a planning agent from writing code there; its prompt
  tells it not to.
- Start planned can start a task the session has just planned, once the session is quiet, on whatever machine the task is
  set to run on.
- Planning one task still hands it over ([0020](0020-code-location-and-session-location.md)), so planning one and planning
  several differ in this.

## Alternatives considered

| Option                                                   | Why not chosen                                                                                            |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Hand every task over to the picked machine               | Planning together would decide where each one is built, and a task another machine holds couldn't join    |
| One session per task                                     | The point is to plan them together: shared research, one round of questions, simple tasks approved as a set |
| A new worktree for the session                           | It writes no code, and the worktree would need cleaning up with no task to say when                         |
| Reuse one task's start, with the other tasks as extras   | That start checks, approves and leases its task, so the first one picked would be treated unlike the others |
