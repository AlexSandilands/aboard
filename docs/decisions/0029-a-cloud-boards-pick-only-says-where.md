# 0029 On a cloud board a chosen machine only says where a task runs, and nobody else may choose it

Status: Accepted, amended by [0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md): a task can be set
to run on Any machine, and the board picks one when it starts, and by [0042](0042-runners-pass-every-call-through-to-cortex.md) (#405): starting records the machine and hands no copy over.
The only connected machine is
every project's choice without anyone making it, and stays it when a second joins (see [fleet.md](../features/fleet.md#choosing-a-machine-on-cortex)).
Since #401 every server is a Cortex, so this holds on all of them and [0023](0023-picking-a-machine-hands-the-task-over.md) is retired

Amends [0023](0023-picking-a-machine-hands-the-task-over.md) for a [cloud server](0025-cortex-cloud-server.md). A board on a
computer keeps 0023 as it is.

## Context

On a board at home a task runs on that computer unless the user picks a machine, and picking one in the panel hands the
task over there and then. A cloud server has no computer: every task needs a machine, and the machines are often asleep.
Handing over at the pick would make each edit to a task not yet started wait for a laptop to wake, and a task with no
machine has nowhere to run by default.

## Decision

- **The pick is only a setting.** The task stays on the cloud board, and can be changed there, until Sail starts it or a
  session is started on it. Until then the machine can change freely. After that only the user
  [reassigns](0028-a-lost-machines-tasks-are-reassigned-by-hand.md) it.
- **A chosen machine is the only one that may run the task.** When it can't, the task waits and says what for. There is
  no fallback, and waiting isn't a failed run.
- **Nothing picks a machine for the user.** A task with neither a machine nor a project default stays in Planned and
  asks for one. An agent passes on a machine the user named, and otherwise asks.
- **Ready means online, project set up and an agent signed in.** Free slots don't count. A
  machine is handed only as many tasks as it has room to start, by a limit the board keeps for each; the rest stay on
  the board and can still change.

## Consequences

- A task handed over just before the machine's quiet hours or daily cap waits there, and needs a reassign to change.
- An offline machine can be chosen. The task starts when it is back.
- A task can wait a long time for one machine while another is idle. The user changes the machine.
- Choosing by load or by what a machine is good at would need a decision of its own. A machine's note is for people and
  agents to read, and routes nothing.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Hand over at the pick, as at home | Editing a task that hasn't started would depend on a machine being awake |
| Fall back to another machine that is ready | The user chose that machine for a reason the board doesn't know |
| Let the agent that writes the task pick one | It doesn't know the machines, and a guess starts work on the wrong computer |
| Fail the run when the machine is offline, as at home | A sleeping laptop is normal there, and each failure would need a retry by hand |

## Amendment: work without a task (#383)

A project's machine also runs the project's work that belongs to no task, unless an automation or Orchestrate names
another ([0032](0032-work-without-a-task-runs-on-the-projects-machine.md)). The same rules hold: the pick is the user's,
the machine is the only one that may run it, and it is waited for. It differs in one thing: such work has no hold, so the
board keeps count of which machine may be acting on it, and gives it to another only once the first has let go.

## Amendment: Any machine (#362)

The user can also choose **Any machine**, for a task, an epic or a project
([0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md)). The board then picks a ready machine with
room when the task goes, by load and by whether the machine is usually on, and picks another if that one is lost before
the task started. "Nothing picks a machine for the user" and "there is no fallback" hold for a task whose machine was
chosen: choosing Any machine is the user's pick, and an agent still only passes it on. An epic's choice is new and comes
between the task's and its project's.

## Amendment: a started task on no machine (board task #18)

A task can start with no machine having it: the user drags its card, or an agent moves it. Such a task had no machine for
Fix PRs or review nudges, and its Run on was locked, so nobody could give it one.

- **An agent on a machine that moves a task to In Progress or Review takes it there.** The work is on that machine
  already, so this records where the task runs rather than choosing it. It goes before a project's or epic's default, but not
  before a machine the user picked for the task itself: that move is refused.
- **A pick on a started task no machine has puts it there at once.** There is no start left to wait for, so "the pick is
  only a setting" holds only before the start. The machine has to be able to take the task now, or nothing is saved.
